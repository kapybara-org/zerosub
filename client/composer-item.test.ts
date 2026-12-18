import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_METADATA_KEY, AGENT_METADATA_KEY, type AccountView, type AgentRoute, type PaceView, type StateView } from "../shared/model";
import { setAgentAccount } from "../shared/rpc";
import { FOLLOW, MANAGE, SHEET_CLOSE_MS, accountChoices, agentChoices, agentFace, contributeComposerItem, matching, openFromSheet } from "./composer-item";
import { watchControl } from "./control-visibility";
import type { ZeroSubStore } from "./store";

// What the app hands a plugin: Paseo 0.16 has `useComposer` and `Select`, an older app has neither.
// `sheet`: a running agent's control mounted in the composer's sheet, as its watcher found it.
const app = vi.hoisted(() => ({ useComposer: undefined as unknown, Select: undefined as unknown, Combobox: undefined as unknown, compact: true, platform: "web", sheet: null as unknown }));
vi.mock("@getpaseo/plugin/client", () => ({
  get useComposer() {
    return app.useComposer;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  get Select() {
    return app.Select;
  },
  get Combobox() {
    return app.Combobox;
  },
}));
// Drawn with React Native's own views; here it's the element the control comes down to.
vi.mock("./account-pill-button", () => ({ AccountPillButton: "AccountPillButton" }));
// A running agent's control sits in a view that checks whether it's on screen; called here as a plain
// function, its hooks do nothing, and `render` below unwraps it to the Select. In the composer's
// sheet (`app.sheet`), its one state says so, and its refs hold the watcher (the view's is unread here).
vi.mock("react-native", () => ({ View: "View" }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useRef: () => ({ current: app.sheet }),
  useEffect: () => undefined,
  useState: <T,>(initial: T) => [(app.sheet ? true : initial) as T, () => undefined],
  useMemo: <T,>(make: () => T) => make(),
  useCallback: <T,>(callback: T) => callback,
}));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  useStore: (store: { state: StateView | null }) => ({ state: store.state }),
}));

function account(id: string, fields: Partial<AccountView> = {}): AccountView {
  return {
    id,
    family: "claude",
    label: id,
    kind: "managed",
    email: null,
    plan: null,
    organization: null,
    status: "ready",
    disabled: false,
    sessionsShared: null,
    isDefault: false,
    limitedUntil: null,
    usage: null,
    agentCount: 0,
    home: null,
    auth: "subscription",
    api: null,
    apiEditable: false,
    proxy: null,
    proxyEditable: false,
    proxyBlocked: null,
    inheritedProxy: null,
    proxyFile: null,
    proxyFollowers: [],
    launcher: null,
    egress: null,
    externalHome: false,
    moving: null,
    pace: null,
    azure: null,
    bedrock: null,
    apiError: null,
    ...fields,
  };
}

const used = (usedPercent: number): AccountView["usage"] => ({
  fetchedAt: "2026-11-09T12:00:00Z",
  windows: [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt: null }],
  error: null,
  cached: false,
  resets: null,
  credits: null,
});

function view(accounts: AccountView[], fields: Partial<StateView> = {}): StateView {
  return {
    version: 1,
    accounts,
    agents: [],
    logins: [],
    providers: { claude: "claude", "claude-team": "claude", codex: "codex" },
    canReopen: true,
    browserSignIn: true,
    launchers: null,
    piLaunchers: null,
    piHomes: null,
    claudeHomes: null,
    showComposerPill: true,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: true,
    autoContinue: true,
    agentMetadata: true,
    warnings: [],
    ...fields,
  };
}

const paced = (fields: Partial<PaceView>): PaceView => ({
  fiveHourUsed: 0,
  fiveHourProjected: 0,
  pendingFiveHour: 0,
  weeklyUsed: 0,
  pendingWeekly: 0,
  weekElapsed: 50,
  pending: 0,
  gated: false,
  ...fields,
});

const main = account("main", { isDefault: true, usage: used(42) });
const work = account("work", { usage: used(7) });
const home = account("home");

