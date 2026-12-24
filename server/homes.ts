import { chmod, cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ApiKeyKind, ApiSummary, Family, TrafficSwitches } from "../shared/model";
import { AZURE_FILE, isAzureHome, syncAzureConfig } from "./azure";
import { BEDROCK_FILE, bedrockSettings, isBedrockHome, readBedrockAccount } from "./bedrock";
import { Mutex, readJson } from "./json-file";
import { NO_PROXY_KEYS, PROXY_KEYS, REQUIRED_NO_PROXY, bypassesProxy, maskProxy, noProxyFromEnv, proxyFromEnv, withClaudeNoProxy, withRequiredNoProxy, withoutClaudeDomains, withoutDomains } from "./proxy";
import { providerEnv } from "./provider-env";
import { homesDir, isOwnHome, isOwnMainHome, mainClaudeDir, mainClaudeGlobalConfig, mainClaudeStorageDir, mainCodexHome, mainConfigHome, mainCursorConfigDir, mainGrokHome, mainMuseConfigDir, mainPiDir, mainsDir } from "./paths";

/**
 * A managed account home is a real directory holding that account's own credentials and account
 * caches, with every other entry symlinked to the CLI's main home. Settings, skills, plugins, MCP
 * config and — crucially — conversation history stay shared, so an agent can move between accounts
 * and Paseo still finds its transcript.
 */
interface OverlaySpec {
  main: string;
  /** Directories created in main up front so they are shared rather than created per account. */
  shareDirs: readonly string[];
  isPrivate(name: string): boolean;
}

const SYNC_TTL_MS = 30_000;
const lastSync = new Map<string, number>();

/** Has the next sync of every home run in full: main's files, which theirs are made from, changed. */
export function forgetSyncs(): void {
  lastSync.clear();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** One sync or edit of a home at a time, so a sync never writes back what an edit just replaced, and a move waits for both. */
const homeLocks = new Map<string, Mutex>();

export function withHome<T>(home: string, section: () => Promise<T>): Promise<T> {
  const key = resolve(home);
  let lock = homeLocks.get(key);
  if (!lock) homeLocks.set(key, (lock = new Mutex()));
  return lock.run(section);
}

/**
 * Asked with the home's lock held, before anything is written: an account removed meanwhile gets no
 * home back.
 */
export async function stillWanted(wanted: (() => Promise<boolean>) | undefined): Promise<void> {
  if (wanted && !(await wanted())) throw new Error("That account no longer exists.");
}

async function syncOverlay(home: string, spec: OverlaySpec): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(spec.main, { recursive: true, mode: 0o700 });
  for (const directory of spec.shareDirs) await mkdir(join(spec.main, directory), { recursive: true });
  // A home that isn't ZeroSub's own (see `isOwnHome`, `isOwnMainHome`) is the user's: a link there is
  // only changed or dropped when it points into main, as the ones made here do. One the user made elsewhere stays.
  const own = (await isOwnHome(home)) || (await isOwnMainHome(home));
  const mains = [resolve(spec.main), await realpath(spec.main).catch(() => resolve(spec.main))];
  const ours = async (link: string) => {
    if (own) return true;
    const raw = await readlink(link).catch(() => null);
    if (raw === null) return false;
    const pointsAt = resolve(home, raw);
    return mains.some((main) => {
      const inside = relative(main, pointsAt);
      return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
    });
  };

  for (const name of await readdir(spec.main)) {
    if (name === ".DS_Store" || spec.isPrivate(name)) continue;
    const link = join(home, name);
    // Point at the real file: Claude Code's atomic writer follows exactly one symlink, so linking to
    // a dotfiles symlink in main would make it replace the user's symlink with a plain file.
    const target = await realpath(join(spec.main, name)).catch(() => null);
    if (!target) continue;
    const current = await lstat(link).catch(() => null);
    if (current) {
      if (!current.isSymbolicLink()) continue; // Created here by the CLI; leave it alone.
      if ((await readlink(link)) === target || !(await ours(link))) continue;
      await unlink(link);
    }
    const targetStat = await stat(target).catch(() => null);
    if (!targetStat) continue;
    try {
      await symlink(target, link, process.platform === "win32" && targetStat.isDirectory() ? "junction" : undefined);
    } catch (error) {
      console.warn(`[ZeroSub] could not share ${name} with ${home}`, error instanceof Error ? error.message : error);
    }
  }

  // Drop links whose target disappeared from main.
  for (const name of await readdir(home)) {
    const link = join(home, name);
    const current = await lstat(link).catch(() => null);
    if (current?.isSymbolicLink() && !(await exists(link)) && (await ours(link))) await unlink(link).catch(() => undefined);
  }
}

/**
 * Whether `home` is a folder ZeroSub made for an account (of `family`, when given): a direct child
 * of `homesDir()`, named `<family>-<id>`, written out in full. A path with `..` in it, or one
 * elsewhere, is not, even if it starts with `homesDir()`.
 */
export function isAccountHome(home: string, family?: Family): boolean {
  if (resolve(home) !== home || dirname(home) !== homesDir()) return false;
  return !family || basename(home).startsWith(`${family}-`);
}

/**
 * Deletes a managed home. Its top level holds symlinks into the user's real CLI home, so those are
 * unlinked first; nothing outside ZeroSub's own directory is ever followed or removed: only a folder
 * it made for an account (see `isAccountHome`) goes, and a link put in its place is left as it is.
 * It holds the home's lock, so a sync never puts entries back while the home is being deleted.
 */
export function removeHome(home: string): Promise<void> {
  return withHome(home, async () => {
    if (!isAccountHome(home) || !(await isOwnHome(home))) return;
    // Checked again right here: a link put in its place is never followed into the folder it points at.
    const entry = await lstat(home).catch(() => null);
    if (!entry?.isDirectory()) return;
    await removeTree(home);
  });
}

/**
 * Moves a home's folder from `from` to `to`, which mustn't exist yet, then runs `commit` (saving
 * where its account's home is now) while it still holds both homes' locks: a sync of `from` waiting
 * meanwhile then finds its account gone from there and never makes the folder again. When `commit`
 * fails the folder goes back. Onto another disk the folder is copied, links as they are, and `from`
 * only deleted once `commit` worked.
 */
export function moveHome(from: string, to: string, commit: () => Promise<void>): Promise<void> {
  return withHome(from, () =>
    withHome(to, async () => {
      const entry = await lstat(from).catch(() => null);
      if (!entry?.isDirectory()) throw new Error(`${from} isn't a folder`);
      if (await lstat(to).catch(() => null)) throw new Error(`${to} is already there`);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      const copied = await moveFolder(from, to);
      try {
        await commit();
      } catch (error) {
        if (copied) await rm(to, { recursive: true, force: true });
        else await rename(to, from);
        throw error;
      }
      if (copied) await removeTree(from);
      for (const synced of [lastMcpSync, lastMcpKeys] as Map<string, unknown>[]) {
        if (synced.has(from)) synced.set(to, synced.get(from));
        synced.delete(from);
      }
      lastSync.delete(from);
    }),
  );
}

/** Renames `from` to `to`, or copies it there when that's another disk; says whether it copied. */
async function moveFolder(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  try {
    await cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
  } catch (error) {
    await rm(to, { recursive: true, force: true });
    throw error;
  }
  return true;
}

/** Deletes a folder whose top level may link into main: the links go first, never followed. */
async function removeTree(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const path = join(folder, name);
    if ((await lstat(path).catch(() => null))?.isSymbolicLink()) await unlink(path).catch(() => undefined);
  }
  await removeWritable(folder);
}

/**
 * `rm -rf`, after giving the owner write access to every folder in it, never through a link: a copy
 * keeps a read-only folder's mode (one from the Nix store, say), and nothing in it could go otherwise.
 * Only `rm` decides: what can't be opened up is left for it to report.
 */
async function removeWritable(path: string): Promise<void> {
  const open = async (folder: string): Promise<void> => {
    const entry = await lstat(folder).catch(() => null);
    if (!entry?.isDirectory()) return;
    if ((entry.mode & 0o700) !== 0o700) await chmod(folder, (entry.mode & 0o7777) | 0o700).catch(() => undefined);
    for (const name of await readdir(folder).catch(() => [] as string[])) await open(join(folder, name));
  };
  await open(path);
  await rm(path, { recursive: true, force: true });
}


/** Atomic-write leftovers and scratch files: never worth sharing. */
function isTemporary(name: string): boolean {
  return name.startsWith("..") || name.startsWith(".tmp") || /\.tmp(?:$|[-.])/.test(name);
}

// --------------------------------------------------------------------------- Claude

/** The account's own settings, layered over main's `settings.json`. Claude Code never writes it. */
export const ACCOUNT_SETTINGS = "settings.account.json";

/**
 * The `settings.json` last generated for an account, kept beside it: what differs from it in
 * `settings.json` was saved there since (by Claude Code's `/model`, say; see `foldSavedSettings`).
 */
const GENERATED_SETTINGS = ".settings.generated.json";

/**
 * Per-account entries, from Claude Code's own split between configuration and state: credentials,
 * the global config (it holds `oauthAccount`), account caches, org policy, telemetry and locks.
 * `settings.json` is generated per account from main's plus the account's own overrides.
 */
const CLAUDE_PRIVATE = new Set([
  ".credentials.json",
  // An AWS Bedrock account's region, credential source and (for an access key) key: never linked in from `~/.claude`.
  BEDROCK_FILE,
  "settings.json",
  ACCOUNT_SETTINGS,
  GENERATED_SETTINGS,
  ".config.json",
  ".oauth_refresh.lock",
  ".storage-write",
  ".session_ingress_token",
  ".update.lock",
  ".cc-writes",
  "backups",
  "statsig",
  "telemetry",
  "cache",
  "usage-data",
  "stats-cache.json",
  "logs",
  "debug",
  "traces",
  "startup-perf",
  "hfi-auth.json",
  "mcp-needs-auth-cache.json",
  "mcp-discovery-cache",
  "gh-pr-status-cache.json",
  "jobs",
  // Each account's own unless it's shared with main's (see `shareClaudeSessions`): the sync never links it.
  "sessions",
  "teams",
  "ide",
  "local",
  "ccr",
  "bridge-spawn",
  "active-time.json",
  "server-sessions.json",
  "server.lock",
  "computer-use.lock",
  "api-dumps",
  "dump-prompts",
  "feedback",
  "feedback-bundles",
  "antproto.json",
  "uploads",
  "shares",
  "state",
  "chrome",
  "downloads",
  "storage-v2",
  "systemd",
  "seed-admin",
  "scratch",
  "remote",
  "local-settings",
  "project-settings",
  "file-transfers",
  "mcp-skill-archives",
  "loop.md",
]);

function claudePrivate(name: string): boolean {
  return (
    CLAUDE_PRIVATE.has(name) ||
    isTemporary(name) ||
    name.startsWith(".claude.json") ||
    name.startsWith("remote-settings") ||
    name.startsWith("policy-limits") ||
    name.startsWith("daemon") ||
    name.endsWith(".lock")
  );
}

/** Account identity and account-scoped caches in `.claude.json`; never copied between accounts. */
function isAccountKey(key: string): boolean {
  return (
    key === "oauthAccount" ||
    key === "primaryApiKey" ||
    key === "customApiKeyResponses" ||
    key === "userID" ||
    key === "anonymousId" ||
    /cache/i.test(key) ||
    /subscription/i.test(key)
  );
}

/** Per-project MCP and trust settings kept in step with the main login. */
const SHARED_PROJECT_KEYS = [
  "mcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
  "enableAllProjectMcpServers",
  "mcpContextUris",
  "allowedTools",
  "hasTrustDialogAccepted",
] as const;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Brings main's value into an account's copy without discarding what the account added itself:
 * objects merge (main wins; entries main removed since the last sync are dropped), lists union,
 * and a `true` from main is adopted.
 */
