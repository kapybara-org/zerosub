import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountRules, AccountView, StateView } from "../shared/model";
import { setAccountRules } from "../shared/rpc";
import type { ZeroSubStore } from "./store";

// No React Native renderer here: a component is called as the function it is, its hooks kept per
// mount, and an effect run again when what it depends on changes. What it returns is searched for
// the rows it hands Paseo's settings kit.
const hooks = vi.hoisted(() => {
  let cells: unknown[] = [];
  let index = 0;
  return {
    run<T>(own: unknown[], render: () => T): T {
      const outer = { cells, index };
      cells = own;
      index = 0;
      try {
        return render();
      } finally {
        ({ cells, index } = outer);
      }
    },
    useState(initial: unknown) {
      const at = index++;
      const own = cells;
      if (!(at in own)) own[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const set = (next: unknown) => {
        own[at] = typeof next === "function" ? (next as (value: unknown) => unknown)(own[at]) : next;
      };
      return [own[at], set];
    },
    useEffect(effect: () => unknown, deps?: unknown[]) {
      const at = index++;
      const own = cells;
      const seen = own[at] as unknown[] | undefined;
      if (seen && deps && deps.length === seen.length && deps.every((dep, i) => Object.is(dep, seen[i]))) return;
      own[at] = deps ?? [];
      effect();
    },
  };
});

const paseo = vi.hoisted(() => ({
  list: (async () => ({ projects: [] as unknown[] })) as () => Promise<{ projects?: unknown[] }>,
  toast: { error: (() => undefined) as (message: string) => void },
}));

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), useState: hooks.useState, useEffect: hooks.useEffect }));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client", () => ({ usePaseo: () => paseoApi }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({ useToast: () => paseo.toast }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsRow: "SettingsRow",
  SettingsSelect: "SettingsSelect",
}));
vi.mock("./ui", () => ({ IconButton: "IconButton", useText: () => new Proxy({}, { get: () => ({}) }) }));

// One API object for every render, as the app's is: the effect lists projects again only when asked.
const paseoApi = { projects: { list: () => paseo.list() } };

const { ProjectRules, listedProjects, projectUnpinned, ruleSummary } = await import("./project-rules");

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node && typeof node === "object" && "props" in node) {
    yield node as Element;
    yield* elements((node as Element).props.children);
  }
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node && typeof node === "object" && "props" in node ? textOf((node as Element).props.children) : "";
}

function account(id: string, overrides: Partial<AccountView> = {}): AccountView {
  return {
    id, family: "claude", label: id, kind: "managed", auth: "subscription", api: null, apiEditable: false, email: null, plan: null,
    organization: null, status: "ready", disabled: false, isDefault: false, limitedUntil: null, usage: null, agentCount: 0, home: null,
    externalHome: false, sessionsShared: null, proxy: null, proxyEditable: false, inheritedProxy: null, proxyBlocked: null, proxyFile: null,
    proxyFollowers: [], launcher: null, egress: null, moving: null, pace: null, azure: null, bedrock: null, apiError: null,
    ...overrides,
  };
}

const rules = (partial: Partial<AccountRules> = {}): AccountRules => ({ projects: {}, workspaces: {}, folders: {}, ...partial });

function view(accounts: AccountView[], overrides: Partial<StateView> = {}): StateView {
  return {
    version: 1, accounts, agents: [], logins: [], providers: { claude: "claude" }, canReopen: true, browserSignIn: true, launchers: null,
    claudeHomes: null, piLaunchers: null, piHomes: null, showComposerPill: true, keepComposerPill: true, openCodeAvailable: false,
    autoSwitch: true, autoContinue: true, warnings: [], rules: rules(), ...overrides,
  };
}

const personal = account("claude-personal", { label: "personal", isDefault: true });
const work = account("claude-work", { label: "work" });
const PROJECTS = [
  { projectId: "p-site", projectDisplayName: "site", projectRootPath: "/home/me/side/site", projectKind: "git" },
  { projectId: "p-app", projectDisplayName: "app", projectRootPath: "/home/me/work/app", projectKind: "git" },
];

/** The section, mounted: renders with its own hooks, after letting what it asked Paseo for arrive. */
async function mount(state: StateView) {
  const rpc = vi.fn(async (_contract: unknown, _input: unknown) => ({ ok: true, key: "" }));
  const store = { rpc } as unknown as ZeroSubStore;
  const cells: unknown[] = [];
  const formCells: unknown[] = [];
  let current = state;
  const render = () => hooks.run(cells, () => ProjectRules({ theme: {} as never, state: current, store })) as Element | null;
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) await Promise.resolve();
  };
  render();
  await settle();
  return {
    rpc,
    render,
    settle,
    set(state: StateView) {
      current = state;
    },
    /** The folder form, rendered with its own hooks. */
    form() {
      const element = [...elements(render())].find((candidate) => typeof candidate.type === "function" && (candidate.type as { name: string }).name === "AddFolder");
      if (!element) throw new Error("no folder form");
      return hooks.run(formCells, () => (element.type as (props: unknown) => Element)(element.props));
    },
  };
}