describe("the accounts a composer without an agent offers", () => {
  it("shows an Antigravity gateway default ahead of account balancing", () => {
    const gateway = account("gateway", { family: "antigravity", auth: "api", isDefault: true });
    const google = account("google", { family: "antigravity" });
    const state = view([google, gateway], { balanceNewAgents: true, providers: { antigravity: "antigravity" } });
    expect(accountChoices(state, "antigravity", undefined)?.options[0]).toMatchObject({
      value: FOLLOW, label: "gateway", description: "Default",
    });
  });

  it("lists the default first, as the choice that names no account, then the others", () => {
    expect(accountChoices(view([work, main, home]), "claude", undefined)).toEqual({
      icon: "CircleUserRound",
      title: "Claude account",
      value: FOLLOW,
      options: [
        { value: FOLLOW, label: "main", description: "Default · 42% used" },
        { value: "work", label: "work", description: "7% used" },
        { value: "home", label: "home", description: undefined },
      ],
    });
  });

  it("shows the account that was chosen, also for a profile of the provider", () => {
    expect(accountChoices(view([main, work]), "claude", "work")?.value).toBe("work");
    expect(accountChoices(view([main, work]), "claude-team", "work")?.value).toBe("work");
  });

  it("reads a choice it doesn't offer as none", () => {
    const state = view([main, work, account("chatgpt", { family: "codex" }), account("out", { status: "signed_out" })]);
    for (const chosen of ["gone", "chatgpt", "out", "main", "", 7, null, { id: "work" }]) {
      expect(accountChoices(state, "claude", chosen)?.value, String(chosen)).toBe(FOLLOW);
    }
  });

  it("offers nothing where the host's Paseo keeps no agent metadata to carry the choice in", () => {
    // An app from 0.16 with a host before it, or a ZeroSub on the host from before it said.
    expect(accountChoices(view([main, work], { agentMetadata: false }), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, work], { agentMetadata: undefined }), "claude", undefined)).toBeNull();
  });

  it("offers nothing without a second account, with the account button off, or for a provider ZeroSub doesn't route", () => {
    expect(accountChoices(view([main]), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, account("chatgpt", { family: "codex" })]), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, work], { showComposerPill: false }), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, work]), "opencode", undefined)).toBeNull();
    expect(accountChoices(view([main, work]), null, undefined)).toBeNull();
  });

  it("leaves out accounts that can't take a new agent", () => {
    const state = view([main, work, account("out", { status: "signed_out" }), account("off", { status: "disabled" }), account("full", { status: "limited" })]);
    expect(accountChoices(state, "claude", undefined)?.options.map((option) => option.value)).toEqual([FOLLOW, "work"]);
    // With automatic switching off, an agent may start on an account at its limit.
    const manual = accountChoices({ ...state, autoSwitch: false }, "claude", "full");
    expect(manual?.value).toBe("full");
    expect(manual?.options.at(-1)).toEqual({ value: "full", label: "full", description: "Limit reached" });
  });

  it("says Automatic when new agents are spread, or the default can't take one, and lists every account", () => {
    const automatic = { value: FOLLOW, label: "Automatic", description: "The account with the most room" };
    expect(accountChoices(view([main, work], { balanceNewAgents: true }), "claude", undefined)?.options).toEqual([
      automatic,
      { value: "main", label: "main", description: "42% used" },
      { value: "work", label: "work", description: "7% used" },
    ]);
    const full = account("main", { isDefault: true, status: "limited" });
    expect(accountChoices(view([full, work, home]), "claude", undefined)?.options.map((option) => option.label)).toEqual(["Automatic", "work", "home"]);
  });

  it("puts the next-new-agent pick first, ahead of spreading and the default", () => {
    const picked = account("work", { nextAgentUntil: "2026-11-09T12:10:00Z", usage: used(7) });
    for (const balanceNewAgents of [false, true]) {
      expect(accountChoices(view([main, picked], { balanceNewAgents }), "claude", undefined)?.options).toEqual([
        { value: FOLLOW, label: "work", description: "Picked for the next new agent · 7% used" },
        { value: "main", label: "main", description: "42% used" },
      ]);
    }
  });

  describe("with an account pinned to a project", () => {
    // The composer isn't told which project it's in, so the first choice can't name the account.
    const pinned = (fields: Partial<StateView> = {}) =>
      view([main, work, home], { rules: { projects: { p1: { accounts: { claude: "work" } } }, workspaces: {}, folders: {} }, ...fields });

    it("says Automatic, saying the pinned account comes before the default, and lists the default with the rest", () => {
      expect(accountChoices(pinned(), "claude", undefined)?.options).toEqual([
        { value: FOLLOW, label: "Automatic", description: "The account pinned here, else main" },
        { value: "main", label: "main", description: "42% used" },
        { value: "work", label: "work", description: "7% used" },
        { value: "home", label: "home", description: undefined },
      ]);
      expect(accountChoices(pinned({ balanceNewAgents: true }), "claude", undefined)?.options[0]?.description).toBe(
        "The account pinned here, else the account with the most room",
      );
    });

    it("reads as before while no pinned account can take a new agent, as routing then passes them over", () => {
      const out = account("work", { status: "signed_out" });
      expect(accountChoices(view([main, out, home], { rules: pinned().rules }), "claude", undefined)?.options[0]).toEqual({
        value: FOLLOW, label: "main", description: "Default · 42% used",
      });
    });

    it("keeps the next-new-agent pick first, which comes before any pin", () => {
      const picked = account("home", { nextAgentUntil: "2026-11-09T12:10:00Z" });
      expect(accountChoices(view([main, work, picked], { rules: pinned().rules }), "claude", undefined)?.options[0]).toEqual({
        value: FOLLOW, label: "home", description: "Picked for the next new agent",
      });
    });

    it("reads as before for a provider with no account pinned", () => {
      const chatgpt = [account("gpt-main", { family: "codex", isDefault: true }), account("gpt-work", { family: "codex" })];
      expect(accountChoices(view(chatgpt, { rules: pinned().rules }), "codex", undefined)?.options[0]).toMatchObject({ value: FOLLOW, label: "gpt-main" });
    });
  });
});

