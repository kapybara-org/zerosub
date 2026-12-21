import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CODEX_API_KEY_PLAN, type ApiSummary, type Credits, type LoginMethod, type ResetOffer, type Usage, type UsageWindow } from "../shared/model";
import {
  ProgressEmitter,
  spawnEnv,
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  type RedeemReply,
} from "./adapter";
import { providerCommand } from "./binaries";
import { AZURE_KEY_ENV, azureIdentity, isAzureHome, readAzureAccount, syncAzureConfig } from "./azure";
import { codexSqliteHome, KEY_HINT_MIN_LENGTH, prepareCodexHome, type ApiConfig } from "./homes";
import { readJson } from "./json-file";
import { detectCodexLimit, detectCodexSignOut } from "./limits";
import { run } from "./process";

/** The originator Codex's own CLI logs in with; the sign-in service knows it. */
const CLIENT_NAME = "codex_cli_rs";

type Json = Record<string, unknown>;

const MAX_FRAME_BYTES = 1024 * 1024;
/** Its steps time out one by one, so without this a stuck read could keep its callers waiting ~150 s. */
const READ_DEADLINE_MS = 60_000;
const MODEL_CATALOG_TIMEOUT_MS = 3_000;
const MODEL_CATALOG_TTL_MS = 60_000;

/** Newline-delimited JSON-RPC with `codex app-server` (no `jsonrpc` field on the wire). */
class AppServer {
  private nextId = 1;
  private buffer = "";
  /** Dropping the rest of a message over the limit, up to its newline. */
  private skipping = false;
  private warnedOversized = false;
  private stderr = "";
  private closed = false;
  private ending = false;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly listeners = new Map<string, Set<(params: Json) => void>>();
  readonly exited: Promise<void>;

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdin.on("error", () => undefined);
    // Decoding the stream, not each chunk, keeps a character split across two chunks whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => this.receive(text));
    child.stderr.on("data", (text: string) => {
      this.stderr = (this.stderr + text).slice(-4_000);
    });
    this.exited = new Promise((resolve) => {
      const finish = (error?: Error) => {
        this.closed = true;
        const reason = error ?? new Error(this.stderr.trim().split("\n").pop() || "Codex exited");
        for (const request of this.pending.values()) request.reject(reason);
        this.pending.clear();
        resolve();
      };
      child.on("error", (error) => finish(error));
      child.on("close", () => finish());
    });
  }

  static async open(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<AppServer> {
    const { command, prefix } = await providerCommand("codex");
    signal?.throwIfAborted();
    const child = spawn(command, [...prefix, "app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const server = new AppServer(child);
    // Stops the session wherever it is, even while it is still starting.
    signal?.addEventListener("abort", () => server.close(), { once: true });
    try {
      await server.request(
        "initialize",
        { clientInfo: { name: CLIENT_NAME, title: "Paseo ZeroSub", version: "1.44.1" }, capabilities: { experimentalApi: false } },
        60_000,
      );
      server.send({ method: "initialized" });
      return server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  on(method: string, listener: (params: Json) => void): void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(listener);
  }

  request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (this.closed || this.ending) return Promise.reject(new Error("Codex is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex did not answer ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send(params === undefined ? { id, method } : { id, method, params });
    });
  }

  close(): void {
    if (this.closed || this.ending) return;
    this.ending = true;
    for (const request of this.pending.values()) request.reject(new Error("Codex was stopped"));
    this.pending.clear();
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    setTimeout(() => {
      if (!this.closed) this.child.kill("SIGKILL");
    }, 3_000).unref();
  }

  private send(message: Json): void {
    if (!this.closed && !this.ending) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(text: string): void {
    if (this.closed || this.ending) return;
    let rest = text;
    if (this.skipping) {
      const end = rest.indexOf("\n");
      if (end < 0) return;
      this.skipping = false;
      rest = rest.slice(end + 1);
    }
    this.buffer += rest;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
        this.skipOversized();
        continue;
      }
      if (!line.trim()) continue;
      let message: Json;
      try {
        message = JSON.parse(line) as Json;
      } catch {
        continue;
      }
      this.dispatch(message);
    }
    // A message still arriving can't be kept past the limit either: drop it and skip to its newline.
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME_BYTES) {
      this.buffer = "";
      this.skipping = true;
      this.skipOversized();
    }
  }

  /** Only that message is lost; the session and every other request carry on. */
  private skipOversized(): void {
    if (this.warnedOversized) return;
    this.warnedOversized = true;
    console.warn("[ZeroSub] skipped a Codex message over the 1 MiB limit");
  }

  private dispatch(message: Json): void {
    const id = typeof message.id === "number" ? message.id : null;
    if (id !== null && typeof message.method === "string") {
      // A request from the server (e.g. external token refresh); ZeroSub never uses external auth.
      this.send({ id, error: { code: -32601, message: "Not supported" } });
      return;
    }
    if (id !== null) {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      const error = message.error as { message?: unknown } | undefined;
      if (error) request.reject(new Error(typeof error.message === "string" ? error.message : "Codex request failed"));
      else request.resolve(message.result);
      return;
    }
    if (typeof message.method === "string") {
      for (const listener of this.listeners.get(message.method) ?? []) listener((message.params ?? {}) as Json);
    }
  }
}