const ofType = (tree: ReactNode, type: string) => [...elements(tree)].filter((element) => element.type === type);
/** Each card's rows, by type and label. */
const cards = (tree: ReactNode) =>
  ofType(tree, "SettingsCard").map((card) => [...elements(card.props.children)].filter((row) => typeof row.type === "string" && row.type.startsWith("Settings")));

beforeEach(() => {
  paseo.list = async () => ({ projects: PROJECTS });
  paseo.toast = { error: () => undefined };
});

describe("accounts pinned to projects on the Accounts screen", () => {
  it("lists every project Paseo has by name, with its root folder and an account to pick for each provider with a choice", async () => {
    const section = await mount(view([personal, work], { rules: rules({ projects: { "p-app": { accounts: { claude: "claude-work" } } } }) }));
    const [app, site] = cards(section.render());
    expect(app!.map((row) => [row.type, row.props.label, row.props.hint ?? null, row.props.value ?? null])).toEqual([
      ["SettingsRow", "app", "/home/me/work/app", null],
      ["SettingsSelect", "Claude account", null, "claude-work"],
    ]);
    expect(site!.map((row) => [row.props.label, row.props.value ?? null])).toEqual([["site", null], ["Claude account", "unpinned"]]);
    expect(site![1]!.props.options).toEqual([
      { label: "Not pinned: personal, the default", value: "unpinned" },
      { label: "personal", value: "claude-personal" },
      { label: "work", value: "claude-work" },
    ]);
  });

  it("pins an account to a project with its name, and clears it", async () => {
    const section = await mount(view([personal, work]));
    const pick = (value: string) => (cards(section.render())[0]![1]!.props.onValueChange as (value: string) => void)(value);
    pick("claude-work");
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "project", key: "p-app", accounts: { claude: "claude-work" }, label: "app" });
    pick("unpinned");
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "project", key: "p-app", accounts: { claude: null }, label: "app" });
  });

  it("cuts a long project name short, rather than have the pin refused", async () => {
    paseo.list = async () => ({ projects: [{ ...PROJECTS[1], projectDisplayName: "a".repeat(250) }] });
    const section = await mount(view([personal, work]));
    (cards(section.render())[0]![1]!.props.onValueChange as (value: string) => void)("claude-work");
    const sent = section.rpc.mock.calls.at(-1)![1] as { label: string };
    expect(sent.label).toBe("a".repeat(200));
    expect(setAccountRules.input.safeParse(sent).success).toBe(true);
  });

  it("says when a project goes by a folder's account, and shows nothing for a provider with one account", async () => {
    const codex = account("codex-main", { family: "codex", label: "gpt", isDefault: true });
    const state = view([personal, work, codex], { rules: rules({ folders: { "/home/me/work": { accounts: { claude: "claude-work" }, label: "~/work" } } }) });
    expect(projectUnpinned(state, "claude", "/home/me/work/app")).toBe("As ~/work: work");
    const section = await mount(state);
    const [app] = cards(section.render());
    expect(app!.filter((row) => row.type === "SettingsSelect").map((row) => row.props.label)).toEqual(["Claude account"]);
  });

  it("lists a workspace's own accounts under its project, and projects Paseo no longer has, to clear", async () => {
    const state = view([personal, work], {
      rules: rules({
        projects: { "p-gone": { accounts: { claude: "claude-work" }, label: "old" } },
        workspaces: {
          "ws-1": { accounts: { claude: "claude-personal" }, label: "feature", projectId: "p-app" },
          "ws-2": { accounts: { claude: "claude-work" }, label: "elsewhere", projectId: "p-unknown" },
        },
      }),
    });
    const section = await mount(state);
    const tree = section.render();
    const actions = ofType(tree, "SettingsAction").map((row) => [row.props.label, row.props.actionLabel]);
    expect(actions).toEqual([
      ["Workspace feature: Claude: personal", "Clear"],
      ["old, no longer in Paseo: Claude: work", "Remove"],
      ["Workspace elsewhere: Claude: work", "Clear"],
    ]);
    (ofType(tree, "SettingsAction")[0]!.props.onPress as () => void)();
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "workspace", key: "ws-1", accounts: { claude: null } });
    (ofType(tree, "SettingsAction")[1]!.props.onPress as () => void)();
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "project", key: "p-gone", accounts: { claude: null } });
  });

  it("says when Paseo's projects can't be listed, and lists them again when asked", async () => {
    paseo.list = async () => {
      throw new Error("not connected");
    };
    const section = await mount(view([personal, work]));
    expect(textOf(section.render())).toContain("Couldn't list Paseo's projects: not connected");
    paseo.list = async () => ({ projects: PROJECTS });
    (ofType(section.render(), "IconButton")[0]!.props.onPress as () => void)();
    expect(textOf(section.render())).toContain("Loading projects…");
    await section.settle();
    expect(cards(section.render()).map((rows) => rows[0]?.props.label)).toEqual(["app", "site"]);
    expect(textOf(section.render())).not.toContain("Couldn't list");
  });

  it("is left out without a provider to choose for, and by a server that keeps no rules", async () => {
    expect((await mount(view([personal]))).render()).toBeNull();
    expect((await mount(view([personal, work], { rules: undefined }))).render()).toBeNull();
  });
});

