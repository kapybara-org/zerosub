import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { FAMILIES, type Family } from "../shared/model";
import { dataDir, mainClaudeDir } from "./paths";
import { rememberProviderEnvs } from "./provider-env";

type PaseoApi = PluginHandlerContext["paseo"];

export const ANTIGRAVITY_GATEWAY_ENV = [
  "AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  "AGY_LLM_GATEWAY_MODELS", "AGY_LLM_GATEWAY_HEADERS",
] as const;

export const ANTIGRAVITY_AUTH_ENV = [
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
  ...ANTIGRAVITY_GATEWAY_ENV,
] as const;

/**
 * Environment keys that mean a provider entry brings its own credentials or endpoint. Such entries
 * (API keys, Bedrock/Vertex, a proxy, a hand-made config dir) are left exactly as configured, except
 * a Claude entry whose only one is a config folder, with `routeClaudeConfigDirs` on (see `ownClaudeMain`).
 */
const OWN_AUTH_KEYS: Record<Family, readonly string[]> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "OPENAI_BASE_URL"],
  // Pi keeps every sign-in in its agent directory, and a key stored there outranks one in the
  // environment, so only a directory of the entry's own means it isn't Pi's usual login.
  pi: ["PI_CODING_AGENT_DIR"],
  // Grok's own home, auth file, environment login, API keys, an external auth command, customer SSO,
  // or another chat endpoint: any of them means the entry isn't signed in with `~/.grok`'s login.
  grok: [
    "GROK_HOME",
    "GROK_AUTH",
    "GROK_AUTH_PATH",
    "XAI_API_KEY",
    "GROK_CODE_XAI_API_KEY",
    "GROK_DEPLOYMENT_KEY",
    "GROK_AUTH_PROVIDER_COMMAND",
    "GROK_AUTH_PROVIDER_ACCESS_TOKEN",
    "GROK_OIDC_ISSUER",
    "GROK_OIDC_CLIENT_ID",
    "GROK_OIDC_AUDIENCE",
    "GROK_OIDC_SCOPES",
    "GROK_CLI_CHAT_PROXY_BASE_URL",
  ],
  // An API key or session token (cursor-agent saves either as its login), another endpoint, or a
  // login or settings folder of the entry's own: any of them means it isn't the usual Cursor login.
  antigravity: ["HOME", "USERPROFILE", ...ANTIGRAVITY_AUTH_ENV],
  cursor: [
    "CURSOR_API_KEY",
    "CURSOR_AUTH_TOKEN",
    "CURSOR_API_ENDPOINT",
    "XDG_CONFIG_HOME",
    "CURSOR_CONFIG_DIR",
  ],
  // An API key (`muse` takes it over the stored login) or a config folder of the entry's own, where
  // `muse` keeps its login (`muse/auth.json`): either means it isn't the usual Muse login.
  muse: ["META_API_KEY", "XDG_CONFIG_HOME"],
};

/**
 * Families Paseo has a provider of its own for. Grok and Cursor only run as custom ACP providers (see
 * `ACP_COMMANDS`). Muse Code is Paseo's built-in `muse` provider (`muse serve`, not ACP).
 */
const BUILT_IN: readonly Family[] = ["claude", "codex", "pi", "antigravity", "muse"];

/**
 * Agents Paseo runs as custom ACP providers (and custom ACP profiles for built-in providers such as
 * Antigravity), by the binary a provider entry runs (its base name) and the arguments that make it
 * the agent:
 * - Grok Build: `grok` or `grok-<version>`, with `agent` then `stdio` (options between), as in Paseo's
 *   catalog entry `["grok", "agent", "stdio"]`. Not one that joins a shared leader (`--leader`): the
 *   leader's sessions run on whichever login started it.
 * - Cursor: `cursor-agent` (never the generic `agent` alias; Linux only, so no `.exe` or `.cmd`), with
 *   `acp`, as in Paseo's catalog entry `["cursor-agent", "acp"]`. Not one given its own API key or
 *   endpoint (`--api-key`, `-e`/`--endpoint`).
 * - Antigravity: `agy` or `agy-<version>`, with `acp`, as in `["agy", "acp", ...]`. Not one given its
 *   own directories or endpoint (`--gemini-dir`, `--gemini_dir`, `--app-data-dir`, `--app_data_dir`,
 *   `--cli_dir_name`, `--cloud_code_endpoint`, `--use_stubby_auth`).
 */