describe("pacing in the menu", () => {
  const pacedMain = account("main", {
    isDefault: true,
    usage: used(72),
    pace: paced({ fiveHourUsed: 72, fiveHourProjected: 91, weeklyUsed: 60, pending: 1, pendingFiveHour: 10, gated: true }),
  });
  const pacedWork = account("work", { usage: used(7), pace: paced({ fiveHourUsed: 7, fiveHourProjected: 12, weeklyUsed: 20 }) });
  const spreading = (accounts: AccountView[], fields: Partial<StateView> = {}) =>
    view(accounts, { balanceNewAgents: true, pacedNext: { claude: "work" }, ...fields });

  it("shows pacing on each account while spreading", () => {
    expect(accountChoices(spreading([pacedMain, pacedWork]), "claude", undefined)?.options).toEqual([
      { value: FOLLOW, label: "Automatic", description: "Pacing picks work" },
      { value: "main", label: "main", description: "Held back: busy hour" },
      { value: "work", label: "work", description: "Picks next" },
    ]);
  });

  it("keeps the usual text without a pace, and says Limit reached for a limited account", () => {
    expect(accountChoices(spreading([main, work], { pacedNext: undefined }), "claude", undefined)?.options.map((option) => option.description)).toEqual([
      "The account with the most room",
      "42% used",
      "7% used",
    ]);
    const full = account("work", { status: "limited" });
    expect(accountChoices(spreading([pacedMain, full], { autoSwitch: false }), "claude", undefined)?.options.at(-1)?.description).toBe("Limit reached");
  });

  it("keeps Automatic's usual text when the paced account isn't offered", () => {
    const out = account("work", { status: "signed_out" });
    const third = account("home");
    expect(accountChoices(spreading([pacedMain, out, third]), "claude", undefined)?.options[0]?.description).toBe("The account with the most room");
  });

  it("keeps the one-time pick first, as the pick, and doesn't say Picks next on another account", () => {
    const picked = account("main", { isDefault: true, nextAgentUntil: "2026-11-09T12:10:00Z", pace: paced({ fiveHourUsed: 5, fiveHourProjected: 6 }) });
    const options = accountChoices(spreading([picked, pacedWork]), "claude", undefined)?.options;
    expect(options?.[0]).toMatchObject({ label: "main", description: "Picked for the next new agent" });
    expect(options?.[1]?.description).toBe("Room to spare");
  });
});

interface Item {
  id: string;
  Component: (props: unknown) => ReactElement<Record<string, unknown>> | null;
}

/** The app as `contributeComposerItem` sees it, and the composer its item sits in. */
function setUp(state: StateView | null, composer: { context: string; provider?: string | null; metadata?: Record<string, unknown> }) {
  const items: Item[] = [];
  const removed: string[] = [];
  const setMetadata = vi.fn(async (_patch: Record<string, string | null>) => undefined);
  const moved = { reopened: ["agent-1"], deferred: [], failed: [], pending: [], continuedIn: null };
  const rpc = vi.fn(async (_contract: unknown, _input: unknown): Promise<unknown> => moved);
  const openSurface = vi.fn();
  const focus = vi.fn(async () => undefined);
  app.useComposer = () => ({ context: composer.context, agent: { provider: composer.provider ?? "claude", metadata: composer.metadata ?? {} }, setMetadata, focus });
  app.Select = "Select";
  const client = {
    openSurface,
    addComposerItem(item: Item) {
      items.push(item);
      return () => removed.push(item.id);
    },
  } as unknown as PluginClientContext;
  const control = contributeComposerItem(client, { state, rpc } as unknown as ZeroSubStore);
  return { items, removed, setMetadata, rpc, openSurface, focus, control, render: () => unwrap(items[0]!.Component(host())) };
}

/** What Paseo hands a composer item: a phone's composer is compact. */
function host() {
  return { theme: {}, host: { id: "local", label: "local" }, layout: { compact: app.compact, platform: app.platform } };
}

/** The Select a rendered control comes down to, past the components and the view around it. */
function unwrap(element: ReactElement<Record<string, unknown>> | null): ReactElement<Record<string, unknown>> | null {
  let current = element;
  while (current && typeof current.type === "function") current = (current.type as (props: unknown) => typeof current)(current.props);
  if (current?.type === "View") current = [current.props.children].flat().find(Boolean) as typeof current;
  return current;
}