export function mergeShared(current: unknown, main: unknown, removedKeys: ReadonlySet<string> = new Set()): unknown {
  if (isObject(main)) {
    const merged: Json = isObject(current) ? { ...current } : {};
    for (const key of removedKeys) if (!(key in main)) delete merged[key];
    return Object.assign(merged, main);
  }
  if (Array.isArray(main)) {
    const union = Array.isArray(current) ? [...current] : [];
    for (const entry of main) if (!union.some((existing) => JSON.stringify(existing) === JSON.stringify(entry))) union.push(entry);
    return union;
  }
  if (typeof main === "boolean") return main || current === true;
  return main === undefined ? current : main;
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * One of Pi's own files as Pi reads it, so nothing Pi acts on is hidden from ZeroSub: a byte order
 * mark is dropped, and in `models.json` (`comments`) so are `//` comments and trailing commas
 * (`stripJsonComments` in Pi, the same from 1.4.0 to 1.5.2). Undefined without the file; throws when Pi couldn't parse it either.
 */
export async function readPiOwnJson(path: string, comments = false): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (comments) {
    text = text
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
      .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) => tail ?? (match[0] === '"' ? match : ""));
  }
  return JSON.parse(text) as unknown;
}

/** `readPiOwnJson` for a file that should hold an object: null without one, or when it doesn't parse. */
async function readPiOwnObject(path: string, comments = false): Promise<Record<string, unknown> | null> {
  const value = await readPiOwnJson(path, comments).catch(() => undefined);
  return isObject(value) ? value : null;
}

export async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.zerosub.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    // The copy can hold secrets (a credential store's tokens): never leave it behind.
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Claude Code guards `.claude.json` writes with a `<file>.lock` directory; take it too. False while
 * someone else holds it, else what `action` returns.
 */
async function withClaudeConfigLock(file: string, action: () => Promise<boolean>, staleMs = 10_000): Promise<boolean> {
  const lock = `${file}.lock`;
  try {
    await mkdir(lock);
  } catch {
    const held = await stat(lock).catch(() => null);
    if (held && Date.now() - held.mtimeMs < staleMs) return false;
    await rmdir(lock).catch(() => undefined);
    try {
      await mkdir(lock);
    } catch {
      return false;
    }
  }
  try {
    return await action();
  } finally {
    await rmdir(lock).catch(() => undefined);
  }
}

const lastMcpSync = new Map<string, number>();
/** MCP server names each home last received from main, so removals in main propagate. */
const lastMcpKeys = new Map<string, Set<string>>();
/** Homes whose `.claude.json` didn't read at their last sync, so that's logged once. */
const unreadableConfigs = new Set<string>();

/** Brings main's `.claude.json` (`source`: the CLI's own unless given) into an account's. */
async function syncClaudeGlobalConfig(home: string, source = mainClaudeGlobalConfig()): Promise<void> {
  const target = join(home, ".claude.json");
  const sourceStat = await stat(source).catch(() => null);
  const main = sourceStat ? await readJsonObject(source) : null;
  const targetExists = await exists(target);

  if (!targetExists) {
    // Seed a new account with the user's preferences, MCP servers and project trust — not identity.
    const seed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(main ?? {})) if (!isAccountKey(key)) seed[key] = value;
    seed.hasCompletedOnboarding = true;
    await writeJsonAtomically(target, seed);
    lastMcpSync.set(home, sourceStat?.mtimeMs ?? 0);
    lastMcpKeys.set(home, new Set(isObject(main?.mcpServers) ? Object.keys(main.mcpServers) : []));
    return;
  }
  if (!main || !sourceStat || lastMcpSync.get(home) === sourceStat.mtimeMs) return;

  const mainServers = isObject(main.mcpServers) ? main.mcpServers : {};
  const synced = await withClaudeConfigLock(target, async () => {
    const current = await readJsonObject(target);
    if (!current) {
      // The account's identity lives in this file, so one that doesn't read (half written, damaged,
      // unreadable) is never replaced by just what's shared. The next sync tries again.
      if (!unreadableConfigs.has(home)) console.warn(`[ZeroSub] left ${target} alone: it doesn't read as a JSON object`);
      unreadableConfigs.add(home);
      return false;
    }
    unreadableConfigs.delete(home);
    const next: Json = { ...current };
    next.mcpServers = mergeShared(current.mcpServers, mainServers, lastMcpKeys.get(home));
    const projects: Json = isObject(current.projects) ? { ...current.projects } : {};
    for (const [path, settings] of Object.entries(isObject(main.projects) ? main.projects : {})) {
      if (!isObject(settings)) continue;
      const merged: Json = isObject(projects[path]) ? { ...(projects[path] as Json) } : {};
      for (const key of SHARED_PROJECT_KEYS) if (key in settings) merged[key] = mergeShared(merged[key], settings[key]);
      projects[path] = merged;
    }
    next.projects = projects;
    await writeJsonAtomically(target, next);
    return true;
  });
  if (synced) {
    lastMcpSync.set(home, sourceStat.mtimeMs);
    lastMcpKeys.set(home, new Set(Object.keys(mainServers)));
  }
}

/** The `shareMcpSignIns` preference; off until the service reads the preferences. */
let shareMcpSignIns = false;

/** Turned on, the next sync of every home runs in full, so sign-ins are shared at once. */
export function setShareMcpSignIns(on: boolean): void {
  if (on && !shareMcpSignIns) forgetSyncs();
  shareMcpSignIns = on;
}

const CLAUDE_CREDENTIALS = ".credentials.json";
/**
 * Claude Code writes its credential store holding `<dir>/.storage-write.lock` (proper-lockfile,
 * stale after 15 s), reading the file again under it, so a write made under the same lock is kept.
 */
const CLAUDE_STORAGE_LOCK = ".storage-write";
const CLAUDE_STORAGE_STALE_MS = 15_000;

function holdsMcpToken(entry: unknown): boolean {
  return isObject(entry) && ((typeof entry.accessToken === "string" && entry.accessToken !== "") || (typeof entry.refreshToken === "string" && entry.refreshToken !== ""));
}

/**
 * Whether `candidate`, one MCP server's OAuth entry, should replace `current`: it holds a token and
 * `current` doesn't, or both have an expiry and the candidate's is later (it was issued later: a
 * refresh, or a sign-in made since). Claude Code saves no `expiresAt` when the server's token
 * response has no `expires_in`, so without one on either side nothing says which is newer, and
 * `current` stays. An entry without a token never replaces anything.
 */
export function fresherMcpOAuth(candidate: unknown, current: unknown): boolean {
  if (!holdsMcpToken(candidate)) return false;
  if (!holdsMcpToken(current)) return true;
  const expiry = (entry: unknown) => (isObject(entry) && typeof entry.expiresAt === "number" && Number.isFinite(entry.expiresAt) ? entry.expiresAt : null);
  const later = expiry(candidate);
  const earlier = expiry(current);
  return later !== null && earlier !== null && later > earlier;
}

/**
 * Writes the entries of `from` fresher than the ones in `dir`'s credential store into it, under
 * Claude Code's lock; returns them. Nothing when the store isn't there (the account isn't signed
 * in: a file made here would read as a sign-in), doesn't read, or Claude Code is writing it now.
 */
async function carryMcpOAuth(dir: string, from: Json): Promise<Json[]> {
  const file = join(dir, CLAUDE_CREDENTIALS);
  const carried: Json[] = [];
  await withClaudeConfigLock(
    join(dir, CLAUDE_STORAGE_LOCK),
    async () => {
      const current = await readJsonObject(file);
      if (!current) return false;
      const entries: Json = isObject(current.mcpOAuth) ? current.mcpOAuth : {};
      const next: Json = { ...entries };
      for (const [key, entry] of Object.entries(from)) {
        if (isObject(entry) && fresherMcpOAuth(entry, entries[key])) {
          next[key] = entry;
          carried.push(entry);
        }
      }
      if (carried.length === 0) return true;
      // Write through a dotfiles symlink rather than replacing it.
      await writeJsonAtomically(await realpath(file).catch(() => file), { ...current, mcpOAuth: next });
      return true;
    },
    CLAUDE_STORAGE_STALE_MS,
  );
  return carried;
}

/**
 * Drops `servers` from a home's needs-auth cache: Claude Code skips a server listed there for up to
 * 4 hours without looking for a token, so one carried in would go unused until then.
 */
async function forgetNeedsAuth(home: string, servers: ReadonlySet<string>): Promise<void> {
  const file = join(home, "mcp-needs-auth-cache.json");
  const cache = await readJsonObject(file);
  if (!cache || ![...servers].some((server) => server in cache)) return;
  for (const server of servers) delete cache[server];
  await writeJsonAtomically(file, cache);
}

/**
 * Shares MCP servers' OAuth sign-ins between main and an account: each entry of `mcpOAuth` in
 * `.credentials.json` goes wherever it's fresher (see `fresherMcpOAuth`), both ways, so a sign-in
 * or a token refresh on any account reaches every other through main. The account's own Claude
 * sign-in (`claudeAiOauth`) is never touched. Only with `shareMcpSignIns` on, and off macOS: there
 * the store is the Keychain. `mainDir` is where main's store is: the CLI login's unless given, and
 * for a home in another config folder that folder's, so a sign-in never reaches a folder it wasn't
 * made in (see `prepareClaudeMainHome`).
 */
async function syncClaudeMcpOAuth(home: string, mainDir = mainClaudeStorageDir()): Promise<void> {
  if (!shareMcpSignIns || process.platform === "darwin") return;
  if (resolve(mainDir) === resolve(home)) return;
  const [main, own] = await Promise.all([readJsonObject(join(mainDir, CLAUDE_CREDENTIALS)), readJsonObject(join(home, CLAUDE_CREDENTIALS))]);
  if (!main || !own) return;
  const toHome = await carryMcpOAuth(home, isObject(main.mcpOAuth) ? main.mcpOAuth : {});
  await carryMcpOAuth(mainDir, isObject(own.mcpOAuth) ? own.mcpOAuth : {});
  const servers = new Set(toHome.map((entry) => entry.serverName).filter((name): name is string => typeof name === "string"));
  if (servers.size > 0) await forgetNeedsAuth(home, servers);
}

/** Settings whose lists Claude Code joins across settings files rather than letting one replace another. */
const JOINED_LISTS = new Set(["permissions", "hooks"]);

/**
 * Account overrides win; object values (`env`, `permissions`, …) merge one level deep. Lists in
 * `permissions` (`allow`, `deny`, …) and each `hooks` event's list are joined, main's entries first
 * and each entry once, the way Claude Code merges them across its own settings files.
 */
export function mergeSettings(main: Json, account: Json): Json {
  const merged: Json = { ...main };
  for (const [key, value] of Object.entries(account)) {
    const base = main[key];
    if (!isObject(value) || !isObject(base)) {
      merged[key] = value;
      continue;
    }
    const next: Json = { ...base, ...value };
    if (JOINED_LISTS.has(key)) {
      for (const [name, entries] of Object.entries(value)) {
        const inherited = base[name];
        if (Array.isArray(entries) && Array.isArray(inherited)) next[name] = joinLists(inherited, entries);
      }
    }
    merged[key] = next;
  }
  return merged;
}

function joinLists(first: readonly unknown[], second: readonly unknown[]): unknown[] {
  const joined: unknown[] = [];
  for (const entry of [...first, ...second]) {
    if (!joined.some((existing) => sameJson(existing, entry))) joined.push(entry);
  }
  return joined;
}

/** Whether two JSON values are the same, whatever order their keys are in, as Claude Code compares hooks. */
function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