const ACP_COMMANDS: Partial<Record<Family, { binary: RegExp; args(args: readonly string[]): boolean }>> = {
  grok: {
    binary: /^grok(?:-\d[\w.]*)?(?:\.exe)?$/i,
    args: (args) => {
      const agent = args.indexOf("agent");
      return agent >= 0 && args.indexOf("stdio", agent + 1) >= 0 && !args.includes("--leader");
    },
  },
  cursor: {
    binary: /^cursor-agent$/,
    args: (args) => args.includes("acp") && !args.some((arg) => /^(?:--api-key|-e|--endpoint)(?:=|$)/.test(arg)),
  },
  antigravity: {
    binary: /^agy(?:-\d[\w.]*)?(?:\.exe)?$/i,
    args: (args) =>
      args.includes("acp") &&
      !args.some((arg) => /^--(?:gemini[-_]dir|app[-_]data[-_]dir|cli_dir_name|cloud_code_endpoint|use_stubby_auth)(?:=|$)/.test(arg)),
  },
};

function matchesAcpCommand(family: Family, command: unknown): string | null {
  const spec = ACP_COMMANDS[family];
  if (!spec || !Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string")) return null;
  const [binary, ...args] = command as string[];
  if (!binary || !spec.binary.test(basename(binary)) || !spec.args(args)) return null;
  return binary;
}

function hasOwnAntigravityCommand(entry: Record<string, unknown> | undefined): boolean {
  const command = entry?.command;
  if (command === undefined) return false;
  return matchesAcpCommand("antigravity", command) === null;
}

const isFamily = (id: unknown): id is Family => typeof id === "string" && (FAMILIES as readonly string[]).includes(id);

export function bringsOwnAuth(family: Family, env: Record<string, unknown> | undefined): boolean {
  if (!env) return false;
  return OWN_AUTH_KEYS[family].some((key) => typeof env[key] === "string" && env[key] !== "");
}

/**
 * Whether Claude providers with a config folder of their own can be routed here: on Linux, where
 * Claude Code keeps an account home's sign-in in a file in it. On macOS it's in the Keychain, and
 * Windows is untested.
 */
export function claudeMainsSupported(): boolean {
  return process.platform === "linux";
}

/** Account homes, as the service last saw them (see `setAccountHomes`): never a config folder of an entry's own. */
let accountHomes: ReadonlySet<string> = new Set();
/** Bumped when `accountHomes` changes, so `FamilyResolver` reads the config again. */
let accountHomesVersion = 0;

/** Tells which folders are accounts' homes (where each is now, and where it's moving): see `ownClaudeMain`. */
export function setAccountHomes(homes: Iterable<string>): void {
  const next = new Set([...homes].map((home) => resolve(home)));
  if (next.size === accountHomes.size && [...next].every((home) => accountHomes.has(home))) return;
  accountHomes = next;
  accountHomesVersion += 1;
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether `path` is a folder; false when it can't be looked at (EACCES, ELOOP and the like), not only when it's missing. */
function isFolder(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function isInside(path: string, folder: string): boolean {
  const inside = relative(folder, path);
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

/**
 * The Claude config folder a provider entry gives its sessions, when that's all it brings of its own
 * (see `OWN_AUTH_KEYS`): its `CLAUDE_CONFIG_DIR`, an absolute path to a folder that's there. With
 * `routeClaudeConfigDirs` on, ZeroSub routes such an entry over the same accounts as the CLI's, each
 * account running from a home of its own in that folder (see `prepareClaudeMainHome`), so the entry
 * keeps its MCP servers, settings and history.
 *
 * Never a folder that is an account's home, or holds ZeroSub's `settings.account.json` (which every
 * account home of its own gets), or anything in ZeroSub's own folder: an entry pointing there pins
 * that account, and is left as configured. Nor one whose `settings.json` signs in another way (one
 * of `OWN_AUTH_KEYS` in its `env`, or an `apiKeyHelper`), or doesn't read. Null for all of these, and
 * off Linux (see `claudeMainsSupported`).
 */
export function ownClaudeMain(entry: Record<string, unknown> | undefined): string | null {
  if (!claudeMainsSupported()) return null;
  const env = asRecord(entry?.env);
  const dir = env?.CLAUDE_CONFIG_DIR;
  if (typeof dir !== "string" || !isAbsolute(dir.trim())) return null;
  if (signsInOtherwise(env)) return null;
  const path = resolve(dir.trim());
  if (!isFolder(path)) return null;
  const real = realOrSame(path);
  const ours = [dataDir(), realOrSame(dataDir())];
  if ([path, real].some((candidate) => accountHomes.has(candidate) || ours.some((folder) => isInside(candidate, folder)))) return null;
  if ([...accountHomes].some((home) => realOrSame(home) === real)) return null;
  if (existsSync(join(path, "settings.account.json"))) return null;
  const settingsFile = join(path, "settings.json");
  if (existsSync(settingsFile)) {
    let settings: Record<string, unknown> | undefined;
    try {
      settings = asRecord(JSON.parse(readFileSync(settingsFile, "utf8")));
    } catch {
      return null;
    }
    if (!settings || "apiKeyHelper" in settings || signsInOtherwise(asRecord(settings.env))) return null;
  }
  return path;
}

/** Whether `env` holds a Claude credential setting other than a config folder (see `OWN_AUTH_KEYS`). */
function signsInOtherwise(env: Record<string, unknown> | undefined): boolean {
  return OWN_AUTH_KEYS.claude.some((key) => key !== "CLAUDE_CONFIG_DIR" && typeof env?.[key] === "string" && env[key] !== "");
}

/** Whether ZeroSub leaves an entry of `family` as configured: it brings its own credentials (see `OWN_AUTH_KEYS`). */
function leftAlone(family: Family, entry: Record<string, unknown> | undefined, options: FamilyOptions): boolean {
  if (!bringsOwnAuth(family, asRecord(entry?.env))) return false;
  return !(options.claudeMains && family === "claude" && ownClaudeMain(entry));
}

/** `claudeMains`: route Claude entries with a config folder of their own (see `ownClaudeMain`). */
export interface FamilyOptions {
  claudeMains?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringValues(record: Record<string, unknown> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(record ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** The families matched by command (see `ACP_COMMANDS`), in the order they're tried. */
const ACP_FAMILIES = Object.keys(ACP_COMMANDS) as Family[];

/**
 * The binary a provider entry runs, when it's `family`'s agent over ACP (see `ACP_COMMANDS`):
 * `extends: "acp"`, not disabled, and a command whose binary and arguments are that agent's. Null for
 * anything else.
 */
export function acpCommand(family: Family, entry: Record<string, unknown> | undefined): string | null {
  if (!entry || entry.extends !== "acp" || entry.enabled === false) return null;
  return matchesAcpCommand(family, entry.command);
}

/** The Grok binary a provider entry runs (see `ACP_COMMANDS`), or null. */
export function grokCommand(entry: Record<string, unknown> | undefined): string | null {
  return acpCommand("grok", entry);
}

/**
 * Whether a provider entry starts its CLI inside a sandbox, through the `sandbox-run` wrapper that
 * the Workspace Sandbox plugin writes into its `<provider>-sandbox` profiles. Account homes are host
 * folders the sandbox doesn't have, so pointing such a session at one signs it out.
 */
function runsInSandbox(entry: Record<string, unknown> | undefined): boolean {
  const command = entry?.command;
  if (!Array.isArray(command)) return false;
  const [binary] = command as unknown[];
  return typeof binary === "string" && basename(binary) === "sandbox-run";
}

/**
 * Maps Paseo provider IDs to the family they run on: the built-in `claude`, `codex`, `pi`,
 * `antigravity` and `muse` providers, custom profiles that extend them without their own credentials and don't
 * run in a sandbox (see `runsInSandbox`), and custom ACP providers that run Grok Build, Cursor's agent
 * or Antigravity (see `ACP_COMMANDS`) without their own credentials.
 */
export function familiesFromConfig(providers: Record<string, unknown> | undefined, options: FamilyOptions = {}): Record<string, Family> {
  const result: Record<string, Family> = {};
  const entries = providers ?? {};
  for (const family of BUILT_IN) {
    const entry = asRecord(entries[family]);
    if (family === "antigravity" && (entry?.enabled === false || hasOwnAntigravityCommand(entry))) continue;
    if (family === "muse" && entry?.enabled === false) continue;
    if (!entry || !leftAlone(family, entry, options)) result[family] = family;
  }
  for (const [id, value] of Object.entries(entries)) {
    if (isFamily(id)) continue;
    const entry = asRecord(value);
    const base = entry?.extends;
    if (!isFamily(base)) continue;
    if (leftAlone(base, entry, options) || runsInSandbox(entry)) continue;
    if (base === "antigravity" && (!(base in result) || entry?.enabled === false || hasOwnAntigravityCommand(entry))) continue;
    result[id] = base;
  }
  for (const family of ACP_FAMILIES) {
    for (const [id, value] of Object.entries(entries)) {
      if (id in result || (isFamily(id) && id !== family)) continue;
      const entry = asRecord(value);
      if (acpCommand(family, entry) && !leftAlone(family, entry, options)) result[id] = family;
    }
  }
  return result;
}

/**
 * The Claude config folder of each routed entry that has one of its own (see `ownClaudeMain`), by
 * provider ID. One that is the CLI's own folder isn't listed: its sessions run as the CLI's do.
 */
export function claudeMainsFromConfig(providers: Record<string, unknown> | undefined, routed: Readonly<Record<string, Family>>): Record<string, string> {
  const mains: Record<string, string> = {};
  for (const [id, family] of Object.entries(routed)) {
    if (family !== "claude") continue;
    const main = ownClaudeMain(asRecord(providers?.[id]));
    if (main && main !== mainClaudeDir()) mains[id] = main;
  }
  return mains;
}

/** The `routeClaudeConfigDirs` preference; off until the service reads the preferences. */
let claudeMains = false;
/** What `claudeMainsFromConfig` said at the last `FamilyResolver.resolve` that read the config. */
let mains: Record<string, string> | null = null;
/**
 * The string values of the `env` Paseo starts the sessions of each entry routed for a config folder of
 * its own with, the CLI's own folder included, by provider ID, read with them.
 */
let mainEnvs: Record<string, Record<string, string>> = {};

/**
 * Sets the `routeClaudeConfigDirs` preference (see `ownClaudeMain`); a change is read at the next
 * `resolve`, and until then no folder is known, as none was read with the new value.
 */
export function setClaudeMains(on: boolean): void {
  if (on !== claudeMains) mains = null;
  claudeMains = on;
}

/** The config folder of its own `provider` runs Claude in (see `claudeMainsFromConfig`), as last resolved. */
export function claudeMainOf(provider: string): string | null {
  return mains?.[provider] ?? null;
}

/**
 * Every config folder of its own a provider entry runs Claude in, as last resolved; null until the
 * config has been read, so nothing is taken to be unused before then.
 */
export function claudeMainDirs(): string[] | null {
  return mains && [...new Set(Object.values(mains))];
}

/**
 * The `env` of every provider entry that runs Claude in `main` (see `claudeMainOf`), as last resolved:
 * Paseo starts those entries' sessions with it, so a proxy set there carries what they send. A custom
 * entry's is its own over the built-in `claude` entry's, as Paseo merges them, whether or not ZeroSub
 * routes that one.
 */
export function claudeMainEnvs(main: string): Array<Record<string, string>> {
  return Object.entries(mains ?? {}).filter(([, dir]) => dir === main).map(([id]) => mainEnvs[id] ?? {});
}

/**
 * The `env` Paseo starts `provider`'s sessions with, when the config folder of its own it's routed for
 * is the CLI's (see `claudeMainsFromConfig`), as last resolved; null for any other provider. Those
 * sessions run from each account's own home, as `claude`'s do, but with that env, so a proxy set there
 * carries what they send too (see `claudeMainEnvs`).
 */
export function claudeCliFolderEnv(provider: string): Record<string, string> | null {
  return claudeMainOf(provider) ? null : (mainEnvs[provider] ?? null);
}

const CACHE_MS = 30_000;

/** Reads provider profiles from the daemon config, cached briefly because session opens are hot. */
export class FamilyResolver {
  private cache: { at: number; value: Record<string, Family>; claudeMains: boolean; homes: number } | null = null;

  async resolve(paseo: PaseoApi): Promise<Record<string, Family>> {
    const fresh = this.cache && this.cache.claudeMains === claudeMains && this.cache.homes === accountHomesVersion;
    if (this.cache && fresh && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    let value: Record<string, Family>;
    try {
      const { config } = await paseo.config.get();
      const providers = asRecord(config.providers);
      value = familiesFromConfig(providers, { claudeMains });
      rememberProviderEnvs(value, providers);
      mains = claudeMainsFromConfig(providers, value);
      const envOf = (id: string) => stringValues(asRecord(asRecord(providers?.[id])?.env));
      // Routed though it brings a config folder of its own (see `leftAlone`), the CLI's included, which `mains` leaves out.
      const own = Object.keys(value).filter((id) => value[id] === "claude" && bringsOwnAuth("claude", envOf(id)));
      mainEnvs = Object.fromEntries(own.map((id) => [id, id === "claude" ? envOf(id) : { ...envOf("claude"), ...envOf(id) }]));
    } catch (error) {
      console.warn("[ZeroSub] could not read provider config; using built-in providers only", describe(error));
      value = Object.fromEntries(BUILT_IN.map((family) => [family, family]));
    }
    this.cache = { at: Date.now(), value, claudeMains, homes: accountHomesVersion };
    return value;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
