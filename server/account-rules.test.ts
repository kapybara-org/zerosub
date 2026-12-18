import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_METADATA_KEY } from "../shared/model";
import { preferences } from "../shared/preferences";
import type { KnownWorkspace } from "../shared/rules";
import type { FamilyAdapter, UsageRead } from "./adapter";
import type { FamilyResolver } from "./families";
import type { Reopener } from "./reopen";
import { chooseAccount } from "./routing";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, emptyState, noRules, salvageState, type StoredAccount, type StoredState } from "./state";

// Accounts pinned to a Paseo project, a workspace or a folder: new agents there start on them.

const NOW = Date.parse("2026-12-18T12:00:00Z");
const later = (ms: number) => new Date(NOW + ms).toISOString();

function account(id: string, family: "claude" | "codex" = "claude", kind: "main" | "managed" = "managed"): StoredAccount {
  return {
    id, family, label: id, autoLabel: false, kind, home: kind === "main" ? null : `/homes/${id}`, email: null, plan: null,
    organization: null, identity: null, signedIn: true, disabled: false, limitedUntil: null, limitKind: null,
    limitedAt: null, modelLimits: {}, createdAt: "2026-09-01T00:00:00Z",
  } as StoredAccount;
}

describe("an account pinned to where a new agent opens", () => {
  const main = account("claude-main", "claude", "main");
  const work = account("work");
  const home = account("home");
  const base = { agentId: "a1", family: "claude" as const, now: NOW, autoSwitch: true, balanceNewAgents: false, portable: true, usageOf: () => null };
  const withAccounts = (accounts: StoredAccount[], patch: Partial<StoredState> = {}): StoredState => ({ ...emptyState(), accounts, ...patch });
  const limited = (entry: StoredAccount) => ({ ...entry, limitedUntil: later(30 * 60_000), limitKind: "window" as const });

  it("starts the agent there, even when spreading, held there as a pick would hold it", () => {
    for (const balanceNewAgents of [false, true]) {
      const d = chooseAccount(withAccounts([main, work, home]), { ...base, balanceNewAgents, reason: "create", ruled: ["work"] });
      expect(d?.account.id).toBe("work");
      expect(d?.bind).toMatchObject({ accountId: "work", source: "user" });
      expect(d?.ruled).toBe(true);
    }
  });

  it("comes after the account named for the agent and the next new agent pick, which is spent", () => {
    const pick = { accountId: "home", until: later(60_000) };
    const state = withAccounts([main, work, home], { nextAgent: { claude: pick, codex: null, pi: null } });
    const named = chooseAccount(state, { ...base, reason: "create", ruled: ["work"], requested: "home", allowNextPick: true });
    expect(named?.account.id).toBe("home");
    expect(named?.ruled).toBeUndefined();
    const picked = chooseAccount(state, { ...base, reason: "create", ruled: ["work"], allowNextPick: true });
    expect(picked?.account.id).toBe("home");
    expect(picked?.nextPick).toEqual(pick);
    expect(picked?.ruled).toBeUndefined();
    // A pick whose account can't take the agent is spent, and the rule is next in line.
    const spent = chooseAccount(withAccounts([main, work, limited(home)], { nextAgent: { claude: pick, codex: null, pi: null } }), {
      ...base, reason: "create", ruled: ["work"], allowNextPick: true,
    });
    expect(spent?.account.id).toBe("work");
    expect(spent?.nextPick).toEqual(pick);
    expect(spent?.ruled).toBe(true);
  });

  it("is passed over when its account can't take the agent, which then starts as any new agent would", () => {
    const cases: Array<[string, StoredAccount[]]> = [
      ["at its limit", [main, limited(work), home]],
      ["signed out", [main, { ...work, signedIn: false }, home]],
      ["disabled", [main, { ...work, disabled: true }, home]],
      ["removed", [main, home]],
      ["another provider's", [main, account("work", "codex"), home]],
    ];
    for (const [why, accounts] of cases) {
      const d = chooseAccount(withAccounts(accounts), { ...base, reason: "create", ruled: ["work"] });
      expect(d?.account.id, why).toBe("claude-main");
      expect(d?.bind, why).toBeNull();
      expect(d?.ruled, why).toBeUndefined();
    }
  });

  it("passes over a pin whose account can't take the agent for the next broader pin's, most specific first", () => {
    const team = account("team");
    // The workspace's account is at its limit, so the project's takes the agent, and the folder's after it.
    const state = withAccounts([main, limited(work), home, team]);
    const d = chooseAccount(state, { ...base, reason: "create", ruled: ["work", "home", "team"] });
    expect(d?.account.id).toBe("home");
    expect(d?.bind).toMatchObject({ accountId: "home", source: "user" });
    expect(d?.ruled).toBe(true);
    const signedOut = withAccounts([main, limited(work), { ...home, signedIn: false }, team]);
    expect(chooseAccount(signedOut, { ...base, reason: "create", ruled: ["work", "home", "team"] })?.account.id).toBe("team");
    // With none that can, the agent starts as any new agent would.
    const none = chooseAccount(withAccounts([main, limited(work), { ...home, disabled: true }]), { ...base, reason: "create", ruled: ["work", "home", "gone"] });
    expect(none?.account.id).toBe("claude-main");
    expect(none?.ruled).toBeUndefined();
  });

  it("is passed over only for a model its account is out of", () => {
    const fable = { ...work, modelLimits: { fable: { until: later(60 * 60_000), at: later(-60_000), source: "turn" as const } } };
    const state = withAccounts([main, fable]);
    expect(chooseAccount(state, { ...base, reason: "create", ruled: ["work"], model: "claude-fable-5" })?.account.id).toBe("claude-main");
    expect(chooseAccount(state, { ...base, reason: "create", ruled: ["work"], model: "claude-sonnet-5" })?.account.id).toBe("work");
  });

  it("with automatic switching off, still starts the agent on its account at its limit", () => {
    const d = chooseAccount(withAccounts([main, limited(work)]), { ...base, autoSwitch: false, reason: "create", ruled: ["work"] });
    expect(d?.account.id).toBe("work");
    expect(d?.ruled).toBe(true);
  });

  it("leaves a resumed agent, and one with an account of its own, where they are", () => {
    expect(chooseAccount(withAccounts([main, work]), { ...base, reason: "resume", ruled: ["work"] })?.account.id).toBe("claude-main");
    const bound = withAccounts([main, work, home], { bindings: { a1: { accountId: "home", source: "user", at: later(-60_000) } } });
    const own = chooseAccount(bound, { ...base, reason: "create", ruled: ["work"] });
    expect(own?.account.id).toBe("home");
    expect(own?.bind).toBeNull();
  });

  it("pins a new ChatGPT thread to its account, as a pick does", () => {
    const codexMain = account("codex-main", "codex", "main");
    const codexWork = account("codex-work", "codex");
    const d = chooseAccount(withAccounts([codexMain, codexWork]), { ...base, family: "codex", portable: false, reason: "create", ruled: ["codex-work"] });
    expect(d?.account.id).toBe("codex-work");
    expect(d?.bind).toMatchObject({ accountId: "codex-work", source: "user" });
  });
});