async function readSettings(path: string): Promise<Json | null> {
  const value = await readJson(path);
  if (value === undefined) return null;
  if (!isObject(value)) throw new Error(`${path} is not a JSON object`);
  return value;
}

/**
 * Writes the account's `settings.json` as main's settings with the account's overrides on top, so
 * each account can carry its own `env` (a proxy, say) while everything else stays shared.
 *
 * `settings.account.json` marks a file as ZeroSub's, so a home gets one (empty) at its first sync,
 * whether or not main has settings, before Claude Code can write a `settings.json` of its own there
 * (for `/model`, say). A plain `settings.json` without one was made by hand and is left alone, except
 * in a home of ZeroSub's own (see `isOwnHome`): there it's what Claude Code wrote into a home made
 * before the marker was, so it becomes the account's overrides, and main's settings apply under it
 * again. A link the user made (see `userSettingsLink`) is left alone too. A file that doesn't parse
 * stops the sync and keeps the previous one: dropping the account's overrides would quietly send it
 * out without them. What Claude Code saved in the generated file since the last sync is kept (see
 * `foldSavedSettings`).
 *
 * `from` says where main's settings are (the CLI's own folder unless given) and which account the
 * home is: its own unless given. A home in another config folder (see `prepareClaudeMainHome`) is
 * given the account's home, or null for the CLI login: the account's overrides there (its proxy,
 * key or AWS Bedrock settings) then go under the ones this home saved itself. For the CLI login,
 * `proxy` is its own (see `readMainProxy`), which goes there as an added account's own does.
 */
async function syncClaudeSettings(home: string, from: { main: string; account: string | null; proxy?: string | null } = { main: mainClaudeDir(), account: home }): Promise<void> {
  const target = join(home, "settings.json");
  const overrides = join(home, ACCOUNT_SETTINGS);
  const current = await lstat(target).catch(() => null);
  if (current?.isSymbolicLink() && (await userSettingsLink(home))) return;
  let account = await readSettings(overrides);
  if (!account && current && !current.isSymbolicLink()) {
    if (!current.isFile() || !(await isOwnHome(home))) return;
    account = (await readSettings(target)) ?? {};
    await writeJsonAtomically(overrides, account);
    console.log(`[ZeroSub] kept ${target}, which had no ${ACCOUNT_SETTINGS}, as that account's own settings; main's settings apply under it again`);
  }
  if (!account) {
    account = {};
    await writeJsonAtomically(overrides, account);
  }
  // Read before folding: it tells main's entries in a saved list from the account's own.
  const main = (await readSettings(join(from.main, "settings.json"))) ?? {};
  const base = from.account && from.account !== home ? ((await readSettings(join(from.account, ACCOUNT_SETTINGS))) ?? {}) : proxySettings(from.proxy ?? null);
  if (current?.isFile()) {
    const folded = await foldSavedSettings(home, account, mergeSettings(main, base));
    if (folded) {
      account = folded;
      await writeJsonAtomically(overrides, account);
    }
  }

  // Homes from earlier versions link to main's file; replace the link, never write through it.
  if (current?.isSymbolicLink()) await unlink(target);
  const inherited = { ...process.env, ...providerEnv("claude") };
  // An AWS Bedrock account's settings are made to agree with its sessions' environment (see bedrock.ts);
  // one whose bedrock.json can't be read keeps its last ones, as for overrides that don't parse.
  const bedrock = isBedrockHome(from.account) ? await readBedrockAccount(from.account) : null;
  const generatedSettings = accountSettings(main, mergeSettings(base, account), inherited);
  const next = `${JSON.stringify(bedrock ? bedrockSettings(generatedSettings, bedrock) : generatedSettings, null, 2)}\n`;
  const generated = join(home, GENERATED_SETTINGS);
  if (current?.isFile() && (await readFile(target, "utf8").catch(() => null)) === next) {
    if ((await readFile(generated, "utf8").catch(() => null)) !== next) await writeJsonAtomically(generated, JSON.parse(next));
    return;
  }
  await writeJsonAtomically(generated, JSON.parse(next));
  await writeJsonAtomically(target, JSON.parse(next));
}

/**
 * `account` with what was saved in the home's `settings.json` since it was last generated folded
 * in, so the next generated file keeps it: Claude Code saves `/model`, a plugin turned on and the
 * like there, and regenerating would otherwise take it back out. A setting that changed or was
 * added becomes the account's own (only the keys that changed, for one holding an object such as
 * `enabledPlugins`, so main's others still come through); one taken out leaves the account's own
 * settings, though main's still applies underneath. A list Claude Code joins across its settings
 * files (see `JOINED_LISTS`) keeps only the account's own entries (see `ownEntries`), never `main`'s,
 * so one taken out of main or changed there is taken out or changed for the account too. Null when
 * nothing was saved, or when there's no copy of the last generated file to tell by (a home from an
 * earlier version: it gets one now).
 */
async function foldSavedSettings(home: string, account: Json, main: Json): Promise<Json | null> {
  const before = await readSettings(join(home, GENERATED_SETTINGS)).catch(() => null);
  const now = await readSettings(join(home, "settings.json")).catch(() => null);
  if (!before || !now) return null;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const next: Json = { ...account };
  let changed = false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(now)])) {
    const was = before[key];
    const is = now[key];
    if (same(was, is)) continue;
    changed = true;
    if (is === undefined) {
      delete next[key];
    } else if (isObject(is) && isObject(was)) {
      const own: Json = isObject(next[key]) ? { ...next[key] } : {};
      const inherited = isObject(main[key]) ? main[key] : {};
      for (const name of new Set([...Object.keys(was), ...Object.keys(is)])) {
        if (same(was[name], is[name])) continue;
        const saved = is[name];
        // Main's entries: those in its settings now, and those of the generated file this was saved over.
        const value = JOINED_LISTS.has(key) && Array.isArray(saved) ? ownEntries(saved, [inherited[name], was[name]], own[name]) : saved;
        if (value === undefined) delete own[name];
        else own[name] = value;
      }
      if (Object.keys(own).length > 0) next[key] = own;
      else delete next[key];
    } else {
      next[key] = is;
    }
  }
  return changed ? next : null;
}

/**
 * The entries of `list`, a joined list as saved in an account's `settings.json`, that are the
 * account's own: those in `own`, its list so far, and any that none of the `inherited` lists (main's)
 * has. A hook group keeps just the hooks that are, since Claude Code adds a hook to the group already
 * there for its matcher, main's included. Entries are compared whatever order their keys are in.
 * Undefined when none are.
 */
function ownEntries(list: readonly unknown[], inherited: readonly unknown[], own: unknown): unknown[] | undefined {
  const theirs = inherited.flatMap((entries) => (Array.isArray(entries) ? entries : []));
  const ours = Array.isArray(own) ? own : [];
  const isOwn = (entry: unknown, mains: readonly unknown[], owns: readonly unknown[]) =>
    owns.some((other) => sameJson(other, entry)) || !mains.some((other) => sameJson(other, entry));
  const kept: unknown[] = [];
  for (const entry of list) {
    if (!isHookGroup(entry)) {
      if (isOwn(entry, theirs, ours)) kept.push(entry);
      continue;
    }
    const mainHooks = hooksFor(theirs, entry);
    const ownHooks = hooksFor(ours, entry);
    const hooks = entry.hooks.filter((hook) => isOwn(hook, mainHooks, ownHooks));
    if (hooks.length > 0) kept.push(hooks.length === entry.hooks.length ? entry : { ...entry, hooks });
  }
  return kept.length > 0 ? kept : undefined;
}

/** An entry of a `hooks` event's list: the hooks to run, and what they match (none is the same as ""). */
interface HookGroup {
  matcher?: unknown;
  hooks: unknown[];
}

function isHookGroup(value: unknown): value is HookGroup {
  return isObject(value) && Array.isArray(value.hooks);
}

/** The hooks of the groups in `groups` with `group`'s matcher. */
function hooksFor(groups: readonly unknown[], group: HookGroup): unknown[] {
  return groups.flatMap((other) => (isHookGroup(other) && sameJson(other.matcher ?? "", group.matcher ?? "") ? other.hooks : []));
}

/**
 * An account's generated settings: main's with the account's overrides on top (see `mergeSettings`).
 * An API account (overrides holding a key) uses exactly what was entered for it: `API_ACCOUNT_ENV`
 * goes under its own `env`, and main's `apiKeyHelper` is left out, since Claude Code would send the
 * helper's answer along with the key or in its place. Each sync so also corrects a file generated
 * before they were pinned.
 *
 * An account with a proxy of its own also gets `no_proxy` and `NO_PROXY`, both set to the no-proxy
 * list it would otherwise have (from `inherited`, the environment Paseo starts it with, then the
 * merged `env`) without the entries that would send Anthropic or Claude traffic past the proxy,
 * plus localhost, 127.0.0.1 and `downloads.claude.ai`. Claude Code applies them over what it
 * inherits, so a `NO_PROXY` in main's settings, the daemon or a shell can't send the account out
 * directly while ZeroSub's own calls for it go through the proxy. Any other account gets the
 * plain merge.
 */
export function accountSettings(main: Json, account: Json, inherited: Readonly<Record<string, string | undefined>> = {}): Json {
  const merged = mergeSettings(main, account);
  if (keyKindOf(stringEnv(account))) {
    const env: Json = { ...(isObject(main.env) ? main.env : {}), ...API_ACCOUNT_ENV, ...(isObject(account.env) ? account.env : {}) };
    if (typeof env.ANTHROPIC_BASE_URL !== "string" || !env.ANTHROPIC_BASE_URL.trim()) env.ANTHROPIC_BASE_URL = ANTHROPIC_API;
    merged.env = env;
    if (!("apiKeyHelper" in account)) delete merged.apiKeyHelper;
  }
  if (proxyFromEnv(stringEnv(account))) {
    const env: Json = isObject(merged.env) ? { ...merged.env } : {};
    const noProxy = withClaudeNoProxy(withoutClaudeDomains(noProxyFromEnv({ ...inherited, ...stringEnv({ env }) })));
    for (const key of NO_PROXY_KEYS) env[key] = noProxy;
    merged.env = env;
  }
  return merged;
}

function stringEnv(settings: Json | null): Record<string, string> {
  const env = isObject(settings?.env) ? settings.env : {};
  const strings: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === "string") strings[key] = value;
  return strings;
}

/** The proxy set in the account's own settings, or null when it uses whatever it inherits. */
export async function readAccountProxy(home: string): Promise<string | null> {
  return proxyFromEnv(stringEnv(await readSettings(join(home, ACCOUNT_SETTINGS)).catch(() => null)));
}

/** Overrides that send Claude Code through `proxy`, all four proxy variables set as `writeAccountProxy` sets them; none without one. */
function proxySettings(proxy: string | null): Json {
  return proxy ? { env: Object.fromEntries(PROXY_KEYS.map((key) => [key, proxy])) } : {};
}

/**
 * Where `home`'s `settings.json` links to when the link is the user's: in a home that isn't
 * ZeroSub's own (see `isOwnHome`), a link to anything but main's settings, which homes of earlier
 * versions link to. Such a link is left as it is.
 */
async function userSettingsLink(home: string): Promise<string | null> {
  const target = join(home, "settings.json");
  const to = await readlink(target).catch(() => null);
  if (to === null || (await isOwnHome(home))) return null;
  const main = join(mainClaudeDir(), "settings.json");
  if (resolve(home, to) === resolve(main)) return null;
  const [real, mainReal] = await Promise.all([realpath(target).catch(() => null), realpath(main).catch(() => null)]);
  return real !== null && real === mainReal ? null : to;
}