interface Snapshot {
  identity: Identity;
  usage: Usage;
}

export class CodexAdapter implements FamilyAdapter {
  readonly family = "codex" as const;
  /** ChatGPT accounts can't decrypt each other's reasoning, so threads stay on their account. */
  readonly portable = false;
  readonly usageSpacingMs = 20_000;
  private readonly snapshots = new Map<string, { at: number; pending: boolean; value: Promise<Snapshot> }>();

  private readonly modelCatalogs = new Map<string | null, {
    expiresAt: number;
    models: Promise<ReadonlySet<string> | null>;
  }>();

  models(home: string | null): Promise<ReadonlySet<string> | null> {
    const cached = this.modelCatalogs.get(home);
    if (cached && cached.expiresAt > Date.now()) return cached.models;

    const models = this.readModels(home).catch(() => null);
    this.modelCatalogs.set(home, { expiresAt: Date.now() + MODEL_CATALOG_TTL_MS, models });
    return models;
  }

  private async readModels(home: string | null): Promise<ReadonlySet<string> | null> {
    const signal = AbortSignal.timeout(MODEL_CATALOG_TIMEOUT_MS);
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"), signal);
    try {
      const models = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await server.request("model/list", { cursor, includeHidden: true }) as Json;
        if (!Array.isArray(result?.data)) return null;
        for (const model of result.data) {
          if (typeof model?.id !== "string" || !model.id) return null;
          models.add(model.id);
        }
        cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      } while (cursor);
      return models.size > 0 ? models : null;
    } finally {
      server.close();
    }
  }

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return { CODEX_HOME: null, CODEX_SQLITE_HOME: null };
    if (isAzureHome(home)) return this.azureEnv(home);
    const patch: EnvPatch = { CODEX_HOME: home };
    // Share thread metadata with the main home so every account sees the same threads.
    const sqlite = await codexSqliteHome();
    patch.CODEX_SQLITE_HOME = sqlite;
    if (process.env.CODEX_ACCESS_TOKEN) patch.CODEX_ACCESS_TOKEN = "";
    return patch;
  }

  /**
   * An Azure OpenAI account's session: its home (whose `config.toml` selects ZeroSub's Azure provider,
   * remade now if the shared one changed) and the key in the variable that provider reads. Throws when
   * the key can't be read, so the session isn't opened on Azure without it.
   */
  private async azureEnv(home: string): Promise<EnvPatch> {
    const { key } = await readAzureAccount(home);
    await syncAzureConfig(home);
    const patch: EnvPatch = { CODEX_HOME: home, CODEX_SQLITE_HOME: await codexSqliteHome(), [AZURE_KEY_ENV]: key };
    if (process.env.CODEX_ACCESS_TOKEN) patch.CODEX_ACCESS_TOKEN = "";
    return patch;
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    const { command, prefix } = await providerCommand("codex");
    const result = await run(command, [...prefix, "--version"], { timeoutMs: 30_000 });
    if (result.code === 0) return { ok: true, detail: null };
    return { ok: false, detail: (result.stderr || result.stdout).trim().split("\n")[0] || `${command} not found` };
  }

  prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    return prepareCodexHome(home, false, wanted);
  }

  async identity(home: string | null): Promise<Identity> {
    if (isAzureHome(home)) {
      // Nothing signs in: the key is checked when it's saved, and a refused one is learned from a turn.
      const { endpoint, key } = await readAzureAccount(home);
      return { signedIn: true, email: null, plan: "Azure OpenAI", organization: null, identity: azureIdentity(endpoint, key) };
    }
    return (await this.snapshot(home)).identity;
  }

  async usage(home: string | null): Promise<Usage> {
    if (isAzureHome(home)) {
      // No plan windows: its tokens are counted per turn instead (see Service.countAzureTurn).
      return { fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null, credits: null };
    }
    return (await this.snapshot(home, true)).usage;
  }

  /** One short app-server session answers both "who is this" and "how much is left". */
  private snapshot(home: string | null, fresh = false): Promise<Snapshot> {
    const key = home ?? "";
    const cached = this.snapshots.get(key);
    if (cached && (cached.pending || Date.now() - cached.at < (fresh ? 5_000 : 15_000))) return cached.value;
    const value = this.readWithDeadline(home).finally(() => {
      const current = this.snapshots.get(key);
      if (current?.value === value) {
        current.pending = false;
        current.at = Date.now();
      }
    });
    this.snapshots.set(key, { at: Date.now(), pending: true, value });
    value.catch(() => {
      if (this.snapshots.get(key)?.value === value) this.snapshots.delete(key);
    });
    return value;
  }

  /** Everyone waiting shares this read, so when it runs out of time they all get the error and the app server stops. */
  private readWithDeadline(home: string | null): Promise<Snapshot> {
    const deadline = new AbortController();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(`Codex did not answer within ${READ_DEADLINE_MS / 1000} s`);
        deadline.abort(error);
        reject(error);
      }, READ_DEADLINE_MS);
      timer.unref();
      this.readSnapshot(home, deadline.signal)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }

  private async readSnapshot(home: string | null, signal: AbortSignal): Promise<Snapshot> {
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"), signal);
    try {
      const account = ((await server.request("account/read", {})) ?? {}) as Json;
      const details = account.account as { type?: unknown; email?: unknown; planType?: unknown } | null;
      const fetchedAt = new Date().toISOString();
      if (!details || details.type !== "chatgpt") {
        const signedIn = Boolean(details);
        return {
          identity: { signedIn, email: null, plan: signedIn ? CODEX_API_KEY_PLAN : null, organization: null, identity: null },
          usage: {
            fetchedAt,
            windows: [],
            error: signedIn ? "Signed in with an API key, not a ChatGPT plan." : "Not signed in.",
            cached: false,
            resets: null,
            credits: null,
          },
        };
      }
      const email = typeof details.email === "string" ? details.email : null;
      const plan = typeof details.planType === "string" ? details.planType : null;
      let usage: Usage;
      let accountId: string | null = null;
      try {
        // Background reads skip the reset-credit detail lookup; the count still comes back.
        let limits = (await server.request("account/rateLimits/read", { excludeResetCreditDetails: true })) as Json;
        if (resetCount(limits.rateLimitResetCredits) > 0) {
          limits = (await server.request("account/rateLimits/read", {}).catch(() => limits)) as Json;
        }
        accountId = typeof limits.accountId === "string" ? limits.accountId : null;
        usage = {
          fetchedAt,
          windows: parseRateLimits(limits.rateLimits),
          error: null,
          cached: false,
          resets: parseResetCredits(limits.rateLimitResetCredits),
          credits: parseCredits(limits.rateLimits),
        };
      } catch (error) {
        usage = { fetchedAt, windows: [], error: error instanceof Error ? error.message : String(error), cached: false, resets: null, credits: null };
      }
      return {
        identity: {
          signedIn: true,
          email,
          plan,
          organization: null,
          // A workspace can have several members. Include the email returned by account/read so
          // each member is distinct while one email's personal and Team workspaces stay separate.
          identity: accountId
            ? `chatgpt|${accountId}${email?.trim() ? `|${email.trim().toLowerCase()}` : ""}`
            : email ? `chatgpt-email|${email.trim().toLowerCase()}|${plan ?? "unknown"}` : null,
        },
        usage,
      };
    } finally {
      server.close();
    }
  }

  async login(home: string | null, method: LoginMethod): Promise<LoginHandle> {
    if (isAzureHome(home)) throw new Error("Azure OpenAI accounts use an API key: change it from the account's card.");
    this.snapshots.delete(home ?? "");
    this.modelCatalogs.delete(home);
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    return new CodexLogin(server, method, () => {
      this.snapshots.delete(home ?? "");
      this.modelCatalogs.delete(home);
    });
  }

  async logout(home: string): Promise<void> {
    // Nothing is signed in: deleting the home (and its azure.json) is all removing it takes.
    if (isAzureHome(home)) return;
    this.snapshots.delete(home);
    this.modelCatalogs.delete(home);
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    try {
      await server.request("account/logout");
    } finally {
      server.close();
    }
  }

  /** An OpenAI API-key account's key, reduced to a hint; null for a ChatGPT sign-in, an Azure account or the CLI login. */
  async api(home: string | null): Promise<ApiSummary | null> {
    if (!home || isAzureHome(home)) return null;
    const auth = (await readJson(join(home, "auth.json")).catch(() => undefined)) as { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: unknown } | null | undefined;
    // A ChatGPT sign-in can keep a key too, one its login exchanged its tokens for: only Codex's
    // API-key login counts. Codex before `auth_mode` took a key with tokens beside it for a ChatGPT sign-in.
    if (!auth || (auth.auth_mode == null ? auth.tokens != null : auth.auth_mode !== "apikey")) return null;
    const key = typeof auth.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
    if (!key) return null;
    return { keyHint: key.length >= KEY_HINT_MIN_LENGTH ? key.slice(-4) : "", baseUrl: null };
  }

  /**
   * Signs an added account's home in with an OpenAI API key through Codex's own login
   * (`account/login/start`, type `apiKey`), which writes its `auth.json`. The key always goes to
   * OpenAI's API: another endpoint is an Azure OpenAI account. `key: null` keeps the current one.
   */
  async setApi(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
    if (!home) throw new Error("Your Codex CLI login's key isn't set here.");
    if (isAzureHome(home)) throw new Error("Azure OpenAI accounts use an API key: change it from the account's card.");
    if (config.baseUrl !== null) throw new Error("An OpenAI API key goes to OpenAI's API. For another endpoint, add an Azure OpenAI account.");
    if (config.keyKind !== "api_key") throw new Error("OpenAI takes an API key, not an auth token.");
    if (config.key === null) return;
    // Linked up before Codex first starts there: a folder Codex makes in an empty home (its `skills`)
    // would stay the home's own, and main's would never be linked in.
    await prepareCodexHome(home, false, wanted);
    if (wanted && !(await wanted())) throw new Error("That account no longer exists.");
    this.snapshots.delete(home);
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    try {
      await server.request("account/login/start", { type: "apiKey", apiKey: config.key });
    } catch (error) {
      throw new Error(friendlyCodexError(error instanceof Error ? error.message : String(error)));
    } finally {
      server.close();
      this.snapshots.delete(home);
    }
  }

  /**
   * Codex's own reset-credit API (what `/usage` → reset in the Codex CLI uses). It never spends a
   * credit while nothing is used up (`nothingToReset`), so automatic use needs no extra check.
   */
  async redeemReset(home: string | null): Promise<RedeemReply> {
    if (isAzureHome(home)) return { outcome: "none", message: "Azure OpenAI accounts have no banked resets.", left: 0 };
    this.snapshots.delete(home ?? "");
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    try {
      // One idempotency key per attempt, so a retried request can never spend a second credit.
      const reply = (await server.request(
        "account/rateLimitResetCredit/consume",
        { idempotencyKey: randomUUID() },
        60_000,
      )) as { outcome?: unknown };
      const after = (await server.request("account/rateLimits/read", { excludeResetCreditDetails: true }).catch(() => null)) as Json | null;
      const left = after ? resetCount(after.rateLimitResetCredits) : null;
      return readConsumeReply(reply?.outcome, left);
    } catch (error) {
      return {
        outcome: "error",
        message: `The reset request didn't finish (${error instanceof Error ? error.message : String(error)}). Refresh usage before trying again.`,
        left: null,
      };
    } finally {
      server.close();
      this.snapshots.delete(home ?? "");
    }
  }

  detectLimit = detectCodexLimit;
  detectSignOut = detectCodexSignOut;
}

class CodexLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private loginId: string | null = null;
  private settle!: (result: { ok: boolean; message: string | null }) => void;
  private done = false;

  constructor(
    private readonly server: AppServer,
    method: LoginMethod,
    private readonly onFinished: () => void,
  ) {
    super();
    this.finished = new Promise((resolve) => {
      this.settle = (result) => {
        if (this.done) return;
        this.done = true;
        this.server.close();
        this.onFinished();
        resolve(result);
      };
    });
    server.on("account/login/completed", (params) => {
      if (this.loginId && params.loginId && params.loginId !== this.loginId) return;
      if (params.success === true) this.settle({ ok: true, message: null });
      else this.settle({ ok: false, message: friendlyCodexError(typeof params.error === "string" ? params.error : null) });
    });
    void server.exited.then(() => this.settle({ ok: false, message: "Codex stopped before sign-in finished." }));
    void this.begin(method);
  }

  private async begin(method: LoginMethod): Promise<void> {
    try {
      const result = (await this.server.request("account/login/start", {
        type: method === "code" ? "chatgptDeviceCode" : "chatgpt",
      })) as Json;
      this.loginId = typeof result.loginId === "string" ? result.loginId : null;
      if (result.type === "chatgptDeviceCode") {
        this.update({
          step: "waiting",
          url: typeof result.verificationUrl === "string" ? result.verificationUrl : null,
          userCode: typeof result.userCode === "string" ? result.userCode : null,
          message:
            "If the page says device codes are off, turn on “device code login” in ChatGPT → Settings → Security, or use the browser option.",
        });
      } else {
        this.update({ step: "waiting", url: typeof result.authUrl === "string" ? result.authUrl : null });
      }
    } catch (error) {
      this.settle({ ok: false, message: friendlyCodexError(error instanceof Error ? error.message : String(error)) });
    }
  }

  async submitCode(): Promise<void> {
    throw new Error("ChatGPT sign-in doesn't use a pasted code. Finish on the sign-in page.");
  }

  cancel(): void {
    if (this.done) return;
    const loginId = this.loginId;
    if (loginId) void this.server.request("account/login/cancel", { loginId }, 5_000).catch(() => undefined);
    setTimeout(() => this.settle({ ok: false, message: "Sign-in was canceled." }), 300);
  }
}