describe("accounts pinned to folders on the Accounts screen", () => {
  const pinnedFolder = rules({ folders: { "/home/me/work": { accounts: { claude: "claude-work" }, label: "~/work" } } });

  it("lists each folder as shown, with its accounts to change, and removes it", async () => {
    const section = await mount(view([personal, work], { rules: pinnedFolder }));
    const folder = cards(section.render()).find((rows) => rows[0]?.props.label === "~/work")!;
    expect(folder.map((row) => [row.type, row.props.label, row.props.value ?? null])).toEqual([
      ["SettingsRow", "~/work", null],
      ["SettingsSelect", "Claude account", "claude-work"],
      ["SettingsAction", "Stop pinning accounts to this folder", null],
    ]);
    (folder[1]!.props.onValueChange as (value: string) => void)("claude-personal");
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "folder", key: "/home/me/work", accounts: { claude: "claude-personal" } });
    (folder[2]!.props.onPress as () => void)();
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "folder", key: "/home/me/work", accounts: { claude: null } });
  });

  it("adds a folder once it has a path and an account, then empties the form", async () => {
    const section = await mount(view([personal, work]));
    const rows = () => [...elements(section.form())].filter((row) => typeof row.type === "string" && row.type.startsWith("Settings"));
    const pin = () => rows().find((row) => row.type === "SettingsAction")!;
    expect(pin().props.disabled).toBe(true);
    (rows().find((row) => row.type === "SettingsInput")!.props.onChangeText as (text: string) => void)(" ~/work ");
    expect(pin().props.disabled).toBe(true);
    (rows().find((row) => row.type === "SettingsSelect")!.props.onValueChange as (value: string) => void)("claude-work");
    expect(pin().props.disabled).toBe(false);
    const before = rows().find((row) => row.type === "SettingsInput")!.key;
    (pin().props.onPress as () => void)();
    expect(section.rpc).toHaveBeenLastCalledWith(setAccountRules, { scope: "folder", key: "~/work", accounts: { claude: "claude-work" } });
    await section.settle();
    // A new input, with nothing in it, and nothing picked.
    expect(rows().find((row) => row.type === "SettingsInput")!.key).not.toBe(before);
    expect(rows().find((row) => row.type === "SettingsSelect")!.props.value).toBe("unpinned");
    expect(pin().props.disabled).toBe(true);
  });

  it("keeps what was typed when the folder is refused, and says why", async () => {
    const errors: string[] = [];
    paseo.toast = { error: (message) => void errors.push(message) };
    const section = await mount(view([personal, work]));
    section.rpc.mockRejectedValueOnce(new Error("Enter a full path, like ~/work or /home/me/work."));
    const rows = () => [...elements(section.form())].filter((row) => typeof row.type === "string" && row.type.startsWith("Settings"));
    (rows().find((row) => row.type === "SettingsInput")!.props.onChangeText as (text: string) => void)("work");
    (rows().find((row) => row.type === "SettingsSelect")!.props.onValueChange as (value: string) => void)("claude-work");
    const before = rows().find((row) => row.type === "SettingsInput")!.key;
    (rows().find((row) => row.type === "SettingsAction")!.props.onPress as () => void)();
    await section.settle();
    expect(errors).toEqual(["Enter a full path, like ~/work or /home/me/work."]);
    expect(rows().find((row) => row.type === "SettingsInput")!.key).toBe(before);
    expect(rows().find((row) => row.type === "SettingsSelect")!.props.value).toBe("claude-work");
  });
});

describe("the section's words", () => {
  it("lists projects by name", () => {
    expect(listedProjects(PROJECTS).map((project) => project.name)).toEqual(["app", "site"]);
  });

  it("sums a rule up by provider, naming a removed account as such", () => {
    const codex = account("codex-work", { family: "codex", label: "gpt-work" });
    expect(ruleSummary(view([work, codex]), { accounts: { codex: "codex-work", claude: "claude-work" } })).toBe("Claude: work · ChatGPT: gpt-work");
    expect(ruleSummary(view([work]), { accounts: { claude: "claude-gone" } })).toBe("Claude: a removed account");
  });

  it("says spreading decides an unpinned project's account while it's on", () => {
    expect(projectUnpinned(view([personal, work], { balanceNewAgents: true }), "claude", "/home/me/x")).toBe("Not pinned: the account with the most room");
  });
});