/** The account's overrides; a hand-made `settings.json` becomes them, so taking the home over loses nothing. */
async function readOverrides(home: string): Promise<Json> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const link = await userSettingsLink(home);
  // Overrides written here would never reach Claude Code, which reads the linked file.
  if (link) throw new Error(`${join(home, "settings.json")} links to ${link}, which ZeroSub leaves as it is: set this there instead`);
  const account = await readSettings(join(home, ACCOUNT_SETTINGS));
  if (account) return account;
  const target = join(home, "settings.json");
  const current = await lstat(target).catch(() => null);
  return current?.isFile() ? ((await readSettings(target)) ?? {}) : {};
}

/**
 * Writes the account's overrides with `edit` applied to their `env`, then regenerates `settings.json`.
 * Nothing is written while main's settings don't parse: the account couldn't be regenerated, so its
 * overrides would show a proxy it doesn't use.
 */
async function editOverridesEnv(home: string, edit: (env: Json) => void): Promise<void> {
  const account = await readOverrides(home);
  const env: Json = isObject(account.env) ? { ...account.env } : {};
  edit(env);
  const next: Json = { ...account, env };
  if (Object.keys(env).length === 0) delete next.env;
  await readSettings(join(mainClaudeDir(), "settings.json"));
  await writeJsonAtomically(join(home, ACCOUNT_SETTINGS), next);
  await syncClaudeSettings(home);
  // Its homes in other config folders are made from these overrides (see `prepareClaudeMainHome`): have their next sync remake them.
  forgetSyncs();
}

/**
 * Sets (or clears, with `null`) the account's proxy and regenerates its `settings.json` at once.
 * All four proxy variables get the same value, so nothing Claude Code inherits (a lower-case
 * `https_proxy` in the shell, say) can outrank it, and the generated file pins the no-proxy list
 * too (see `accountSettings`). `wanted` as for `stillWanted`.
 */
export function writeAccountProxy(home: string, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    await editOverridesEnv(home, (env) => {
      for (const key of PROXY_KEYS) {
        if (proxy) env[key] = proxy;
        else delete env[key];
      }
    });
  });
}

// --------------------------------------------------------------------------- API accounts

const KEY_VARIABLE: Record<ApiKeyKind, string> = { api_key: "ANTHROPIC_API_KEY", auth_token: "ANTHROPIC_AUTH_TOKEN" };
const TRAFFIC_VARIABLE: Record<keyof TrafficSwitches, string> = {
  disableTelemetry: "DISABLE_TELEMETRY",
  disableErrorReporting: "DISABLE_ERROR_REPORTING",
  disableNonessentialTraffic: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
};

/** What an API account is stored with. Pi's take the key and base URL only. */
export interface ApiConfig extends TrafficSwitches {
  keyKind: ApiKeyKind;
  /** `null` keeps the current key. */
  key: string | null;
  /** `null` for Anthropic's own API. */
  baseUrl: string | null;
}

/** Anthropic's own API, where an API account without a base URL sends its key. */
const ANTHROPIC_API = "https://api.anthropic.com";

/**
 * What an API account's generated `env` holds under its own values: a base URL (Anthropic's unless
 * the account has one) and blanks for every other way Claude Code would pick up a key or token,
 * extra request headers, or another provider (Bedrock, Vertex and the like) instead of the base
 * URL. Claude Code applies `settings.json` `env` over the environment it was started with, so these
 * also beat what the daemon or the shell exports.
 */
const API_ACCOUNT_ENV: Readonly<Record<string, string>> = {
  ANTHROPIC_BASE_URL: ANTHROPIC_API,
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_AUTH_TOKEN: "",
  CLAUDE_CODE_OAUTH_TOKEN: "",
  ANTHROPIC_CUSTOM_HEADERS: "",
  CLAUDE_CODE_USE_BEDROCK: "",
  CLAUDE_CODE_USE_VERTEX: "",
  CLAUDE_CODE_USE_FOUNDRY: "",
  CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
  CLAUDE_CODE_USE_MANTLE: "",
};

/** Which key the account's own `env` holds, if any: what makes it an API account. */
function keyKindOf(env: Record<string, string>): ApiKeyKind | null {
  return env.ANTHROPIC_AUTH_TOKEN ? "auth_token" : env.ANTHROPIC_API_KEY ? "api_key" : null;
}

/**
 * The proxy an added Claude account's requests to `baseUrl` cross as plain http://, which that proxy
 * can read, key and all; null for https://, or when nothing carries them, or the no-proxy list keeps
 * them direct. Read as Claude Code starts on the home: its generated settings' env over the daemon's
 * (and Paseo's for Claude, then `entryEnv`, the env of the provider entry it starts for). `through`
 * asks the same of another proxy (the CLI login's new one, say) with the account's no-proxy list as
 * it is. Any proxy variable counts, http_proxy or https_proxy.
 */
export async function claudeClearTextProxy(home: string, baseUrl: string | null, through?: string, entryEnv?: Readonly<Record<string, string>>): Promise<string | null> {
  if (!baseUrl || !plainHttp(baseUrl)) return null;
  const settings = await readSettings(join(home, "settings.json")).catch(() => null);
  const env: Record<string, string | undefined> = { ...process.env, ...providerEnv("claude"), ...entryEnv, ...stringEnv(settings) };
  const proxy = through ?? proxyFromEnv(env);
  return proxy && !bypassesProxy(noProxyFromEnv(env), baseUrl) ? proxy : null;
}

/**
 * Whether `home` holds a Claude account: signed in (`oauthAccount` in its `.claude.json`, or a
 * `.credentials.json` off macOS), or an API key of its own. A folder made again by a sync has none.
 */
export async function claudeHomeHoldsAccount(home: string): Promise<boolean> {
  const config = await readJson(join(home, ".claude.json")).catch(() => undefined);
  if (isObject(config) && isObject(config.oauthAccount)) return true;
  if ((await lstat(join(home, ".credentials.json")).catch(() => null))?.isFile()) return true;
  return (await readAccountApi(home).catch(() => null)) !== null;
}

/**
 * The account's API settings with the key reduced to a hint (its last four characters, or empty for
 * a short key), or null when it has no key of its own.
 */
export async function readAccountApi(home: string): Promise<ApiSummary | null> {
  const env = stringEnv(await readSettings(join(home, ACCOUNT_SETTINGS)).catch(() => null));
  const keyKind = keyKindOf(env);
  if (!keyKind) return null;
  const on = (name: string) => Boolean(env[name]) && env[name] !== "0" && env[name]?.toLowerCase() !== "false";
  const key = (env[KEY_VARIABLE[keyKind]] ?? "").trim();
  return {
    keyKind,
    keyHint: key.length >= KEY_HINT_MIN_LENGTH ? key.slice(-4) : "",
    baseUrl: env.ANTHROPIC_BASE_URL || null,
    disableTelemetry: on(TRAFFIC_VARIABLE.disableTelemetry),
    disableErrorReporting: on(TRAFFIC_VARIABLE.disableErrorReporting),
    disableNonessentialTraffic: on(TRAFFIC_VARIABLE.disableNonessentialTraffic),
  };
}

/**
 * Stores an API account's key, base URL and traffic switches in its overrides. No base URL is
 * stored for Anthropic's own API; the generated settings write it out (see `accountSettings`). A
 * switch that's off is left out rather than set to 0, so it's whatever main's settings say. An
 * `x-api-key` key is also approved in the account's `.claude.json`, the way answering Claude
 * Code's "use this API key?" question would, so a session doesn't stop to ask about a key added
 * here. `wanted` as for `stillWanted`.
 */
export function writeAccountApi(home: string, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    await storeAccountApi(home, config);
  });
}

async function storeAccountApi(home: string, config: ApiConfig): Promise<void> {
  const previous = stringEnv(await readOverrides(home));
  const replaced = previous.ANTHROPIC_AUTH_TOKEN || previous.ANTHROPIC_API_KEY || null;
  const key = config.key?.trim() || replaced;
  if (!key) throw new Error("Enter the API key or token");
  const baseUrl = config.baseUrl?.trim() ? normalizeBaseUrl(config.baseUrl) : null;
  // A kept key only goes where it went before: sending it somewhere new takes typing it again.
  if (!config.key?.trim() && (previous.ANTHROPIC_BASE_URL || null) !== baseUrl) {
    throw new Error("Enter the key again to use it with a different base URL");
  }
  if (config.keyKind === "api_key") await approveApiKey(home, key, replaced);
  await editOverridesEnv(home, (env) => {
    for (const name of Object.values(KEY_VARIABLE)) delete env[name];
    env[KEY_VARIABLE[config.keyKind]] = key;
    if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
    else delete env.ANTHROPIC_BASE_URL;
    for (const [field, name] of Object.entries(TRAFFIC_VARIABLE) as [keyof TrafficSwitches, string][]) {
      if (config[field]) env[name] = "1";
      else delete env[name];
    }
  });
}

/** Claude Code remembers an approved key by its last 20 characters. */
function keyFingerprint(key: string): string {
  return key.trim().slice(-20);
}

async function approveApiKey(home: string, key: string, replaced: string | null): Promise<void> {
  const file = join(home, ".claude.json");
  // Seed a new home first, so the account still gets the user's preferences and MCP servers.
  if (!(await exists(file))) await syncClaudeGlobalConfig(home);
  const approve = keyFingerprint(key);
  const retire = replaced ? keyFingerprint(replaced) : null;
  const done = await withClaudeConfigLock(file, async () => {
    const value = await readJson(file);
    const config: Json = isObject(value) ? value : {};
    const responses: Json = isObject(config.customApiKeyResponses) ? config.customApiKeyResponses : {};
    const list = (entry: unknown) => (Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : []);
    const approved = list(responses.approved).filter((item) => item !== retire && item !== approve);
    const rejected = list(responses.rejected).filter((item) => item !== approve);
    await writeJsonAtomically(file, { ...config, customApiKeyResponses: { ...responses, approved: [...approved, approve], rejected } });
    return true;
  });
  if (!done) throw new Error("Claude Code is writing this account's settings right now. Try again in a moment.");
}

/** Folders made in a Claude main up front, so every account's home shares them (history included). */
const CLAUDE_SHARED_DIRS = ["projects", "file-history", "todos", "plans", "tasks", "session-env", "shell-snapshots"];

/**
 * Brings a Claude home in step with main: shared entries, `.claude.json` and generated settings.
 * It holds the home's lock, so a sync never writes back settings an edit just replaced. `wanted`,
 * if given, is asked once the lock is held: a home whose account has gone since the caller looked
 * is left as it is, so it's never written to (or made again) after its account is.
 */
export function prepareClaudeHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    const last = lastSync.get(home);
    if (!force && last && Date.now() - last < SYNC_TTL_MS) return;
    await syncOverlay(home, { main: mainClaudeDir(), shareDirs: CLAUDE_SHARED_DIRS, isPrivate: claudePrivate });
    await syncClaudeGlobalConfig(home);
    await syncClaudeSettings(home);
    // Last, and on its own: a credential store that can't be written now is tried again next sync.
    await syncClaudeMcpOAuth(home).catch((error: unknown) => console.warn(`[ZeroSub] could not share MCP sign-ins with ${home}`, error instanceof Error ? error.message : error));
    lastSync.set(home, Date.now());
  });
}

/** Whether a Claude home's `sessions` is main's, through a link (see `shareClaudeSessions`). */
export async function claudeSessionsShared(home: string): Promise<boolean> {
  const sessions = join(home, "sessions");
  if (!(await lstat(sessions).catch(() => null))?.isSymbolicLink()) return false;
  const target = await realpath(join(mainClaudeDir(), "sessions")).catch(() => null);
  return target !== null && (await realpath(sessions).catch(() => null)) === target;
}

/**
 * Shares a Claude home's `sessions` with main's, or gives it its own again. A home keeps its own
 * unless the user shares it: the sync leaves it as it is either way. Sharing puts a link in place of
 * the home's folder; what the folder held is copied into main's first, a file of the same name there
 * staying as it is, and the folder is kept beside it as `sessions.bak-<time>`. Unsharing replaces the
 * link with an empty folder; what was written through it stays in main's.
 */