// As the daemon's sessions open: Paseo asks where each one goes as it starts.

const MAIN = MAIN_ACCOUNT_ID.claude;
const WORK = "claude-work";
const HOME = "claude-home";
const PROJECT = "project-app";
const ROOT = "/home/me/work/app";
const WORKSPACES: KnownWorkspace[] = [
  { id: "ws-main", projectId: PROJECT, root: ROOT, directory: ROOT },
  { id: "ws-tree", projectId: PROJECT, root: ROOT, directory: "/home/me/.paseo/worktrees/app/feature" },
  { id: "ws-side", projectId: "project-side", root: "/home/me/side", directory: "/home/me/side" },
];

let root: string;
let previousHome: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-rules-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function stored(id: string, label: string, kind: "main" | "managed", fields: Partial<StoredAccount> = {}) {
  return { id, family: "claude", label, kind, home: kind === "main" ? null : join(tmpdir(), id), createdAt: "2026-09-23T00:00:00.000Z", ...fields };
}

const accounts = (fields: Record<string, Partial<StoredAccount>> = {}) =>
  [stored(MAIN, "personal", "main", fields[MAIN]), stored(WORK, "work", "managed", fields[WORK]), stored(HOME, "home", "managed", fields[HOME])] as never;

/** A registry of its own, holding `state`. */
async function storeWith(state: Partial<StoredState>): Promise<StateStore> {
  const store = new StateStore(join(await mkdtemp(join(root, "state-")), "state.json"));
  await store.update((draft) => Object.assign(draft, { defaults: { claude: MAIN, codex: null, pi: null }, ...state }));
  return store;
}