describe("the account control for an agent that doesn't exist yet", () => {
  beforeEach(() => {
    app.useComposer = undefined;
    app.Select = undefined;
  });

  it("is left out of an app without composer items", () => {
    const store = { state: view([main, work]) } as unknown as ZeroSubStore;
    const added = vi.fn(() => () => undefined);
    // Paseo before 0.16: no `addComposerItem`, no `useComposer`, no `Select`.
    const older = contributeComposerItem({} as PluginClientContext, store);
    expect(older.added).toBe(false);
    expect(() => older.stop()).not.toThrow();
    // Whichever of the three is missing, nothing is added, and the account button is told so.
    expect(contributeComposerItem({ addComposerItem: added } as unknown as PluginClientContext, store).added).toBe(false);
    app.useComposer = () => ({});
    expect(contributeComposerItem({ addComposerItem: added } as unknown as PluginClientContext, store).added).toBe(false);
    expect(added).not.toHaveBeenCalled();
  });

  it("is added once and removed with the plugin", () => {
    const { items, removed, control } = setUp(view([main, work]), { context: "draft" });
    expect(items.map((item) => item.id)).toEqual(["account"]);
    expect(control.added).toBe(true);
    control.stop();
    expect(removed).toEqual(["account"]);
  });

  it("carries on without it when the app refuses the item", () => {
    app.useComposer = () => ({});
    app.Select = "Select";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = {
      addComposerItem() {
        throw new Error("Duplicate composer item");
      },
    } as unknown as PluginClientContext;
    const control = contributeComposerItem(client, { state: null } as unknown as ZeroSubStore);
    expect(control.added).toBe(false);
    expect(() => control.stop()).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("shows in a new agent's tab and on the New workspace screen, and for a running agent only once it knows which", () => {
    for (const context of ["draft", "new-workspace"]) {
      const element = setUp(view([main, work]), { context, metadata: { [ACCOUNT_METADATA_KEY]: "work" } }).render();
      expect(element?.type, context).toBe("Select");
      expect(element?.props, context).toMatchObject({ title: "Claude account", icon: "CircleUserRound", value: "work" });
      expect((element?.props.options as { value: string }[]).map((option) => option.value), context).toEqual([FOLLOW, "work"]);
    }
    expect(setUp(view([main, work]), { context: "agent" }).render()).toBeNull();
  });

  it("is named for the provider whose accounts it lists, a profile of it included", () => {
    const state = view([main, work, account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })]);
    expect(setUp(state, { context: "draft", provider: "codex" }).render()?.props.title).toBe("ChatGPT account");
    expect(setUp(state, { context: "new-workspace", provider: "claude-team" }).render()?.props.title).toBe("Claude account");
  });

  it("shows nothing until the accounts are known, or when there's nothing to choose", () => {
    expect(setUp(null, { context: "draft" }).render()).toBeNull();
    expect(setUp(view([main]), { context: "draft" }).render()).toBeNull();
    expect(setUp(view([main, work]), { context: "draft", provider: "opencode" }).render()).toBeNull();
  });

  it("names the chosen account in the new agent's metadata, and takes it out again for the first choice", async () => {
    const { render, setMetadata } = setUp(view([main, work]), { context: "draft" });
    const change = render()!.props.onValueChange as (event: { value: string }) => Promise<void>;
    await change({ value: "work" });
    expect(setMetadata).toHaveBeenLastCalledWith({ [ACCOUNT_METADATA_KEY]: "work" });
    await change({ value: FOLLOW });
    expect(setMetadata).toHaveBeenLastCalledWith({ [ACCOUNT_METADATA_KEY]: null });
  });

  it("doesn't show on a host without metadata support, where choosing would fail the agent's creation", () => {
    for (const context of ["draft", "new-workspace"]) {
      expect(setUp(view([main, work], { agentMetadata: false }), { context }).render(), context).toBeNull();
      expect(setUp(view([main, work], { agentMetadata: undefined }), { context }).render(), context).toBeNull();
    }
  });
});

const route = (fields: Partial<AgentRoute> = {}): AgentRoute => ({
  agentId: "agent-1",
  family: "claude",
  accountId: "main",
  pinned: false,
  pendingAccountId: null,
  waiting: null,
  movable: true,
  inComposer: true,
  ...fields,
});
const running = (accounts: AccountView[], fields: Partial<AgentRoute> = {}, more: Partial<StateView> = {}) => view(accounts, { agents: [route(fields)], ...more });

