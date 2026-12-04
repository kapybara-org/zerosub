import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferences } from "../shared/preferences";
import { ClaudeAdapter } from "./claude";
import { absentPi } from "./fakes.test-support";
import { FamilyResolver, claudeMainOf, claudeMainsFromConfig, familiesFromConfig, ownClaudeMain, setClaudeMains } from "./families";
import { claudeMainHome, prepareClaudeHome, prepareClaudeMainHome, pruneClaudeMainHomes, setShareMcpSignIns } from "./homes";
import { providerEnv, rememberProviderEnvs } from "./provider-env";
import { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore, type StoredAccount } from "./state";

// A Claude provider entry with a config folder of its own (another set of MCP servers, say) is routed
// over the same accounts as the CLI's when `routeClaudeConfigDirs` is on: each account runs from a
// home of its own in that folder, built as its home in the CLI's folder is, with its own sign-in.

const KEYS = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const linuxOnly = process.platform === "darwin" || process.platform === "win32";

let root: string;
let main: string;
let scope: string;
let other: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-claude-mains-")));
  main = join(root, "main");
  scope = join(root, "scopes", "a");
  other = join(root, "scopes", "b");
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = main;
  delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  for (const dir of [main, scope, other]) await mkdir(dir, { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  setShareMcpSignIns(false);
  setClaudeMains(false);
  rememberProviderEnvs({}, undefined);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const write = (path: string, value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const login = (token: string, expiresAt: number) => ({ accessToken: `access-${token}`, refreshToken: `refresh-${token}`, expiresAt, scopes: ["user:inference", "user:profile"] });
const mcp = (server: string, token: string, expiresAt: number) => ({ serverName: server, serverUrl: `https://${server}.example`, accessToken: token, expiresAt });

/** An added account's home, signed in, with settings of its own, as `prepareClaudeHome` keeps it. */
async function account(id: string, token = "a"): Promise<string> {
  const home = join(root, "paseo", "zerosub", "homes", id);
  await mkdir(home, { recursive: true });
  await write(join(home, ".credentials.json"), { claudeAiOauth: login(token, 1_000) });
  await write(join(home, ".claude.json"), { oauthAccount: { emailAddress: `${id}@example.com` }, userID: "u1", mcpServers: {} });
  await write(join(home, "settings.account.json"), { env: { ACCOUNT_ONLY: "1" } });
  await prepareClaudeHome(home, true);
  return home;
}

/** A config folder of its own: its MCP servers, settings and instructions. */
async function folder(dir: string, name: string): Promise<void> {
  await write(join(dir, ".claude.json"), { mcpServers: { [name]: { url: `https://${name}.example` } }, theme: name, oauthAccount: { emailAddress: "folder@example.com" } });
  await write(join(dir, "settings.json"), { model: name, permissions: { allow: [`Bash(${name})`] } });
  await writeFile(join(dir, "CLAUDE.md"), `# ${name}\n`);
}

describe.skipIf(linuxOnly)("which Claude provider entries have a config folder of their own", () => {
  it("is one whose only credential setting is an absolute CLAUDE_CONFIG_DIR that's a folder", () => {
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: scope } })).toBe(scope);
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: `${scope}/` } })).toBe(scope);
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: "relative/claude" } })).toBeNull();
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: join(root, "missing") } })).toBeNull();
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
      expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, [key]: "1" } })).toBeNull();
    }
  });

  it("is routed only with the preference on, which is off by default; an entry with a key or base URL never is", () => {
    expect(preferences.schema.parse({}).routeClaudeConfigDirs).toBe(false);
    const providers = {
      claude: {},
      "claude-a": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope } },
      "claude-cli": { extends: "claude", env: { CLAUDE_CONFIG_DIR: main } },
      "claude-key": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, ANTHROPIC_API_KEY: "sk-own" } },
      "claude-relay": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, ANTHROPIC_BASE_URL: "https://relay.example" } },
    };
    const claude = (routed: Record<string, string>) => Object.keys(routed).filter((id) => routed[id] === "claude");
    expect(claude(familiesFromConfig(providers))).toEqual(["claude"]);
    const routed = familiesFromConfig(providers, { claudeMains: true });
    expect(claude(routed)).toEqual(["claude", "claude-a", "claude-cli"]);
    // The CLI's own folder is no other main: its sessions run as `claude`'s do.
    expect(claudeMainsFromConfig(providers, routed)).toEqual({ "claude-a": scope });
  });

  it("never gives ZeroSub's own calls for an account the built-in entry's config folder", async () => {
    setClaudeMains(true);
    await new FamilyResolver().resolve(paseoWith({ claude: { env: { CLAUDE_CONFIG_DIR: scope, HTTPS_PROXY: "http://provider:1" } } }));
    expect(claudeMainOf("claude")).toBe(scope);
    expect(providerEnv("claude")).toEqual({ HTTPS_PROXY: "http://provider:1" });
  });
});