interface Options {
  /** What Paseo lists as its workspaces; a function to fail or hold the list. */
  workspaces?: KnownWorkspace[] | (() => Promise<KnownWorkspace[]>);
  /** What a usage reading of a home finds. */
  usage?: (home: string | null) => UsageRead;
}

function setUp(store: StateStore, options: Options = {}) {
  const lists: unknown[] = [];
  const workspaces = options.workspaces ?? WORKSPACES;
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({ refresh: async () => ({ agent: null }), timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) } }),
    },
    workspaces: {
      list: async (request: unknown) => {
        lists.push(request);
        const known = typeof workspaces === "function" ? await workspaces() : workspaces;
        return {
          entries: known.map((entry) => ({ id: entry.id, projectId: entry.projectId, projectRootPath: entry.root, workspaceDirectory: entry.directory, name: entry.id })),
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        };
      },
    },
  };
  const claude = {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async () => null,
    usage: async (home: string | null) =>
      options.usage?.(home) ?? { fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null },
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => {
      throw new Error("not in tests");
    },
    logout: async () => undefined,
    detectLimit: () => null,
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
  const service = new Service(
    { claude, codex: claude, pi: claude },
    store,
    { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
    { locate: async () => null } as unknown as Reopener,
  );
  services.push(service);
  service.signOutRecheckMs = 0;
  service.setPreferences(preferences.schema.parse({}));
  service.attach(paseo as never);
  const context = { paseo } as never;
  /** A session of a new agent, by default one the user starts in the project's own workspace. Returns the account it opened on. */
  const open = async (agentId: string, request: { workspaceId?: string | null; cwd?: string; reason?: string; metadata?: Record<string, unknown> } = {}) => {
    await service.onSessionOpen(
      { agentId, provider: "claude", cwd: ROOT, workspaceId: "ws-main", reason: "create", purpose: "interactive", env: {}, ...request } as never,
      context,
    );
    return (await store.read()).sessions[agentId]?.accountId;
  };
  return { service, store, paseo: paseo as never, open, lists };
}

const pinned = (accountId: string) => ({ accounts: { claude: accountId } });

describe("accounts pinned to projects, workspaces and folders, as sessions open", () => {
  it("start every new agent of a project on its account, in a worktree's workspace too, held there as a pick", async () => {
    const { store, open } = setUp(await storeWith({ accounts: accounts(), rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } } }));
    expect(await open("in-checkout")).toBe(WORK);
    expect(await open("in-worktree", { workspaceId: "ws-tree", cwd: "/home/me/.paseo/worktrees/app/feature" })).toBe(WORK);
    expect(await open("elsewhere", { workspaceId: "ws-side", cwd: "/home/me/side" })).toBe(MAIN);
    const state = await store.read();
    expect(state.bindings["in-checkout"]).toMatchObject({ accountId: WORK, source: "user" });
    expect(state.bindings["in-worktree"]).toMatchObject({ accountId: WORK, source: "user" });
    expect(state.bindings.elsewhere).toBeUndefined();
  });

  it("take a workspace's own account over its project's", async () => {
    const { open } = setUp(await storeWith({
      accounts: accounts(),
      rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) }, workspaces: { "ws-tree": pinned(HOME) } },
    }));
    expect(await open("in-worktree", { workspaceId: "ws-tree", cwd: "/home/me/.paseo/worktrees/app/feature" })).toBe(HOME);
    expect(await open("in-checkout")).toBe(WORK);
  });

  it("start a project with none of its own on the account of the deepest folder holding its root", async () => {
    const { open } = setUp(await storeWith({
      accounts: accounts(),
      rules: { ...noRules(), folders: { "/home/me/work": pinned(WORK), "/home/me": pinned(HOME) } },
    }));
    // The worktree's own folder is outside ~/work; its project's root isn't.
    expect(await open("in-worktree", { workspaceId: "ws-tree", cwd: "/home/me/.paseo/worktrees/app/feature" })).toBe(WORK);
    expect(await open("side", { workspaceId: "ws-side", cwd: "/home/me/side" })).toBe(HOME);
  });

  it("take a project's own account over a folder's", async () => {
    const { open } = setUp(await storeWith({
      accounts: accounts(),
      rules: { ...noRules(), projects: { [PROJECT]: pinned(HOME) }, folders: { "/home/me/work": pinned(WORK) } },
    }));
    expect(await open("pinned-project")).toBe(HOME);
  });

  it("start Paseo's helpers, which open in no workspace, by the workspace whose folder they open in", async () => {
    const { store, open } = setUp(await storeWith({ accounts: accounts(), rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } } }));
    expect(await open("branch-name-generator", { workspaceId: null, cwd: "/home/me/.paseo/worktrees/app/feature" })).toBe(WORK);
    expect(await open("helper-elsewhere", { workspaceId: null, cwd: "/tmp/scratch" })).toBe(MAIN);
    expect((await store.read()).bindings["branch-name-generator"]).toMatchObject({ accountId: WORK, source: "user" });
  });

  it("come after the account a new agent's composer named and the next new agent pick", async () => {
    const { service, store, open } = setUp(await storeWith({ accounts: accounts(), rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } } }));
    expect(await open("named", { metadata: { [ACCOUNT_METADATA_KEY]: HOME } })).toBe(HOME);
    await service.setNextAgent(HOME, true);
    expect(await open("picked")).toBe(HOME);
    expect((await store.read()).nextAgent.claude).toBeNull();
    expect(await open("after")).toBe(WORK);
  });

  it("are passed over while their account can't take a new agent, which starts as it would without one", async () => {
    const { store, open } = setUp(await storeWith({
      accounts: accounts({ [WORK]: { disabled: true } }),
      rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } },
    }));
    expect(await open("first")).toBe(MAIN);
    expect((await store.read()).bindings.first).toBeUndefined();
  });

  it("fall back from a workspace's account that can't take a new agent to its project's, then a folder's", async () => {
    const TEAM = "claude-team";
    const { store, open } = setUp(await storeWith({
      accounts: [...(accounts({ [HOME]: { disabled: true }, [WORK]: { signedIn: false } }) as StoredAccount[]), stored(TEAM, "team", "managed")] as never,
      rules: { ...noRules(), workspaces: { "ws-tree": pinned(HOME) }, projects: { [PROJECT]: pinned(WORK) }, folders: { "/home/me/work": pinned(TEAM) } },
    }));
    const inWorktree = { workspaceId: "ws-tree", cwd: "/home/me/.paseo/worktrees/app/feature" };
    expect(await open("first", inWorktree)).toBe(TEAM);
    expect((await store.read()).bindings.first).toMatchObject({ accountId: TEAM, source: "user" });
    await store.update((draft) => {
      draft.accounts.find((entry) => entry.id === WORK)!.signedIn = true;
    });
    expect(await open("second", inWorktree)).toBe(WORK);
  });

  it("place a new workspace Paseo said it created by its project, while its list doesn't have it or can't be read", async () => {
    const created = { id: "ws-new", projectId: PROJECT, cwd: "/home/me/.paseo/worktrees/app/new", name: "new", archivedAt: null };
    const inNew = { workspaceId: "ws-new", cwd: created.cwd };
    const projectPin = { ...noRules(), projects: { [PROJECT]: pinned(WORK) } };
    const lagging = setUp(await storeWith({ accounts: accounts(), rules: projectPin }));
    expect(await lagging.open("before-it-was-said", inNew)).toBe(MAIN);
    lagging.service.onWorkspaceCreated(created);
    expect(await lagging.open("after-it-was-said", inNew)).toBe(WORK);
    // Its project's root comes from another of the project's workspaces, for a folder's pin.
    const folderPin = setUp(await storeWith({ accounts: accounts(), rules: { ...noRules(), folders: { "/home/me/work": pinned(HOME) } } }));
    folderPin.service.onWorkspaceCreated(created);
    expect(await folderPin.open("by-folder", inNew)).toBe(HOME);
    const failing = setUp(await storeWith({ accounts: accounts(), rules: projectPin }), { workspaces: async () => { throw new Error("not connected"); } });
    failing.service.onWorkspaceCreated(created);
    expect(await failing.open("unlisted", inNew)).toBe(WORK);
  });

  it("remember only the latest workspaces Paseo said it created", async () => {
    const { service, open } = setUp(
      await storeWith({ accounts: accounts(), rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } } }),
      { workspaces: async () => { throw new Error("not connected"); } },
    );
    for (let index = 0; index <= 200; index += 1) service.onWorkspaceCreated({ id: `ws-${index}`, projectId: PROJECT, cwd: `/trees/${index}` });
    // Said again, a workspace is the latest once more.
    service.onWorkspaceCreated({ id: "ws-1", projectId: PROJECT, cwd: "/trees/1" });
    service.onWorkspaceCreated({ id: "ws-201", projectId: PROJECT, cwd: "/trees/201" });
    expect(await open("oldest", { workspaceId: "ws-0", cwd: "/trees/0" })).toBe(MAIN);
    expect(await open("forgotten", { workspaceId: "ws-2", cwd: "/trees/2" })).toBe(MAIN);
    expect(await open("said-again", { workspaceId: "ws-1", cwd: "/trees/1" })).toBe(WORK);
    expect(await open("latest", { workspaceId: "ws-201", cwd: "/trees/201" })).toBe(WORK);
  });

  it("give a helper in a folder several workspaces share their project's account, none's own", async () => {
    const shared: KnownWorkspace[] = [
      { id: "ws-a", projectId: PROJECT, root: ROOT, directory: ROOT },
      { id: "ws-b", projectId: PROJECT, root: ROOT, directory: ROOT },
    ];
    // Either one's pin would do to show it: the first listed is pinned here, the second in the next.
    for (const [own, other] of [["ws-a", "ws-b"], ["ws-b", "ws-a"]]) {
      const { open } = setUp(
        await storeWith({ accounts: accounts(), rules: { ...noRules(), workspaces: { [own!]: pinned(HOME) }, projects: { [PROJECT]: pinned(WORK) } } }),
        { workspaces: shared },
      );
      expect(await open(`helper-${own}`, { workspaceId: null, cwd: ROOT }), own).toBe(WORK);
      expect(await open(`in-${own}`, { workspaceId: own, cwd: ROOT }), own).toBe(HOME);
      expect(await open(`in-${other}`, { workspaceId: other, cwd: ROOT }), own).toBe(WORK);
    }
  });

  it("outrank spreading new agents across accounts", async () => {
    const { service, store, open } = setUp(
      await storeWith({ accounts: accounts(), rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } } }),
      // The pinned account has the least room.
      { usage: (home) => ({ fetchedAt: new Date().toISOString(), windows: [{ id: "five_hour", label: "5-hour", usedPercent: home?.endsWith(WORK) ? 70 : 10, resetsAt: null }], error: null, cached: false, resets: null }) },
    );
    service.setPreferences({ ...preferences.schema.parse({}), balanceNewAgents: true });
    await Promise.all([service.refreshUsage(MAIN, true), service.refreshUsage(WORK, true), service.refreshUsage(HOME, true)]);
    expect(await open("pinned")).toBe(WORK);
    expect(await open("spread", { workspaceId: "ws-side", cwd: "/home/me/side" })).not.toBe(WORK);
    expect((await store.read()).bindings.spread?.source).toBe("balance");
  });

  it("leave agents that are already running where they are", async () => {
    const { service, open } = setUp(await storeWith({ accounts: accounts() }));
    expect(await open("before")).toBe(MAIN);
    await service.setRules({ scope: "project", key: PROJECT, accounts: { claude: WORK } });
    expect(await open("before", { reason: "resume" })).toBe(MAIN);
    expect(await open("after")).toBe(WORK);
    // Changed again, the agent started on it stays.
    await service.setRules({ scope: "project", key: PROJECT, accounts: { claude: HOME } });
    expect(await open("after", { reason: "resume" })).toBe(WORK);
    expect(await open("latest")).toBe(HOME);
  });

  it("never look Paseo's workspaces up without a rule that needs it", async () => {
    const none = setUp(await storeWith({ accounts: accounts() }));
    expect(await none.open("plain")).toBe(MAIN);
    expect(none.lists).toEqual([]);
    // A workspace's own rule is found by its ID; another provider's rules don't count.
    const own = setUp(await storeWith({
      accounts: accounts(),
      rules: { ...noRules(), workspaces: { "ws-main": pinned(HOME) }, projects: { [PROJECT]: { accounts: { codex: "codex-work" } } } },
    }));
    expect(await own.open("own")).toBe(HOME);
    expect(own.lists).toEqual([]);
    // Another workspace's rule can't apply to an agent in a workspace of its own.
    expect(await own.open("other", { workspaceId: "ws-side", cwd: "/home/me/side" })).toBe(MAIN);
    expect(own.lists).toEqual([]);
    // A helper in no workspace is looked up: its folder may be a pinned workspace's.
    expect(await own.open("helper", { workspaceId: null, cwd: ROOT })).toBe(HOME);
    expect(own.lists).toHaveLength(1);
    // An agent with an account of its own isn't routed by a rule either.
    const bound = setUp(await storeWith({
      accounts: accounts(),
      bindings: { kept: { accountId: HOME, source: "user", at: new Date().toISOString() } },
      rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK) } },
    }));
    expect(await bound.open("kept")).toBe(HOME);
    expect(bound.lists).toEqual([]);
  });

  it("go by the folder a session opens in when Paseo's workspaces can't be read, failing or too slow", async () => {
    const rules = { ...noRules(), projects: { [PROJECT]: pinned(HOME) }, folders: { "/home/me/work": pinned(WORK) } };
    const failing = setUp(await storeWith({ accounts: accounts(), rules }), { workspaces: async () => { throw new Error("not connected"); } });
    expect(await failing.open("failing")).toBe(WORK);
    expect(await failing.open("outside", { cwd: "/tmp/scratch" })).toBe(MAIN);
    const slow = setUp(await storeWith({ accounts: accounts(), rules }), { workspaces: () => new Promise(() => undefined) });
    slow.service.placeLookupMs = 20;
    expect(await slow.open("slow")).toBe(WORK);
  });
});

