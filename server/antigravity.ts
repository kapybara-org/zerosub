import { spawn } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageWindow } from "../shared/model";
import { ProgressEmitter, spawnEnv, type EnvPatch, type FamilyAdapter, type Identity, type LoginHandle, type TurnEvent, type RedeemReply, type UsageRead } from "./adapter";
import { providerCommand } from "./binaries";
import { ANTIGRAVITY_AUTH_ENV } from "./families";
import { detectAntigravityLimit } from "./limits";
import { readJson } from "./json-file";
import { firstUrl, run, stripAnsi } from "./process";

const unsupported = "Isolated Antigravity accounts are supported on Linux.";
const signedOut = /please sign in|authentication required|not signed in/i;

/** Only consumer OAuth establishes a match; an enterprise identity can cover several organizations. */
export function antigravityEmail(raw: string): string | null {
  try {
    const auth = JSON.parse(raw) as { auth_method?: unknown; id_token_email?: unknown } | null;
    const email = typeof auth?.id_token_email === "string" ? auth.id_token_email.trim().toLowerCase() : "";
    return auth?.auth_method === "consumer" && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
  } catch {
    return null;
  }
}

async function signedInEmail(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (ANTIGRAVITY_AUTH_ENV.some((key) => env[key])) return null;
  const configDir = join(env.HOME || homedir(), ".gemini", "antigravity-cli");
  const settings = await readJson(join(configDir, "settings.json")) as { auth?: { type?: unknown }; modelProvider?: unknown } | null | undefined;
  if (settings?.modelProvider || (settings?.auth?.type && settings.auth.type !== "oauth-personal")) return null;
  // Use agy's current store. An SSH login and the desktop login can belong to different accounts.
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) {
    return antigravityEmail(await readFile(join(configDir, "antigravity-oauth-token"), "utf8"));
  }
  const secret = await run("secret-tool", ["lookup", "service", "gemini", "username", "antigravity"], { env, timeoutMs: 3_000 });
  return secret.code === 0 ? antigravityEmail(secret.stdout) : null;
}

export function parseAntigravityUsage(output: string): UsageWindow[] {
  let body: unknown;
  try {
    body = JSON.parse(output);
  } catch {
    return [];
  }
  if (!body || typeof body !== "object" || !("response" in body) || typeof body.response !== "string") return [];
  const windows = new Map<string, UsageWindow>();
  for (const line of body.response.split("\n")) {
    const [group, period, remaining, reset] = line.trim().split("\t");
    if (!group || !/^(Weekly|Five Hour) Limit Remaining$/.test(period ?? "") || !/^\d{1,3}(?:\.\d+)?%$/.test(remaining ?? "")) continue;
    const left = Number(remaining!.slice(0, -1));
    if (left > 100) continue;
    const span = period === "Weekly Limit Remaining" ? "Weekly" : "5-hour";
    const key = group.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!key) continue;
    const id = `agy-${key}-${span.toLowerCase()}`;
    const resets = Date.parse(reset ?? "");
    windows.set(id, { id, label: `${span} · ${group}`, usedPercent: 100 - left, resetsAt: Number.isFinite(resets) ? new Date(resets).toISOString() : null });
  }
  return [...windows.values()];
}

