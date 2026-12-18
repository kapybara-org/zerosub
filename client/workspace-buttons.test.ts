import type { PluginButton, PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import type { AccountRules, AccountView, StateView } from "../shared/model";
import { setAccountRules } from "../shared/rpc";
import type { MenuEntry } from "./account-menu";
import type { StoreSnapshot, ZeroSubStore } from "./store";
import { contributeWorkspaceButtons } from "./workspace-buttons";

// The menu is a React Native view; mocked, it keeps what it reads its entries with, so they can be read as it would.
vi.mock("./account-menu", () => ({
  accountMenu: (_store: unknown, entriesOf: (state: StateView) => readonly MenuEntry[]) => Object.assign(() => null, { entriesOf }),
}));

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
    version: 1, accounts, agents: [], logins: [], providers: { claude: "claude", codex: "codex" }, canReopen: true, browserSignIn: true,
    launchers: null, claudeHomes: null, piLaunchers: null, piHomes: null, showComposerPill: true, keepComposerPill: true,
    openCodeAvailable: false, autoSwitch: true, autoContinue: true, warnings: [], rules: rules(), ...overrides,
  };
}

const personal = account("claude-personal", { label: "personal", isDefault: true });
const work = account("claude-work", { label: "work" });
const out = account("claude-out", { label: "out", status: "signed_out" });

const APP = { id: "ws-app", name: "feature", projectId: "project-app", projectDisplayName: "app", projectRootPath: "/home/me/work/app", workspaceDirectory: "/home/me/.paseo/worktrees/app/feature" };
const SIDE = { id: "ws-side", name: "side", projectId: "project-side", projectDisplayName: "side", projectRootPath: "/home/me/side", workspaceDirectory: "/home/me/side" };

