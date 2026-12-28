import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { UsageWindow } from "../shared/model";
import {
  ProgressEmitter,
  spawnEnv,
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LimitHit,
  type LoginHandle,
  type RedeemReply,
  type TurnEvent,
  type UsageRead,
} from "./adapter";
import { browserCaptureScript, museRouted, providerCommand } from "./binaries";
import { prepareMuseHome } from "./homes";
import { mainConfigHome } from "./paths";
import { firstUrl, run, stripAnsi } from "./process";

/**
 * Muse Code (Meta's `muse` CLI, Paseo's built-in `muse` provider) keeps its login in `muse/auth.json`
 * under `XDG_CONFIG_HOME` (`~/.config`), and nothing else of an account's anywhere: its sessions,
 * memory and caches are in `$XDG_DATA_HOME/muse`. So an added account's home is its agents'
 * `XDG_CONFIG_HOME`, mirroring the daemon's (see `prepareMuseHome`), as Cursor's is.
 */

/**
 * The login `muse` takes from the environment over the stored one (`META_API_KEY always takes
 * priority over the account login`): blanked for an added account's agents when the daemon's
 * environment sets it, so their work never runs on another login.
 */
export const MUSE_OVERRIDING_AUTH = ["META_API_KEY"] as const;

const UNSUPPORTED = "Muse accounts are Linux only for now: elsewhere where muse keeps its login hasn't been checked.";

/** Paseo's Muse provider needs Muse Code 1.3 or later. */
const MIN_MINOR = 3;

/** What `muse usage` says without a login: `muse usage: not logged in: run \`muse login\` first`. */
const SIGNED_OUT = /not logged in|run `?muse login`?|no meta credentials|saved meta credentials are invalid|credentials (?:are )?(?:invalid|expired|revoked)/i;

/**
 * Muse's own words for a turn stopped at the plan's limit ("This turn stopped because your usage limit
 * was reached.", "usage limit reached", "No subscription allowance (…)"). Only failed turns are read.
 */
const MUSE_LIMIT = /usage limit (?:was |is |has been )?reached|\bno subscription allowance\b|subscription'?s usage limit is reached/i;

/** A turn refused for the login (`authRequired`, which Paseo words as "Run `muse login` or set META_API_KEY."). */
const MUSE_SIGNED_OUT = /run `?muse login`?|no meta credentials were found|saved meta credentials are invalid/i;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The plan `muse usage` names ("Muse Code Max Usage"), shortened to what tells plans apart ("Max"). */
export function musePlan(tier: string | null): string | null {
  if (!tier) return null;
  return tier.replace(/^Muse Code\s+/i, "").replace(/\s+Usage$/i, "").trim() || tier;
}

export interface MuseAllowance {
  tier: string | null;
  windows: UsageWindow[];
  /** Why `muse` reported no allowance (no subscription, say), when it didn't. */
  missing: string | null;
}

function windowOf(value: unknown, id: string, label: string): UsageWindow | null {
  const record = asRecord(value);
  const used = record?.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const resets = record?.resetsAtMs;
  return {
    id,
    label,
    usedPercent: Math.max(0, used),
    resetsAt: typeof resets === "number" && Number.isFinite(resets) && resets > 0 ? new Date(resets).toISOString() : null,
  };
}

/**
 * Reads `muse usage --json`: `{"allowance":{"tier","window":{usedPercent,resetsAtMs},"weekly":{…}},
 * "reason","hint"}`. The window is Muse's "5-hour-class block", so it's ZeroSub's `five_hour`, and the
 * week `seven_day`: both stop the whole account when full. Throws on output that isn't that JSON.
 */
export function parseMuseUsage(output: string): MuseAllowance {
  const start = output.indexOf("{");
  const body = asRecord(JSON.parse(start >= 0 ? output.slice(start) : output));
  if (!body) throw new Error("muse usage gave no JSON object.");
  const allowance = asRecord(body.allowance);
  if (!allowance) {
    return { tier: null, windows: [], missing: [str(body.reason), str(body.hint)].filter(Boolean).join(" ") || "Muse reported no subscription allowance." };
  }
  const windows = [windowOf(allowance.window, "five_hour", "5-hour"), windowOf(allowance.weekly, "seven_day", "Weekly")].filter(
    (window): window is UsageWindow => window !== null,
  );
  return { tier: str(allowance.tier), windows, missing: null };
}

/** Who `auth.json` says is signed in: its display fields only (`user_email`, `user_full_name`), never its keys. */
export function parseMuseAuth(raw: string): { email: string | null; name: string | null } {
  try {
    const meta = asRecord(asRecord(asRecord(JSON.parse(raw))?.providers)?.meta);
    return { email: str(meta?.user_email), name: str(meta?.user_full_name) };
  } catch {
    return { email: null, name: null };
  }
}