describe("the accounts a running agent's composer offers", () => {
  it("lists the agent's account first, then the others, and the Accounts screen", () => {
    expect(agentChoices(running([work, main, home]), "agent-1")).toEqual({
      icon: "CircleUserRound",
      title: "Claude account",
      value: "main",
      options: [
        { value: "main", label: "main", description: "42% used" },
        { value: "work", label: "work", description: "7% used" },
        { value: "home", label: "home", description: undefined },
        { value: MANAGE, label: "Manage accounts…" },
      ],
    });
  });

  it("says by the agent's account when the agent started there because its weekly reset was near", () => {
    const near = agentChoices(running([main, work], { selectionReason: "weekly_reset" }), "agent-1")!;
    expect(near.options[0]).toEqual({ value: "main", label: "main", description: "Weekly reset was near · 42% used" });
    // Only by its own account, and with no usage reading the note stands alone.
    expect(near.options[1]!.description).toBe("7% used");
    const unread = agentChoices(running([home, work], { accountId: "home", selectionReason: "weekly_reset" }), "agent-1")!;
    expect(unread.options[0]!.description).toBe("Weekly reset was near");
    expect(agentChoices(running([main, work]), "agent-1")!.options[0]!.description).toBe("42% used");
  });

  it("says by the agent's account when the agent started there because its week would reset unused", () => {
    const room = agentChoices(running([main, work], { selectionReason: "weekly_room" }), "agent-1")!;
    expect(room.options[0]).toEqual({ value: "main", label: "main", description: "Week would reset unused · 42% used" });
    expect(room.options[1]!.description).toBe("7% used");
  });

  it("says the weekly-reset note on the agent's own account while spreading, and pacing's verdict on the others", () => {
    const pacedMain = account("main", { isDefault: true, usage: used(72), pace: paced({ fiveHourUsed: 72, fiveHourProjected: 91, gated: true }) });
    const pacedWork = account("work", { usage: used(7), pace: paced({ fiveHourUsed: 7, fiveHourProjected: 12, weeklyUsed: 20 }) });
    const spreading = { balanceNewAgents: true, pacedNext: { claude: "work" } };
    const options = agentChoices(running([pacedMain, pacedWork], { selectionReason: "weekly_reset" }, spreading), "agent-1")!.options;
    expect(options.map((option) => option.description)).toEqual(["Weekly reset was near", "Picks next", undefined]);
    // On another account than the one it started on, the agent's account has pacing's verdict like the rest.
    const moved = agentChoices(running([pacedMain, pacedWork], { accountId: "work" }, spreading), "agent-1")!.options;
    expect(moved.map((option) => option.description)).toEqual(["Picks next", "Held back: busy hour", undefined]);
  });

  it("shows pacing's verdict on each account while spreading, as the account button does", () => {
    const pacedMain = account("main", { isDefault: true, usage: used(72), pace: paced({ fiveHourUsed: 72, fiveHourProjected: 91, gated: true }) });
    const pacedWork = account("work", { usage: used(7), pace: paced({ fiveHourUsed: 7, fiveHourProjected: 12, weeklyUsed: 20 }) });
    const options = agentChoices(running([pacedMain, pacedWork], {}, { balanceNewAgents: true, pacedNext: { claude: "work" } }), "agent-1")!.options;
    expect(options.map((option) => option.description)).toEqual(["Held back: busy hour", "Picks next", undefined]);
  });

  it("offers the way back to the default to an agent that was given an account", () => {
    const options = agentChoices(running([main, work], { accountId: "work", pinned: true }), "agent-1")!.options;
    expect(options.map((option) => option.label)).toEqual(["work", "main", "Follow default (main)", "Manage accounts…"]);
    expect(options[2]!.value).toBe(FOLLOW);
  });

  it("names both accounts while a move is under way, as the account button does", () => {
    const moving = agentChoices(running([main, work], { accountId: "work", pinned: true, pendingAccountId: "main", waiting: "turn" }), "agent-1")!;
    expect(moving.value).toBe("work");
    expect(moving.options[0]!.label).toBe("main → work");
  });

  it("leaves out accounts the agent can't move to, and marks its own at a limit", () => {
    const full = account("main", { isDefault: true, status: "limited" });
    const state = running([full, work, account("out", { status: "signed_out" }), account("off", { status: "disabled" }), account("spent", { status: "limited" })]);
    const choices = agentChoices(state, "agent-1")!;
    expect(choices.icon).toBe("CircleAlert");
    expect(choices.options.map((option) => option.value)).toEqual(["main", "work", MANAGE]);
    expect(choices.options[0]!.description).toBe("Limit reached");
    // With automatic switching off, an agent can be put on an account at its limit.
    expect(agentChoices({ ...state, autoSwitch: false }, "agent-1")!.options.map((option) => option.value)).toEqual(["main", "work", "spent", MANAGE]);
  });

  it("offers a ChatGPT thread its continuation on another account, and a Grok conversation no other", () => {
    const chatgpt = [account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })];
    const thread = agentChoices(running(chatgpt, { family: "codex", accountId: "a", movable: false, pinned: true }), "agent-1")!;
    expect(thread.options.map((option) => option.label)).toEqual(["a", "Continue on b", "Manage accounts…"]);
    const grok = [account("x", { family: "grok", isDefault: true }), account("y", { family: "grok" })];
    const conversation = agentChoices(running(grok, { family: "grok", accountId: "x", movable: false }), "agent-1")!;
    expect(conversation.options.map((option) => option.label)).toEqual(["x", "Manage accounts…"]);
  });

  it("offers nothing for an agent it can't place, with one account, or with the account button off", () => {
    expect(agentChoices(running([main, work]), "another-agent")).toBeNull();
    expect(agentChoices(running([main, work], { inComposer: false }), "agent-1")).toBeNull();
    expect(agentChoices(running([main, work], { accountId: "gone" }), "agent-1")).toBeNull();
    expect(agentChoices(running([main]), "agent-1")).toBeNull();
    expect(agentChoices(running([main, work], {}, { showComposerPill: false }), "agent-1")).toBeNull();
  });

});