export function shareClaudeSessions(home: string, share: boolean, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    const sessions = join(home, "sessions");
    const main = join(mainClaudeDir(), "sessions");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(main, { recursive: true, mode: 0o700 });
    const target = await realpath(main);
    const current = await lstat(sessions).catch(() => null);
    const linked = current?.isSymbolicLink() ? (await realpath(sessions).catch(() => null)) === target : false;
    if (current?.isSymbolicLink() && !linked) throw new Error(`${sessions} is a link to another folder. Remove it by hand first.`);
    if (share) {
      if (linked) return;
      if (current && !current.isDirectory()) throw new Error(`${sessions} isn't a folder. Remove it by hand first.`);
      if (current && !(await rmdir(sessions).then(() => true, () => false))) {
        await cp(sessions, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, force: false, errorOnExist: false });
        await rename(sessions, `${sessions}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      }
      await symlink(target, sessions, process.platform === "win32" ? "junction" : undefined);
    } else {
      if (!linked) return;
      await unlink(sessions);
      await mkdir(sessions, { mode: 0o700 });
    }
  });
}

// --------------------------------------------------------------------------- Claude config folders of their own

/** The folder of `main`'s homes (see `claudeMainHome`). */
function claudeMainFolder(main: string): string {
  return join(mainsDir(), createHash("sha256").update(resolve(main)).digest("hex").slice(0, 16));
}

/**
 * In each folder of `mainsDir()`: which config folder its homes are made in (`main`, an absolute
 * path) and, while no provider entry uses it, since when (`unusedSince`, see `pruneClaudeMainHomes`).
 */
const MAIN_MARKER = ".main";

/** How long a config folder no provider entry uses keeps its homes, sign-ins and all. */
export const UNUSED_MAIN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

interface MainMarker {
  main: string;
  unusedSince?: number;
}

/** The marker of a folder of `mainsDir()`, or null when it has none or not one naming that folder. */
async function readMainMarker(folder: string): Promise<MainMarker | null> {
  const marker = await readJsonObject(join(folder, MAIN_MARKER));
  const main = marker?.main;
  if (typeof main !== "string" || !isAbsolute(main) || claudeMainFolder(main) !== folder) return null;
  const since = marker?.unusedSince;
  return typeof since === "number" ? { main, unusedSince: since } : { main };
}

/**
 * Where an account's home in `main`, a provider entry's own Claude config folder, goes:
 * `mains/<hash of the folder>/<account id>` in ZeroSub's folder. The same folder always gets the
 * same place, and each account one home in it.
 */
export function claudeMainHome(main: string, accountId: string): string {
  if (!/^[\w-]+$/.test(accountId)) throw new Error(`${accountId} can't name a folder`);
  return join(claudeMainFolder(main), accountId);
}

/**
 * Gives a home the API keys the account approved (`customApiKeyResponses` in `.claude.json`), so a
 * session on an API account doesn't stop to ask about its key. Who it's signed in as is the home's
 * own: it signs in there itself (see `prepareClaudeMainHome`).
 */
async function syncApprovedKeys(home: string, from: string): Promise<void> {
  const key = "customApiKeyResponses";
  const source = await readJsonObject(from);
  const target = join(home, ".claude.json");
  const current = await readJsonObject(target);
  if (!source || !current || sameJson(current[key], source[key])) return;
  await withClaudeConfigLock(target, async () => {
    const latest = await readJsonObject(target);
    if (!latest) return false;
    const next: Json = { ...latest };
    if (key in source) next[key] = source[key];
    else delete next[key];
    await writeJsonAtomically(target, next);
    return true;
  });
}

/**
 * Makes (or brings in step) an account's home in `main`, a Claude config folder of a provider
 * entry's own, and returns where it is. It's built the way the account's home in the CLI's folder is
 * (see `prepareClaudeHome`), with `main` in the CLI's folder's place: every entry but the private
 * ones linked into it, its `.claude.json` seeded and kept in step from `main`'s, its settings
 * generated from `main`'s, and MCP sign-ins shared with `main`'s store only. The account's overrides
 * (its proxy, key or AWS Bedrock settings) come from `accountHome`, its own home (null for the CLI
 * login), under the ones this home saved itself. The CLI login's own proxy (`mainProxy`, see
 * `readMainProxy`) goes there the same way, in all four proxy variables.
 *
 * Its Claude sign-in is its own, never a copy of the account's: Claude Code coordinates a token
 * refresh only between processes that share the credential store (its `.storage-write.lock`), and
 * keeps MCP servers' sign-ins in that same store, so copies would race each other to refresh and a
 * shared store would mix `main`'s MCP sign-ins with every other folder's. A subscription account is
 * signed in here once with `claude auth login` (see `Service.startLogin`), as the same account.
 */
export function prepareClaudeMainHome(main: string, accountId: string, accountHome: string | null, wanted?: () => Promise<boolean>, mainProxy: string | null = null): Promise<string> {
  const home = claudeMainHome(main, accountId);
  return withHome(home, async () => {
    await stillWanted(wanted);
    const last = lastSync.get(home);
    if (last && Date.now() - last < SYNC_TTL_MS) return home;
    const folder = claudeMainFolder(main);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await readMainMarker(folder))) await writeJsonAtomically(join(folder, MAIN_MARKER), { main: resolve(main) } satisfies MainMarker);
    await syncOverlay(home, { main, shareDirs: CLAUDE_SHARED_DIRS, isPrivate: claudePrivate });
    await syncClaudeGlobalConfig(home, join(main, ".claude.json"));
    await syncClaudeSettings(home, { main, account: accountHome, proxy: mainProxy });
    await syncApprovedKeys(home, accountHome ? join(accountHome, ".claude.json") : mainClaudeGlobalConfig());
    await syncClaudeMcpOAuth(home, main).catch((error: unknown) => console.warn(`[ZeroSub] could not share MCP sign-ins with ${home}`, error instanceof Error ? error.message : error));
    lastSync.set(home, Date.now());
    return home;
  });
}

/**
 * Whether the account is signed in in its home in `main`, as itself: its credential store there
 * holds a Claude sign-in with a token, and Claude Code recorded that sign-in (`oauthAccount` in the
 * home's `.claude.json`) as `identity`, the account's. One as anyone else (a `/login` in a session
 * there, or a sign-in whose check never finished) isn't the account's. Claude Code marks a sign-in
 * whose refresh was refused by blanking its tokens (`accessToken` and `refreshToken` empty,
 * `expiresAt` 0), which counts as not signed in here, and only here: it says nothing of the
 * account's sign-in anywhere else.
 */
export async function claudeMainSignedIn(main: string, accountId: string, identity: string | null): Promise<boolean> {
  const home = claudeMainHome(main, accountId);
  const store = await readJsonObject(join(home, CLAUDE_CREDENTIALS));
  return holdsMcpToken(store?.claudeAiOauth) && signedInAs((await readJsonObject(join(home, ".claude.json")))?.oauthAccount, identity);
}

/**
 * Whether `profile`, the `oauthAccount` Claude Code recorded, is the account known as `identity`:
 * `<organization>|<email>`, or `personal|<email>` when Claude named no organization (see
 * `ClaudeAdapter.identity`).
 */
function signedInAs(profile: unknown, identity: string | null): boolean {
  const split = identity?.indexOf("|") ?? -1;
  if (!identity || split < 0 || !isObject(profile) || typeof profile.emailAddress !== "string") return false;
  const organization = identity.slice(0, split);
  return profile.emailAddress.toLowerCase() === identity.slice(split + 1) && (organization === "personal" || profile.organizationUuid === organization);
}

/** Whether the account already has a home in `main` (see `claudeMainHome`). */
export async function hasClaudeMainHome(main: string, accountId: string): Promise<boolean> {
  return (await lstat(claudeMainHome(main, accountId)).catch(() => null))?.isDirectory() ?? false;
}

/** The config folders accounts have homes in (see `claudeMainHome`), as their folders in `mainsDir()` record them. */
export async function claudeMainsOnDisk(): Promise<string[]> {
  const mains: string[] = [];
  for (const name of await readdir(mainsDir()).catch(() => [] as string[])) {
    const marker = await readMainMarker(join(mainsDir(), name));
    if (marker) mains.push(marker.main);
  }
  return mains;
}

/**
 * Deletes homes in other config folders (see `claudeMainHome`): those of an account not in
 * `accounts` (one removed), and, given `mains` (every folder provider entries use, as just read),
 * every home in a folder that's not in it once that folder is gone from disk or has gone unused for
 * `UNUSED_MAIN_KEEP_MS`, or in one whose folder doesn't record which it is. A folder that's missing
 * from `mains` only now (a settings file read half-written, a provider entry renamed) keeps its homes:
 * its marker notes since when, and a folder used again is cleared. A home signed in is signed out
 * with `logout` first, so the sign-in is revoked rather than just forgotten. Links go first, never
 * followed.
 */
export async function pruneClaudeMainHomes(
  accounts: ReadonlySet<string>,
  mains?: ReadonlySet<string>,
  logout?: (home: string) => Promise<void>,
  now = Date.now(),
): Promise<void> {
  for (const name of await readdir(mainsDir()).catch(() => [] as string[])) {
    const folder = join(mainsDir(), name);
    if (!(await lstat(folder).catch(() => null))?.isDirectory()) continue;
    const marker = await readMainMarker(folder);
    let unused = false;
    if (mains !== undefined && marker && mains.has(marker.main)) {
      if (marker.unusedSince !== undefined) await writeJsonAtomically(join(folder, MAIN_MARKER), { main: marker.main } satisfies MainMarker);
    } else if (mains !== undefined && marker) {
      // Only a folder that's missing is gone: one that can't be looked at just now (EACCES, EIO, a
      // network mount away) waits out the week, as one missing from the config does.
      const gone = await lstat(marker.main).then(
        () => false,
        (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""),
      );
      unused = gone || (marker.unusedSince !== undefined && now - marker.unusedSince >= UNUSED_MAIN_KEEP_MS);
      if (!unused && marker.unusedSince === undefined) await writeJsonAtomically(join(folder, MAIN_MARKER), { main: marker.main, unusedSince: now } satisfies MainMarker);
    } else {
      unused = mains !== undefined;
    }
    for (const accountId of await readdir(folder).catch(() => [] as string[])) {
      if (accountId.startsWith(".") || (!unused && accounts.has(accountId))) continue;
      const home = join(folder, accountId);
      await withHome(home, async () => {
        if (!(await lstat(home).catch(() => null))?.isDirectory()) return;
        const store = await readJsonObject(join(home, CLAUDE_CREDENTIALS));
        if (logout && holdsMcpToken(store?.claudeAiOauth)) {
          await logout(home).catch((error: unknown) => console.warn(`[ZeroSub] could not sign out of ${home} before deleting it`, error instanceof Error ? error.message : error));
        }
        await removeTree(home);
        lastSync.delete(home);
        lastMcpSync.delete(home);
        lastMcpKeys.delete(home);
      });
    }
    if (unused) await rm(folder, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------- Codex

/** Per-account entries in a Codex home: credentials and caches keyed to the ChatGPT account. */
const CODEX_PRIVATE = new Set([
  "auth.json",
  // An Azure OpenAI account's endpoint and key: never linked in from `~/.codex`, whatever the home.
  AZURE_FILE,
  "secrets",
  "models_cache.json",
  "cloud-config-bundle-cache.json",
  "cache",
  "plugins",
  ".tmp",
  "tmp",
  "log",
  "thread-writer-locks",
  "mcp-oauth-locks",
  "sqlite",
  "ipc",
  ".codex-global-state.json",
  "computer-use",
  "browser",
]);

function codexPrivate(name: string): boolean {
  return (
    CODEX_PRIVATE.has(name) ||
    isTemporary(name) ||
    name.includes("codex-global-state") ||
    /\.sqlite(?:-wal|-shm|-journal)?$/.test(name) ||
    name.endsWith(".lock")
  );
}

/**
 * Brings a Codex home's shared entries in step with main; `wanted` as for `prepareClaudeHome`. An
 * Azure OpenAI account's home (see azure.ts) also keeps `config.toml` to itself: it's the shared one
 * with ZeroSub's Azure provider set, remade here and at each session open.
 */
export function prepareCodexHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    const azure = isAzureHome(home);
    const last = lastSync.get(home);
    if (!force && last && Date.now() - last < SYNC_TTL_MS) {
      if (azure) await syncAzureConfig(home);
      return;
    }
    await syncOverlay(home, {
      main: mainCodexHome(),
      shareDirs: ["sessions", "archived_sessions"],
      isPrivate: azure ? (name) => codexPrivate(name) || name === "config.toml" : codexPrivate,
    });
    if (azure) await syncAzureConfig(home);
    lastSync.set(home, Date.now());
  });
}