describe("an account's home in a config folder of its own", () => {
  it("links that folder's entries, not the CLI's, and keeps its MCP servers and settings with the account's identity and overrides", async () => {
    await folder(main, "cli");
    await folder(scope, "scope");
    const primary = await account("claude-a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);

    expect(home).toBe(claudeMainHome(scope, "claude-a"));
    expect(home.startsWith(join(root, "paseo", "zerosub", "mains"))).toBe(true);
    expect(await readlink(join(home, "CLAUDE.md"))).toBe(join(scope, "CLAUDE.md"));
    expect(await readlink(join(home, "projects"))).toBe(join(scope, "projects"));

    const config = await read(join(home, ".claude.json"));
    expect(config.mcpServers).toEqual({ scope: { url: "https://scope.example" } });
    expect(config.theme).toBe("scope");
    // Who it is comes from the account, never from the folder's own login.
    expect(config.oauthAccount).toEqual({ emailAddress: "claude-a@example.com" });

    const settings = await read(join(home, "settings.json"));
    expect(settings).toMatchObject({ model: "scope", permissions: { allow: ["Bash(scope)"] }, env: { ACCOUNT_ONLY: "1" } });

    // The account's home in the CLI's folder is where it always was, with the CLI's folder's entries.
    expect(await readlink(join(primary, "CLAUDE.md"))).toBe(join(main, "CLAUDE.md"));
    expect((await read(join(primary, ".claude.json"))).mcpServers).toEqual({ cli: { url: "https://cli.example" } });
  });

  it("holds the account's own sign-in, and the CLI login's for the CLI login", async () => {
    const primary = await account("claude-a", "a");
    await write(join(main, ".credentials.json"), { claudeAiOauth: login("cli", 1_000) });
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);
    const cli = await prepareClaudeMainHome(scope, "claude-main", null);
    expect((await read(join(home, ".credentials.json"))).claudeAiOauth).toEqual(login("a", 1_000));
    expect((await read(join(cli, ".credentials.json"))).claudeAiOauth).toEqual(login("cli", 1_000));
    expect((await lstat(join(home, ".credentials.json"))).mode & 0o777).toBe(0o600);
  });

  it("carries a token refreshed in one folder back to the account, and from there to its home in another", async () => {
    const primary = await account("claude-a", "a");
    const inA = await prepareClaudeMainHome(scope, "claude-a", primary);
    const inB = await prepareClaudeMainHome(other, "claude-a", primary);

    // Claude Code refreshes the token in folder A's home, and saves an MCP sign-in of that folder's beside it.
    await write(join(inA, ".credentials.json"), { claudeAiOauth: login("refreshed", 9_000), mcpOAuth: { "a|1": mcp("a", "a-token", 5_000) } });
    await prepareClaudeMainHome(scope, "claude-a", primary);
    await prepareClaudeMainHome(other, "claude-a", primary);

    expect((await read(join(primary, ".credentials.json"))).claudeAiOauth).toEqual(login("refreshed", 9_000));
    expect((await read(join(inB, ".credentials.json"))).claudeAiOauth).toEqual(login("refreshed", 9_000));
    // Only the sign-in travels: folder A's MCP sign-in stays there.
    expect((await read(join(primary, ".credentials.json"))).mcpOAuth).toBeUndefined();
    expect((await read(join(inB, ".credentials.json"))).mcpOAuth).toBeUndefined();
    expect((await read(join(inA, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "a-token", 5_000) });
  });

  it("takes a newer sign-in of the account over an older refresh, and a sign-out too", async () => {
    const primary = await account("claude-a", "a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);
    await write(join(primary, ".credentials.json"), { claudeAiOauth: login("again", 20_000) });
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect((await read(join(home, ".credentials.json"))).claudeAiOauth).toEqual(login("again", 20_000));

    await write(join(home, ".credentials.json"), { claudeAiOauth: login("again", 20_000), mcpOAuth: { "a|1": mcp("a", "a-token", 5_000) } });
    await write(join(primary, ".credentials.json"), {});
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect(await read(join(home, ".credentials.json"))).toEqual({ mcpOAuth: { "a|1": mcp("a", "a-token", 5_000) } });
  });

  it("waits while Claude Code is writing either credential store", async () => {
    const primary = await account("claude-a", "a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);
    await write(join(primary, ".credentials.json"), { claudeAiOauth: login("again", 20_000) });
    await mkdir(join(home, ".storage-write.lock"));
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect((await read(join(home, ".credentials.json"))).claudeAiOauth).toEqual(login("a", 1_000));
    await rm(join(home, ".storage-write.lock"), { recursive: true });
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect((await read(join(home, ".credentials.json"))).claudeAiOauth).toEqual(login("again", 20_000));
  });

  it.skipIf(process.platform === "darwin")("shares MCP sign-ins with its own folder only, never with another folder or the CLI's", async () => {
    setShareMcpSignIns(true);
    const primary = await account("claude-a", "a");
    await write(join(main, ".credentials.json"), { claudeAiOauth: login("cli", 1_000), mcpOAuth: { "cli|1": mcp("cli", "cli-token", 5_000) } });
    await write(join(scope, ".credentials.json"), { claudeAiOauth: login("folder", 1_000), mcpOAuth: { "a|1": mcp("a", "a-token", 5_000) } });
    await write(join(other, ".credentials.json"), { claudeAiOauth: login("folder-b", 1_000), mcpOAuth: { "a|1": mcp("a", "b-token", 4_000) } });
    await prepareClaudeHome(primary, true);
    const inA = await prepareClaudeMainHome(scope, "claude-a", primary);
    const inB = await prepareClaudeMainHome(other, "claude-a", primary);

    expect((await read(join(inA, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "a-token", 5_000) });
    expect((await read(join(inB, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "b-token", 4_000) });
    expect((await read(join(other, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "b-token", 4_000) });
    expect((await read(join(primary, ".credentials.json"))).mcpOAuth).toEqual({ "cli|1": mcp("cli", "cli-token", 5_000) });
    expect((await read(join(main, ".credentials.json"))).mcpOAuth).toEqual({ "cli|1": mcp("cli", "cli-token", 5_000) });
    // The folders' own logins are never touched.
    expect((await read(join(scope, ".credentials.json"))).claudeAiOauth).toEqual(login("folder", 1_000));
  });

  it("goes with its account", async () => {
    const primary = await account("claude-a");
    await writeFile(join(scope, "CLAUDE.md"), "# scope\n");
    const kept = await prepareClaudeMainHome(scope, "claude-main", null);
    const gone = await prepareClaudeMainHome(scope, "claude-a", primary);
    await pruneClaudeMainHomes(new Set(["claude-main"]));
    expect(await lstat(gone).catch(() => null)).toBeNull();
    expect((await lstat(kept))?.isDirectory()).toBe(true);
    // Only the links went from the folder's side: what they pointed at stays.
    expect(await readFile(join(scope, "CLAUDE.md"), "utf8")).toBe("# scope\n");
    expect((await lstat(join(scope, "projects")))?.isDirectory()).toBe(true);
  });

  it("refuses an account ID that isn't a plain name", () => {
    expect(() => claudeMainHome(scope, "../claude-a")).toThrow();
  });
});

/** The daemon config's `providers`, as a plugin reads it. */
function paseoWith(providers: Record<string, unknown>) {
  return { config: { get: async () => ({ config: { providers } }) } } as unknown as Parameters<FamilyResolver["resolve"]>[0];
}

describe.skipIf(linuxOnly)("routing an agent of a provider with a config folder of its own", () => {
  const EARLIER = new Date(Date.now() - 60_000).toISOString();
  const stored = (id: string, home: string | null): StoredAccount => ({
    id, family: "claude", label: id, autoLabel: false, kind: home ? "managed" : "main", auth: "subscription", home,
    email: null, plan: null, organization: null, identity: id, signedIn: true, disabled: false,
    limitedUntil: null, limitKind: null, limitedAt: null, modelLimits: {}, createdAt: EARLIER,
  });

  async function setUp(on: boolean) {
    await folder(scope, "scope");
    const primary = await account("claude-a", "a");
    const store = new StateStore(join(root, "paseo", "zerosub", "state.json"));
    await store.update((draft) => {
      draft.accounts.push(stored("claude-main", null), stored("claude-a", primary));
      draft.defaults.claude = "claude-a";
    });
    const providers = {
      claude: {},
      "claude-a": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope } },
      "claude-key": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, ANTHROPIC_API_KEY: "sk-own" } },
    };
    const service = new Service({ claude: new ClaudeAdapter(), codex: { ...absentPi(), family: "codex" }, pi: absentPi() }, store, new FamilyResolver(), new Reopener());
    service.setPreferences(preferences.schema.parse({ routeClaudeConfigDirs: on }));
    const paseo = {
      ...paseoWith(providers),
      agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, provider: "claude", status: "idle", labels: {} } }) }) },
    };
    const open = (agentId: string, provider: string) =>
      service.onSessionOpen({ agentId, provider, reason: "create", purpose: "interactive", env: { KEEP: "1", ...(provider === "claude" ? {} : { CLAUDE_CONFIG_DIR: scope }) } } as never, { paseo } as never);
    return { service, primary, open };
  }

  it("runs the agent from its account's home in the entry's folder, and leaves the CLI's and a keyed entry's as before", async () => {
    const { service, primary, open } = await setUp(true);
    const own = claudeMainHome(scope, "claude-a");
    expect((await open("agent-1", "claude-a"))?.env).toMatchObject({ CLAUDE_CONFIG_DIR: own, CLAUDE_SECURESTORAGE_CONFIG_DIR: own, KEEP: "1" });
    expect((await read(join(own, ".credentials.json"))).claudeAiOauth).toEqual(login("a", 1_000));
    expect((await open("agent-2", "claude"))?.env).toMatchObject({ CLAUDE_CONFIG_DIR: primary, CLAUDE_SECURESTORAGE_CONFIG_DIR: primary });
    expect(await open("agent-3", "claude-key")).toBeUndefined();
    await service.stop();
  });

  it("leaves the entry as configured with the preference off", async () => {
    const { service, open } = await setUp(false);
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    expect(await lstat(join(root, "paseo", "zerosub", "mains")).catch(() => null)).toBeNull();
    await service.stop();
  });
});