/** The link and code `muse login` prints: `https://auth.meta.com/oauth/device/?code=ABCD-EFGH`, then the code. */
export function readMuseLogin(output: string): { url: string; userCode: string | null } | null {
  const url = firstUrl(output, /^https:\/\/(?:[\w-]+\.)*meta\.com\/oauth\/device\b/) ?? firstUrl(output, /^https:\/\/(?:[\w-]+\.)*meta\.com\//);
  if (!url) return null;
  let code: string | null = null;
  try {
    code = new URL(url).searchParams.get("code");
  } catch {
    // Not a URL after all: the code below, if printed.
  }
  code ??= output.slice(output.indexOf(url) + url.length).match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1] ?? null;
  return { url, userCode: code };
}

/** A failed turn that hit the plan's limit. Muse doesn't say when it lifts in its words, so `resetsAt` is left to readings. */
export function detectMuseLimit(event: TurnEvent): LimitHit | null {
  if (event.outcome.kind !== "failed") return null;
  const texts = [event.outcome.error.message];
  for (let index = event.timeline.length - 1; index >= 0 && texts.length < 6; index -= 1) {
    const item = event.timeline[index];
    if (item?.type === "error") texts.push(item.message);
  }
  for (const text of texts) {
    const line = stripAnsi(text ?? "").split("\n").find((part) => MUSE_LIMIT.test(part));
    if (line) return { kind: "window", resetsAt: null, message: line.trim().slice(0, 400) };
  }
  return null;
}

export function detectMuseSignOut(event: TurnEvent): string | null {
  if (event.outcome.kind !== "failed") return null;
  if (event.outcome.error.code === "authRequired" || MUSE_SIGNED_OUT.test(event.outcome.error.message)) {
    return event.outcome.error.message.split("\n")[0]?.trim() || "Muse needs `muse login`.";
  }
  return null;
}

/** The `muse` Paseo launches: `agents.providers.muse.command` when set, else `muse` on PATH. */
async function museCommand(): Promise<{ command: string; prefix: string[] }> {
  return providerCommand("muse");
}

export class MuseAdapter implements FamilyAdapter {
  readonly family = "muse" as const;
  /**
   * Resuming a Muse conversation on a second account isn't verified (Muse has a
   * `reasoningReplayRefused` failure), so Muse agents stay on their account, like Cursor's, and don't
   * hand off (see `HAND_OFF`): only new agents follow a pick or the default.
   */
  readonly portable = false;
  readonly usageSpacingMs = 60_000;

  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  /**
   * An added account's home is its `XDG_CONFIG_HOME` (see `prepareMuseHome`); the CLI login runs as
   * the daemon has it. A `META_API_KEY` in the daemon's environment is blanked for added accounts.
   */
  async env(home: string | null): Promise<EnvPatch> {
    if (this.platform !== "linux") return {};
    if (!home) return { XDG_CONFIG_HOME: null };
    const patch: EnvPatch = { XDG_CONFIG_HOME: home };
    for (const key of MUSE_OVERRIDING_AUTH) if (process.env[key]) patch[key] = "";
    return patch;
  }

  /** The environment for `muse` commands ZeroSub runs itself: never the launcher's own sign-in prompt. */
  private async commandEnv(home: string | null): Promise<NodeJS.ProcessEnv> {
    return { ...spawnEnv(await this.env(home), this.family), MUSE_LOGIN: "0" };
  }

