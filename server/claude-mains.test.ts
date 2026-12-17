import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferences } from "../shared/preferences";
import type { EnvPatch, FamilyAdapter, Identity, LoginHandle } from "./adapter";
import { absentPi } from "./fakes.test-support";
import { FamilyResolver, claudeMainOf, claudeMainsFromConfig, familiesFromConfig, ownClaudeMain, setAccountHomes, setClaudeMains } from "./families";
import {
  claudeClearTextProxy,
  claudeMainHome,
  claudeMainSignedIn,
  claudeMainsOnDisk,
  hasClaudeMainHome,
  moveHome,
  prepareClaudeHome,
  prepareClaudeMainHome,
  pruneClaudeMainHomes,
  readAccountApi,
  readAccountProxy,
  setShareMcpSignIns,
  UNUSED_MAIN_KEEP_MS,
  writeAccountApi,
  writeAccountProxy,
} from "./homes";
import { writeMainProxy } from "./main-proxy";
import { providerEnv, rememberProviderEnvs } from "./provider-env";
import { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore, type StoredAccount } from "./state";

// A Claude provider entry with a config folder of its own (another set of MCP servers, say) is routed
// over the same accounts as the CLI's when `routeClaudeConfigDirs` is on: each account runs from a
// home of its own in that folder, built as its home in the CLI's folder is, and signed in there by
// itself as the same account. Never a copy of the account's sign-in.

const KEYS = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const notLinux = process.platform !== "linux";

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
  setAccountHomes([]);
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
/** What Claude Code writes in place of a sign-in whose refresh was refused (invalid_grant). */
const dead = (token: string) => ({ ...login(token, 1_000), accessToken: "", refreshToken: "", expiresAt: 0 });
const mcp = (server: string, token: string, expiresAt: number) => ({ serverName: server, serverUrl: `https://${server}.example`, accessToken: token, expiresAt });

/** An added account's home, signed in, with settings of its own, as `prepareClaudeHome` keeps it. */
async function account(id: string, token = "a"): Promise<string> {
  const home = join(root, "paseo", "zerosub", "homes", id);
  await mkdir(home, { recursive: true });
  await write(join(home, ".credentials.json"), { claudeAiOauth: login(token, 1_000) });
  await write(join(home, ".claude.json"), { oauthAccount: { emailAddress: `${id}@example.com` }, customApiKeyResponses: { approved: ["k"] }, mcpServers: {} });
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

/**
 * Claude Code signing `as` in in `home` (`claude auth login` there): its token, and who it is in
 * `.claude.json`. The account whose home it is, as `stored` names it, unless given.
 */
async function signIn(home: string, token: string, as = `org|${basename(home)}@example.com`): Promise<void> {
  await write(join(home, ".credentials.json"), { claudeAiOauth: login(token, 9_000) });
  const [organizationUuid, emailAddress] = as.split("|");
  const config = await read(join(home, ".claude.json")).catch(() => ({}));
  await write(join(home, ".claude.json"), { ...config, oauthAccount: { emailAddress, organizationUuid } });
}

/** Whether the account is signed in for `dir` as itself, as `stored` names it. */
const signedInFor = (dir: string, id: string) => claudeMainSignedIn(dir, id, `org|${id}@example.com`);

describe.skipIf(notLinux)("which Claude provider entries have a config folder of their own", () => {
  it("is one whose only credential setting is an absolute CLAUDE_CONFIG_DIR that's a folder", () => {
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: scope } })).toBe(scope);
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: `${scope}/` } })).toBe(scope);
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: "relative/claude" } })).toBeNull();
    expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: join(root, "missing") } })).toBeNull();
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
      expect(ownClaudeMain({ extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, [key]: "1" } })).toBeNull();
    }
  });

  it("is never a folder whose settings.json signs in another way, or doesn't read", async () => {
    await write(join(scope, "settings.json"), { env: { ANTHROPIC_API_KEY: "sk-folder" } });
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: scope } })).toBeNull();
    await write(join(scope, "settings.json"), { apiKeyHelper: "/bin/key" });
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: scope } })).toBeNull();
    await writeFile(join(scope, "settings.json"), "{ not json");
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: scope } })).toBeNull();
    await write(join(scope, "settings.json"), { model: "opus", env: { HTTPS_PROXY: "http://proxy:1" } });
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: scope } })).toBe(scope);
  });

  it("is never an account's home, wherever it is, nor anything in ZeroSub's folder: an entry pointing there pins that account", async () => {
    const home = await account("claude-a");
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: home } })).toBeNull();
    // An account's home kept elsewhere, and known only from the registry.
    const kept = join(root, "kept", "claude-b");
    await mkdir(kept, { recursive: true });
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: kept } })).toBe(kept);
    setAccountHomes([kept]);
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: kept } })).toBeNull();
    const inside = join(root, "paseo", "zerosub", "mains");
    await mkdir(inside, { recursive: true });
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: inside } })).toBeNull();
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

  it("follows the preference at once, even with the config read moments ago", async () => {
    const resolver = new FamilyResolver();
    const paseo = paseoWith({ "claude-a": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope } } });
    expect((await resolver.resolve(paseo))["claude-a"]).toBeUndefined();
    setClaudeMains(true);
    expect((await resolver.resolve(paseo))["claude-a"]).toBe("claude");
    expect(claudeMainOf("claude-a")).toBe(scope);
    // Learning the folder is an account's home also counts at once.
    setAccountHomes([scope]);
    expect((await resolver.resolve(paseo))["claude-a"]).toBeUndefined();
  });

  it("routes the built-in entry's own folder too, and never gives ZeroSub's own calls for an account that folder", async () => {
    setClaudeMains(true);
    const routed = await new FamilyResolver().resolve(paseoWith({ claude: { env: { CLAUDE_CONFIG_DIR: scope, HTTPS_PROXY: "http://provider:1" } } }));
    expect(routed.claude).toBe("claude");
    expect(claudeMainOf("claude")).toBe(scope);
    expect(providerEnv("claude")).toEqual({ HTTPS_PROXY: "http://provider:1" });
  });

  it("leaves an entry whose folder can't be looked at as configured, and routes every other entry as before", async () => {
    // A link to itself can't be looked at (ELOOP), as a folder in another user's home can't (EACCES).
    const loop = join(root, "loop");
    await symlink(loop, loop);
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: loop } })).toBeNull();
    setClaudeMains(true);
    const routed = await new FamilyResolver().resolve(
      paseoWith({
        claude: { env: { ANTHROPIC_API_KEY: "sk-own" } },
        "claude-a": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope } },
        "claude-loop": { extends: "claude", env: { CLAUDE_CONFIG_DIR: loop } },
        "codex-team": { extends: "codex" },
      }),
    );
    expect(routed.claude).toBeUndefined();
    expect(routed["claude-loop"]).toBeUndefined();
    expect(routed["claude-a"]).toBe("claude");
    expect(routed["codex-team"]).toBe("codex");
    expect(claudeMainOf("claude-a")).toBe(scope);
  });
});

