import { statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { FAMILIES, type Family } from "../shared/model";
import { mainClaudeDir } from "./paths";
import { rememberProviderEnvs } from "./provider-env";

type PaseoApi = PluginHandlerContext["paseo"];

export const ANTIGRAVITY_AUTH_ENV = [
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "AGY_ADC_AUTH", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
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
};

/**
 * Families Paseo has a provider of its own for. Grok and Cursor only run as custom ACP providers (see
 * `ACP_COMMANDS`).
 */
const BUILT_IN: readonly Family[] = ["claude", "codex", "pi", "antigravity"];

function hasOwnAntigravityCommand(entry: Record<string, unknown> | undefined): boolean {
  const command = entry?.command;
  if (command === undefined) return false;
  if (!Array.isArray(command) || typeof command[0] !== "string" || !command.every((arg) => typeof arg === "string")) return true;
  return !/^agy(?:-\d[\w.]*)?(?:\.exe)?$/i.test(basename(command[0])) ||
    !command.includes("acp") ||
    command.some((arg) => typeof arg === "string" && /^--(?:gemini[-_]dir|app[-_]data[-_]dir|cli_dir_name|cloud_code_endpoint|use_stubby_auth)(?:=|$)/.test(arg));
}

const isFamily = (id: unknown): id is Family => typeof id === "string" && (FAMILIES as readonly string[]).includes(id);

export function bringsOwnAuth(family: Family, env: Record<string, unknown> | undefined): boolean {
  if (!env) return false;
  return OWN_AUTH_KEYS[family].some((key) => typeof env[key] === "string" && env[key] !== "");
}

/**
 * The Claude config folder a provider entry gives its sessions, when that's all it brings of its own
 * (see `OWN_AUTH_KEYS`): its `CLAUDE_CONFIG_DIR`, an absolute path to a folder that's there. With
 * `routeClaudeConfigDirs` on, ZeroSub routes such an entry over the same accounts as the CLI's, each account
 * running from a home of its own in that folder (see `prepareClaudeMainHome`), so the entry keeps
 * its MCP servers, settings and history. Null for anything else, and on macOS and Windows, where
 * Claude Code keeps a sign-in in the Keychain or Credential Manager rather than in the folder.
 */
export function ownClaudeMain(entry: Record<string, unknown> | undefined): string | null {
  if (process.platform === "darwin" || process.platform === "win32") return null;
  const env = asRecord(entry?.env);
  const dir = env?.CLAUDE_CONFIG_DIR;
  if (typeof dir !== "string" || !isAbsolute(dir.trim())) return null;
  if (OWN_AUTH_KEYS.claude.some((key) => key !== "CLAUDE_CONFIG_DIR" && typeof env?.[key] === "string" && env[key] !== "")) return null;
  const path = resolve(dir.trim());
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : null;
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

/**
 * Agents Paseo runs only as custom ACP providers, by the binary a provider entry runs (its base name)
 * and the arguments that make it the agent:
 * - Grok Build: `grok` or `grok-<version>`, with `agent` then `stdio` (options between), as in Paseo's
 *   catalog entry `["grok", "agent", "stdio"]`. Not one that joins a shared leader (`--leader`): the
 *   leader's sessions run on whichever login started it.
 * - Cursor: `cursor-agent` (never the generic `agent` alias; Linux only, so no `.exe` or `.cmd`), with
 *   `acp`, as in Paseo's catalog entry `["cursor-agent", "acp"]`. Not one given its own API key or
 *   endpoint (`--api-key`, `-e`/`--endpoint`).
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
};

/** The families matched by command (see `ACP_COMMANDS`), in the order they're tried. */
const ACP_FAMILIES = Object.keys(ACP_COMMANDS) as Family[];

/**
 * The binary a provider entry runs, when it's `family`'s agent over ACP (see `ACP_COMMANDS`):
 * `extends: "acp"`, not disabled, and a command whose binary and arguments are that agent's. Null for
 * anything else.
 */
export function acpCommand(family: Family, entry: Record<string, unknown> | undefined): string | null {
  const spec = ACP_COMMANDS[family];
  if (!spec || !entry || entry.extends !== "acp" || entry.enabled === false) return null;
  const command = entry.command;
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string")) return null;
  const [binary, ...args] = command as string[];
  if (!binary || !spec.binary.test(basename(binary)) || !spec.args(args)) return null;
  return binary;
}

/** The Grok binary a provider entry runs (see `ACP_COMMANDS`), or null. */
export function grokCommand(entry: Record<string, unknown> | undefined): string | null {
  return acpCommand("grok", entry);
}

/**
 * Maps Paseo provider IDs to the family they run on: the built-in `claude`, `codex` and `pi`
 * providers, custom profiles that extend them without their own credentials, and custom ACP providers
 * that run Grok Build or Cursor's agent (see `ACP_COMMANDS`) without their own credentials.
 */
export function familiesFromConfig(providers: Record<string, unknown> | undefined, options: FamilyOptions = {}): Record<string, Family> {
  const result: Record<string, Family> = {};
  const entries = providers ?? {};
  for (const family of BUILT_IN) {
    const entry = asRecord(entries[family]);
    if (family === "antigravity" && (entry?.enabled === false || hasOwnAntigravityCommand(entry))) continue;
    if (!entry || !leftAlone(family, entry, options)) result[family] = family;
  }
  for (const [id, value] of Object.entries(entries)) {
    if (isFamily(id)) continue;
    const entry = asRecord(value);
    const base = entry?.extends;
    if (!isFamily(base)) continue;
    if (leftAlone(base, entry, options)) continue;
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
/** What `claudeMainsFromConfig` said at the last `FamilyResolver.resolve`. */
let mains: Record<string, string> = {};

/** Sets the `routeClaudeConfigDirs` preference (see `ownClaudeMain`); a change is read at the next `resolve`. */
export function setClaudeMains(on: boolean): void {
  claudeMains = on;
}

/** The config folder of its own `provider` runs Claude in (see `claudeMainsFromConfig`), as last resolved. */
export function claudeMainOf(provider: string): string | null {
  return mains[provider] ?? null;
}

/** Every config folder of its own a provider entry runs Claude in, as last resolved. */
export function claudeMainDirs(): string[] {
  return [...new Set(Object.values(mains))];
}

const CACHE_MS = 30_000;

/** Reads provider profiles from the daemon config, cached briefly because session opens are hot. */
export class FamilyResolver {
  private cache: { at: number; value: Record<string, Family>; claudeMains: boolean } | null = null;

  async resolve(paseo: PaseoApi): Promise<Record<string, Family>> {
    if (this.cache && this.cache.claudeMains === claudeMains && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    let value: Record<string, Family>;
    try {
      const { config } = await paseo.config.get();
      const providers = asRecord(config.providers);
      value = familiesFromConfig(providers, { claudeMains });
      rememberProviderEnvs(value, providers);
      mains = claudeMainsFromConfig(providers, value);
    } catch (error) {
      console.warn("[ZeroSub] could not read provider config; using built-in providers only", describe(error));
      value = Object.fromEntries(BUILT_IN.map((family) => [family, family]));
    }
    this.cache = { at: Date.now(), value, claudeMains };
    return value;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