/** The buttons over a store and a Paseo client that only do what they use. */
async function harness(initial: StateView, workspaces = [APP, SIDE]) {
  let snapshot: StoreSnapshot = { state: initial, error: null, updatedAt: 0 };
  const listeners = new Set<() => void>();
  const store = {
    get current() {
      return snapshot;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: vi.fn(async () => undefined),
    rpc: vi.fn(async () => ({ ok: true, key: "" })),
  } as unknown as ZeroSubStore & { rpc: ReturnType<typeof vi.fn> };
  const registrations = new Map<string, { update: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }>();
  let observer: { snapshot(page: unknown): void; update(message: unknown): void } | null = null;
  const release = vi.fn(async () => undefined);
  const client = {
    addHeaderButton: vi.fn((contribution: { workspaceId: string; button: PluginButton }) => {
      const registration = { update: vi.fn(), remove: vi.fn() };
      registrations.set(contribution.workspaceId, registration);
      return registration;
    }),
    openSurface: vi.fn(),
    paseo: {
      workspaces: {
        list: vi.fn(async () => ({ subscription: { subscribe: (next: typeof observer) => void (observer = next), release } })),
      },
    },
  };
  const stop = contributeWorkspaceButtons(client as unknown as PluginClientContext, store);
  await Promise.resolve();
  await Promise.resolve();
  observer!.snapshot({ entries: workspaces, pageInfo: { hasMore: false, nextCursor: null } });
  const added = (workspaceId: string) => client.addHeaderButton.mock.calls.filter(([contribution]) => contribution.workspaceId === workspaceId).at(-1)?.[0];
  return {
    store,
    client,
    registrations,
    release,
    stop,
    publish(state: StateView) {
      snapshot = { state, error: null, updatedAt: 0 };
      for (const listener of [...listeners]) listener();
    },
    update(message: unknown) {
      observer!.update(message);
    },
    /** Which workspaces have a button now. */
    shown(): string[] {
      return [...registrations].filter(([, registration]) => registration.remove.mock.calls.length === 0).map(([id]) => id).sort();
    },
    /** A workspace's menu as it reads now. */
    items(workspaceId: string): readonly MenuEntry[] {
      const behavior = added(workspaceId)?.button.behavior;
      if (behavior?.kind !== "popover" || !snapshot.state) return [];
      return (behavior.Content as unknown as { entriesOf(state: StateView): readonly MenuEntry[] }).entriesOf(snapshot.state);
    },
    /** A workspace's button as Paseo shows it now. */
    face(workspaceId: string): Partial<PluginButton> {
      const registration = registrations.get(workspaceId);
      return Object.assign({}, added(workspaceId)?.button, ...(registration?.update.mock.calls ?? []).map(([patch]) => patch as Partial<PluginButton>));
    },
  };
}

function entry(items: readonly MenuEntry[], id: string) {
  const item = items.find((candidate) => candidate.id === id);
  if (item?.kind !== "item") throw new Error(`no entry ${id}`);
  return item;
}

function press(items: readonly MenuEntry[], id: string): Promise<void> {
  const item = entry(items, id);
  if (item.behavior.kind !== "action") throw new Error(`no action ${id}`);
  return Promise.resolve(item.behavior.onPress());
}

describe("the accounts button in a workspace's header", () => {
  it("shows in every workspace once a provider has two accounts, and only then", async () => {
    const single = await harness(view([personal]));
    expect(single.client.addHeaderButton).not.toHaveBeenCalled();
    single.publish(view([personal, work]));
    expect(single.shown()).toEqual(["ws-app", "ws-side"]);
    single.publish(view([personal]));
    expect(single.shown()).toEqual([]);
  });

  it("isn't shown by a server that keeps no rules, which wouldn't take them", async () => {
    const older = await harness(view([personal, work], { rules: undefined }));
    expect(older.client.addHeaderButton).not.toHaveBeenCalled();
  });

  it("comes and goes with the workspace", async () => {
    const buttons = await harness(view([personal, work]));
    buttons.update({ type: "workspace_update", payload: { kind: "remove", id: "ws-side" } });
    expect(buttons.shown()).toEqual(["ws-app"]);
    buttons.update({ type: "workspace_update", payload: { kind: "upsert", workspace: { ...SIDE, id: "ws-new" } } });
    expect(buttons.shown()).toEqual(["ws-app", "ws-new"]);
    buttons.stop();
    expect(buttons.shown()).toEqual([]);
    expect(buttons.release).toHaveBeenCalled();
  });

  it("says in its tooltip where new agents start, by the workspace, its project, a folder holding the project, or the default", async () => {
    const state = (pins: Partial<AccountRules>) => view([personal, work], { rules: { ...rules(), ...pins, folders: { "/home/me/work": { accounts: { claude: "claude-work" }, label: "~/work" }, ...pins.folders } } });
    const buttons = await harness(state({}));
    expect(buttons.face("ws-app").title).toBe("Accounts new agents here start on\nClaude: work, pinned to ~/work");
    expect(buttons.face("ws-side").title).toBe("Accounts new agents here start on\nClaude: personal, the default");
    buttons.publish(state({ projects: { "project-app": { accounts: { claude: "claude-personal" } } } }));
    expect(buttons.face("ws-app").title).toBe("Accounts new agents here start on\nClaude: personal, pinned to the project");
    buttons.publish(state({ projects: { "project-app": { accounts: { claude: "claude-personal" } } }, workspaces: { "ws-app": { accounts: { claude: "claude-work" } } } }));
    expect(buttons.face("ws-app").title).toBe("Accounts new agents here start on\nClaude: work, pinned to this workspace");
    expect(buttons.face("ws-app").icon).toBe("CircleUserRound");
    // Only its face changes: a new menu would close the one open.
    expect(buttons.client.addHeaderButton).toHaveBeenCalledTimes(2);
  });

  it("lists each provider's accounts, the workspace's own checked, and the way back to the project's", async () => {
    const codex = [account("codex-main", { family: "codex", label: "gpt", isDefault: true }), account("codex-work", { family: "codex", label: "gpt-work" })];
    const pinned = rules({ projects: { "project-app": { accounts: { claude: "claude-work" } } }, workspaces: { "ws-app": { accounts: { claude: "claude-personal" } } } });
    const buttons = await harness(view([personal, work, out, ...codex], { rules: pinned }));
    const items = buttons.items("ws-app");
    expect(items.map((item) => (item.kind === "item" ? [item.id, item.title, item.detail ?? null, item.icon, item.disabled ?? false] : item.id))).toEqual([
      ["claude-starts", "Claude account for new agents here", "personal, pinned to this workspace", "CircleUserRound", true],
      ["claude-project", "Same as the project", "work, pinned to the project", "Circle", false],
      ["claude-account-0", "personal", null, "CircleCheck", true],
      ["claude-account-1", "work", null, "Circle", false],
      // An account that can't take agents now can be pinned all the same; new agents pass it over until it can.
      ["claude-account-2", "out (signed out)", null, "Circle", false],
      "divider-codex",
      ["codex-starts", "ChatGPT account for new agents here", "gpt, the default", "CircleUserRound", true],
      ["codex-project", "Same as the project", "gpt, the default", "CircleCheck", true],
      ["codex-account-0", "gpt", null, "Circle", false],
      ["codex-account-1", "gpt-work", null, "Circle", false],
      "manage-divider",
      ["manage", "Pin accounts to projects and folders…", null, "Users", false],
    ]);
  });

  it("pins an account to the workspace alone, with its name and project, and goes back to the project's", async () => {
    const buttons = await harness(view([personal, work]));
    await press(buttons.items("ws-app"), "claude-account-1");
    expect(buttons.store.rpc).toHaveBeenLastCalledWith(setAccountRules, {
      scope: "workspace", key: "ws-app", accounts: { claude: "claude-work" }, label: "feature", projectId: "project-app",
    });
    await press(buttons.items("ws-app"), "claude-project");
    expect(buttons.store.rpc).toHaveBeenLastCalledWith(setAccountRules, {
      scope: "workspace", key: "ws-app", accounts: { claude: null }, label: "feature", projectId: "project-app",
    });
    await press(buttons.items("ws-app"), "manage");
    expect(buttons.client.openSurface).toHaveBeenCalledWith("accounts");
  });

  it("cuts a long workspace name short, rather than have the pin refused", async () => {
    const buttons = await harness(view([personal, work]), [{ ...APP, name: `  ${"n".repeat(250)}` }]);
    await press(buttons.items("ws-app"), "claude-account-1");
    expect(buttons.store.rpc).toHaveBeenLastCalledWith(setAccountRules, expect.objectContaining({ label: "n".repeat(200) }));
    expect(setAccountRules.input.safeParse(buttons.store.rpc.mock.calls.at(-1)![1]).success).toBe(true);
  });

  it("reads each workspace's menu for its own workspace, as it is when opened", async () => {
    const buttons = await harness(view([personal, work]));
    await press(buttons.items("ws-side"), "claude-account-1");
    expect(buttons.store.rpc).toHaveBeenLastCalledWith(setAccountRules, expect.objectContaining({ key: "ws-side", label: "side", projectId: "project-side" }));
    buttons.update({ type: "workspace_update", payload: { kind: "upsert", workspace: { ...SIDE, name: "renamed" } } });
    await press(buttons.items("ws-side"), "claude-account-1");
    expect(buttons.store.rpc).toHaveBeenLastCalledWith(setAccountRules, expect.objectContaining({ key: "ws-side", label: "renamed" }));
  });
});