/**
 * The session directory `home` will read. The CLI login (`null`, or the main Codex home) is the
 * directory itself. Any other home counts only when `sessions` is a symlink or a Windows junction
 * to that directory: a plain folder, including one left behind when a junction fails, is its own
 * copy and must not be treated as shared.
 */
export async function codexSessionsRoot(home: string | null): Promise<string | null> {
  const main = mainCodexHome();
  const homeIsMain = !home || resolve(home) === resolve(main);
  const sessions = homeIsMain ? join(main, "sessions") : join(home, "sessions");
  const info = await lstat(sessions).catch(() => null);
  if (!info) return null;
  if (!homeIsMain && !info.isSymbolicLink()) return null;
  if (homeIsMain && !info.isDirectory() && !info.isSymbolicLink()) return null;
  return realpath(sessions).catch(() => null);
}

/** Both homes read one session directory, so one agent can reload the thread on the other account. */
export async function codexSessionsShared(destinationHome: string | null, sourceHome: string | null): Promise<boolean> {
  const destination = await codexSessionsRoot(destinationHome);
  const source = await codexSessionsRoot(sourceHome);
  return destination !== null && destination === source;
}

/** Where the main Codex home keeps its SQLite state; managed homes point there so thread metadata is shared. */
export async function codexSqliteHome(): Promise<string | null> {
  if (process.env.CODEX_SQLITE_HOME) return process.env.CODEX_SQLITE_HOME;
  const config = await readFile(join(mainCodexHome(), "config.toml"), "utf8").catch(() => "");
  // A `sqlite_home` in the (shared) config.toml already applies to every account.
  if (/^\s*sqlite_home\s*=/m.test(config)) return null;
  return mainCodexHome();
}

// --------------------------------------------------------------------------- Grok

// Linux Grok includes these sources in its sandbox plan and rejects retargetable paths.
const GROK_POLICY_SOURCES: readonly string[] = [
  "hooks", "hooks-paths", "config.toml", "trusted_folders.toml", "sandbox.toml", "bundled", "bundles",
];

/**
 * Per-account entries in a Grok home: the login (`auth.json`, or a file `GROK_AUTH_PATH` names there),
 * MCP sign-ins, what Grok fetched for this account (settings, model list, experiments, the team's
 * managed config and requirements), and the running processes' own state: locks, sockets, the leader,
 * logs, crash reports and trace uploads (sent with this account's login). Linux also keeps real
 * copies of the sandbox policy sources. The rest, including sessions, is shared.
 */
const GROK_PRIVATE = new Set([
  "auth.json",
  "mcp_credentials.json",
  "settings_cache.json",
  "models_cache.json",
  "experiments_remote_opt_out",
  "managed_config.toml",
  "managed_config_cache.json",
  "managed_config.sig.json",
  "managed_identity.sig.json",
  "staged",
  "requirements.toml",
  "active_sessions.json",
  "logs",
  "upload_queue",
  "memtrace",
  "crash",
  ".metadata_version",
]);

const GROK_POLICY_COPIES = ".zerosub-grok-policy.json";

async function grokPolicyFingerprint(path: string): Promise<string> {
  const entry = await lstat(path);
  const hash = createHash("sha256");
  hash.update(JSON.stringify(entry.mode));
  if (entry.isSymbolicLink()) {
    hash.update(await readlink(path));
  } else if (entry.isDirectory()) {
    for (const name of (await readdir(path)).sort()) {
      hash.update(JSON.stringify([name, await grokPolicyFingerprint(join(path, name))]));
    }
  } else if (entry.isFile()) {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } else {
    throw new Error(`Unsupported Grok policy source: ${path}`);
  }
  return hash.digest("hex");
}

export function grokPrivate(name: string): boolean {
  return (
    GROK_PRIVATE.has(name) ||
    name === GROK_POLICY_COPIES ||
    (process.platform === "linux" && GROK_POLICY_SOURCES.includes(name)) ||
    isTemporary(name) ||
    /auth|credential|token|secret/i.test(name) ||
    name.startsWith("leader") ||
    /\.(?:lock|sock|pid)$/.test(name)
  );
}

export async function prepareGrokHome(home: string, force = false): Promise<void> {
  await withHome(home, async () => {
    const last = lastSync.get(home);
    if (!force && last && Date.now() - last < SYNC_TTL_MS) return;
    const main = mainGrokHome();
    await syncOverlay(home, { main, shareDirs: ["sessions"], isPrivate: grokPrivate });
    if (process.platform === "linux") {
      const manifest = join(home, GROK_POLICY_COPIES);
      const copies = await readJsonObject(manifest) ?? {};
      for (const name of GROK_POLICY_SOURCES) {
        const source = await realpath(join(main, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        const target = join(home, name);
        const entry = await lstat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!source) {
          // Gone from the CLI home: the copy goes too while it's still the one made here.
          const previous = copies[name];
          if (typeof previous !== "string") continue;
          if (entry && !entry.isSymbolicLink() && (await grokPolicyFingerprint(target)) === previous) await removeWritable(target);
          delete copies[name];
          await writeJsonAtomically(manifest, copies);
          continue;
        }
        if (entry?.isSymbolicLink()) {
          // Keep account-specific links; only convert the link made by the old overlay.
          if (resolve(home, await readlink(target)) !== source) continue;
        } else if (entry) {
          const previous = copies[name];
          if (typeof previous !== "string" || await grokPolicyFingerprint(target) !== previous) continue;
          if (await grokPolicyFingerprint(source) === previous) continue;
        }

        const temporary = join(home, `.${randomBytes(6).toString("hex")}.tmp`);
        try {
          await cp(source, temporary, { recursive: true, verbatimSymlinks: true });
          const fingerprint = await grokPolicyFingerprint(temporary);
          if (entry && (entry.isDirectory() || (await lstat(temporary)).isDirectory())) {
            const backup = `${temporary}.previous`;
            await rename(target, backup);
            try {
              await rename(temporary, target);
            } catch (error) {
              await rename(backup, target);
              throw error;
            }
            await removeWritable(backup);
          } else {
            await rename(temporary, target);
          }
          copies[name] = fingerprint;
          await writeJsonAtomically(manifest, copies);
        } finally {
          await removeWritable(temporary);
        }
      }
    }
    lastSync.set(home, Date.now());
  });
}

// --------------------------------------------------------------------------- Cursor

/**
 * Per-account entries in Cursor's settings folder: the login (`auth.json`), `cli-config.json` (next to
 * the user's settings it caches who is signed in, the team requests go to and the team's privacy mode,
 * so an account gets its own copy, seeded from the CLI login's; see `seedCursorSettings`), and
 * `statsig-cache.json` (the feature flags fetched for the signed-in user, stored with that user's id,
 * which `cursor-agent` reports to Statsig ahead of the account's own while the cache is there).
 */
const CURSOR_PRIVATE = new Set(["auth.json", "cli-config.json", "statsig-cache.json"]);

/** Keys of `cli-config.json` that belong to the account signed in, never copied to another. */
function isCursorAccountKey(key: string): boolean {
  return key === "authInfo" || /privacy|cache|statsig/i.test(key) || /auth|token|secret|credential/i.test(key);
}

/** A new account's `cli-config.json`: the CLI login's settings (model, permissions, sandbox, …), without its account's. */
async function seedCursorSettings(settings: string): Promise<void> {
  const target = join(settings, "cli-config.json");
  if (await lstat(target).catch(() => null)) return;
  const main = await readJsonObject(join(mainCursorConfigDir(), "cli-config.json"));
  if (!main) return;
  const seed: Json = {};
  for (const [key, value] of Object.entries(main)) if (!isCursorAccountKey(key)) seed[key] = value;
  await writeJsonAtomically(target, seed);
}

/**
 * Creates or refreshes an added Cursor account's home, which is its agents' `XDG_CONFIG_HOME`. Their
 * tools (git, gh, …) get that variable too, so it mirrors the daemon's own (`mainConfigHome`): every
 * entry links back except `cursor/`, where `cursor-agent` keeps its login. With `XDG_CONFIG_HOME` set,
 * `cursor-agent` keeps its settings in `cursor/` too, instead of `~/.cursor`, so `cursor/` in turn
 * mirrors Cursor's settings folder (`mainCursorConfigDir`), keeping only `CURSOR_PRIVATE` per account.
 * Chats and ACP sessions are kept there too (`chats/`, `acp-sessions/`), so those folders are shared up
 * front, as other families' sessions are, and Paseo reopens a session where it was saved; projects are
 * in `~/.cursor` (`CURSOR_DATA_DIR`), which neither variable moves.
 */
export async function prepareCursorHome(home: string, force = false): Promise<void> {
  const last = lastSync.get(home);
  if (!force && last && Date.now() - last < SYNC_TTL_MS) return;
  await syncOverlay(home, { main: mainConfigHome(), shareDirs: [], isPrivate: (name) => name === "cursor" || isTemporary(name) });
  const settings = join(home, "cursor");
  await syncOverlay(settings, { main: mainCursorConfigDir(), shareDirs: ["acp-sessions", "chats"], isPrivate: (name) => CURSOR_PRIVATE.has(name) || isTemporary(name) });
  await seedCursorSettings(settings);
  lastSync.set(home, Date.now());
}

// --------------------------------------------------------------------------- Muse

/**
 * Per-account entries in Muse Code's config folder: the login (`auth.json`, which also names who is
 * signed in) and the lock `muse` takes while it writes it. Everything else there (`settings.json`,
 * `trust.json` and their locks) is the user's, shared by every account.
 */
const MUSE_PRIVATE = new Set(["auth.json", ".auth.json.lock"]);

/**
 * Creates or refreshes an added Muse account's home, which is its agents' `XDG_CONFIG_HOME`. As for
 * Cursor (see `prepareCursorHome`), their tools get that variable too, so it mirrors the daemon's own
 * (`mainConfigHome`): every entry links back except `muse/`, where `muse` keeps its login. `muse/` in
 * turn mirrors Muse's config folder (`mainMuseConfigDir`), keeping only `MUSE_PRIVATE` per account.
 * Sessions, memory and caches are in `$XDG_DATA_HOME/muse`, which stays shared.
 */
export async function prepareMuseHome(home: string, force = false): Promise<void> {
  const last = lastSync.get(home);
  if (!force && last && Date.now() - last < SYNC_TTL_MS) return;
  await syncOverlay(home, { main: mainConfigHome(), shareDirs: [], isPrivate: (name) => name === "muse" || isTemporary(name) });
  await syncOverlay(join(home, "muse"), { main: mainMuseConfigDir(), shareDirs: [], isPrivate: (name) => MUSE_PRIVATE.has(name) || isTemporary(name) });
  lastSync.set(home, Date.now());
}

// --------------------------------------------------------------------------- Pi

/** Checks a base URL typed by the user: http(s), no query or fragment, no trailing slash. */
export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Enter the base URL as a URL, like https://api.example.com");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("The base URL must start with http:// or https://");
  if (url.username || url.password) throw new Error("Put credentials in the key field, not in the base URL");
  if (url.search || url.hash) throw new Error("The base URL can't have a query or fragment");
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/** Keys shorter than this get no hint: their last four characters would give away too much of them. */
export const KEY_HINT_MIN_LENGTH = 12;

/**
 * An added Pi account's own settings, kept by ZeroSub in its home (mode 600): the Anthropic API key
 * and base URL it uses, and its proxy. Pi never reads it; `auth.json` and `models.json` are made
 * from it (see `preparePiHome`), and the proxy goes to the account's sessions as environment
 * variables (see `PiAdapter.env`).
 */
export const PI_ACCOUNT_FILE = "zerosub.json";

/** Whether `home` holds a Pi account: its key, base URL and proxy are in its account file. */
export async function piHomeHoldsAccount(home: string): Promise<boolean> {
  return (await lstat(join(home, PI_ACCOUNT_FILE)).catch(() => null))?.isFile() === true;
}

export interface PiAccount {
  key: string | null;
  baseUrl: string | null;
  proxy: string | null;
}

/**
 * Entries of Pi's agent directory an added account keeps to itself: its sign-ins (`auth.json`) and
 * where its Anthropic requests go (`models.json`), both made here, Pi's model catalog cache, which
 * it fills from the providers it can reach with its own key, ZeroSub's own file, and locks and
 * scratch files. Settings, sessions, extensions, skills, prompts and the rest are shared.
 */
function piPrivate(name: string): boolean {
  return (
    name === PI_ACCOUNT_FILE ||
    name === "zerosub.env" ||
    name.startsWith("auth.json") ||
    name.startsWith("models.json") ||
    name.startsWith("models-store.json") ||
    name.endsWith(".lock") ||
    isTemporary(name)
  );
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The account's own settings; empty ones for a home without the file (or one that doesn't parse). */
export async function readPiAccount(home: string): Promise<PiAccount> {
  return piAccountFrom(await readJsonObject(join(home, PI_ACCOUNT_FILE)));
}

/**
 * The account's settings to start an agent with. Unlike `readPiAccount`, a folder without a readable
 * `zerosub.json` throws instead of reading as empty: the folder is being moved (renamed away while
 * Pi's processes are checked) or is gone, and an agent started from empty settings would run without
 * the account's proxy, and keep running that way.
 */
export async function readPiAccountForAgents(home: string): Promise<PiAccount> {
  const value = await readJsonObject(join(home, PI_ACCOUNT_FILE));
  if (!value) throw new Error(`${home} has no readable ${PI_ACCOUNT_FILE} (it may be moving)`);
  return piAccountFrom(value);
}

function piAccountFrom(value: Record<string, unknown> | null): PiAccount {
  return { key: stringOrNull(value?.key), baseUrl: stringOrNull(value?.baseUrl), proxy: stringOrNull(value?.proxy) };
}

async function writePiAccount(home: string, account: PiAccount): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const value: Json = {};
  if (account.key) value.key = account.key;
  if (account.baseUrl) value.baseUrl = account.baseUrl;
  if (account.proxy) value.proxy = account.proxy;
  await writeJsonAtomically(join(home, PI_ACCOUNT_FILE), value);
}