describe("setting the accounts pinned to a place", () => {
  it("sets and clears each provider's account on its own, and drops a rule that names none", async () => {
    const { service, store } = setUp(await storeWith({ accounts: [...(accounts() as StoredAccount[]), { ...stored("codex-work", "gpt", "managed"), family: "codex" }] as never }));
    await service.setRules({ scope: "project", key: PROJECT, accounts: { claude: WORK, codex: "codex-work" }, label: "app" });
    expect((await store.read()).rules.projects[PROJECT]).toEqual({ accounts: { claude: WORK, codex: "codex-work" }, label: "app" });
    await service.setRules({ scope: "project", key: PROJECT, accounts: { claude: null } });
    expect((await store.read()).rules.projects[PROJECT]).toEqual({ accounts: { codex: "codex-work" }, label: "app" });
    await service.setRules({ scope: "project", key: PROJECT, accounts: { codex: null } });
    expect((await store.read()).rules.projects).toEqual({});
  });

  it("keeps a workspace's project and name, to list it under the project", async () => {
    const { service, store } = setUp(await storeWith({ accounts: accounts() }));
    await service.setRules({ scope: "workspace", key: "ws-tree", accounts: { claude: HOME }, label: "feature", projectId: PROJECT });
    expect((await store.read()).rules.workspaces["ws-tree"]).toEqual({ accounts: { claude: HOME }, label: "feature", projectId: PROJECT });
  });

  it("keeps a folder by its full path, `~` being the home folder", async () => {
    const { service, store, paseo } = setUp(await storeWith({ accounts: accounts() }));
    const typed = await service.setRules({ scope: "folder", key: "~/work/", accounts: { claude: WORK } });
    expect(typed.key).toBe(join(homedir(), "work"));
    expect((await store.read()).rules.folders).toEqual({ [join(homedir(), "work")]: { accounts: { claude: WORK } } });
    // The app shows it under `~`.
    expect((await service.view(paseo)).rules?.folders[join(homedir(), "work")]?.label).toBe("~/work");
  });

  it("refuses, changing nothing, what it can't pin", async () => {
    const { service, store } = setUp(await storeWith({ accounts: [...(accounts() as StoredAccount[]), { ...stored("codex-work", "gpt", "managed"), family: "codex" }] as never }));
    await expect(service.setRules({ scope: "project", key: PROJECT, accounts: { claude: "claude-gone" } })).rejects.toThrow(/no longer exists/);
    await expect(service.setRules({ scope: "project", key: PROJECT, accounts: { claude: "codex-work" } })).rejects.toThrow(/gpt isn't a Claude account/);
    await expect(service.setRules({ scope: "project", key: PROJECT, accounts: { claude: WORK, gemini: "x" } })).rejects.toThrow(/no gemini accounts/);
    await expect(service.setRules({ scope: "folder", key: "work", accounts: { claude: WORK } })).rejects.toThrow(/full path/);
    await expect(service.setRules({ scope: "workspace", key: "  ", accounts: { claude: WORK } })).rejects.toThrow(/which workspace/);
    expect((await store.read()).rules).toEqual(noRules());
  });

  it("pins an account that can't take agents just now: new agents pass it over until it can", async () => {
    const { service, store, open } = setUp(await storeWith({ accounts: accounts({ [WORK]: { signedIn: false } }) }));
    await service.setRules({ scope: "project", key: PROJECT, accounts: { claude: WORK } });
    expect(await open("while-signed-out")).toBe(MAIN);
    await store.update((draft) => {
      draft.accounts.find((entry) => entry.id === WORK)!.signedIn = true;
    });
    expect(await open("signed-in")).toBe(WORK);
  });

  it("go with the account they name when it's removed", async () => {
    const { service, store, paseo, open } = setUp(await storeWith({
      accounts: accounts(),
      rules: { ...noRules(), projects: { [PROJECT]: pinned(WORK), other: { accounts: { claude: WORK, codex: "codex-x" } } }, folders: { "/home/me": pinned(HOME) } },
    }));
    await service.remove(paseo, WORK);
    expect((await store.read()).rules).toEqual({ projects: { other: { accounts: { codex: "codex-x" } } }, workspaces: {}, folders: { "/home/me": pinned(HOME) } });
    expect(await open("after-removal")).toBe(HOME);
  });

  it("are in the state the app reads", async () => {
    const rules = { ...noRules(), projects: { [PROJECT]: { accounts: { claude: WORK }, label: "app" } }, workspaces: { "ws-tree": { accounts: { claude: HOME }, projectId: PROJECT } } };
    const { service, paseo } = setUp(await storeWith({ accounts: accounts(), rules }));
    expect((await service.view(paseo)).rules).toEqual(rules);
  });
});

describe("the registry, with rules", () => {
  it("reads a file from before rules whole, with none", async () => {
    const dir = join(root, "earlier");
    await mkdir(dir);
    const path = join(dir, "state.json");
    await writeFile(path, JSON.stringify({ version: 1, accounts: [stored(MAIN, "personal", "main")], defaults: { claude: MAIN, codex: null, pi: null } }));
    const store = new StateStore(path);
    expect((await store.read()).rules).toEqual(noRules());
    // Nothing set aside as damaged, and nothing restored from a backup.
    expect(await readdir(dir)).toEqual(["state.json"]);
    await store.update((draft) => {
      draft.rules.projects[PROJECT] = pinned(MAIN);
    });
    expect(JSON.parse(await readFile(path, "utf8")).rules.projects[PROJECT]).toEqual(pinned(MAIN));
  });

  it("gives each state its own lists", () => {
    const first = emptyState();
    first.rules.projects[PROJECT] = pinned(MAIN);
    expect(emptyState().rules).toEqual(noRules());
  });

  it("keeps the rules that still validate when another record doesn't", () => {
    const { state, dropped } = salvageState({
      accounts: [{ id: "broken" }],
      rules: { projects: { good: pinned(WORK), bad: { accounts: { claude: 7 } } }, workspaces: "nonsense", folders: { "/home/me": pinned(HOME) } },
    });
    expect(dropped).toBe(true);
    expect(state.rules).toEqual({ projects: { good: pinned(WORK) }, workspaces: {}, folders: { "/home/me": pinned(HOME) } });
  });
});