describe("the account control of a running agent", () => {
  beforeEach(() => {
    app.useComposer = undefined;
    app.Select = undefined;
  });
  const named = { [AGENT_METADATA_KEY]: "agent-1" };

  it("shows the agent's account once the agent's metadata says which agent it is", () => {
    const element = setUp(running([main, work]), { context: "agent", metadata: named }).render();
    expect(element?.type).toBe("Select");
    expect(element?.props).toMatchObject({ title: "Claude account", icon: "CircleUserRound", value: "main" });
    // Until the daemon has written the ID there, and for an agent it doesn't route, nothing shows.
    expect(setUp(running([main, work]), { context: "agent" }).render()).toBeNull();
    expect(setUp(running([main, work]), { context: "agent", metadata: { [AGENT_METADATA_KEY]: "another-agent" } }).render()).toBeNull();
    expect(setUp(running([main, work]), { context: "agent", metadata: { [AGENT_METADATA_KEY]: 7 } }).render()).toBeNull();
  });

  it("moves the agent to the chosen account, and back to the default", async () => {
    const { render, rpc, setMetadata } = setUp(running([main, work], { accountId: "work", pinned: true }), { context: "agent", metadata: named });
    const change = render()!.props.onValueChange as (event: { value: string }) => Promise<void> | void;
    await change({ value: "main" });
    expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: "main" });
    await change({ value: FOLLOW });
    expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: null });
    expect(rpc).toHaveBeenCalledTimes(2);
    // The account it's on already is no move, and a running agent's choice isn't kept in its metadata.
    await change({ value: "work" });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(setMetadata).not.toHaveBeenCalled();
  });

  it("opens the Accounts screen from its last choice", () => {
    const { render, rpc, openSurface, focus } = setUp(running([main, work]), { context: "agent", metadata: named });
    // At once outside the composer's sheet, where there's nothing to close first and the cursor stays put.
    expect((render()!.props.onValueChange as (event: { value: string }) => Promise<void> | void)({ value: MANAGE })).toBeUndefined();
    expect(openSurface).toHaveBeenCalledWith("accounts");
    expect(rpc).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("hands Paseo a move that didn't work, to show", async () => {
    const { render, rpc } = setUp(running([main, work]), { context: "agent", metadata: named });
    rpc.mockResolvedValueOnce({ reopened: [], deferred: [], failed: [{ agentId: "agent-1", error: "no session" }], pending: [], continuedIn: null });
    const change = render()!.props.onValueChange as (event: { value: string }) => Promise<void>;
    await expect(change({ value: "work" })).rejects.toThrow(/work/);
  });
});