/**
 * The account's `auth.json`: the API keys the CLI login keeps for other providers (OpenRouter's,
 * say), which are safe to copy, and the account's own Anthropic key in place of any the CLI login
 * has. Subscription sign-ins (OAuth) aren't copied: each copy would refresh its token on its own,
 * and the first refresh would leave the other with a spent one. Pi uses a stored key before any in
 * the environment, so the daemon's `ANTHROPIC_API_KEY` can't take this one's place; the key is
 * stored escaped (see `piLiteral`) so Pi reads it as it was typed.
 */
export function piAuth(main: unknown, key: string | null): Json {
  const auth: Json = {};
  if (isObject(main)) {
    for (const [provider, entry] of Object.entries(main)) {
      if (provider !== "anthropic" && isObject(entry) && entry.type === "api_key") auth[provider] = entry;
    }
  }
  if (key) auth.anthropic = { type: "api_key", key: piLiteral(key) };
  return auth;
}

/**
 * `value` written so Pi reads it back unchanged. Pi resolves a stored key as config: one starting
 * with `!` is run as a shell command, and `$NAME` or `${NAME}` is filled in from the environment, so
 * a key containing either would be run or changed (and one that came out empty would fall back to
 * the environment's key). In Pi's syntax `$$` stands for `$`, and `$!` for `!`.
 */
export function piLiteral(value: string): string {
  const escaped = value.split("$").join("$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

/**
 * What else in a `models.json` provider entry would send another key or token along, or in its
 * place, or send the requests elsewhere (`oauth` takes each model's own base URL).
 */
const PI_OVERRIDING_AUTH = ["apiKey", "headers", "authHeader", "oauth"];

/** A model entry (`models[]`) or override (`modelOverrides`) with `keys` taken out. */
function without(entry: unknown, keys: readonly string[]): unknown {
  if (!isObject(entry)) return entry;
  const copy: Json = { ...entry };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * The account's `models.json`: the CLI login's, with Anthropic's requests sent to the account's base
 * URL (Pi's built-in one, `https://api.anthropic.com`, when it has none) and nothing in Anthropic's
 * entry that would send another key or extra headers, or send a model's requests elsewhere. In Pi a
 * model's own `baseUrl` and `headers` (`models[]`) outrank the provider's, and an override's
 * `headers` (`modelOverrides`) are added to its requests, so those are taken out of Anthropic's
 * models too: otherwise that model would carry the account's key to wherever the CLI login sends
 * it. Everything else (other providers, the rest of each model) stays as it is.
 */
export function piModels(main: unknown, baseUrl: string | null): Json {
  const models: Json = isObject(main) ? { ...main } : {};
  const providers: Json = isObject(models.providers) ? { ...models.providers } : {};
  const anthropic: Json = isObject(providers.anthropic) ? { ...providers.anthropic } : {};
  for (const key of [...PI_OVERRIDING_AUTH, "baseUrl"]) delete anthropic[key];
  if (Array.isArray(anthropic.models)) anthropic.models = anthropic.models.map((model) => without(model, ["baseUrl", "headers"]));
  if (isObject(anthropic.modelOverrides)) {
    anthropic.modelOverrides = Object.fromEntries(Object.entries(anthropic.modelOverrides).map(([id, entry]) => [id, without(entry, ["headers"])]));
  }
  if (baseUrl) anthropic.baseUrl = baseUrl;
  if (Object.keys(anthropic).length > 0) providers.anthropic = anthropic;
  else delete providers.anthropic;
  if (Object.keys(providers).length > 0) models.providers = providers;
  else delete models.providers;
  return models;
}

/** Main's `models.json` files that didn't parse, so each is only logged once. */
const unreadablePiModels = new Set<string>();

/** Writes `value` to `path` unless it already holds exactly that. */
async function writeIfChanged(path: string, value: unknown): Promise<void> {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  const current = await lstat(path).catch(() => null);
  if (current?.isFile() && (await readFile(path, "utf8").catch(() => null)) === next) return;
  await writeJsonAtomically(path, value);
}

async function syncPiFiles(home: string): Promise<void> {
  const account = await readPiAccount(home);
  const mainDir = mainPiDir();
  const mainAuth = await readPiOwnObject(join(mainDir, "auth.json"));
  await writeIfChanged(join(home, "auth.json"), piAuth(mainAuth, account.key));
  const modelsPath = join(mainDir, "models.json");
  let mainModels: unknown = {};
  try {
    mainModels = (await readPiOwnJson(modelsPath, true)) ?? {};
    unreadablePiModels.delete(modelsPath);
  } catch {
    // Still written, so the account's key never goes to a base URL it wasn't set up with.
    if (!unreadablePiModels.has(modelsPath)) console.warn(`[ZeroSub] ${modelsPath} doesn't parse; added Pi accounts don't get its models until it's fixed`);
    unreadablePiModels.add(modelsPath);
  }
  await writeIfChanged(join(home, "models.json"), piModels(mainModels, account.baseUrl));
}

/** Main's `settings.json` files that didn't parse, so each is only logged once. */
const unreadablePiSettings = new Set<string>();

/**
 * The account's `settings.json`. Without a proxy of its own it's a link to the CLI login's, like
 * the other shared entries. With one it's the CLI login's settings with `httpProxy` set to the
 * proxy, so Pi started on the account's folder anywhere else (`PI_CODING_AGENT_DIR=<folder> pi` in
 * a terminal, say) goes through it too, as long as its environment names no proxy (Pi only fills
 * the proxy variables in from `httpProxy` when they're unset). It's remade from the CLI login's at
 * every sync, so what Pi writes to it there doesn't last. A home ZeroSub made is the only kind a
 * Pi account has, so the generated file is replaced by the link again once the proxy goes; while
 * the CLI login has no settings to link to, it stays with `httpProxy` taken out.
 */
async function syncPiSettings(home: string, proxy: string | null): Promise<void> {
  const target = join(home, "settings.json");
  const current = await lstat(target).catch(() => null);
  const mainSettings = join(mainPiDir(), "settings.json");
  if (proxy) {
    let main: unknown;
    try {
      main = await readPiOwnJson(mainSettings);
      unreadablePiSettings.delete(mainSettings);
    } catch {
      if (!unreadablePiSettings.has(mainSettings)) console.warn(`[ZeroSub] ${mainSettings} isn't valid JSON; added Pi accounts with a proxy keep the rest of their settings as they were until it's fixed`);
      unreadablePiSettings.add(mainSettings);
      // The rest stays as it was, but never the proxy: the account's may have changed since.
      if (current?.isFile()) main = await readJsonObject(target);
    }
    // Written over the link, never through it: the CLI login's settings stay as they are.
    await writeIfChanged(target, { ...(isObject(main) ? main : {}), httpProxy: proxy });
    return;
  }
  if (!current?.isFile()) return;
  const real = await realpath(mainSettings).catch(() => null);
  if (!real) {
    // The CLI login has none to share, so the file stays, without the proxy that was the account's:
    // Pi started on this folder would otherwise still go through it.
    const own = await readJsonObject(target);
    if (own && "httpProxy" in own) {
      const { httpProxy: _gone, ...rest } = own;
      await writeIfChanged(target, rest);
    }
    return;
  }
  await unlink(target);
  await symlink(real, target);
}

/**
 * Brings an added Pi account's home in step with the CLI login's agent directory: shared entries
 * linked, `auth.json` and `models.json` made from it and the account's own settings. `wanted`, if
 * given, is asked once the home's lock is held: a home whose account has gone since the caller
 * looked is left as it is.
 */
export function preparePiHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    const last = lastSync.get(home);
    if (!force && last && Date.now() - last < SYNC_TTL_MS) return;
    const { proxy } = await readPiAccount(home);
    await syncPiSettings(home, proxy);
    const isPrivate = (name: string) => piPrivate(name) || (proxy !== null && name === "settings.json");
    await syncOverlay(home, { main: mainPiDir(), shareDirs: ["sessions"], isPrivate });
    await syncPiFiles(home);
    lastSync.set(home, Date.now());
  });
}

/** The account's API settings with the key reduced to a hint (its last four characters, or empty for a short key); null without a key. */
export async function readPiAccountApi(home: string): Promise<ApiSummary | null> {
  const { key, baseUrl } = await readPiAccount(home);
  if (!key) return null;
  return { keyHint: key.length >= KEY_HINT_MIN_LENGTH ? key.slice(-4) : "", baseUrl };
}

/**
 * Stores a Pi account's Anthropic key (`null` keeps the current one) and base URL, then remakes its
 * `auth.json` and `models.json`. A kept key only goes where it went before: sending it somewhere new
 * takes typing it again, so nobody can point it at a new address without knowing it. `wanted` as for `stillWanted`.
 */
export function writePiAccountApi(home: string, config: { key: string | null; baseUrl: string | null }, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    const previous = await readPiAccount(home);
    const key = config.key?.trim() || previous.key;
    if (!key) throw new Error("Enter the API key");
    const baseUrl = config.baseUrl?.trim() ? normalizeBaseUrl(config.baseUrl) : null;
    if (!config.key?.trim() && previous.baseUrl !== baseUrl) throw new Error("Enter the key again to use it with a different base URL");
    await writePiAccount(home, { ...previous, key, baseUrl });
    await syncPiFiles(home);
  });
}

