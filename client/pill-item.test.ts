import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountView, StateView } from "../shared/model";
import type { MenuEntry } from "./account-menu";
import { forgetControlsShown, setControlShown } from "./control-visibility";
import { contributePills } from "./pills";
import type { StoreSnapshot, ZeroSubStore } from "./store";

// What the app hands a plugin: Paseo with composer pill items has `useAgent` and `ComposerPill`.
const app = vi.hoisted(() => ({
  agents: new Map<string, { provider: string }>(),
  ComposerPill: "ComposerPill" as unknown,
  useAgent: undefined as unknown,
}));
vi.mock("@getpaseo/plugin/client", () => ({
  get useAgent() {
    return app.useAgent;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  get ComposerPill() {
    return app.ComposerPill;
  },
}));
// Called here as a plain function: state keeps its first value, effects run at once.
const effects = vi.hoisted(() => ({ cleanups: [] as (() => void)[] }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) effects.cleanups.push(cleanup);
  },
  useState: <T,>(initial: T) => [initial, () => undefined],
  useMemo: <T,>(make: () => T) => make(),
  useRef: <T,>(initial: T) => ({ current: initial }),
  useSyncExternalStore: <T,>(_subscribe: unknown, read: () => T) => read(),
}));
vi.mock("./account-menu", () => ({
  accountMenu: (_store: unknown, entriesOf: (state: StateView) => readonly MenuEntry[]) => Object.assign(() => null, { entriesOf }),
}));
vi.mock("./reset-confirm", () => ({ resetPopover: vi.fn(() => () => null) }));
vi.mock("./fork-confirm", () => ({ forkPopover: vi.fn(() => () => null), openCodeForkPopover: vi.fn(() => () => null) }));

const AGENT = "agent-1";

function account(id: string, overrides: Partial<AccountView> = {}): AccountView {
  return {
    id,
    family: "claude",
    label: id,
    kind: "managed",
    auth: "subscription",
    api: null,
    apiEditable: false,
    email: null,
    plan: null,
    organization: null,
    status: "ready",
    disabled: false,
    isDefault: false,
    limitedUntil: null,
    usage: null,
    agentCount: 0,
    home: null,
    externalHome: false,
    sessionsShared: null,
    proxy: null,
    proxyEditable: false,
    inheritedProxy: null,
    proxyBlocked: null,
    proxyFile: null,
    proxyFollowers: [],
    launcher: null,
    egress: null,
    moving: null,
    pace: null,
    azure: null,
    bedrock: null,
    apiError: null,
    ...overrides,
  };
}

function view(accounts: AccountView[], overrides: Partial<StateView> = {}, routed = true): StateView {
  return {
    version: 1,
    accounts,
    agents: routed ? [{ agentId: AGENT, family: "claude", accountId: accounts[0]!.id, pinned: false, pendingAccountId: null, waiting: null, movable: true }] : [],
    logins: [],
    providers: { claude: "claude", codex: "codex" },
    canReopen: true,
    browserSignIn: true,
    launchers: null,
    claudeHomes: null,
    piLaunchers: null,
    piHomes: null,
    showComposerPill: true,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: false,
    autoContinue: true,
    warnings: [],
    ...overrides,
  };
}

interface Item {
  id: string;
  title: string;
  Component: (props: unknown) => ReactElement<Record<string, unknown>> | null;
}

/** The pill contributor on a Paseo that mounts composer pill items itself. */
function setUp(state: StateView, options: { inComposer?: boolean; pillItems?: boolean } = {}) {
  const snapshot: StoreSnapshot = { state, error: null, updatedAt: 0 };
  const store = {
    current: snapshot,
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    refresh: vi.fn(async () => undefined),
    rpc: vi.fn(),
  } as unknown as ZeroSubStore;
  const items: Item[] = [];
  const removed: string[] = [];
  const list = vi.fn(async () => ({ subscription: { subscribe: () => undefined } }));
  const client = {
    addComposerPill: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
    ...(options.pillItems === false
      ? {}
      : {
          addComposerPillItem(item: Item) {
            items.push(item);
            return () => removed.push(item.id);
          },
        }),
    openSurface: vi.fn(),
    paseo: { agents: { list }, workspaces: { list: vi.fn() } },
  };
  const stop = contributePills(client as unknown as PluginClientContext, store, options.inComposer ?? false);
  const openPopover = vi.fn();
  const render = (agentId = AGENT) =>
    items[0]!.Component({
      theme: { colors: {} },
      host: { id: "local", label: "local" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-1",
      agentId,
      openScreen: vi.fn(),
      openPopover,
    });
  return { client, store, items, removed, stop, list, render, openPopover };
}

describe("account pills on a Paseo that mounts composer pill items", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    app.agents = new Map([[AGENT, { provider: "claude" }]]);
    app.ComposerPill = "ComposerPill";
    app.useAgent = (id: string, select: (agent: { provider: string }) => unknown) => {
      const agent = app.agents.get(id);
      return agent ? select(agent) : null;
    };
    effects.cleanups = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    forgetControlsShown();
  });

  it("sends no agent or workspace listing when the app opens", async () => {
    const work = account("work", { isDefault: true });
    const pill = setUp(view([work, account("home")]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pill.list).not.toHaveBeenCalled();
    expect(pill.client.paseo.workspaces.list).not.toHaveBeenCalled();
    expect(pill.client.addComposerPill).not.toHaveBeenCalled();
    expect(pill.items.map((item) => item.id)).toEqual(["account"]);
    pill.stop();
    expect(pill.removed).toEqual(["account"]);
  });

  it("shows the agent's account as the pill did, and opens the same menu", () => {
    const work = account("work", { isDefault: true });
    const pill = setUp(view([work, account("home")]));
    const element = pill.render();
    expect(element?.type).toBe("ComposerPill");
    expect(element?.props).toMatchObject({ label: "work", icon: "CircleUserRound" });
    expect(String(element?.props.title)).toMatch(/^Claude account: work/);
    (element?.props.onPress as () => void)();
    expect(pill.openPopover).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for an agent Paseo hasn't shown it yet, or a provider ZeroSub doesn't route", () => {
    const pill = setUp(view([account("work", { isDefault: true }), account("home")]));
    expect(pill.render("unknown-agent")).toBeNull();
    app.agents.set("pi-agent", { provider: "opencode" });
    expect(pill.render("pi-agent")).toBeNull();
  });

  it("steps back for the Account control as before", () => {
    const pill = setUp(view([account("work", { isDefault: true }), account("home")], { agentMetadata: true }), { inComposer: true });
    setControlShown(AGENT, {}, true);
    expect(pill.render()).toBeNull();
  });

  it("looks up an agent's account the daemon hasn't routed yet, and again once its list is renewed", async () => {
    const pill = setUp(view([account("work", { isDefault: true }), account("home")], {}, false));
    pill.render();
    expect(pill.store.refresh).toHaveBeenCalledWith({ fresh: true });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(pill.store.refresh).toHaveBeenCalledTimes(2);
  });

  it("falls back to its own listing on an older app without composer pill items", async () => {
    const pill = setUp(view([account("work", { isDefault: true }), account("home")]), { pillItems: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(pill.list).toHaveBeenCalledTimes(1);
    app.ComposerPill = undefined;
    const withoutPill = setUp(view([account("work", { isDefault: true }), account("home")]));
    expect(withoutPill.items).toEqual([]);
    expect(withoutPill.list).toHaveBeenCalledTimes(1);
  });
});