// With keepComposerPill on, a running agent's control reads as its account button does.
describe("a running agent's control, as the account button shows it", () => {
  beforeEach(() => {
    app.useComposer = undefined;
    app.Select = undefined;
    app.Combobox = undefined;
    // A phone's composer, unless a test says otherwise: there the control is Paseo's own.
    app.compact = true;
    app.platform = "web";
  });
  const named = { [AGENT_METADATA_KEY]: "agent-1" };

  it("is the account button itself off a phone: the usage on a pill that opens the button's own menu", () => {
    app.Combobox = "Combobox";
    app.compact = false;
    const element = setUp(running([main, work]), { context: "agent", metadata: named }).render()!;
    expect(element.type).toBe("AccountPillButton");
    expect(element.props).toMatchObject({ agentId: "agent-1", label: "5h 42", icon: "CircleUserRound" });
    // Its tooltip is the account button's: the account, then a line for each window
    expect((element.props.title as string).split("\n").slice(0, 2)).toEqual(["Claude account: main", "5h 42%"]);
    expect(typeof element.props.Menu).toBe("function");
    // On a phone the control is only ever in the composer's sheet: a list there, not a menu over it.
    app.compact = true;
    expect(setUp(running([main, work]), { context: "agent", metadata: named }).render()?.type).toBe("Combobox");
    // With the preference off, as before.
    app.compact = false;
    expect(setUp(running([main, work], {}, { keepComposerPill: false }), { context: "agent", metadata: named }).render()?.type).toBe("Select");
  });

  it("checks whether it's on screen whenever its view is laid out, as when its tab comes into view", () => {
    app.Combobox = "Combobox";
    for (const compact of [false, true]) {
      app.compact = compact;
      const { items } = setUp(running([main, work]), { context: "agent", metadata: named });
      let element = items[0]!.Component(host());
      while (element && typeof element.type === "function") element = (element.type as (props: unknown) => typeof element)(element.props);
      expect(element?.type).toBe("View");
      expect(typeof element?.props.onLayout).toBe("function");
    }
  });

  it("is Paseo's own control in the native apps, also where the composer isn't compact (a tablet, a phone on its side)", () => {
    // The pill's menu is placed with `position: fixed`, which only React Native for the web has.
    app.Combobox = "Combobox";
    app.compact = false;
    app.platform = "ios";
    expect(setUp(running([main, work]), { context: "agent", metadata: named }).render()?.type).toBe("Combobox");
    app.platform = "android";
    expect(setUp(running([main, work]), { context: "agent", metadata: named }).render()?.type).toBe("Combobox");
  });

  it("says the account's usage on the control, and each account's name and usage in the list", () => {
    const face = agentFace(running([main, work, home]), "agent-1")!;
    expect(face.value).toEqual({ id: "main", label: "5h 42" });
    expect(face.entries).toEqual([
      { id: "main", label: "main", description: "5h 42%" },
      { id: "work", label: "work", description: "5h 7%" },
      { id: "home", label: "home", description: "5h – · 7d –" },
      { id: MANAGE, label: "Manage accounts…" },
    ]);
    // Nothing where the plain control has nothing.
    expect(agentFace(running([main, work]), "another-agent")).toBeNull();
  });

  it("names both accounts while a move is under way, and says why an account can't be used", () => {
    const moving = agentFace(running([main, work], { accountId: "work", pinned: true, pendingAccountId: "main", waiting: "turn" }), "agent-1")!;
    expect(moving.value.label).toBe("main → work");
    expect(moving.entries[0]).toEqual({ id: "work", label: "main → work" });
    const full = account("main", { isDefault: true, status: "limited", usage: used(100) });
    const out = agentFace(running([full, work], {}, { autoSwitch: false }), "agent-1")!;
    expect(out.value.label).toBe("5h 100");
    expect(out.entries[0]).toEqual({ id: "main", label: "main", description: "5h 100%" });
  });

  it("offers a ChatGPT thread its continuation by name", () => {
    const chatgpt = [account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })];
    const thread = agentFace(running(chatgpt, { family: "codex", accountId: "a", movable: false, pinned: true }), "agent-1")!;
    expect(thread.entries.map((entry) => entry.label)).toEqual(["a", "Continue on b", "Manage accounts…"]);
  });

  it("names a ChatGPT agent's provider in the pill's tooltip and on the list, as the account button does", () => {
    app.Combobox = "Combobox";
    app.compact = false;
    const state = running([account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })], { family: "codex", accountId: "a" });
    const pill = setUp(state, { context: "agent", provider: "codex", metadata: named }).render()!;
    expect(pill.type).toBe("AccountPillButton");
    // Its tooltip, which is also what a screen reader reads out for it.
    expect(pill.props).toMatchObject({ title: "ChatGPT account: a", icon: "CircleUserRound" });
    app.compact = true;
    expect(setUp(state, { context: "agent", provider: "codex", metadata: named }).render()?.props).toMatchObject({ title: "ChatGPT account" });
  });

  it("shows as a list that can say the usage on the control, and moves the agent from it", async () => {
    app.Combobox = "Combobox";
    const { render, rpc, openSurface } = setUp(running([main, work]), { context: "agent", metadata: named });
    const element = render()!;
    expect(element.type).toBe("Combobox");
    expect(element.props).toMatchObject({ title: "Claude account", icon: "CircleUserRound", value: { id: "main", label: "5h 42" } });
    const search = element.props.search as (input: { query: string }) => Promise<{ id: string }[]>;
    expect((await search({ query: "" })).map((entry) => entry.id)).toEqual(["main", "work", MANAGE]);
    expect((await search({ query: "WOR" })).map((entry) => entry.id)).toEqual(["work"]);
    const select = element.props.onSelect as (input: { item: { id: string } }) => Promise<void> | void;
    await select({ item: { id: "work" } });
    expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: "work" });
    await select({ item: { id: MANAGE } });
    expect(openSurface).toHaveBeenCalledWith("accounts");
  });

  it("stays a plain Select with the preference off, or in an app without the list", () => {
    app.Combobox = "Combobox";
    expect(setUp(running([main, work], {}, { keepComposerPill: false }), { context: "agent", metadata: named }).render()?.type).toBe("Select");
    app.Combobox = undefined;
    expect(setUp(running([main, work]), { context: "agent", metadata: named }).render()?.type).toBe("Select");
  });

  it("matches a search against the name and the usage", () => {
    const entries = [{ id: "a", label: "work", description: "5h 7%" }, { id: "b", label: "home" }];
    expect(matching(entries, "  ")).toEqual(entries);
    expect(matching(entries, "HOME").map((entry) => entry.id)).toEqual(["b"]);
    expect(matching(entries, "7%").map((entry) => entry.id)).toEqual(["a"]);
  });
});