describe("an account's home in a config folder of its own", () => {
  it("links that folder's entries, not the CLI's, and keeps its MCP servers and settings with the account's overrides", async () => {
    await folder(main, "cli");
    await folder(scope, "scope");
    const primary = await account("claude-a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);

    expect(home).toBe(claudeMainHome(scope, "claude-a"));
    expect(home.startsWith(join(root, "paseo", "zerosub", "mains"))).toBe(true);
    expect(await readlink(join(home, "CLAUDE.md"))).toBe(join(scope, "CLAUDE.md"));
    expect(await readlink(join(home, "projects"))).toBe(join(scope, "projects"));
    expect(await claudeMainsOnDisk()).toEqual([scope]);

    const config = await read(join(home, ".claude.json"));
    expect(config.mcpServers).toEqual({ scope: { url: "https://scope.example" } });
    expect(config.theme).toBe("scope");
    // Who it is signed in as is its own: never the folder's, nor copied from the account.
    expect(config.oauthAccount).toBeUndefined();
    expect(config.customApiKeyResponses).toEqual({ approved: ["k"] });

    const settings = await read(join(home, "settings.json"));
    expect(settings).toMatchObject({ model: "scope", permissions: { allow: ["Bash(scope)"] }, env: { ACCOUNT_ONLY: "1" } });

    // The account's home in the CLI's folder is where it always was, with the CLI's folder's entries.
    expect(await readlink(join(primary, "CLAUDE.md"))).toBe(join(main, "CLAUDE.md"));
    expect((await read(join(primary, ".claude.json"))).mcpServers).toEqual({ cli: { url: "https://cli.example" } });
  });

  it("follows a link in that folder that's pointed elsewhere or replaced, as a home in the CLI's folder does", async () => {
    const dotfiles = join(root, "dotfiles");
    for (const dir of ["skills-a", "skills-b"]) await mkdir(join(dotfiles, dir), { recursive: true });
    await writeFile(join(dotfiles, "CLAUDE.md"), "# dotfiles\n");
    await symlink(join(dotfiles, "skills-a"), join(scope, "skills"));
    await symlink(join(dotfiles, "CLAUDE.md"), join(scope, "CLAUDE.md"));
    const home = await prepareClaudeMainHome(scope, "claude-a", null);
    expect(await readlink(join(home, "skills"))).toBe(join(dotfiles, "skills-a"));
    expect(await readlink(join(home, "CLAUDE.md"))).toBe(join(dotfiles, "CLAUDE.md"));

    await rm(join(scope, "skills"));
    await symlink(join(dotfiles, "skills-b"), join(scope, "skills"));
    await rm(join(scope, "CLAUDE.md"));
    await writeFile(join(scope, "CLAUDE.md"), "# scope\n");
    // Past the 30-second gap between full syncs.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      await prepareClaudeMainHome(scope, "claude-a", null);
    } finally {
      vi.useRealTimers();
    }
    expect(await readlink(join(home, "skills"))).toBe(join(dotfiles, "skills-b"));
    expect(await readlink(join(home, "CLAUDE.md"))).toBe(join(scope, "CLAUDE.md"));
  });

  it("holds no copy of the account's sign-in: it's signed in only once signed in there itself", async () => {
    const primary = await account("claude-a", "a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);
    expect(await lstat(join(home, ".credentials.json")).catch(() => null)).toBeNull();
    expect(await signedInFor(scope, "claude-a")).toBe(false);

    await signIn(home, "scope-grant");
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    expect((await read(join(home, ".credentials.json"))).claudeAiOauth).toEqual(login("scope-grant", 9_000));
    expect((await read(join(primary, ".credentials.json"))).claudeAiOauth).toEqual(login("a", 1_000));
  });

  it("is signed in there only as the account itself, never as whoever a /login in a session there signed in", async () => {
    const home = await prepareClaudeMainHome(scope, "claude-a", null);
    await signIn(home, "grant-a");
    expect(await claudeMainSignedIn(scope, "claude-a", "org|claude-a@example.com")).toBe(true);
    // Claude named no organization for the account: its email tells.
    expect(await claudeMainSignedIn(scope, "claude-a", "personal|claude-a@example.com")).toBe(true);
    // The same person in another organization is another subscription.
    expect(await claudeMainSignedIn(scope, "claude-a", "other|claude-a@example.com")).toBe(false);
    expect(await claudeMainSignedIn(scope, "claude-a", null)).toBe(false);
    await signIn(home, "grant-b", "org|someone-else@example.com");
    expect(await signedInFor(scope, "claude-a")).toBe(false);
  });

  it("takes Claude Code's mark of a refused refresh as signed out in that home only, never anywhere else", async () => {
    const primary = await account("claude-a", "a");
    const inA = await prepareClaudeMainHome(scope, "claude-a", primary);
    const inB = await prepareClaudeMainHome(other, "claude-a", primary);
    await signIn(inA, "grant-a");
    await signIn(inB, "grant-b");
    const before = await readFile(join(primary, ".credentials.json"), "utf8");

    await write(join(inA, ".credentials.json"), { claudeAiOauth: dead("grant-a") });
    await prepareClaudeMainHome(scope, "claude-a", primary);
    await prepareClaudeMainHome(other, "claude-a", primary);
    await prepareClaudeHome(primary, true);
    expect(await signedInFor(scope, "claude-a")).toBe(false);
    expect(await signedInFor(other, "claude-a")).toBe(true);
    expect(await readFile(join(primary, ".credentials.json"), "utf8")).toBe(before);
    expect((await read(join(inB, ".credentials.json"))).claudeAiOauth).toEqual(login("grant-b", 9_000));

    // The account's own home marked the same way changes nothing in its homes elsewhere either.
    await write(join(primary, ".credentials.json"), { claudeAiOauth: dead("a") });
    await prepareClaudeMainHome(other, "claude-a", primary);
    expect((await read(join(inB, ".credentials.json"))).claudeAiOauth).toEqual(login("grant-b", 9_000));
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
    await signIn(inA, "grant-a");
    await signIn(inB, "grant-b");
    // Past the 30-second gap between full syncs.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      await prepareClaudeMainHome(scope, "claude-a", primary);
      await prepareClaudeMainHome(other, "claude-a", primary);
    } finally {
      vi.useRealTimers();
    }

    expect((await read(join(inA, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "a-token", 5_000) });
    expect((await read(join(inB, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "b-token", 4_000) });
    expect((await read(join(other, ".credentials.json"))).mcpOAuth).toEqual({ "a|1": mcp("a", "b-token", 4_000) });
    expect((await read(join(primary, ".credentials.json"))).mcpOAuth).toEqual({ "cli|1": mcp("cli", "cli-token", 5_000) });
    // The folders' own logins are never touched.
    expect((await read(join(scope, ".credentials.json"))).claudeAiOauth).toEqual(login("folder", 1_000));
  });

  it("keeps its own sign-in when the account's home moves, and takes the account's overrides from where it is now", async () => {
    const primary = await account("claude-a", "a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);
    await signIn(home, "grant-a");
    const moved = join(root, "kept", "claude-a");
    await moveHome(primary, moved, async () => undefined);
    await write(join(moved, "settings.account.json"), { env: { MOVED: "1" } });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      await prepareClaudeMainHome(scope, "claude-a", moved);
    } finally {
      vi.useRealTimers();
    }
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    expect((await read(join(home, "settings.json"))).env).toEqual({ MOVED: "1" });
    // Its new place is an account's home: an entry pointing there pins it, as at the old place.
    setAccountHomes([moved]);
    expect(ownClaudeMain({ env: { CLAUDE_CONFIG_DIR: moved } })).toBeNull();
  });

  it("takes a change of the account's proxy or key at once, within the 30-second gap between full syncs", async () => {
    const primary = await account("claude-a");
    const home = await prepareClaudeMainHome(scope, "claude-a", primary);
    const proxied = (proxy: string) => ({ ACCOUNT_ONLY: "1", https_proxy: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, HTTP_PROXY: proxy });
    await writeAccountProxy(primary, "http://proxy-x:3128");
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect((await read(join(home, "settings.json"))).env).toMatchObject(proxied("http://proxy-x:3128"));
    await writeAccountProxy(primary, null);
    await prepareClaudeMainHome(scope, "claude-a", primary);
    expect((await read(join(home, "settings.json"))).env).toEqual({ ACCOUNT_ONLY: "1" });

    const keyed = await account("claude-key");
    const api = (key: string) => ({ keyKind: "api_key" as const, key, baseUrl: null, disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false });
    await writeAccountApi(keyed, api("sk-ant-old-00000000000000000000"));
    const keyHome = await prepareClaudeMainHome(scope, "claude-key", keyed);
    await writeAccountApi(keyed, api("sk-ant-new-11111111111111111111"));
    await prepareClaudeMainHome(scope, "claude-key", keyed);
    expect((await read(join(keyHome, "settings.json"))).env.ANTHROPIC_API_KEY).toBe("sk-ant-new-11111111111111111111");
    // Approved there too, so a session doesn't stop to ask about it.
    expect((await read(join(keyHome, ".claude.json"))).customApiKeyResponses.approved).toEqual(["k", "11111111111111111111"]);
  });

  it("goes with its account, and with its folder once no entry uses that", async () => {
    const primary = await account("claude-a");
    await writeFile(join(scope, "CLAUDE.md"), "# scope\n");
    const kept = await prepareClaudeMainHome(scope, "claude-main", null);
    const gone = await prepareClaudeMainHome(scope, "claude-a", primary);
    const elsewhere = await prepareClaudeMainHome(other, "claude-main", null);
    await pruneClaudeMainHomes(new Set(["claude-main"]));
    expect(await lstat(gone).catch(() => null)).toBeNull();
    expect((await lstat(kept))?.isDirectory()).toBe(true);
    // Only the links went from the folder's side: what they pointed at stays.
    expect(await readFile(join(scope, "CLAUDE.md"), "utf8")).toBe("# scope\n");
    expect((await lstat(join(scope, "projects")))?.isDirectory()).toBe(true);

    await rm(other, { recursive: true });
    await pruneClaudeMainHomes(new Set(["claude-main"]), new Set([scope]));
    expect((await lstat(kept))?.isDirectory()).toBe(true);
    expect(await lstat(elsewhere).catch(() => null)).toBeNull();
    expect(await claudeMainsOnDisk()).toEqual([scope]);
  });

  it("keeps a folder's homes while it's missing from the config for less than a week, and signs them out before they go", async () => {
    const home = await prepareClaudeMainHome(scope, "claude-a", null);
    await signIn(home, "grant");
    const loggedOut: string[] = [];
    const logout = async (target: string) => {
      loggedOut.push(target);
    };
    const start = Date.now();
    // A read that missed the folder (its settings.json half written, the entry renamed): nothing goes.
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set(), logout, start);
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    // Used again: the week starts over.
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set([scope]), logout, start + 1_000);
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set(), logout, start + UNUSED_MAIN_KEEP_MS);
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set(), logout, start + UNUSED_MAIN_KEEP_MS + 2_000);
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    expect(loggedOut).toEqual([]);
    // Unused for a whole week: signed out, then gone.
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set(), logout, start + 2 * UNUSED_MAIN_KEEP_MS);
    expect(loggedOut).toEqual([home]);
    expect(await lstat(home).catch(() => null)).toBeNull();
    expect(await claudeMainsOnDisk()).toEqual([]);
  });

  it("keeps a folder's homes for the week while the folder can't be looked at, and only drops them at once when it's gone", async () => {
    const home = await prepareClaudeMainHome(scope, "claude-a", null);
    await signIn(home, "grant");
    const loggedOut: string[] = [];
    const logout = async (target: string) => {
      loggedOut.push(target);
    };
    // A link to itself on its path can't be looked at (ELOOP), as a mount that's away can't (EIO, ESTALE).
    const scopes = join(root, "scopes");
    await rm(scopes, { recursive: true });
    await symlink(scopes, scopes);
    const start = Date.now();
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set(), logout, start);
    expect(loggedOut).toEqual([]);
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    // A file where a folder on its path was: it's gone.
    await rm(scopes);
    await writeFile(scopes, "");
    await pruneClaudeMainHomes(new Set(["claude-a"]), new Set(), logout, start + 1_000);
    expect(loggedOut).toEqual([home]);
    expect(await lstat(home).catch(() => null)).toBeNull();
  });

  it("signs a removed account's home out before deleting it, and only one signed in", async () => {
    const signed = await prepareClaudeMainHome(scope, "claude-a", null);
    const unsigned = await prepareClaudeMainHome(scope, "claude-b", null);
    await signIn(signed, "grant");
    const loggedOut: string[] = [];
    await pruneClaudeMainHomes(new Set(), new Set([scope]), async (home) => {
      loggedOut.push(home);
    });
    expect(loggedOut).toEqual([signed]);
    expect(await lstat(signed).catch(() => null)).toBeNull();
    expect(await lstat(unsigned).catch(() => null)).toBeNull();
  });

  it("refuses an account ID that isn't a plain name", () => {
    expect(() => claudeMainHome(scope, "../claude-a")).toThrow();
  });
});