function friendlyCodexError(message: string | null): string {
  if (!message) return "Sign-in did not finish.";
  if (/device code login is not enabled/i.test(message)) {
    return "Device-code sign-in is turned off for this ChatGPT account. Turn on “device code login” in ChatGPT → Settings → Security, or sign in with the browser option.";
  }
  if (/not completed|timed out/i.test(message)) return "Sign-in timed out or was closed. Try again.";
  return message;
}

/** How long a ChatGPT plan's two windows are, in minutes, as Codex reports them in `windowDurationMins`. */
export const FIVE_HOUR_MINUTES = 300;
export const WEEK_MINUTES = 10_080;

function windowLabel(minutes: number | null): string {
  if (!minutes) return "Usage";
  if (minutes === WEEK_MINUTES) return "Weekly";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

export function parseRateLimits(snapshot: unknown): UsageWindow[] {
  if (!snapshot || typeof snapshot !== "object") return [];
  const record = snapshot as Json;
  const windows: UsageWindow[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const window = record[key] as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null;
    if (!window || typeof window.usedPercent !== "number") continue;
    const minutes = typeof window.windowDurationMins === "number" ? window.windowDurationMins : null;
    windows.push({
      id: key,
      label: windowLabel(minutes),
      usedPercent: window.usedPercent,
      resetsAt: typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000).toISOString() : null,
      minutes,
    });
  }
  return windows;
}