// In a composer too narrow for it, the control is in the composer's sheet (Paseo's Features dialog),
// which Paseo gives a composer item no way to close. The Accounts screen opened over it left it open:
// above the screen, and on the web past closing, the chat it belongs to set aside.
describe("the Accounts screen opened from the composer's sheet", () => {
  const named = { [AGENT_METADATA_KEY]: "agent-1" };
  beforeEach(() => {
    app.useComposer = undefined;
    app.Select = undefined;
    app.Combobox = "Combobox";
    // The desktop app, where the control in the sheet is Paseo's list all the same.
    app.compact = false;
    app.platform = "web";
  });

  /** The control's mount in the sheet, as its watcher sees it: a view in one of Paseo's dialogs. */
  function inSheet() {
    const watcher = watchControl("agent-1", () => ({ checkVisibility: () => true, closest: () => ({}) }), () => undefined, 60_000);
    app.sheet = watcher;
    return watcher;
  }

  it("closes the sheet first, by putting the cursor in the composer, and opens once the sheet is gone", async () => {
    // Paseo's searchable list, and its Select with the account button's look turned off.
    for (const keepComposerPill of [true, false]) {
      const sheet = inSheet();
      try {
        const { render, rpc, openSurface, focus } = setUp(running([main, work], {}, { keepComposerPill }), { context: "agent", metadata: named });
        const element = render()!;
        expect(element.type, String(keepComposerPill)).toBe(keepComposerPill ? "Combobox" : "Select");
        const opening = keepComposerPill
          ? (element.props.onSelect as (input: { item: { id: string } }) => Promise<void> | void)({ item: { id: MANAGE } })
          : (element.props.onValueChange as (event: { value: string }) => Promise<void> | void)({ value: MANAGE });
        await Promise.resolve();
        expect(focus).toHaveBeenCalledOnce();
        expect(openSurface).not.toHaveBeenCalled();
        // Paseo closes the sheet, and the control in it goes too.
        sheet.stop();
        await opening;
        expect(openSurface).toHaveBeenCalledOnce();
        expect(openSurface).toHaveBeenCalledWith("accounts");
        expect(rpc).not.toHaveBeenCalled();
      } finally {
        sheet.stop();
        app.sheet = null;
      }
    }
  });

  it("moves the agent from the sheet at once, leaving the sheet open", async () => {
    const sheet = inSheet();
    try {
      const { render, rpc, openSurface, focus } = setUp(running([main, work]), { context: "agent", metadata: named });
      await (render()!.props.onSelect as (input: { item: { id: string } }) => Promise<void> | void)({ item: { id: "work" } });
      expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: "work" });
      expect(focus).not.toHaveBeenCalled();
      expect(openSurface).not.toHaveBeenCalled();
    } finally {
      sheet.stop();
      app.sheet = null;
    }
  });

  it("opens the screen anyway, once, when the sheet hasn't gone in time or the cursor couldn't get there", async () => {
    vi.useFakeTimers();
    try {
      const open = vi.fn();
      const focus = vi.fn(() => Promise.reject(new Error("The composer input could not take focus.")));
      const opening = openFromSheet({ focus }, new Promise<void>(() => undefined), open);
      await vi.advanceTimersByTimeAsync(SHEET_CLOSE_MS - 1);
      expect(focus).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await opening;
      expect(open).toHaveBeenCalledOnce();
      // Gone before the wait is up: opened then, and not again when it would have been up.
      const early = vi.fn();
      await openFromSheet({ focus: async () => undefined }, Promise.resolve(), early);
      expect(early).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(SHEET_CLOSE_MS);
      expect(early).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the screen at once in an app whose composer can't take the cursor, as before", () => {
    const open = vi.fn();
    expect(openFromSheet({}, new Promise<void>(() => undefined), open)).toBeUndefined();
    expect(open).toHaveBeenCalledOnce();
  });

  it("hands Paseo a screen that didn't open, to show", async () => {
    const opening = openFromSheet({ focus: async () => undefined }, Promise.resolve(), () => {
      throw new Error("No such screen");
    });
    await expect(opening).rejects.toThrow("No such screen");
  });
});