/** The daemon config's `providers`, as a plugin reads it. */
function paseoWith(providers: Record<string, unknown>) {
  return { config: { get: async () => ({ config: { providers } }) } } as unknown as Parameters<FamilyResolver["resolve"]>[0];
}

describe.skipIf(notLinux)("an agent of a provider with a config folder of its own", () => {
  const EARLIER = new Date(Date.now() - 60_000).toISOString();
  const stored = (id: string, home: string | null): StoredAccount => ({
    id, family: "claude", label: id, autoLabel: false, kind: home ? "managed" : "main", auth: "subscription", home,
    email: `${id}@example.com`, plan: null, organization: null, identity: `org|${id}@example.com`, signedIn: true, disabled: false,
    limitedUntil: null, limitKind: null, limitedAt: null, modelLimits: {}, createdAt: EARLIER,
  });

  /** Claude for these tests: `claude auth login` signs `signsInAs` in, and `auth status` says who's in a home. */
  function fakeClaude(signsInAs: { identity: string }): FamilyAdapter & { loggedOut: string[] } {
    const loggedOut: string[] = [];
    return {
      ...absentPi(),
      family: "claude",
      portable: true,
      loggedOut,
      available: async () => ({ ok: true, detail: null }),
      prepareHome: (home: string) => prepareClaudeHome(home),
      env: async (home: string | null): Promise<EnvPatch> => (home ? { CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home } : { CLAUDE_CONFIG_DIR: null }),
      identity: async (home: string | null): Promise<Identity> => {
        const signedIn = home ? await lstat(join(home, ".credentials.json")).then(() => true, () => false) : true;
        return { signedIn, email: signedIn ? signsInAs.identity.split("|")[1]! : null, plan: null, organization: null, identity: signedIn ? signsInAs.identity : null };
      },
      login: async (home: string | null): Promise<LoginHandle> => {
        if (home) await signIn(home, "fresh", signsInAs.identity);
        return { progress: { step: "starting", url: null, codeUrl: null, userCode: null, message: null }, onProgress: () => undefined, submitCode: async () => undefined, cancel: () => undefined, finished: Promise.resolve({ ok: true, message: null }) };
      },
      logout: async (home: string) => {
        loggedOut.push(home);
        await rm(join(home, ".credentials.json"), { force: true });
      },
      // A failed turn is one that hit the 5-hour limit.
      detectLimit: (turn) => (turn.outcome.kind === "failed" ? { kind: "window", resetsAt: null, message: "You've hit your session limit" } : null),
    };
  }

  /**
   * `entryEnv`: more of the `claude-a` entry's own `env`, besides its folder. `claudeEnv`: the built-in
   * `claude` entry's `env`, given claude-a's home; it has none without.
   */
  async function setUp(on: boolean, signsInAs = { identity: "org|claude-a@example.com" }, entryEnv: Record<string, string> = {}, claudeEnv?: (a: string) => Record<string, string>) {
    await folder(scope, "scope");
    const a = await account("claude-a", "a");
    const b = await account("claude-b", "b");
    const store = new StateStore(join(root, "paseo", "zerosub", "state.json"));
    await store.update((draft) => {
      draft.accounts.push(stored("claude-main", null), stored("claude-a", a), stored("claude-b", b));
      draft.defaults.claude = "claude-b";
    });
    const providers = {
      claude: claudeEnv ? { env: claudeEnv(a) } : {},
      "claude-a": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, ...entryEnv } },
      "claude-key": { extends: "claude", env: { CLAUDE_CONFIG_DIR: scope, ANTHROPIC_API_KEY: "sk-own" } },
      "claude-pin": { extends: "claude", env: { CLAUDE_CONFIG_DIR: a } },
    };
    const claude = fakeClaude(signsInAs);
    const service = new Service({ claude, codex: { ...absentPi(), family: "codex" }, pi: absentPi() }, store, new FamilyResolver(), new Reopener());
    service.setPreferences(preferences.schema.parse({ routeClaudeConfigDirs: on }));
    const paseo = {
      ...paseoWith(providers),
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => ({ refresh: async () => ({ agent: { id, provider: "claude", status: "idle", labels: {} } }) }),
      },
    };
    const open = (agentId: string, provider: string, reason = "create") =>
      service.onSessionOpen({ agentId, provider, reason, purpose: "interactive", env: { KEEP: "1" } } as never, { paseo } as never);
    return { service, store, claude, paseo, a, b, open };
  }

  it("runs on an account signed in in its home there, skipping one that isn't for that provider only", async () => {
    const { service, a, b, open } = await setUp(true);
    // claude-a is signed in for the folder; claude-b, the default, isn't.
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    const own = claudeMainHome(scope, "claude-a");
    expect((await open("agent-1", "claude-a"))?.env).toMatchObject({ CLAUDE_CONFIG_DIR: own, CLAUDE_SECURESTORAGE_CONFIG_DIR: own, KEEP: "1" });
    // The plain provider still starts on the default.
    expect((await open("agent-2", "claude"))?.env).toMatchObject({ CLAUDE_CONFIG_DIR: b, CLAUDE_SECURESTORAGE_CONFIG_DIR: b });
    // An entry with a key, or pinned to an account's home, is left as configured.
    expect(await open("agent-3", "claude-key")).toBeUndefined();
    expect(await open("agent-4", "claude-pin")).toBeUndefined();
    await service.stop();
  });

  it("runs on what its folder is signed in to while no account is signed in there", async () => {
    const { service, open } = await setUp(true);
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    await service.stop();
  });

  it("is left as configured with the preference off", async () => {
    const { service, open } = await setUp(false);
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    expect(await lstat(join(root, "paseo", "zerosub", "mains")).catch(() => null)).toBeNull();
    await service.stop();
  });

  it("gets an account signed in for its folder as the same account, and shows which homes need it", async () => {
    const { service, paseo, open } = await setUp(true);
    await open("agent-0", "claude-a"); // Reads the config.
    const homes = (await service.view(paseo as never)).accounts.find((entry) => entry.id === "claude-a")?.scopeHomes;
    expect(homes).toEqual([{ folder: scope, signedIn: false }]);

    const login = await service.startLogin("claude", "browser", "claude-a", undefined, undefined, scope);
    expect(login.scope).toBe(scope);
    await vi.waitFor(async () => expect((await service.view(paseo as never)).logins.find((entry) => entry.id === login.id)?.step).toBe("done"));
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    expect((await service.view(paseo as never)).accounts.find((entry) => entry.id === "claude-a")?.scopeHomes).toEqual([{ folder: scope, signedIn: true }]);
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
    await service.stop();
  });

  it("refuses a sign-in for its folder as another account, and signs that one out there again", async () => {
    const { service, claude, paseo, open } = await setUp(true, { identity: "org|someone-else@example.com" });
    await open("agent-0", "claude-a");
    const login = await service.startLogin("claude", "browser", "claude-a", undefined, undefined, scope);
    await vi.waitFor(async () => expect((await service.view(paseo as never)).logins.find((entry) => entry.id === login.id)?.step).toBe("failed"));
    expect(claude.loggedOut).toEqual([claudeMainHome(scope, "claude-a")]);
    expect(await signedInFor(scope, "claude-a")).toBe(false);
    await expect(service.startLogin("claude", "browser", "claude-a", undefined, undefined, other)).rejects.toThrow(/No Claude provider/);
    await service.stop();
  });

  it("signs its folder's home out again when who signed in there can't be checked", async () => {
    const { service, claude, paseo, open } = await setUp(true, { identity: "org|someone-else@example.com" });
    await open("agent-0", "claude-a"); // Reads the config.
    // `claude auth status` fails once the sign-in has finished.
    claude.identity = async () => {
      throw new Error("Could not read Claude sign-in status");
    };
    const login = await service.startLogin("claude", "browser", "claude-a", undefined, undefined, scope);
    await vi.waitFor(async () => expect((await service.view(paseo as never)).logins.find((entry) => entry.id === login.id)?.step).toBe("failed"));
    expect(claude.loggedOut).toEqual([claudeMainHome(scope, "claude-a")]);
    expect((await service.view(paseo as never)).accounts.find((entry) => entry.id === "claude-a")?.scopeHomes).toEqual([{ folder: scope, signedIn: false }]);
    await service.stop();
  });

  it("never takes a sign-in there as another account for the account's, one whose check was canceled included", async () => {
    const { service, claude, paseo, open } = await setUp(true, { identity: "org|someone-else@example.com" });
    await open("agent-0", "claude-a"); // Reads the config.
    // `claude auth status` in the folder's home answers only once the sign-in has been canceled.
    const home = claudeMainHome(scope, "claude-a");
    const status = claude.identity;
    let answer = () => undefined as void;
    claude.identity = (target) => (target === home ? new Promise((resolve) => (answer = () => resolve(status(target)))) : status(target));
    const login = await service.startLogin("claude", "browser", "claude-a", undefined, undefined, scope);
    await vi.waitFor(async () => expect((await service.view(paseo as never)).logins.find((entry) => entry.id === login.id)?.step).toBe("verifying"));
    await service.cancelLogin(login.id);
    answer();
    // Left as it is (a sign-in started since may be using the home), but not taken for the account's.
    expect(claude.loggedOut).toEqual([]);
    expect(await signedInFor(scope, "claude-a")).toBe(false);
    expect((await service.view(paseo as never)).accounts.find((entry) => entry.id === "claude-a")?.scopeHomes).toEqual([{ folder: scope, signedIn: false }]);
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    await service.stop();
  });

  // Private steps of the service, reached as the daemon's own passes reach them.
  type Internals = {
    syncClaudeMainHomes(): Promise<void>;
    nextAccount(state: unknown, agentId: string, family: string, exhausted: string): { account: StoredAccount } | undefined;
    moveIdleAgentsOff(paseo: unknown, accountId: string, family: string, except: string, reason: string): Promise<void>;
    targetFor(state: unknown, agentId: string, family: string, current: string | undefined): string | undefined;
    driftReason(state: unknown, agentId: string, current: string, target: string, now: number): string;
    signedOutFor(agentId: string, accountId: string, refusal: string): Promise<boolean>;
    finishScopeLogin(session: unknown, account: StoredAccount, identity: Identity): Promise<void>;
    agentMains: Map<string, string>;
    activeAt: Map<string, number>;
    moving: Map<string, { from: string; to: string; committed: boolean }>;
  };
  const internals = (service: Service) => service as unknown as Internals;
  /**
   * `paseo` with these agents open and idle, whose reload opens the session again through the
   * session-open hook, as Paseo 0.16's does. Each reload's environment and each timeline note is kept.
   */
  const withAgents = (service: Service, paseo: object, agents: Array<{ id: string; provider: string; currentModeId?: string }>) => {
    const notes: Array<Record<string, unknown>> = [];
    const opened: Array<Record<string, unknown> | undefined> = [];
    const snapshot = (agent: { id: string; provider: string }) => ({ ...agent, status: "idle", archivedAt: null, lastUserMessageAt: new Date(Date.now() - 10 * 60_000).toISOString(), labels: {} });
    const host = {
      ...paseo,
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent: snapshot(agent) })), pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => {
          const agent = agents.find((entry) => entry.id === id);
          return {
            refresh: async () => ({ agent: agent && snapshot(agent) }),
            reload: async () => {
              const result = await service.onSessionOpen({ agentId: id, provider: agent!.provider, reason: "refresh", purpose: "interactive", env: {} } as never, { paseo: host } as never);
              opened.push(result?.env as Record<string, unknown> | undefined);
            },
            send: async () => undefined,
            timeline: { append: async (item: { data: Record<string, unknown> }) => void notes.push(item.data), refetch: async () => ({ entries: [] }) },
          };
        },
      },
    };
    return { host: host as never, notes, opened };
  };
  /** A turn of the agent ending on a limit, as Paseo reports it. */
  const hitLimit = (service: Service, paseo: unknown, agentId: string, provider: string) =>
    service.onTurnEnded({ agent: { id: agentId, provider }, turnId: null, outcome: { kind: "failed", error: { message: "limit" } }, timeline: [] } as never, { paseo } as never);
  const limited = async (store: StateStore) => (await store.read()).accounts.filter((entry) => entry.limitedUntil !== null).map((entry) => entry.id);

  it("keeps every folder's sign-ins when the preference is turned on after a read with it off", async () => {
    const { service, a, open } = await setUp(false);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    await open("agent-0", "claude-a"); // Reads the config with the preference off: no folder is routed.
    service.setPreferences(preferences.schema.parse({ routeClaudeConfigDirs: true }));
    await internals(service).syncClaudeMainHomes();
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    await service.stop();
  });

  it("fails over only to an account signed in for its folder", async () => {
    const { service, store, a, open } = await setUp(true);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    await open("agent-1", "claude-a");
    // claude-b and the CLI login are signed in, but not for this folder.
    expect(internals(service).nextAccount(await store.read(), "agent-1", "claude", "claude-a")).toBeUndefined();
    await service.stop();
  });

  it("isn't moved while no account is signed in for its folder", async () => {
    const { service, store, open } = await setUp(true);
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    expect(internals(service).targetFor(await store.read(), "agent-1", "claude", undefined)).toBeUndefined();
    await service.stop();
  });

  it("takes a dead sign-in in its folder as signed out for that folder's agents only, and moves them off it", async () => {
    const { service, store, a, b, open } = await setUp(true);
    const homeA = await prepareClaudeMainHome(scope, "claude-a", a);
    await signIn(homeA, "grant-a");
    await signIn(await prepareClaudeMainHome(scope, "claude-b", b), "grant-b");
    await open("agent-1", "claude-a");
    await write(join(homeA, ".credentials.json"), { claudeAiOauth: dead("grant-a") });
    expect(await internals(service).signedOutFor("agent-1", "claude-a", "OAuth token has expired")).toBe(true);
    const state = await store.read();
    expect(state.accounts.find((entry) => entry.id === "claude-a")?.signedIn).toBe(true);
    expect(internals(service).driftReason(state, "agent-1", "claude-a", "claude-b", Date.now())).toBe("signed_out");
    expect(internals(service).nextAccount(state, "agent-1", "claude", "claude-a")?.account.id).toBe("claude-b");
    // An agent of the plain entry still runs on claude-a.
    expect(internals(service).driftReason(state, "agent-2", "claude-a", "claude-b", Date.now())).not.toBe("signed_out");
    await service.stop();
  });

  it("forgets an agent's folder once the agent is archived", async () => {
    const { service, open } = await setUp(true);
    await open("agent-1", "claude-a");
    expect(internals(service).agentMains.has("agent-1")).toBe(true);
    await service.onAgentArchived("agent-1");
    expect(internals(service).agentMains.has("agent-1")).toBe(false);
    await service.stop();
  });

  it("doesn't sign a folder's home out for a sign-in that was canceled meanwhile", async () => {
    const { service, store, claude } = await setUp(true);
    const account = (await store.read()).accounts.find((entry) => entry.id === "claude-a")!;
    const session = { id: "s", family: "claude", accountId: "claude-a", home: claudeMainHome(scope, "claude-a"), handle: null, view: { step: "canceled" }, finishedAt: Date.now(), saving: false, scope };
    const other: Identity = { signedIn: true, email: "someone-else@example.com", plan: null, organization: null, identity: "org|someone-else@example.com" };
    await internals(service).finishScopeLogin(session, account, other);
    expect(claude.loggedOut).toEqual([]);
    await service.stop();
  });

  it("charges no account, the CLI login included, for a limit its folder's own login hits", async () => {
    const { service, store, paseo, open } = await setUp(true);
    // No account is signed in for the folder yet: the agent runs on whatever the folder is signed in to.
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    await service.onTurnStarted({ id: "agent-1", provider: "claude-a" }, { paseo } as never);
    await hitLimit(service, paseo, "agent-1", "claude-a");
    // So does one that opened before the preference was on and hasn't opened since.
    await hitLimit(service, paseo, "agent-0", "claude-a");
    expect(await limited(store)).toEqual([]);
    expect(internals(service).activeAt.has("claude-main")).toBe(false);
    await service.stop();
  });

  it("forgets the account its last session ran on once it reopens on its folder's own login", async () => {
    const { service, store, paseo, a, open } = await setUp(true);
    const home = await prepareClaudeMainHome(scope, "claude-a", a);
    await signIn(home, "grant-a");
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(home);
    expect((await store.read()).sessions["agent-1"]?.accountId).toBe("claude-a");
    // Its sign-in there dies, and no other account is signed in there: it reopens on the folder's own login.
    await write(join(home, ".credentials.json"), { claudeAiOauth: dead("grant-a") });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await open("agent-1", "claude-a", "resume")).toBeUndefined();
    expect((await store.read()).sessions["agent-1"]).toBeUndefined();
    await hitLimit(service, paseo, "agent-1", "claude-a");
    expect(await limited(store)).toEqual([]);
    await service.stop();
  });

  it("keeps a removed account's home in its folder, sign-in and all, while a session still runs on it", async () => {
    const { service, store, claude, a, open } = await setUp(true);
    const home = await prepareClaudeMainHome(scope, "claude-a", a);
    await signIn(home, "grant-a");
    await open("agent-1", "claude-a");
    // Removed during the agent's turn, which it finishes before it's moved (see `remove`).
    await store.update((draft) => {
      draft.accounts = draft.accounts.filter((entry) => entry.id !== "claude-a");
    });
    await internals(service).syncClaudeMainHomes();
    expect(claude.loggedOut).toEqual([]);
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    // Moved off it: now its home there is signed out, then deleted.
    await store.update((draft) => {
      delete draft.sessions["agent-1"];
    });
    await internals(service).syncClaudeMainHomes();
    expect(claude.loggedOut).toEqual([home]);
    expect(await lstat(home).catch(() => null)).toBeNull();
    await service.stop();
  });

  it("never makes a config folder the user deleted again, with the preference off or before the config is read", async () => {
    const { service, a } = await setUp(false);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    await rm(scope, { recursive: true });
    // Past the 30-second gap between full syncs.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      await internals(service).syncClaudeMainHomes();
      expect(await lstat(scope).catch(() => null)).toBeNull();
      // Turned on: until the config is read, no folder counts as unused, and none is made again either.
      service.setPreferences(preferences.schema.parse({ routeClaudeConfigDirs: true }));
      await internals(service).syncClaudeMainHomes();
      expect(await lstat(scope).catch(() => null)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    expect(await signedInFor(scope, "claude-a")).toBe(true);
    await service.stop();
  });

  it("moves off its folder's own login onto the CLI login once that's signed in there, never taking it to run there already", async () => {
    const { service, store, paseo, open } = await setUp(true, { identity: "org|claude-main@example.com" });
    await store.update((draft) => {
      draft.defaults.claude = "claude-main";
    });
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    const { host, notes, opened } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
    expect((await service.alignSessions(host)).reopened).toEqual([]);

    const login = await service.startLogin("claude", "browser", "claude-main", undefined, undefined, scope);
    await vi.waitFor(async () => expect((await service.view(host)).logins.find((entry) => entry.id === login.id)?.step).toBe("done"));
    expect((await service.view(host)).agents.find((entry) => entry.agentId === "agent-1")).toMatchObject({ accountId: "claude-main", pendingAccountId: null });
    expect((await service.alignSessions(host)).reopened).toEqual(["agent-1"]);
    expect(opened.map((env) => env?.CLAUDE_CONFIG_DIR)).toEqual([claudeMainHome(scope, "claude-main")]);
    expect((await store.read()).sessions["agent-1"]?.accountId).toBe("claude-main");
    // It ran on no account before: the note names none.
    expect(notes).toMatchObject([{ from: null, to: "claude-main", outcome: "switched" }]);
    await service.stop();
  });

  it("gives the CLI login's home there the CLI login's own proxy, the one its card shows, and a change of it at once", async () => {
    const { service, store, paseo, open } = await setUp(true, { identity: "org|claude-main@example.com" });
    await write(join(scope, "settings.json"), { env: { CLIENT: "a" } });
    // Set in the CLI's own settings, which ZeroSub reads as the CLI login's own proxy.
    await write(join(main, "settings.json"), { env: { HTTPS_PROXY: "http://proxy-a:3128" } });
    await store.update((draft) => {
      draft.defaults.claude = "claude-main";
    });
    await open("agent-0", "claude-a"); // Reads the config.
    const login = await service.startLogin("claude", "browser", "claude-main", undefined, undefined, scope);
    await vi.waitFor(async () => expect((await service.view(paseo as never)).logins.find((entry) => entry.id === login.id)?.step).toBe("done"));
    const home = claudeMainHome(scope, "claude-main");
    const proxied = (proxy: string) => ({ CLIENT: "a", https_proxy: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, HTTP_PROXY: proxy });
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(home);
    const env = (await read(join(home, "settings.json"))).env;
    expect(env).toMatchObject(proxied("http://proxy-a:3128"));
    // With the no-proxy list an added account's own proxy gets.
    expect(env.NO_PROXY).toContain("localhost");

    // Kept in ZeroSub instead, and changed there: the next session goes through the new one.
    await write(join(main, "settings.json"), {});
    await writeMainProxy("http://proxy-b:3128");
    await open("agent-2", "claude-a");
    expect((await read(join(home, "settings.json"))).env).toMatchObject(proxied("http://proxy-b:3128"));
    await writeMainProxy(null);
    await open("agent-3", "claude-a");
    expect((await read(join(home, "settings.json"))).env).toEqual({ CLIENT: "a" });
    await service.stop();
  });

  it("judges an agent opened before the preference was on by its folder's sign-ins, and moves it onto one signed in there", async () => {
    const { service, store, paseo, a } = await setUp(true);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    // Never routed, as the preference was off when it opened: it runs on its folder's own login. Its
    // default, claude-b, isn't signed in there, and neither is the CLI login.
    const { host, opened } = withAgents(service, paseo, [{ id: "agent-0", provider: "claude-a" }]);
    expect((await service.view(host)).agents.find((entry) => entry.agentId === "agent-0")).toMatchObject({ accountId: "claude-a", pendingAccountId: null });
    expect((await service.alignSessions(host)).reopened).toEqual(["agent-0"]);
    expect(opened.map((env) => env?.CLAUDE_CONFIG_DIR)).toEqual([claudeMainHome(scope, "claude-a")]);
    expect((await store.read()).sessions["agent-0"]?.accountId).toBe("claude-a");
    await service.stop();
  });

  it("opens on its home in the folder as last made while the account's own home is being moved, which routing doesn't wait for", async () => {
    const { service, store, a, b, open } = await setUp(true);
    const own = await prepareClaudeMainHome(scope, "claude-a", a);
    await signIn(own, "grant-a");
    /** A move of the account's own home under way, as `moveAccountHome` records it before the folder moves. */
    const moving = async (id: string, from: string) => {
      const to = join(root, "kept", id);
      internals(service).moving.set(id, { from, to, committed: false });
      await store.update((draft) => {
        draft.moves[id] = { from, to, at: new Date().toISOString(), family: "claude" };
      });
    };
    await moving("claude-a", a);
    await write(join(a, "settings.account.json"), { env: { CHANGED: "1" } });
    // Past the 30-second gap between full syncs: the home isn't made again from the folder that's moving.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      expect((await open("agent-1", "claude-a"))?.env).toMatchObject({ CLAUDE_CONFIG_DIR: own, CLAUDE_SECURESTORAGE_CONFIG_DIR: own });
      expect((await read(join(own, "settings.json"))).env).toEqual({ ACCOUNT_ONLY: "1" });

      // An account with no home there yet (a key needs no sign-in) gets none while its own home moves.
      await store.update((draft) => {
        draft.accounts.find((entry) => entry.id === "claude-b")!.auth = "api";
      });
      await moving("claude-b", b);
      await expect(open("agent-2", "claude-a")).rejects.toThrow("claude-b's folder is being moved. Try again once that's done (its card says when).");
    } finally {
      vi.useRealTimers();
    }
    await service.stop();
  });

  it("isn't put on a paid key by paid fallback while no account is signed in for its folder: it runs on what the folder is signed in to", async () => {
    const { service, store, paseo, a, b, open } = await setUp(true);
    service.setPreferences(preferences.schema.parse({ routeClaudeConfigDirs: true, paidApiFallback: true }));
    const key = await account("claude-key");
    await store.update((draft) => {
      draft.accounts.push({ ...stored("claude-key", key), auth: "api", identity: "api|anthropic|0123456789abcdef" });
    });
    expect(await open("agent-1", "claude-a")).toBeUndefined();
    // A plain agent starts on the default, which has room.
    expect((await open("agent-2", "claude"))?.env.CLAUDE_CONFIG_DIR).toBe(b);
    // Nor is one on its folder's own login moved onto the key, in a mode the key can run.
    const { host, opened } = withAgents(service, paseo, [{ id: "agent-0", provider: "claude-a", currentModeId: "acceptEdits" }]);
    expect((await service.view(host)).agents.find((entry) => entry.agentId === "agent-0")).toBeUndefined();
    expect((await service.alignSessions(host)).reopened).toEqual([]);
    expect(opened).toEqual([]);
    // Once an account is signed in there, paid fallback takes the folder's agents as any other once that's out.
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    await store.update((draft) => {
      Object.assign(draft.accounts.find((entry) => entry.id === "claude-a")!, { limitedUntil: new Date(Date.now() + 3_600_000).toISOString(), limitKind: "window" });
    });
    expect((await open("agent-3", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-key"));
    await service.stop();
  });

  it("refuses an account picked for it that isn't signed in for its folder, as one that's signed out", async () => {
    const { service, store, paseo, a, b, open } = await setUp(true);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
    const { host } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
    const before = (await store.read()).bindings["agent-1"];
    // claude-b is signed in, but not for this folder.
    await expect(service.setAgentAccount(host, "agent-1", "claude-b")).rejects.toThrow("claude-b isn't signed in for");
    expect((await store.read()).bindings["agent-1"]).toEqual(before);
    // Once it is there, it's taken.
    await signIn(await prepareClaudeMainHome(scope, "claude-b", b), "grant-b");
    await service.setAgentAccount(host, "agent-1", "claude-b");
    expect((await store.read()).bindings["agent-1"]).toMatchObject({ accountId: "claude-b", source: "user" });
    await service.stop();
  });

  it("fails over by its folder's sign-ins as they are then: an account added since they were read isn't signed in there", async () => {
    const { service, store, paseo, a, open } = await setUp(true);
    service.failoverReloadWaitMs = 1;
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
    // Signed in, but not for this folder.
    const c = await account("claude-c", "c");
    await store.update((draft) => {
      draft.accounts.push(stored("claude-c", c));
    });
    const { host, notes, opened } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
    await hitLimit(service, host, "agent-1", "claude-a");
    // No account it can run on is left: it stays on claude-a, and says so.
    expect(opened).toEqual([]);
    expect((await store.read()).sessions["agent-1"]?.accountId).toBe("claude-a");
    expect(notes).toMatchObject([{ from: "claude-a", to: "claude-a", reason: "exhausted", outcome: "stayed" }]);
    await service.stop();
  });

  it("is moved off a limited account while idle by its folder's sign-ins as they are then, as in failover", async () => {
    const { service, store, paseo, a, open } = await setUp(true);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
    // Added since, signed in but not for this folder, as another agent's turn takes claude-a to its limit.
    const c = await account("claude-c", "c");
    await store.update((draft) => {
      draft.accounts.push(stored("claude-c", c));
      Object.assign(draft.accounts.find((entry) => entry.id === "claude-a")!, { limitedUntil: new Date(Date.now() + 3_600_000).toISOString(), limitKind: "window" });
    });
    const { host, opened } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
    await internals(service).moveIdleAgentsOff(host, "claude-a", "claude", "", "limit");
    expect(opened).toEqual([]);
    expect((await store.read()).sessions["agent-1"]?.accountId).toBe("claude-a");
    await service.stop();
  });

  it("is never moved before a limit onto an account not signed in for its folder, nor are its jobs stopped for one", async () => {
    const { service, store, paseo, a, b, open } = await setUp(true);
    await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
    expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
    let reloads = 0;
    const stopped: string[] = [];
    const snapshot = () => ({ id: "agent-1", provider: "claude-a", status: "idle", archivedAt: null, lastUserMessageAt: EARLIER, labels: {}, backgroundWork: { count: 1 } });
    const host = {
      ...paseo,
      agents: {
        list: async () => ({ entries: [{ agent: snapshot() }], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          refresh: async () => ({ agent: snapshot() }),
          reload: async () => void (reloads += 1),
          backgroundWork: { list: async () => [{ id: "job-1", kind: "shell", canStop: true }], stop: async (item: { id: string }) => void stopped.push(item.id) },
        }),
      },
    } as never;
    const before = (await store.read()).bindings["agent-1"];
    // claude-b is signed in, but not for this folder.
    expect(await service.moveBeforeLimit(host, "agent-1", "claude-b", { stopBackgroundWork: true })).toMatchObject({ outcome: "refused", reason: "ineligible_target", stopped: [] });
    expect({ stopped, reloads }).toEqual({ stopped: [], reloads: 0 });
    expect((await store.read()).bindings["agent-1"]).toEqual(before);
    // Once it is, the move goes on to the agent's job, which it waits for unless told to stop it.
    await signIn(await prepareClaudeMainHome(scope, "claude-b", b), "grant-b");
    expect(await service.moveBeforeLimit(host, "agent-1", "claude-b")).toMatchObject({ outcome: "waiting", reason: "background_work" });
    await service.stop();
  });

  describe("on an API account sending its key over plain http://", () => {
    // Only a proxy a test sets carries the key, never one the run inherits.
    beforeEach(() => {
      for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "no_proxy", "NO_PROXY"]) vi.stubEnv(key, undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    /** `claude` reading API accounts' keys and proxies, and where a key would cross a proxy as plain http://, as Claude's adapter does. */
    const readsKeys = (claude: FamilyAdapter) =>
      Object.assign(claude, {
        api: (home: string | null) => (home ? readAccountApi(home) : Promise.resolve(null)),
        proxyState: async (home: string | null) => ({ own: home ? await readAccountProxy(home) : null, file: null, inherited: null, blocked: null }),
        clearTextProxy: claudeClearTextProxy,
      });
    /** An added API account sending its key to `baseUrl`, through a proxy of its own if given, made the default. */
    const keyAccount = async (store: StateStore, id: string, baseUrl: string, proxy?: string) => {
      const home = join(root, "paseo", "zerosub", "homes", id);
      await mkdir(home, { recursive: true });
      if (proxy) await writeAccountProxy(home, proxy);
      await writeAccountApi(home, { keyKind: "api_key", key: `sk-ant-${id}-00000000000000000000`, baseUrl, disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false });
      await prepareClaudeHome(home, true);
      await store.update((draft) => {
        draft.accounts.push({ ...stored(id, home), auth: "api", identity: `api|${baseUrl}|${id}` });
        draft.defaults.claude = id;
      });
      return home;
    };
    /** The folder's settings sending everything through `proxy`. */
    const folderProxy = (proxy: string) => write(join(scope, "settings.json"), { model: "scope", env: { HTTPS_PROXY: proxy } });

    it("never runs there while its folder's settings would send the key through a proxy, nor is it taken when picked", async () => {
      const { service, store, paseo, claude, a, open } = await setUp(true);
      readsKeys(claude);
      await folderProxy("http://proxy.example:3128");
      await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
      const key = await keyAccount(store, "claude-key", "http://gateway.example:8080");
      // The default, but its key would go through the folder's proxy: the agent runs on claude-a,
      // and no home with the key is made there.
      expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
      expect(await hasClaudeMainHome(scope, "claude-key")).toBe(false);
      // A plain agent runs on it from its own home, as before.
      expect((await open("agent-2", "claude"))?.env.CLAUDE_CONFIG_DIR).toBe(key);
      const { host } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
      await expect(service.setAgentAccount(host, "agent-1", "claude-key")).rejects.toThrow("claude-key sends its key over plain http://");
      expect((await store.read()).bindings["agent-1"]?.accountId).not.toBe("claude-key");
      await service.stop();
    });

    it("never runs there while its entry's own env would send the key through a proxy, nor is it taken when picked", async () => {
      const { service, store, paseo, claude, a, open } = await setUp(true, undefined, { HTTPS_PROXY: "http://proxy.example:3128" });
      readsKeys(claude);
      await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
      const key = await keyAccount(store, "claude-key", "http://gateway.example:8080");
      // Paseo starts the entry's sessions with its env, the proxy included: the agent runs on claude-a.
      expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
      expect(await hasClaudeMainHome(scope, "claude-key")).toBe(false);
      // The plain entry has no proxy: its agents still run on it.
      expect((await open("agent-2", "claude"))?.env.CLAUDE_CONFIG_DIR).toBe(key);
      const { host } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
      await expect(service.setAgentAccount(host, "agent-1", "claude-key")).rejects.toThrow("claude-key sends its key over plain http://");
      expect((await store.read()).bindings["agent-1"]?.accountId).not.toBe("claude-key");
      await service.stop();
    });

    it("never runs there while the built-in entry's env, which its entry starts with, would send the key through a proxy, nor is it taken when picked", async () => {
      // The built-in entry pins an account's home, so ZeroSub doesn't route it, and its own calls don't take its env (see `providerEnv`).
      const { service, store, paseo, claude, a, open } = await setUp(true, undefined, {}, (a) => ({ CLAUDE_CONFIG_DIR: a, HTTP_PROXY: "http://proxy.example:3128" }));
      readsKeys(claude);
      await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
      await keyAccount(store, "claude-key", "http://gateway.example:8080");
      // Paseo starts claude-a's sessions with the built-in entry's env under its own, the proxy included: the agent runs on claude-a.
      expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-a"));
      expect(await hasClaudeMainHome(scope, "claude-key")).toBe(false);
      const { host } = withAgents(service, paseo, [{ id: "agent-1", provider: "claude-a" }]);
      await expect(service.setAgentAccount(host, "agent-1", "claude-key")).rejects.toThrow("claude-key sends its key over plain http://");
      expect((await store.read()).bindings["agent-1"]?.accountId).not.toBe("claude-key");
      await service.stop();
    });

    describe("from an entry whose folder is the CLI's own, routed as plain `claude` is", () => {
      it("refuses to open on it while that entry's own env would send the key through a proxy", async () => {
        const { service, store, claude, open } = await setUp(true, undefined, { CLAUDE_CONFIG_DIR: main, HTTPS_PROXY: "http://user:hunter2@proxy.example:3128" });
        readsKeys(claude);
        const key = await keyAccount(store, "claude-key", "http://gateway.example:8080");
        // Its agents run from the account's own home, but Paseo starts them with the entry's env, the proxy included.
        const refused = await open("agent-1", "claude-a").then(() => null, (error: unknown) => error as Error);
        expect(refused?.message).toMatch(/^claude-key sends its key over plain http:\/\/, and for claude-a it would go through .*proxy\.example:3128, which could read it\.$/);
        expect(refused?.message).not.toContain("hunter2");
        // The plain entry has no proxy: its agents still run on it.
        expect((await open("agent-2", "claude"))?.env.CLAUDE_CONFIG_DIR).toBe(key);
        // An https:// base URL, or a proxy of the account's own, still runs there.
        const tls = await keyAccount(store, "claude-tls", "https://gateway.example");
        expect((await open("agent-3", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(tls);
        const own = await keyAccount(store, "claude-own", "http://gateway.example:8080", "http://trusted.example:3128");
        expect((await open("agent-4", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(own);
        await service.stop();
      });

      it("refuses to open on it while the built-in entry's env, with the CLI's own folder in it, would send the key through a proxy", async () => {
        const { service, store, claude, open } = await setUp(true, undefined, {}, () => ({ CLAUDE_CONFIG_DIR: main, HTTPS_PROXY: "http://proxy.example:3128" }));
        readsKeys(claude);
        await keyAccount(store, "claude-key", "http://gateway.example:8080");
        await expect(open("agent-1", "claude")).rejects.toThrow("claude-key sends its key over plain http://, and for claude it would go through");
        await service.stop();
      });

      it("refuses to open on it while the built-in entry's env, which that entry starts with, would send the key through a proxy", async () => {
        // The built-in entry has a key of its own, so ZeroSub doesn't route it, and its own calls don't take its env (see `providerEnv`).
        const { service, store, claude, open } = await setUp(true, undefined, { CLAUDE_CONFIG_DIR: main }, () => ({ ANTHROPIC_API_KEY: "sk-own", HTTP_PROXY: "http://proxy.example:3128" }));
        readsKeys(claude);
        await keyAccount(store, "claude-key", "http://gateway.example:8080");
        await expect(open("agent-1", "claude-a")).rejects.toThrow("claude-key sends its key over plain http://, and for claude-a it would go through");
        expect(await open("agent-2", "claude")).toBeUndefined();
        await service.stop();
      });

      it("isn't opened on it while its own home is being moved, where its key can't be checked", async () => {
        const { service, store, claude, open } = await setUp(true, undefined, { CLAUDE_CONFIG_DIR: main, HTTPS_PROXY: "http://proxy.example:3128" });
        readsKeys(claude);
        const key = await keyAccount(store, "claude-key", "http://gateway.example:8080");
        // Its own home as `moveAccountHome` leaves it once the folder has moved, before the move is saved:
        // a session opening now makes the move give way, and the folder, key and all, comes back.
        const to = join(root, "kept", "claude-key");
        internals(service).moving.set("claude-key", { from: key, to, committed: false });
        await store.update((draft) => {
          draft.moves["claude-key"] = { from: key, to, at: new Date().toISOString(), family: "claude" };
        });
        await mkdir(join(root, "kept"), { recursive: true });
        await rename(key, to);
        await expect(open("agent-1", "claude-a")).rejects.toThrow("claude-key's folder is being moved. Try again once that's done (its card says when).");
        await service.stop();
      });
    });

    it("refuses to open there once its folder gains such a proxy, and runs the folder's agents elsewhere from then on", async () => {
      const { service, store, claude, a, open } = await setUp(true);
      readsKeys(claude);
      await signIn(await prepareClaudeMainHome(scope, "claude-a", a), "grant-a");
      await keyAccount(store, "claude-key", "http://gateway.example:8080");
      expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-key"));
      await folderProxy("http://user:hunter2@proxy.example:3128");
      // Past the 30-second gap between full syncs: its home there is made again with the folder's proxy.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
      try {
        const refused = await open("agent-2", "claude-a").then(() => null, (error: unknown) => error as Error);
        expect(refused?.message).toMatch(/^claude-key sends its key over plain http:\/\/, and in .* it would go through .*proxy\.example:3128, which could read it\.$/);
        expect(refused?.message).not.toContain("hunter2");
        expect(await open("agent-3", "claude-a").then((routed) => routed?.env.CLAUDE_CONFIG_DIR)).toBe(claudeMainHome(scope, "claude-a"));
      } finally {
        vi.useRealTimers();
      }
      await service.stop();
    });

    it("isn't opened there on its home as last made while its own home is being moved, where its key can't be checked", async () => {
      const { service, store, claude, open } = await setUp(true);
      readsKeys(claude);
      const key = await keyAccount(store, "claude-key", "http://gateway.example:8080");
      expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-key"));
      await folderProxy("http://proxy.example:3128");
      // Past the 30-second gap between full syncs: upkeep makes its home there again, the folder's proxy and all.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
      try {
        await internals(service).syncClaudeMainHomes();
        expect((await read(join(claudeMainHome(scope, "claude-key"), "settings.json"))).env.HTTPS_PROXY).toBe("http://proxy.example:3128");
        // Its own home as `moveAccountHome` leaves it once the folder has moved, before the move is saved.
        const to = join(root, "kept", "claude-key");
        internals(service).moving.set("claude-key", { from: key, to, committed: false });
        await store.update((draft) => {
          draft.moves["claude-key"] = { from: key, to, at: new Date().toISOString(), family: "claude" };
        });
        await mkdir(join(root, "kept"), { recursive: true });
        await rename(key, to);
        await expect(open("agent-2", "claude-a")).rejects.toThrow("claude-key's folder is being moved. Try again once that's done (its card says when).");
      } finally {
        vi.useRealTimers();
      }
      await service.stop();
    });

    it("still runs there with an https:// base URL, or a proxy of its own, which its home there goes through", async () => {
      const { service, store, claude, open } = await setUp(true);
      readsKeys(claude);
      await folderProxy("http://proxy.example:3128");
      await keyAccount(store, "claude-tls", "https://gateway.example");
      expect((await open("agent-1", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-tls"));
      await keyAccount(store, "claude-own", "http://gateway.example:8080", "http://trusted.example:3128");
      expect((await open("agent-2", "claude-a"))?.env.CLAUDE_CONFIG_DIR).toBe(claudeMainHome(scope, "claude-own"));
      expect((await read(join(claudeMainHome(scope, "claude-own"), "settings.json"))).env.HTTPS_PROXY).toBe("http://trusted.example:3128");
      await service.stop();
    });
  });
});
