import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Dirent } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink, utimes } from "node:fs/promises";
import { isIPv4, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { ApiSummary, UsageWindow } from "../shared/model";
import { ProgressEmitter, spawnEnv, type EnvPatch, type FamilyAdapter, type Identity, type LoginHandle, type ProxyState, type TurnEvent, type RedeemReply, type UsageRead } from "./adapter";
import { antigravityBinary } from "./binaries";
import { FIVE_HOUR_MINUTES, WEEK_MINUTES } from "./codex";
import { ANTIGRAVITY_AUTH_ENV } from "./families";
import { normalizeBaseUrl, stillWanted, withHome, type ApiConfig } from "./homes";
import { detectAntigravityLimit } from "./limits";
import { readJson, renameAtomic, writeJsonAtomic } from "./json-file";
import { firstUrl, run, stripAnsi } from "./process";
import { bypassesProxy, noProxyFromEnv, NO_PROXY_KEYS, openTunnel, PROXY_KEYS, proxyFromEnv, withRequiredNoProxy, withoutDomains } from "./proxy";

const unsupported = "Isolated Antigravity accounts are supported on Linux and Windows.";
const signInPrompt = /please sign in|authentication required|not signed in/i;
const invalidGrant = /oauth2:\s*["']invalid_grant["']/i;
/** Where agy renews a sign-in. */
const tokenHost = "oauth2.googleapis.com";

function supportedPlatform(): boolean {
  return process.platform === "linux" || process.platform === "win32";
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
}

function forcesTokenFile(env: NodeJS.ProcessEnv): boolean {
  const flag = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

/** agy uses its file when told to, and on Linux in SSH sessions or without a D-Bus session bus. */
function usesTokenFile(env: NodeJS.ProcessEnv): boolean {
  if (process.platform === "win32") return forcesTokenFile(env);
  return forcesTokenFile(env) || Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) || !env.DBUS_SESSION_BUS_ADDRESS;
}

function tokenFiles(env: NodeJS.ProcessEnv): string[] {
  const configDir = join(homeDir(env), ".gemini", "antigravity-cli");
  return [join(configDir, "antigravity-oauth-token-unified"), join(configDir, "antigravity-oauth-token")];
}

/** A failed lookup leaves the presence of a sign-in unknown. */
async function signInStoreIsEmpty(env: NodeJS.ProcessEnv, isolated: boolean): Promise<boolean> {
  for (const file of tokenFiles(env)) {
    try {
      await lstat(file);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  if (isolated || usesTokenFile(env)) return true;
  if (process.platform === "win32") {
    // cmdkey /list reports stored credential targets without reading secrets.
    const result = await run("cmdkey", ["/list"], { env, timeoutMs: 3_000 });
    return result.code === 0 && !result.timedOut && !/(?:^|[=\s])gemini:antigravity(?:-unified)?(?![\w-])/i.test(result.stdout);
  }
  // The CLI login can fall back between the file and desktop keyring.
  // SearchItems reports locked entries as well, without unlocking the keyring or reading secrets.
  for (const username of ["antigravity-unified", "antigravity"]) {
    const result = await run("gdbus", [
      "call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets",
      "--method", "org.freedesktop.Secret.Service.SearchItems", `{'service': 'gemini', 'username': '${username}'}`,
    ], { env: { ...env, LC_ALL: "C" }, timeoutMs: 3_000 });
    // Without a session bus, or a keyring on it, agy in this environment can't keep a sign-in there either.
    // LC_ALL=C keeps gdbus's own messages untranslated.
    if (!result.timedOut && /org\.freedesktop\.DBus\.Error\.ServiceUnknown|^Error connecting:/m.test(result.stderr)) return true;
    if (result.code !== 0 || result.timedOut || result.stdout.trim() !== "(@ao [], @ao [])") return false;
  }
  return true;
}

/**
 * Whether Google's token service completes a TLS handshake, through the proxy agy would use: then a
 * sign-in agy couldn't renew was refused, not cut off. Nothing is sent past the handshake.
 */
async function tokenServiceAnswers(env: NodeJS.ProcessEnv): Promise<boolean> {
  const signal = AbortSignal.timeout(5_000);
  const proxy = bypassesProxy(noProxyFromEnv(env), `https://${tokenHost}`) ? null : proxyFromEnv(env);
  let tunnel: Socket | undefined;
  let socket: TLSSocket | undefined;
  try {
    if (proxy) tunnel = await openTunnel(proxy, tokenHost, 443, signal);
    socket = tlsConnect({ host: tokenHost, port: 443, servername: tokenHost, socket: tunnel });
    socket.on("error", () => undefined);
    await once(socket, "secureConnect", { signal });
    return true;
  } catch {
    return false;
  } finally {
    socket?.destroy();
    tunnel?.destroy();
  }
}

interface GatewayAccount {
  key?: string;
  baseUrl?: string;
  proxy?: string;
}

const gatewayPath = (home: string) => join(home, "zerosub-gateway.json");

async function readGateway(home: string): Promise<GatewayAccount | undefined> {
  return await readJson(gatewayPath(home)) as GatewayAccount | undefined;
}

export function normalizeAntigravityGatewayUrl(input: string | null): string {
  if (!input) throw new Error("Enter the Gemini-compatible gateway's base URL.");
  const value = normalizeBaseUrl(input);
  const { protocol, hostname } = new URL(value);
  const loopback = hostname === "localhost" || hostname === "[::1]" || (isIPv4(hostname) && hostname.startsWith("127."));
  if (protocol === "http:" && !loopback) {
    throw new Error("Use https:// for a gateway outside this machine.");
  }
  return value.replace(/\/v1beta$/, "");
}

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

export async function signedInAntigravityEmail(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (ANTIGRAVITY_AUTH_ENV.some((key) => env[key])) return null;
  const configDir = join(homeDir(env), ".gemini", "antigravity-cli");
  const settings = await readJson(join(configDir, "settings.json")) as { auth?: { type?: unknown }; modelProvider?: unknown } | null | undefined;
  if (settings?.modelProvider || (settings?.auth?.type && settings.auth.type !== "oauth-personal")) return null;
  // With a desktop keyring, a token file may belong to a different Google account.
  if (usesTokenFile(env)) {
    for (const file of tokenFiles(env)) {
      const token = await readFile(file, "utf8").catch(() => null);
      if (token !== null && token.trim() !== "") return antigravityEmail(token);
    }
    return null;
  }
  // On Windows without forced file storage, agy stores its CLI login in Windows Credential Manager,
  // whose secret payload ZeroSub does not read (so duplicate-account pausing applies only to file-backed tokens).
  if (process.platform === "win32") return null;
  for (const username of ["antigravity-unified", "antigravity"]) {
    const secret = await run("secret-tool", ["lookup", "service", "gemini", "username", username], { env, timeoutMs: 3_000 });
    if (secret.code === null || secret.timedOut) return null;
    if (secret.code === 0 && secret.stdout.trim() !== "") return antigravityEmail(secret.stdout);
  }
  return null;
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
    const minutes = period === "Weekly Limit Remaining" ? WEEK_MINUTES : FIVE_HOUR_MINUTES;
    const key = group.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!key) continue;
    const id = `agy-${key}-${span.toLowerCase()}`;
    const resets = Date.parse(reset ?? "");
    windows.set(id, { id, label: `${span} · ${group}`, usedPercent: 100 - left, resetsAt: Number.isFinite(resets) ? new Date(resets).toISOString() : null, minutes });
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

async function loadNodeSqlite(): Promise<typeof import("node:sqlite") | null> {
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  }
}

async function snapshotSqlite(src: string, backup: string): Promise<boolean> {
  // Prefer Node's built-in node:sqlite (unflagged since Node 22.13 / 24) so in-place switching does
  // not require an external `sqlite3` CLI, falling back to the CLI when unavailable or busy.
  const sqlite = await loadNodeSqlite();
  if (sqlite) {
    try {
      const db = new sqlite.DatabaseSync(src, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 1000;");
        db.prepare("VACUUM INTO ?").run(backup);
        return true;
      } finally {
        db.close();
      }
    } catch {
      await rm(backup, { force: true }).catch(() => undefined);
    }
  }
  const result = await run("sqlite3", ["-readonly", "-cmd", ".timeout 5000", src, `VACUUM INTO '${backup.replaceAll("'", "''")}'`], { timeoutMs: 8_000 });
  return result.code === 0;
}

/**
 * Releases orphaned WAL/SHM sidecars left behind when a previous agy session exited abruptly.
 * Returns false if any reader, writer, or idle WAL connection currently holds the database open.
 */
async function releaseOrphanedWal(dest: string): Promise<boolean> {
  const sqlite = await loadNodeSqlite();
  if (sqlite) {
    try {
      const db = new sqlite.DatabaseSync(dest);
      try {
        db.exec("PRAGMA busy_timeout = 0;");
        const row = db.prepare("PRAGMA journal_mode = DELETE").get() as { journal_mode?: string } | undefined;
        return row?.journal_mode?.toLowerCase() === "delete";
      } finally {
        db.close();
      }
    } catch {
      return false;
    }
  }
  const result = await run("sqlite3", ["-cmd", ".timeout 0", dest, "PRAGMA journal_mode = DELETE;"], { timeoutMs: 5_000 });
  return result.code === 0 && !result.timedOut && result.stdout.trim().toLowerCase() === "delete";
}

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** True when two Antigravity home paths refer to the same directory (resolving `null` to `homedir()`). */
export async function sameAntigravityHome(a: string | null, b: string | null): Promise<boolean> {
  return (await canonicalPath(a ?? homedir())) === (await canonicalPath(b ?? homedir()));
}

/**
 * Best-effort incremental copy of `~/.gemini/antigravity-cli/brain/<id>/` (artifacts, uploaded
 * media, scratch files) between two Antigravity homes. Never follows symlinks, never overwrites
 * a destination file with a strictly newer mtime, and skips unchanged files. Resolves false when a
 * file it should copy couldn't be (locked, unreadable, or something else in its place), so a home
 * about to be deleted is kept for it.
 */
export async function copyAntigravityBrain(id: string, from: string | null, to: string | null): Promise<boolean> {
  if (!supportedPlatform() || !UUID_PATTERN.test(id)) return true;
  const srcHome = from ?? homedir();
  const dstHome = to ?? homedir();
  if (await sameAntigravityHome(srcHome, dstHome)) return true;
  const srcRoot = join(srcHome, ".gemini", "antigravity-cli", "brain", id);
  const dstBrain = join(dstHome, ".gemini", "antigravity-cli", "brain");
  const dstRoot = join(dstBrain, id);
  const rootInfo = await lstat(srcRoot).catch(() => null);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return true;
  const brainInfo = await lstat(dstBrain).catch(() => null);
  if (brainInfo && (brainInfo.isSymbolicLink() || !brainInfo.isDirectory())) return false;
  // What left the source meanwhile has nothing left to copy.
  const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

  const copyTree = async (srcDir: string, dstDir: string): Promise<boolean> => {
    let entries: Dirent[];
    try {
      entries = await readdir(srcDir, { withFileTypes: true });
    } catch (error) {
      return gone(error);
    }
    const dstDirInfo = await lstat(dstDir).catch(() => null);
    if (dstDirInfo && (dstDirInfo.isSymbolicLink() || !dstDirInfo.isDirectory())) return false;
    try {
      await mkdir(dstDir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    let complete = true;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || /^\.zerosub-.*\.tmp$/.test(entry.name)) continue;
      // `.system_generated/` holds thousands of ephemeral step outputs and logs (50+ MB on long chats)
      // that Antigravity does not need to resume from `<id>.db` and that would blow hook timeouts.
      if (srcDir === srcRoot && entry.name === ".system_generated") continue;
      const srcPath = join(srcDir, entry.name);
      const dstPath = join(dstDir, entry.name);
      if (entry.isDirectory()) {
        if (!(await copyTree(srcPath, dstPath))) complete = false;
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const srcStat = await lstat(srcPath);
        if (!srcStat.isFile() || srcStat.isSymbolicLink()) continue;
        const dstStat = await lstat(dstPath).catch(() => null);
        if (dstStat) {
          if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
            complete = false;
            continue;
          }
          const srcMs = Math.round(srcStat.mtimeMs);
          const dstMs = Math.round(dstStat.mtimeMs);
          if (dstMs > srcMs || (dstMs === srcMs && dstStat.size === srcStat.size)) continue;
        }
        const tmp = join(dstDir, `.zerosub-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
        try {
          await copyFile(srcPath, tmp);
          await chmod(tmp, 0o600).catch(() => undefined);
          await utimes(tmp, srcStat.atime, new Date(Math.round(srcStat.mtimeMs))).catch(() => undefined);
          await renameAtomic(tmp, dstPath);
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        // Best-effort: skip locked or transient files (e.g. open log handles on Windows).
        if (!gone(error)) complete = false;
      }
    }
    return complete;
  };
  return copyTree(srcRoot, dstRoot).catch(() => false);
}

async function conversationFreshness(home: string | null, id: string): Promise<number | null> {
  const src = join(home ?? homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`);
  const info = await conversationFile(src);
  if (!info?.isFile()) return null;
  const wal = await conversationFile(src + "-wal");
  return Math.max(info.mtimeMs, wal && wal.size > 0 ? wal.mtimeMs : 0);
}

/** Returns the home holding the freshest `<id>.db` across `candidateHomes`, or `undefined` if none exists. */
export async function freshestAntigravityHome(
  id: string,
  candidateHomes: readonly (string | null)[],
): Promise<string | null | undefined> {
  if (!supportedPlatform() || !UUID_PATTERN.test(id)) return undefined;
  const seen = new Set<string>();
  let bestHome: string | null | undefined;
  let bestFresh = -1;
  for (const home of candidateHomes) {
    const canon = await canonicalPath(home ?? homedir());
    if (seen.has(canon)) continue;
    seen.add(canon);
    const fresh = await conversationFreshness(home, id);
    if (fresh !== null && Math.round(fresh) > Math.round(bestFresh)) {
      bestHome = home;
      bestFresh = fresh;
    }
  }
  return bestFresh >= 0 ? bestHome : undefined;
}

/**
 * Ensures `to` holds the freshest copy of Antigravity conversation `id` (and its `brain/<id>/`)
 * across `candidateHomes`. Returns `{ ok: true, copied }` when `to` is ready (including when no
 * conversation file exists yet), or `{ ok: false, freshestHome }` if a newer DB on another home
 * could not be snapshotted (or if `id` is not a valid UUID / platform is unsupported).
 */
export async function ensureAntigravityConversation(
  id: string,
  to: string | null,
  candidateHomes: readonly (string | null)[],
  options: { syncBrainWhenCurrent?: boolean; awaitBrain?: boolean } = {},
): Promise<{ ok: true; copied: boolean } | { ok: false; freshestHome: string | null | undefined }> {
  if (!supportedPlatform() || !UUID_PATTERN.test(id)) return { ok: false, freshestHome: undefined };
  const targetCanon = await canonicalPath(to ?? homedir());
  const seen = new Set<string>([targetCanon]);
  const others: (string | null)[] = [];
  const targetFresh = await conversationFreshness(to, id);
  let bestHome: string | null = targetFresh !== null ? to : null;
  let bestFresh = targetFresh ?? -1;
  let bestCanon = targetFresh !== null ? targetCanon : "";

  for (const home of candidateHomes) {
    const canon = await canonicalPath(home ?? homedir());
    if (seen.has(canon)) continue;
    seen.add(canon);
    others.push(home);
    const fresh = await conversationFreshness(home, id);
    if (fresh !== null && Math.round(fresh) > Math.round(bestFresh)) {
      bestHome = home;
      bestFresh = fresh;
      bestCanon = canon;
    }
  }
  if (bestFresh < 0) return { ok: true, copied: false };
  if (bestCanon === targetCanon) {
    if (options.syncBrainWhenCurrent) {
      for (const home of others) await copyAntigravityBrain(id, home, to);
    }
    return { ok: true, copied: false };
  }
  const copied = options.awaitBrain
    ? await copyAntigravityConversation(id, bestHome, to, { awaitBrain: true })
    : await copyAntigravityConversation(id, bestHome, to);
  return copied ? { ok: true, copied: true } : { ok: false, freshestHome: bestHome };
}

/**
 * Copies every Antigravity conversation DB (and its `brain/<id>/`) from `from` into `to` before
 * removing `from`'s account home. Returns the IDs whose DB could not be copied (`failed`) and those
 * whose brain files could not all be (`incomplete`): either keeps `from` from being deleted.
 */
export async function migrateAllAntigravityConversations(from: string | null, to: string | null): Promise<{ migrated: number; failed: string[]; incomplete: string[] }> {
  if (!supportedPlatform()) return { migrated: 0, failed: [], incomplete: [] };
  if (await sameAntigravityHome(from, to)) return { migrated: 0, failed: [], incomplete: [] };
  const convDir = join(from ?? homedir(), ".gemini", "antigravity-cli", "conversations");
  // Only a missing folder holds nothing to move: one that can't be read may still hold conversations.
  const entries = await readdir(convDir).catch((error: unknown) => ((error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null));
  if (!entries) return { migrated: 0, failed: ["*"], incomplete: [] };
  let migrated = 0;
  const failed: string[] = [];
  const incomplete: string[] = [];
  for (const name of entries) {
    if (!name.endsWith(".db")) continue;
    const id = name.slice(0, -3);
    if (!UUID_PATTERN.test(id)) continue;
    try {
      const res = await ensureAntigravityConversation(id, to, [from], { syncBrainWhenCurrent: true, awaitBrain: true });
      if (res.ok) {
        if (res.copied) migrated += 1;
        // Looked at once more, whichever home held the newer DB: a file still missing there keeps `from`.
        if (!(await copyAntigravityBrain(id, from, to))) incomplete.push(id);
      } else {
        failed.push(id);
      }
    } catch {
      failed.push(id);
    }
  }
  return { migrated, failed, incomplete };
}

/**
 * Deletes a home's saved Antigravity sign-in (agy's token files, and a gateway's key), leaving its
 * conversations. Never through a link: a folder linked in from elsewhere (the CLI's own, say) isn't
 * this home's to sign out.
 */
export async function forgetAntigravitySignIn(home: string): Promise<void> {
  if (!(await lstat(home).catch(() => null))?.isDirectory()) return;
  const root = await canonicalPath(home);
  for (const file of [...tokenFiles({ HOME: home, USERPROFILE: home }), gatewayPath(home)]) {
    const folder = await canonicalPath(dirname(file));
    if (folder === root || folder.startsWith(root.endsWith(sep) ? root : root + sep)) await rm(file, { force: true });
  }
}

const BRAIN_COPY_BUDGET_MS = 2_000;

/** Snapshot a single conversation (and its user brain artifacts) without sharing either login's profile. */
export async function copyAntigravityConversation(
  id: string,
  from: string | null,
  to: string | null,
  options?: { awaitBrain?: boolean },
): Promise<boolean> {
  if (!supportedPlatform() || !UUID_PATTERN.test(id)) return false;
  if (await sameAntigravityHome(from, to)) return false;
  const directory = join(to ?? homedir(), ".gemini", "antigravity-cli", "conversations");
  const src = join(from ?? homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`);
  const dest = join(directory, `${id}.db`);
  const source = await conversationFile(src);
  if (!source?.isFile()) return false;
  const existing = await conversationFile(dest);
  const wal = await conversationFile(src + "-wal");
  const freshness = Math.max(source.mtimeMs, wal && wal.size > 0 ? wal.mtimeMs : 0);
  if (await conversationFile(dest + "-journal")) return false;
  let destFreshness = 0;
  if (existing) {
    const existingWal = await conversationFile(dest + "-wal");
    destFreshness = Math.max(existing.mtimeMs, existingWal && existingWal.size > 0 ? existingWal.mtimeMs : 0);
    // utimes() writes millisecond precision with float64-seconds rounding (~0.0002ms drift in libuv),
    // so write and compare Math.round(ms) to ensure an immediate reverse switch (A -> B -> A) is never
    // rejected due to sub-ms truncation or rounding down by 1ms.
    if (!existing.isFile() || Math.round(destFreshness) > Math.round(freshness)) return false;
  } else if (await conversationInUse(dest)) {
    return false;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, ".zerosub-"));
  try {
    const backup = join(temporary, "conversation.db");
    if (!(await snapshotSqlite(src, backup))) return false;
    await chmod(backup, 0o600);
    await utimes(backup, source.atime, new Date(Math.round(freshness)));
    if (await conversationFile(dest + "-journal")) return false;
    if (existing) {
      const latest = await conversationFile(dest);
      if (!latest?.isFile() || latest.ino !== existing.ino || latest.mtimeMs !== existing.mtimeMs) return false;
      let releasedWal = false;
      if (await conversationInUse(dest)) {
        if (!(await releaseOrphanedWal(dest))) return false;
        releasedWal = true;
        if (await conversationInUse(dest)) {
          await utimes(dest, existing.atime, new Date(Math.round(destFreshness))).catch(() => undefined);
          return false;
        }
      }
      try {
        await renameAtomic(backup, dest);
      } catch (error) {
        if (releasedWal) await utimes(dest, existing.atime, new Date(Math.round(destFreshness))).catch(() => undefined);
        throw error;
      }
    } else {
      if (await conversationInUse(dest)) return false;
      await link(backup, dest);
    }
    const brainSync = copyAntigravityBrain(id, from, to).catch(() => undefined);
    if (options?.awaitBrain) {
      await brainSync;
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        brainSync,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, BRAIN_COPY_BUDGET_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    return true;
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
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

const MAX_DEFAULT_CONFIG_BYTES = 4096;

function normalizePathForCompare(path: string): string {
  let normalized = path;
  if (process.platform === "win32") {
    if (normalized.startsWith("\\\\?\\UNC\\")) normalized = `\\\\${normalized.slice("\\\\?\\UNC\\".length)}`;
    else if (normalized.startsWith("\\\\?\\")) normalized = normalized.slice("\\\\?\\".length);
  }
  const resolved = resolve(normalized);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function canonicalPath(path: string): Promise<string> {
  return normalizePathForCompare(await realpath(path).catch(() => resolve(path)));
}

async function isUntouchedDefaultAgyConfig(dir: string): Promise<boolean> {
  const entries = await readdir(dir).catch(() => null);
  if (!entries) return false;
  for (const name of entries) {
    const entryPath = join(dir, name);
    const info = await lstat(entryPath).catch(() => null);
    if (!info || info.isSymbolicLink()) return false;
    if (name === ".migrated") {
      if (!info.isFile() || info.size !== 0) return false;
    } else if (name === "mcp_config.json") {
      if (!info.isFile() || info.size > MAX_DEFAULT_CONFIG_BYTES) return false;
      const raw = (await readFile(entryPath, "utf8").catch(() => null))?.trim();
      if (raw === undefined) return false;
      if (raw !== "") {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
          const keys = Object.keys(parsed as Record<string, unknown>);
          if (keys.length === 0) continue;
          const servers = (parsed as Record<string, unknown>).mcpServers;
          if (keys.length !== 1 || keys[0] !== "mcpServers" || !servers || typeof servers !== "object" || Array.isArray(servers) || Object.keys(servers as Record<string, unknown>).length !== 0) {
            return false;
          }
        } catch {
          return false;
        }
      }
    } else if (name === "config.json") {
      if (!info.isFile() || info.size > MAX_DEFAULT_CONFIG_BYTES) return false;
      const raw = (await readFile(entryPath, "utf8").catch(() => null))?.trim();
      if (raw === undefined) return false;
      if (raw !== "") {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
          const obj = parsed as Record<string, unknown>;
          const keys = Object.keys(obj);
          if (keys.length === 0) continue;
          if (keys.length !== 1 || keys[0] !== "plugins") return false;
          const plugins = obj.plugins;
          if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return false;
          const pluginKeys = Object.keys(plugins as Record<string, unknown>);
          if (pluginKeys.length === 0) continue;
          const swarm = (plugins as Record<string, unknown>).swarm;
          if (pluginKeys.length !== 1 || pluginKeys[0] !== "swarm" || !swarm || typeof swarm !== "object" || Array.isArray(swarm)) return false;
          const swarmObj = swarm as Record<string, unknown>;
          const swarmKeys = Object.keys(swarmObj);
          // agy seeds `{"plugins":{"swarm":{"enabled":true}}}` by default; explicit `false` is a user edit.
          if (swarmKeys.length !== 1 || swarmKeys[0] !== "enabled" || swarmObj.enabled !== true) return false;
        } catch {
          return false;
        }
      }
    } else if (name === "plugins" || name === "sidecars" || name === "skills") {
      if (!info.isDirectory()) return false;
      const children = await readdir(entryPath).catch(() => null);
      if (!children || children.length !== 0) return false;
    } else if (name === "projects") {
      if (!info.isDirectory()) return false;
      const children = await readdir(entryPath).catch(() => null);
      if (!children) return false;
      for (const child of children) {
        if (child !== "default-cli-project.json") return false;
        const projectPath = join(entryPath, child);
        const projectStat = await lstat(projectPath).catch(() => null);
        if (!projectStat || projectStat.isSymbolicLink() || !projectStat.isFile() || projectStat.size > MAX_DEFAULT_CONFIG_BYTES) return false;
        try {
          const parsed = JSON.parse(await readFile(projectPath, "utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
          const obj = parsed as Record<string, unknown>;
          const keys = Object.keys(obj).sort();
          if (keys.join(",") !== "id,name,projectResources") return false;
          if (obj.id !== "default-cli-project" || obj.name !== "CLI Project") return false;
          const resources = obj.projectResources;
          if (!resources || typeof resources !== "object" || Array.isArray(resources) || Object.keys(resources as Record<string, unknown>).length !== 0) {
            return false;
          }
        } catch {
          return false;
        }
      }
    } else {
      return false;
    }
  }
  return true;
}

async function linkSharedDirectory(targetDir: string, linkPath: string, replaceIfDefault?: (dir: string) => Promise<boolean>): Promise<void> {
  const target = await realpath(targetDir).catch(() => resolve(targetDir));
  const targetNorm = normalizePathForCompare(target);
  const current = await lstat(linkPath).catch(() => null);
  try {
    if (current) {
      if (current.isSymbolicLink()) {
        const raw = await readlink(linkPath).catch(() => null);
        const resolvedLink = await realpath(linkPath).catch(() => null);
        if (
          (raw !== null && normalizePathForCompare(resolve(dirname(linkPath), raw)) === targetNorm) ||
          (resolvedLink !== null && normalizePathForCompare(resolvedLink) === targetNorm)
        ) {
          return;
        }
        await unlink(linkPath);
      } else if (current.isDirectory()) {
        const currentReal = await realpath(linkPath).catch(() => null);
        if (currentReal && normalizePathForCompare(currentReal) === targetNorm) return;
        if (!replaceIfDefault || !(await replaceIfDefault(linkPath))) return;
        await rm(linkPath, { recursive: true, force: true });
      } else {
        return;
      }
    }
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : undefined);
  } catch (error) {
    console.warn(`[ZeroSub] could not share ${targetDir} with ${linkPath}`, error instanceof Error ? error.message : error);
  }
}

/**
 * Shares user-level Antigravity customizations (`~/.gemini/config`, holding `mcp_config.json`,
 * `config.json`, `skills/`, `plugins/`, `hooks.json`, and `projects/`, plus `~/.agents` if present)
 * into a managed account home while keeping per-account auth and state under `~/.gemini/antigravity-cli`
 * isolated. On Windows, directory junctions work without Administrator or Developer Mode privileges.
 */
export async function syncAntigravitySharedConfig(home: string, mainHome: string = homedir()): Promise<void> {
  if ((await canonicalPath(home)) === (await canonicalPath(mainHome))) return;

  const mainGemini = join(mainHome, ".gemini");
  const mainConfig = join(mainGemini, "config");
  const mainConfigEntry = await lstat(mainConfig).catch(() => null);
  let mainConfigReady = false;
  if (mainConfigEntry) {
    if ((await stat(mainConfig).catch(() => null))?.isDirectory()) {
      mainConfigReady = true;
    } else {
      console.warn(`[ZeroSub] skipping Antigravity config share: ${mainConfig} is not an accessible directory`);
    }
  } else {
    try {
      await mkdir(mainConfig, { recursive: true, mode: 0o700 });
      mainConfigReady = true;
    } catch (error) {
      console.warn(`[ZeroSub] skipping Antigravity config share: could not create ${mainConfig}`, error instanceof Error ? error.message : error);
    }
  }

  if (mainConfigReady) {
    const homeGemini = join(home, ".gemini");
    const homeGeminiEntry = await lstat(homeGemini).catch(() => null);
    if (!homeGeminiEntry) {
      await mkdir(homeGemini, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
        console.warn(`[ZeroSub] could not create ${homeGemini}`, error instanceof Error ? error.message : error);
      });
    }
    const homeGeminiAfter = await lstat(homeGemini).catch(() => null);
    if (homeGeminiAfter && !homeGeminiAfter.isSymbolicLink() && homeGeminiAfter.isDirectory()) {
      await linkSharedDirectory(mainConfig, join(homeGemini, "config"), isUntouchedDefaultAgyConfig);
    }
  }

  const mainAgents = join(mainHome, ".agents");
  const agentsLink = join(home, ".agents");
  if ((await stat(mainAgents).catch(() => null))?.isDirectory()) {
    await linkSharedDirectory(mainAgents, agentsLink);
  } else {
    const currentAgents = await lstat(agentsLink).catch(() => null);
    if (currentAgents?.isSymbolicLink() && !(await stat(agentsLink).catch(() => null))) {
      await unlink(agentsLink).catch(() => undefined);
    }
  }
}

export class AntigravityAdapter implements FamilyAdapter {
  readonly family = "antigravity" as const;
  readonly portable = false;
  readonly usageSpacingMs = 5 * 60_000;

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return {};
    if (!supportedPlatform()) throw new Error(unsupported);
    // Linux agy uses an account-specific token file in SSH mode; Windows agy uses file storage when
    // AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 is set and resolves its home directory from USERPROFILE.
    const env: Record<string, string> = process.platform === "win32"
      ? { USERPROFILE: home, HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", ...Object.fromEntries(ANTIGRAVITY_AUTH_ENV.map((key) => [key, ""])) }
      : { HOME: home, SSH_CONNECTION: "paseo", ...Object.fromEntries(ANTIGRAVITY_AUTH_ENV.map((key) => [key, ""])) };
    const gateway = await readGateway(home);
    if (!gateway?.key || !gateway.baseUrl) return env;
    env.AGY_LLM_GATEWAY_URL = gateway.baseUrl;
    env.AGY_LLM_GATEWAY_API_KEY = gateway.key;
    env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = "genai";
    const { hostname, protocol } = new URL(gateway.baseUrl);
    if (gateway.proxy || protocol === "http:") {
      const inherited = noProxyFromEnv(spawnEnv({}, this.family));
      const noProxy = protocol === "http:"
        ? withRequiredNoProxy(inherited, [hostname.replace(/^\[|\]$/g, "")])
        : withRequiredNoProxy(withoutDomains(inherited, [hostname]));
      if (gateway.proxy) for (const key of PROXY_KEYS) env[key] = gateway.proxy;
      for (const key of NO_PROXY_KEYS) env[key] = noProxy;
    }
    return env;
  }

  async api(home: string | null): Promise<ApiSummary | null> {
    const gateway = home ? await readGateway(home) : undefined;
    if (!gateway?.key || !gateway.baseUrl) return null;
    return { baseUrl: gateway.baseUrl, keyHint: gateway.key.length >= 12 ? gateway.key.slice(-4) : "" };
  }

  async setApi(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
    if (!supportedPlatform()) throw new Error(unsupported);
    if (!home) throw new Error("Add a separate Antigravity account to use a gateway.");
    if (config.keyKind !== "api_key") throw new Error("Enter a gateway API key.");
    const baseUrl = normalizeAntigravityGatewayUrl(config.baseUrl);
    await withHome(home, async () => {
      await stillWanted(wanted);
      const previous = await readGateway(home);
      const key = config.key ?? previous?.key;
      if (!key) throw new Error("Enter the gateway API key.");
      if (!config.key && previous?.baseUrl !== baseUrl) throw new Error("Enter the key again to use it with a different base URL.");
      await writeJsonAtomic(gatewayPath(home), { ...previous, key, baseUrl });
    });
  }

  async proxyState(home: string | null): Promise<ProxyState> {
    const gateway = home ? await readGateway(home) : undefined;
    return {
      own: gateway?.proxy ?? null, file: null, inherited: null,
      blocked: gateway?.key ? null : "Set a proxy on an Antigravity gateway account.",
    };
  }

  async setProxy(home: string | null, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
    if (!supportedPlatform()) throw new Error(unsupported);
    if (!home) throw new Error("Set a proxy on an Antigravity gateway account.");
    await withHome(home, async () => {
      await stillWanted(wanted);
      const gateway = await readGateway(home);
      if (!gateway?.key) throw new Error("Set a proxy on an Antigravity gateway account.");
      await writeJsonAtomic(gatewayPath(home), { ...gateway, proxy: proxy ?? undefined });
    });
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (!supportedPlatform()) return { ok: false, detail: unsupported };
    const command = await antigravityBinary();
    const result = await run(command, ["acp", "--help"], { timeoutMs: 10_000 }).catch(() => null);
    const ok = result?.code === 0 && /--login\b/.test(`${result.stdout}\n${result.stderr}`);
    return { ok, detail: ok ? null : "Install an agy version with ACP terminal sign-in (1.5 or later)." };
  }

  async prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    if (!supportedPlatform()) throw new Error(unsupported);
    await withHome(home, async () => {
      if (wanted && !(await wanted())) return;
      await mkdir(home, { recursive: true, mode: 0o700 });
      await syncAntigravitySharedConfig(home);
    });
  }

  async identity(home: string | null): Promise<Identity> {
    const command = await antigravityBinary();
    const env = spawnEnv(await this.env(home), this.family);
    const result = await run(command, ["models"], { env, timeoutMs: 20_000 });
    if (result.code !== 0 || result.timedOut) {
      // agy prints the same sign-in prompt when it can't renew a stored token offline as when Google
      // refuses it, so with one stored the prompt counts only while Google's token service answers.
      const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
      if (result.timedOut || result.code === null || (!invalidGrant.test(output) && !(signInPrompt.test(output) &&
          (await signInStoreIsEmpty(env, home !== null) || await tokenServiceAnswers(env))))) {
        throw new Error("Antigravity could not check the sign-in.");
      }
    }
    const email = result.code === 0 ? await signedInAntigravityEmail(env).catch(() => null) : null;
    return { signedIn: result.code === 0, email, plan: null, organization: null, identity: email && `antigravity|${email}` };
  }

  async usage(home: string | null): Promise<UsageRead> {
    if (home && (await readGateway(home))?.key) {
      return { fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: "The Antigravity gateway manages usage." };
    }
    const command = await antigravityBinary();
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
    const command = await antigravityBinary();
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
    this.child = spawn(command, ["acp", "--login", "--disable-telemetry"], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
      this.child.once("error", () => {
        this.ended = true;
        resolve({ ok: false, message: "Could not start Antigravity sign-in." });
      });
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