/**
 * Sets (or clears, with `null`) a Pi account's proxy, for its sessions started afterwards (see
 * `PiAdapter.env`). `wanted` as for `stillWanted`. `inherited` says which proxy the account would go
 * through without one of its own, for a key that clearing it would send there in the clear.
 */
export function writePiAccountProxy(
  home: string,
  proxy: string | null,
  wanted?: () => Promise<boolean>,
  inherited?: (baseUrl: string | null) => Promise<{ proxy: string; from: string } | null>,
): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    const previous = await readPiAccount(home);
    // Without its own, the account goes through the proxy it inherits: a plain-http:// key would then
    // cross that one in the clear, as through a new one of its own, to this machine too (`inherited`
    // is null where the no-proxy list keeps the base URL direct; see `crossesInheritedProxy`).
    if (!proxy && previous.proxy && previous.key && plainHttp(previous.baseUrl)) {
      const next = await inherited?.(previous.baseUrl);
      if (next) {
        throw new Error(
          `This account sends its key over plain http://, and without its own proxy it would go through ${maskProxy(next.proxy)} (${next.from}), which could read it. Switch to an https:// base URL first, or keep this proxy.`,
        );
      }
    }
    // As with a new base URL, a key is never sent somewhere new: over plain http:// a proxy reads it.
    if (proxy && proxy !== previous.proxy) {
      if (previous.key && sentInTheClear(previous.baseUrl)) {
        throw new Error(
          "This account sends its key over plain http://, which a proxy can read. To use a new proxy, remove the account and add it again with its key and the proxy, or switch to an https:// base URL.",
        );
      }
      const exposed = await clearTextProviders(false);
      if (exposed.length > 0) {
        throw new Error(
          `Pi's own models.json sends the API key for ${exposed.join(", ")} over plain http://, and every Pi account gets that key, so a proxy could read it. Use https:// there, or a gateway on this machine, before setting a proxy.`,
        );
      }
    }
    await writePiAccount(home, { ...previous, proxy });
    await syncPiSettings(home, proxy);
  });
}

/**
 * The variables Pi takes each of its own providers' key from when it has none stored
 * (`getApiKeyEnvVars` in pi-ai): every name any version from 1.4.0 on reads, as a name an older or
 * newer Pi doesn't read only refuses a proxy it could have allowed. 1.5.1 added
 * `qwen-token-plan-individual-cn`; the per-plan Qwen variables come after 1.5.2 (on Pi's main
 * branch, not released yet). Anthropic's are in `PI_ANTHROPIC_CREDENTIAL_ENV`.
 */
const PI_KEY_ENV: Readonly<Record<string, string | readonly string[]>> = {
  "github-copilot": "COPILOT_GITHUB_TOKEN",
  "ant-ling": "ANT_LING_API_KEY",
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-individual-cn": ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  openai: "OPENAI_API_KEY",
  azure: "AZURE_OPENAI_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  google: "GEMINI_API_KEY",
  "google-vertex": "GOOGLE_CLOUD_API_KEY",
  groq: "GROQ_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  xai: "XAI_API_KEY",
  typesafe: "TYPESAFE_API_KEY",
  radius: "RADIUS_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  "vercel-ai-gateway": "AI_GATEWAY_API_KEY",
  zai: "ZAI_API_KEY",
  "zai-coding-cn": "ZAI_CODING_CN_API_KEY",
  mistral: "MISTRAL_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "minimax-cn": "MINIMAX_CN_API_KEY",
  moonshotai: "MOONSHOT_API_KEY",
  "moonshotai-cn": "MOONSHOT_API_KEY",
  huggingface: "HF_TOKEN",
  fireworks: "FIREWORKS_API_KEY",
  together: "TOGETHER_API_KEY",
  baseten: "BASETEN_API_KEY",
  opencode: "OPENCODE_API_KEY",
  "opencode-go": "OPENCODE_API_KEY",
  "kimi-coding": "KIMI_API_KEY",
  meta: "META_API_KEY",
  "cloudflare-workers-ai": "CLOUDFLARE_API_KEY",
  "cloudflare-ai-gateway": "CLOUDFLARE_API_KEY",
  xiaomi: "XIAOMI_API_KEY",
  "xiaomi-token-plan-cn": "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "xiaomi-token-plan-ams": "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "xiaomi-token-plan-sgp": "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
};

/**
 * The variables that give Pi's own login something of Anthropic's to send: a key or token, headers
 * the SDK adds to every request, or the federation rule Pi gets a token for when it has no key.
 */
const PI_ANTHROPIC_CREDENTIAL_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_FEDERATION_RULE_ID"];

/**
 * Providers that Pi's own `models.json` sends over plain http:// through the proxy (to another
 * machine for an added account's, see `sentInTheClear`; for the login's, anywhere the no-proxy list
 * doesn't keep direct, see `crossesInheritedProxy`), for the provider or any of its models, along
 * with a credential a proxy could then read: an entry in the CLI login's `auth.json`, an `apiKey`,
 * `headers` or `authHeader` in its `models.json` (for the provider, a model or an override), or a key
 * in the environment Pi starts with (the daemon's, under the Pi provider's `env` in Paseo's config).
 *
 * For an added account's proxy these are the credentials every account gets from the CLI login: its
 * `auth.json` API keys (see `piAuth`; its sign-ins aren't copied) and everything but Anthropic's, which
 * the account has its own of (see `piModels`). For the proxy of Pi's own login (`login`) it's whatever
 * that login sends: Anthropic's too, and its sign-ins. There a `models.json` that doesn't parse is
 * refused, as nothing can be told from it; an added account gets none of it (see `syncPiFiles`).
 */
export async function clearTextProviders(login: boolean): Promise<string[]> {
  const auth = (await readPiOwnObject(join(mainPiDir(), "auth.json"))) ?? {};
  const modelsPath = join(mainPiDir(), "models.json");
  let models: unknown;
  try {
    models = await readPiOwnJson(modelsPath, true);
  } catch {
    if (login) throw new Error(`${modelsPath} doesn't parse, so ZeroSub can't tell whether a key there would cross the proxy over plain http://. Fix it before setting a proxy.`);
  }
  const providers = isObject(models) && isObject(models.providers) ? models.providers : {};
  const env: Record<string, string | undefined> = { ...process.env, ...providerEnv("pi") };
  const inEnv = (name: string) => (name === "anthropic" ? PI_ANTHROPIC_CREDENTIAL_ENV : [PI_KEY_ENV[name] ?? []].flat()).some((key) => env[key]?.trim());
  // The login's proxy is also `httpProxy` in Pi's own settings, which a `pi` run from a terminal
  // applies without ZeroSub's no-proxy list, and Pi adds none of its own: so for the login, this
  // machine's addresses count too unless the no-proxy list keeps them direct.
  const clear = (value: unknown) => typeof value === "string" && (login ? crossesInheritedProxy(value, env) : sentInTheClear(value));
  // Set to something: an empty key or header list, or `authHeader: false`, sends nothing.
  const set = (value: unknown) => (isObject(value) ? Object.keys(value).length > 0 : value !== undefined && value !== null && value !== false && value !== "");
  const carries = (entry: unknown) => isObject(entry) && ["apiKey", "headers", "authHeader"].some((key) => set(entry[key]));
  return Object.entries(providers)
    .filter(([name, config]) => {
      if ((name === "anthropic" && !login) || !isObject(config)) return false;
      const list = Array.isArray(config.models) ? config.models.filter(isObject) : [];
      const overrides = isObject(config.modelOverrides) ? Object.values(config.modelOverrides) : [];
      const entry = auth[name];
      const stored = isObject(entry) && (login || entry.type === "api_key");
      const shared = stored || inEnv(name) || carries(config) || overrides.some(carries);
      // A model sends what the provider carries, plus its own headers, to its own base URL or the provider's.
      return list.some((model) => clear(model.baseUrl ?? config.baseUrl) && (shared || carries(model))) || (clear(config.baseUrl) && shared);
    })
    .map(([name]) => name);
}

/**
 * Whether requests to `baseUrl` would cross a proxy ZeroSub gives an added account unencrypted:
 * plain http:// to anywhere but the hosts that always stay direct (`REQUIRED_NO_PROXY`, which
 * ZeroSub puts in that account's no-proxy list; see `proxyVariables`). For a proxy Pi takes itself,
 * see `crossesInheritedProxy`.
 */
export function sentInTheClear(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return url.protocol === "http:" && !(REQUIRED_NO_PROXY as readonly string[]).includes(host);
  } catch {
    return false;
  }
}

/** Whether `baseUrl` is plain http://, which any proxy it goes through can read. */
export function plainHttp(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).protocol === "http:";
  } catch {
    return false;
  }
}

/** Where Anthropic's API and sign-in live; a proxy set for Pi must not be gone around for them. */
const PI_ANTHROPIC_DOMAINS = ["anthropic.com", "claude.ai", "claude.com"];

/**
 * The no-proxy list ZeroSub gives a Pi agent it sends through a proxy: the one in `env`, the agent's
 * environment otherwise, without anything that would send Anthropic's traffic, or `baseHost`'s, past
 * the proxy (`*`, or an entry like `.com`; see `withoutDomains`), plus this machine's addresses.
 */
export function piAgentNoProxy(env: Record<string, string | undefined>, baseHost: string | null = null): string {
  return withRequiredNoProxy(withoutDomains(noProxyFromEnv(env), baseHost ? [...PI_ANTHROPIC_DOMAINS, baseHost] : PI_ANTHROPIC_DOMAINS));
}

/**
 * Whether a Pi process goes straight to `target` past a proxy it inherits. Only when both no-proxy
 * lists keep it direct: the one in `env`, as a `pi` run from a terminal reads it (as undici does:
 * `no_proxy` wherever it's set, even empty, else `NO_PROXY`), and the one ZeroSub gives its agents
 * (`piAgentNoProxy`), which drops `*` and entries like `.com`.
 */
export function piKeepsDirect(target: string, env: Record<string, string | undefined>): boolean {
  return bypassesProxy(env.no_proxy ?? env.NO_PROXY ?? null, target) && bypassesProxy(piAgentNoProxy(env), target);
}

/**
 * Whether requests to `baseUrl` would cross a proxy Pi takes from `httpProxy` or the environment
 * (`env`, the one Pi starts with) unencrypted: plain http:// that the no-proxy lists don't keep
 * direct (see `piKeepsDirect`). Pi adds nothing to the list a `pi` from a terminal reads, and undici,
 * which Pi sends its requests with, keeps no host direct without it, this machine included.
 */
export function crossesInheritedProxy(baseUrl: string | null, env: Record<string, string | undefined> = { ...process.env, ...providerEnv("pi") }): boolean {
  return baseUrl !== null && plainHttp(baseUrl) && !piKeepsDirect(baseUrl, env);
}