/** Paseo's Antigravity provider wraps the native conversation ID in its persistence token. */
export function antigravityConversationId(sessionId: string): string | null {
  if (!sessionId.startsWith("plugin:")) return sessionId;
  try {
    const value = JSON.parse(sessionId.slice("plugin:".length)) as { version?: number; data?: { conversationId?: unknown; sessionId?: unknown } } | null;
    const id = value?.data?.conversationId ?? value?.data?.sessionId;
    return value?.version === 1 && typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** Snapshot a single conversation without sharing either login's profile. */
export async function copyAntigravityConversation(id: string, from: string | null, to: string | null): Promise<boolean> {
  if (process.platform !== "linux" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return false;
  if ((from ?? homedir()) === (to ?? homedir())) return false;
  const directory = join(to ?? homedir(), ".gemini", "antigravity-cli", "conversations");
  const src = join(from ?? homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`);
  const dest = join(directory, `${id}.db`);
  const source = await conversationFile(src);
  if (!source?.isFile()) return false;
  const existing = await conversationFile(dest);
  const wal = await conversationFile(src + "-wal");
  const freshness = Math.max(source.mtimeMs, wal?.mtimeMs ?? 0);
  if (existing && (!existing.isFile() || existing.mtimeMs > freshness)) return false;
  if (await conversationInUse(dest)) return false;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, ".zerosub-"));
  try {
    const backup = join(temporary, "conversation.db");
    const result = await run("sqlite3", ["-readonly", "-cmd", ".timeout 5000", src, `VACUUM INTO '${backup.replaceAll("'", "''")}'`], { timeoutMs: 8_000 });
    if (result.code !== 0) return false;
    await chmod(backup, 0o600);
    await utimes(backup, source.atime, new Date(Math.floor(freshness)));
    if (await conversationInUse(dest)) return false;
    if (existing) {
      const latest = await lstat(dest);
      if (latest.ino !== existing.ino || latest.mtimeMs !== existing.mtimeMs) return false;
      await rename(backup, dest);
    } else {
      await link(backup, dest);
    }
    return true;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function conversationFile(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function conversationInUse(path: string): Promise<boolean> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (await conversationFile(path + suffix)) return true;
  }
  return false;
}

export class AntigravityAdapter implements FamilyAdapter {
  readonly family = "antigravity" as const;
  readonly portable = false;
  readonly usageSpacingMs = 5 * 60_000;

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return {};
    if (process.platform !== "linux") throw new Error(unsupported);
    // Linux agy uses an account-specific token file in SSH mode instead of the shared desktop keyring.
    return { HOME: home, SSH_CONNECTION: "paseo", ...Object.fromEntries(ANTIGRAVITY_AUTH_ENV.map((key) => [key, ""])) };
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (process.platform !== "linux") return { ok: false, detail: unsupported };
    const { command } = await providerCommand(this.family);
    const result = await run(command, ["acp", "--help"], { timeoutMs: 10_000 }).catch(() => null);
    const ok = result?.code === 0 && /--login\b/.test(`${result.stdout}\n${result.stderr}`);
    return { ok, detail: ok ? null : "Install an agy version with ACP terminal sign-in (1.5 or later)." };
  }

  async prepareHome(home: string): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    await mkdir(home, { recursive: true, mode: 0o700 });
  }

  async identity(home: string | null): Promise<Identity> {
    const { command } = await providerCommand(this.family);
    const env = spawnEnv(await this.env(home), this.family);
    const result = await run(command, ["models"], { env, timeoutMs: 20_000 });
    if (result.code !== 0 && !signedOut.test(`${result.stdout}\n${result.stderr}`)) throw new Error("Antigravity could not check the sign-in.");
    const email = result.code === 0 ? await signedInEmail(env).catch(() => null) : null;
    return { signedIn: result.code === 0, email, plan: null, organization: null, identity: email && `antigravity|${email}` };
  }

  async usage(home: string | null): Promise<UsageRead> {
    const { command } = await providerCommand(this.family);
    const result = await run(command, ["-p", "/usage", "--output-format", "json"], {
      env: spawnEnv(await this.env(home), this.family), timeoutMs: 20_000,
    });
    const windows = result.code === 0 ? parseAntigravityUsage(result.stdout) : [];
    return {
      fetchedAt: new Date().toISOString(), windows, cached: false, resets: null,
      error: windows.length ? null : "Antigravity did not report usage. Check /usage inside agy.",
    };
  }

  async login(home: string | null): Promise<LoginHandle> {
    const { command } = await providerCommand(this.family);
    return new AntigravityLogin(command, spawnEnv(await this.env(home), this.family));
  }

  // Removing a managed home deletes its file-backed login with it.
  async logout(): Promise<void> {}

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Antigravity has no banked resets in ZeroSub.", left: null };
  }

  detectLimit(event: TurnEvent) { return detectAntigravityLimit(event); }
  detectSignOut(): null { return null; }
}

export class AntigravityLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private ended = false;
  private submitted = false;

  constructor(command: string, env: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(command, ["acp", "--login", "--disable-telemetry"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const read = (chunk: string) => {
      output = (output + chunk).slice(-8192);
      const codeUrl = firstUrl(stripAnsi(output), /^https:\/\/accounts\.google\.com\//);
      if (codeUrl && codeUrl !== this.progress.codeUrl) this.update({ step: "waiting", codeUrl });
    };
    this.child.stdout.setEncoding("utf8").on("data", read);
    this.child.stderr.setEncoding("utf8").on("data", read);
    this.child.stdin.on("error", () => undefined);
    this.finished = new Promise((resolve) => {
      this.child.once("error", () => resolve({ ok: false, message: "Could not start Antigravity sign-in." }));
      this.child.once("close", (code) => {
        this.ended = true;
        resolve({ ok: code === 0, message: code === 0 ? null : "Antigravity sign-in did not finish. Start again for a fresh link." });
      });
    });
  }

  async submitCode(code: string): Promise<void> {
    if (this.ended || this.submitted || !this.progress.codeUrl) throw new Error("Start Antigravity sign-in again for a fresh link.");
    if (!code.trim() || /[\r\n]/.test(code)) throw new Error("Paste a single authorization code or redirect URL.");
    this.submitted = true;
    this.child.stdin.end(`${code.trim()}\n`);
  }

  cancel(): void {
    if (this.ended) return;
    this.child.kill("SIGTERM");
    setTimeout(() => {
      if (!this.ended) this.child.kill("SIGKILL");
    }, 3_000).unref();
  }
}