  /** Linux only; there, once a Paseo provider runs Muse Code (see `museRouted`) and its `muse` is 1.3 or later. */
  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (this.platform !== "linux") return { ok: false, detail: UNSUPPORTED };
    if (!(await museRouted())) return { ok: false, detail: "no Paseo provider runs `muse`" };
    const { command, prefix } = await museCommand();
    const result = await run(command, [...prefix, "--version"], { env: await this.commandEnv(null), timeoutMs: 30_000 });
    if (result.code !== 0) return { ok: false, detail: (result.stderr || result.stdout).trim().split("\n")[0] || `${command} not found` };
    const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(result.stdout);
    if (!version) return { ok: false, detail: "muse returned an unrecognized version." };
    if (Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < MIN_MINOR)) {
      return { ok: false, detail: `Update Muse Code: found ${version[0]}, need 1.${MIN_MINOR}.0 or later.` };
    }
    return { ok: true, detail: null };
  }

  prepareHome(home: string): Promise<void> {
    if (this.platform !== "linux") return Promise.reject(new Error(UNSUPPORTED));
    return prepareMuseHome(home);
  }

  private async readUsage(home: string | null): Promise<{ allowance: MuseAllowance } | { signedOut: string }> {
    if (home && this.platform !== "linux") throw new Error(UNSUPPORTED);
    const { command, prefix } = await museCommand();
    const result = await run(command, [...prefix, "usage", "--json"], { env: await this.commandEnv(home), timeoutMs: 30_000 });
    if (result.timedOut) throw new Error("`muse usage` didn't answer in time.");
    const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
    if (result.code !== 0) {
      const line = output.split("\n").find((part) => part.trim()) ?? `muse usage failed (exit ${result.code ?? "signal"})`;
      if (SIGNED_OUT.test(output)) return { signedOut: line.trim() };
      throw new Error(line.trim());
    }
    return { allowance: parseMuseUsage(result.stdout) };
  }

  /**
   * Signed in when `muse usage` answers with the account's login, with the plan it names; who is
   * signed in comes from the display fields of the home's `auth.json`, never its keys. A check that
   * fails any other way throws, so it never counts as signed out.
   */
  async identity(home: string | null): Promise<Identity> {
    const reading = await this.readUsage(home);
    if ("signedOut" in reading) return { signedIn: false, email: null, plan: null, organization: null, identity: null };
    const configHome = home ?? mainConfigHome();
    const raw = await readFile(join(configHome, "muse", "auth.json"), "utf8").catch(() => "");
    const { email } = parseMuseAuth(raw);
    return {
      signedIn: true,
      email,
      plan: musePlan(reading.allowance.tier),
      organization: null,
      identity: email ? `muse|${email.toLowerCase()}` : null,
    };
  }

  async usage(home: string | null): Promise<UsageRead> {
    const fetchedAt = new Date().toISOString();
    let reading: Awaited<ReturnType<MuseAdapter["readUsage"]>>;
    try {
      reading = await this.readUsage(home);
    } catch (error) {
      return { fetchedAt, windows: [], cached: false, resets: null, error: error instanceof Error ? error.message : String(error) };
    }
    if ("signedOut" in reading) return { fetchedAt, windows: [], cached: false, resets: null, error: reading.signedOut };
    const { windows, missing } = reading.allowance;
    return { fetchedAt, windows, cached: false, resets: null, error: windows.length ? null : (missing ?? "Muse reported no usage.") };
  }

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Muse has no banked resets.", left: null };
  }

  async login(home: string | null): Promise<LoginHandle> {
    if (home && this.platform !== "linux") throw new Error(UNSUPPORTED);
    const { command, prefix } = await museCommand();
    const env = await this.commandEnv(home);
    // The code page works from any device: nothing opens a browser on the daemon's machine.
    const shim = await browserCaptureScript();
    env.BROWSER = shim ?? "true";
    return new MuseLogin(command, [...prefix, "login"], env);
  }

  /** Linux only, like an added account's sign-in: elsewhere `env` leaves the account on the CLI login's folder. */
  async logout(home: string): Promise<void> {
    if (this.platform !== "linux") throw new Error(UNSUPPORTED);
    const { command, prefix } = await museCommand();
    const result = await run(command, [...prefix, "logout"], { env: await this.commandEnv(home), timeoutMs: 30_000 });
    if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().split("\n")[0] || "muse logout failed");
  }

  detectLimit = detectMuseLimit;
  detectSignOut = detectMuseSignOut;
}

/**
 * `muse login`: prints the device page (`https://auth.meta.com/oauth/device/?code=…`) and the code to
 * confirm there, from any device, and exits 0 once approved.
 */
export class MuseLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private output = "";
  private canceled = false;
  private exited = false;

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    this.finished = new Promise((settle) => {
      this.child.on("error", (error) => settle({ ok: false, message: `Could not start muse: ${error.message}` }));
      this.child.on("close", (code) => {
        this.exited = true;
        if (this.canceled) return settle({ ok: false, message: "Sign-in was canceled." });
        if (code === 0) return settle({ ok: true, message: null });
        const lines = this.output.split("\n").map((line) => line.trim()).filter(Boolean);
        settle({ ok: false, message: lines.reverse().find((line) => /error|fail|denied|expired|timed out/i.test(line)) ?? "Sign-in did not finish." });
      });
    });
    const read = (chunk: string) => {
      this.output = (this.output + stripAnsi(chunk)).slice(-16_384);
      const link = readMuseLogin(this.output);
      if (link && (link.url !== this.progress.url || link.userCode !== this.progress.userCode)) this.update({ step: "waiting", ...link });
    };
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", read);
    this.child.stderr.on("data", read);
  }

  async submitCode(): Promise<void> {
    throw new Error("Muse sign-in doesn't use a pasted code. Confirm the code on the sign-in page.");
  }

  cancel(): void {
    if (this.exited || this.canceled) return;
    this.canceled = true;
    this.child.kill("SIGTERM");
    setTimeout(() => {
      if (!this.exited) this.child.kill("SIGKILL");
    }, 3_000).unref();
  }
}