/**
 * Prepaid ChatGPT credits, from `rateLimits.credits` (`balance` is a decimal string on the wire).
 * Codex bills them once the plan's windows are used up, so `null` means there are none to fall back on,
 * as does a balance at or below zero.
 */
export function parseCredits(snapshot: unknown): Credits | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const record = snapshot as Json;
  if (record.spendControlReached === true) return null;
  const credits = record.credits as { hasCredits?: unknown; unlimited?: unknown; balance?: unknown } | null;
  if (!credits || typeof credits !== "object") return null;
  const unlimited = credits.unlimited === true;
  if (!unlimited && credits.hasCredits !== true) return null;
  const balance = typeof credits.balance === "string" || typeof credits.balance === "number" ? Number(credits.balance) : Number.NaN;
  if (!unlimited && balance <= 0) return null;
  return { balance: Number.isFinite(balance) ? balance : null, unlimited };
}

/** Banked reset credits, from `rateLimitResetCredits` (`availableCount` is a JSON number on the wire). */
export function resetCount(summary: unknown): number {
  const count = (summary as { availableCount?: unknown } | null)?.availableCount;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function parseResetCredits(summary: unknown): ResetOffer | null {
  const available = resetCount(summary);
  if (available === 0) return null;
  const credits = (summary as { credits?: unknown }).credits;
  const usable = (Array.isArray(credits) ? credits : []).filter(
    (credit): credit is Json => Boolean(credit) && typeof credit === "object" && (credit as Json).status === "available",
  );
  const expiring = usable
    .map((credit) => (typeof credit.expiresAt === "number" ? credit.expiresAt : null))
    .filter((at): at is number => at !== null)
    .sort((a, b) => a - b);
  const title = usable.map((credit) => credit.title).find((value): value is string => typeof value === "string" && value.trim() !== "");
  return {
    available,
    // Codex decides at redeem time (it answers "nothing to reset" when the limits aren't used up).
    usableNow: true,
    blockedReason: null,
    expiresAt: expiring[0] !== undefined ? new Date(expiring[0] * 1000).toISOString() : null,
    refills: ["5-hour", "weekly"],
    label: title?.trim() ?? null,
  };
}

export function readConsumeReply(outcome: unknown, left: number | null): RedeemReply {
  const leftText = left === null ? "" : ` · ${left} left`;
  switch (outcome) {
    case "reset":
      return { outcome: "reset", message: `Codex usage limits reset${leftText}.`, left };
    case "nothingToReset":
      return {
        outcome: "not_limited",
        message: "Nothing to reset: this account's limits aren't used up, so the reset was kept.",
        left,
      };
    case "noCredit":
      return { outcome: "none", message: "No banked resets left on this account.", left: 0 };
    case "alreadyRedeemed":
      return { outcome: "already_used", message: `That reset was already used${leftText}.`, left };
    default:
      return { outcome: "error", message: "Codex sent an unexpected reply. Refresh usage before trying again.", left };
  }
}
