import type { PluginButton, PluginButtonContentProps, PluginButtonRegistration, PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import * as paseoClient from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import {
  accountTitle,
  canStandIn,
  capsAccount,
  egressText,
  formatCountdown,
  formatCredits,
  formatPercent,
  formatResetAt,
  isDisabled,
  moveProblem,
  paceVerdict,
  pillText,
  reportsUsage,
  selectionNote,
  shortLabel,
  shortWindowLabel,
} from "../shared/format";
import { FAMILY_LABEL, HAND_OFF, OTHER_FAMILY, type AccountView, type Family, type StateView } from "../shared/model";
import { setAgentAccount } from "../shared/rpc";
import { routeOf } from "./agent-routes";
import { accountMenu, type MenuEntry } from "./account-menu";
import { forkPopover, openCodeForkPopover } from "./fork-confirm";
import { resetPopover } from "./reset-confirm";
import { stoppedWaiting, useStore, type ZeroSubStore } from "./store";
import { controlShown, subscribeControlShown } from "./control-visibility";

/** The most agents Paseo returns per page. */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;

/** A little longer than the daemon keeps its list of agents (`AGENT_LIST_MS` in server/service.ts). */
const AGENT_LIST_SETTLE_MS = 3_500;

interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: string;
}

/** Where an agent stands, as its pill and its menu both read it. */
interface Standing {
  family: Family;
  accounts: AccountView[];
  route: StateView["agents"][number] | undefined;
  current: AccountView;
  offerReset: boolean;
  /** The provider a stopped chat can carry on with; null for Pi. */
  other: Family | null;
  offerFork: boolean;
  /** "Continue on OpenCode" by hand: a Claude agent on a host that has OpenCode. */
  offerOpenCode: boolean;
  /** Accounts at their limit can't be picked. */
  autoSwitch: boolean;
}

/** A move asked for from the menu: to an account, or (`null`) back to following the default. */
interface Move {
  accountId: string | null;
  label: string;
}

/** Says `move` is under way until `answer` settles. */
type MoveStarted = (move: Move, answer: Promise<unknown>) => void;

/**
 * One composer pill per Claude/Codex agent showing the account it runs on. Tapping it opens a menu
 * of that provider's accounts. Pills only appear once a provider has more than one account, so a
 * single-account setup looks exactly like stock Paseo. With `inComposer`, the Account control in
 * the composer shows the account instead, and a pill appears only to offer a way out of a limit.
 * While `keepComposerPill` is on (the default): the pill steps back only while the control
 * is on screen, and shows where it isn't (a composer too narrow for it, which Paseo then moves to the
 * composer's sheet, as on a phone), so the account shows once either way.
 */
export function contributePills(client: PluginClientContext, store: ZeroSubStore, inComposer = false): () => void {
  return contributePillItem(client, store, inComposer) ?? contributeListedPills(client, store, inComposer);
}

/**
 * Paseo's composer pill items (Paseo 0.21), as far as the account button uses them. The plugin SDK
 * this builds against (0.9.1) doesn't list them, and an older app doesn't have them.
 */
interface PillItemProps extends PluginHostProps {
  workspaceId: string;
  agentId: string;
  openPopover(Content: ComponentType<PluginHostProps & { workspaceId: string; agentId: string; close(): void }>): void;
}

interface PillItems {
  addComposerPillItem?(item: { id: string; title: string; Component: ComponentType<PillItemProps> }): () => void;
}

interface ComposerPillProps {
  icon: string;
  label: string;
  title?: string;
  onPress(): void;
}

/**
 * The account button as a composer pill item: Paseo mounts it for each agent tab on screen and the
 * item reads the agent from Paseo's own copy of the agents (`useAgent`). Nothing is listed when the
 * app opens: on a host with hundreds of agents, listing them all on every open was the largest
 * request a plugin made. Null on an app without pill items, which keeps `contributeListedPills`.
 */
function contributePillItem(client: PluginClientContext, store: ZeroSubStore, inComposer: boolean): (() => void) | null {
  const host = client as unknown as PillItems;
  const { useAgent } = paseoClient as unknown as { useAgent?: (id: string, select: (agent: { provider: string }) => string) => string | null };
  const { ComposerPill } = paseoUi as unknown as { ComposerPill?: ComponentType<ComposerPillProps> };
  if (typeof host.addComposerPillItem !== "function" || typeof useAgent !== "function" || !ComposerPill) return null;

  function AccountPill({ agentId, openPopover }: PillItemProps) {
    const provider = useAgent!(agentId, (agent) => agent.provider);
    const { state } = useStore(store);
    // A control coming on screen or going off it changes whether the button shows.
    useSyncExternalStore(subscribeControlShown, () => controlShown(agentId), () => controlShown(agentId));
    const [moving, setMoving] = useState<Move | null>(null);
    const mounted = useRef(true);
    useEffect(
      () => () => {
        mounted.current = false;
      },
      [],
    );
    const Menu = useMemo(() => {
      if (!provider) return null;
      const moveStarted: MoveStarted = (move, answer) => {
        setMoving(move);
        // Until the state after it is in, so the pill doesn't show the old account again for a moment.
        void answer
          .catch(() => undefined)
          .then(() => store.refresh())
          .finally(() => {
            if (mounted.current) setMoving((current) => (current === move ? null : current));
          });
      };
      const Content = pillMenu(client, store, { id: agentId, workspaceId: "", provider }, moveStarted, inComposer);
      return (props: PluginHostProps & { workspaceId: string; agentId: string; close(): void }) =>
        createElement(Content, { ...props, context: "agent" } as PluginButtonContentProps);
    }, [agentId, provider]);
    // An agent the daemon hasn't routed yet may have been a moment ago; fetch its account. The
    // daemon's list of agents can be a few seconds old, so look again once it's renewed.
    const unrouted = !!state && !!provider && !!state.providers[provider] && !routeOf(state, agentId);
    useEffect(() => {
      if (!unrouted) return;
      void store.refresh({ fresh: true });
      const again = setTimeout(() => void store.refresh({ fresh: true }), AGENT_LIST_SETTLE_MS);
      return () => clearTimeout(again);
    }, [unrouted, agentId]);

    if (!state || !provider || !Menu) return null;
    const standing = standingOf(state, { id: agentId, workspaceId: "", provider }, inComposer);
    if (!standing) return null;
    const face = faceFor(state, standing, moving);
    return createElement(ComposerPill!, {
      icon: face.icon as string,
      label: face.label ?? "",
      title: face.title,
      onPress: () => openPopover(Menu),
    });
  }

  return host.addComposerPillItem({ id: "account", title: "Account", Component: AccountPill });
}

/**
 * On an app without composer pill items: a pill registered for each agent, which takes listing the
 * host's newest agents and following them. The older ones come from the daemon's rows.
 */
function contributeListedPills(client: PluginClientContext, store: ZeroSubStore, inComposer: boolean): () => void {
  /** The agents Paseo's own list and updates reported. */
  const agents = new Map<string, TrackedAgent>();
  /** Agents Paseo said are gone, while the daemon's rows may still have them. */
  const removed = new Set<string>();
  /**
   * `face` is the pill's label, tooltip and icon, which Paseo updates in place. The menu reads the
   * store itself (see `accountMenu`), so Paseo gets it once: a new one would close it.
   */
  const pills = new Map<string, { registration: PluginButtonRegistration; face: string }>();
  /** Moves asked for from a menu and not answered yet, by agent. */
  const moves = new Map<string, Move>();
  const lifetime = new AbortController();
  let stopped = false;
  let lookAgain: ReturnType<typeof setTimeout> | null = null;

  const moveStarted =
    (agentId: string): MoveStarted =>
    (move, answer) => {
      moves.set(agentId, move);
      sync();
      // Until the state after it is in, so the pill doesn't show the old account again for a moment.
      void answer
        .catch(() => undefined)
        .then(() => store.refresh())
        .finally(() => {
          if (moves.get(agentId) === move) moves.delete(agentId);
          sync();
        });
    };

  /** Every agent that can have a button: those Paseo reported, and the older ones the daemon's rows place. */
  function everyAgent(state: StateView | null): Map<string, TrackedAgent> {
    const every = new Map(agents);
    for (const route of state?.agents ?? []) {
      if (!route.workspaceId || every.has(route.agentId) || removed.has(route.agentId)) continue;
      every.set(route.agentId, { id: route.agentId, workspaceId: route.workspaceId, provider: route.provider ?? route.family });
    }
    return every;
  }

  function sync(): void {
    if (stopped) return;
    const state = store.current.state;
    const every = everyAgent(state);
    for (const agentId of pills.keys()) if (!every.has(agentId)) drop(agentId);
    const faces: Faces = new Map();
    for (const agent of every.values()) place(state, agent, faces);
  }

  function drop(agentId: string): void {
    pills.get(agentId)?.registration.remove();
    pills.delete(agentId);
  }

  /** Brings one agent's button up to date. `faces` has those already made from this same state. */
  function place(state: StateView | null, agent: TrackedAgent, faces?: Faces): void {
    if (stopped) return;
    const standing = state ? standingOf(state, agent, inComposer) : null;
    const existing = pills.get(agent.id);
    if (!state || !standing) return drop(agent.id);
    const { face, key } = sharedFace(state, standing, moves.get(agent.id) ?? null, faces);
    if (existing) {
      if (existing.face !== key) {
        // No behavior, so Paseo leaves an open menu open.
        existing.registration.update(face);
        existing.face = key;
      }
      return;
    }
    try {
      const registration = client.addComposerPill({
        id: "account",
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        button: { ...face, behavior: { kind: "popover", Content: pillMenu(client, store, agent, moveStarted(agent.id), inComposer) } },
      });
      pills.set(agent.id, { registration, face: key });
    } catch (error) {
      console.warn("[ZeroSub] could not add account pill", error);
    }
  }

  const unsubscribeStore = store.subscribe(() => {
    const state = store.current.state;
    // The daemon's list has caught up with these: nothing left to hide.
    if (state) for (const agentId of removed) if (!routeOf(state, agentId)) removed.delete(agentId);
    sync();
    findOlder();
  });
  // A control coming on screen or going off it changes which agents get the button.
  const unsubscribeControls = subscribeControlShown(sync);

  const track = (agent: { id: string; workspaceId?: string | null; provider: string }) => {
    if (!agent.workspaceId) return;
    removed.delete(agent.id);
    agents.set(agent.id, { id: agent.id, workspaceId: agent.workspaceId, provider: agent.provider });
  };

  // The subscription covers the newest page and every later change. Older agents come from the
  // daemon's rows, so an agent that has been idle for a while still gets its pill without the app
  // reading every agent. A daemon from before its rows said where agents are: from the other pages.
  const newestFirst = () => [{ key: "updated_at" as const, direction: "desc" as const }];
  let snapshots = 0;
  /** The next page of the newest snapshot, until the first state says whether it's needed. */
  let older: { cursor: string; generation: number } | null = null;
  function findOlder(): void {
    const state = store.current.state;
    if (!older || !state) return;
    const { cursor, generation } = older;
    older = null;
    if (state.agentsSince !== undefined) return;
    void loadOlder(cursor, generation).catch((error: unknown) => {
      if (!stopped) console.warn("[ZeroSub] could not list older agents", error);
    });
  }
  async function loadOlder(cursor: string | null, generation: number): Promise<void> {
    for (let page = 1; cursor && page < MAX_PAGES; page += 1) {
      const result = await client.paseo.agents.list({
        signal: lifetime.signal,
        sort: newestFirst(),
        page: { limit: PAGE_SIZE, cursor },
      });
      if (stopped || generation !== snapshots) return;
      for (const { agent } of result.entries) track(agent);
      sync();
      cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? null) : null;
    }
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal, sort: newestFirst(), page: { limit: PAGE_SIZE } })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          const generation = ++snapshots;
          agents.clear();
          for (const { agent } of entries) track(agent);
          sync();
          const next = pageInfo.hasMore ? (pageInfo.nextCursor ?? null) : null;
          older = next ? { cursor: next, generation } : null;
          findOlder();
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            agents.delete(update.agentId);
            removed.add(update.agentId);
            drop(update.agentId);
          } else {
            const state = store.current.state;
            const known = agents.has(update.agent.id) || (state !== null && routeOf(state, update.agent.id) !== undefined);
            track(update.agent);
            // Only its own button: a busy host reports changes many times a second.
            const agent = agents.get(update.agent.id);
            if (agent) place(state, agent);
            if (!known) {
              // A new agent may have been routed by the daemon a moment ago; fetch its account. The
              // daemon's list of agents can be a few seconds old, so look again once it's renewed.
              void store.refresh({ fresh: true });
              lookAgain ??= setTimeout(() => {
                lookAgain = null;
                if (!stopped) void store.refresh({ fresh: true });
              }, AGENT_LIST_SETTLE_MS);
            }
          }
        },
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!stopped) console.error("[ZeroSub] agent observation failed", error);
    });

  return () => {
    stopped = true;
    if (lookAgain) clearTimeout(lookAgain);
    lifetime.abort();
    unsubscribeStore();
    unsubscribeControls();
    for (const pill of pills.values()) pill.registration.remove();
    pills.clear();
  };
}

/**
 * `agent`'s menu. Made here rather than in `sync`'s loop: Hermes on the phone scopes `let` and
 * `const` to the function, not the block, so a closure made in a loop sees the loop's last agent.
 */
function pillMenu(client: PluginClientContext, store: ZeroSubStore, agent: TrackedAgent, moveStarted: MoveStarted, inComposer: boolean) {
  return accountMenu(store, (state) => {
    const standing = standingOf(state, agent, inComposer);
    return standing ? menuEntries(client, store, state, standing, agent, moveStarted) : [];
  });
}

/**
 * The account button's menu for `agent`, for the Account control to open in its place
 * where the control shows instead of the button (see composer-item.tsx). The menu is whole there:
 * nothing steps back for the control it opens from.
 */
export function agentMenu(client: PluginClientContext, store: ZeroSubStore, agent: { id: string; provider: string }) {
  const tracked: TrackedAgent = { id: agent.id, workspaceId: "", provider: agent.provider };
  // The control reads a move under way from the state, so it only needs that refreshed.
  const moveStarted: MoveStarted = (_move, answer) => void answer.catch(() => undefined).then(() => store.refresh());
  return pillMenu(client, store, tracked, moveStarted, false);
}

/** Where `agent` stands, or null when it gets no pill; `inComposer` as for `contributePills`. */
function standingOf(state: StateView, agent: TrackedAgent, inComposer: boolean): Standing | null {
  if (!state.showComposerPill) return null;
  const family = state.providers[agent.provider];
  if (!family) return null;
  const accounts = state.accounts.filter((account) => account.family === family);
  const route = routeOf(state, agent.id);
  const current =
    accounts.find((account) => account.id === route?.accountId) ??
    accounts.find((account) => account.isDefault) ??
    accounts[0];
  if (!current) return null;
  // A banked reset is worth offering right where the agent stopped, even with a single account. A
  // signed-out account can't spend one (the server refuses), though its usage still lists them.
  const resets = current.usage?.resets ?? null;
  const offerReset = !current.ceilingHit && resets !== null && current.status !== "signed_out" && (current.status === "limited" || resets.usableNow);
  // With no account of this provider left to move the work to, it can carry on with the other
  // provider, on an account the server would pick for it. Either way an API account counts only when
  // API accounts may stand in: otherwise the server never moves work onto one.
  const other = OTHER_FAMILY[family];
  const standsIn = (account: AccountView) => canStandIn(account, state.paidApiFallback ?? false);
  const offerFork =
    other !== null &&
    current.status === "limited" &&
    !accounts.some(standsIn) &&
    state.accounts.some((account) => account.family === other && standsIn(account));
  // OpenCode is a harness, not an account: any Claude agent can continue there by hand, however its
  // accounts are doing and whether or not automatic forking is on, once this host has OpenCode. Even a
  // single ready account gets the pill for that entry; Codex still only shows a pill with two accounts or a way out of a limit.
  const offerOpenCode = family === "claude" && state.openCodeAvailable;
  if (accounts.length < 2 && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;
  // Where the composer has the Account control (see composer-item.tsx), the account stays there for
  // a running agent too. The button is then only for what a control can't offer, each needing a
  // confirmation: continuing on OpenCode, or the way out of a limit. Or it stands in for an agent
  // the control can't show for. While `keepComposerPill` is on, only while the control is
  // on screen, so the account shows once whether or not the composer has room for the control.
  const control = inComposer && state.agentMetadata && route?.inComposer !== false;
  const stepsBack = control && (!state.keepComposerPill || controlShown(agent.id));
  if (stepsBack && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;

  return { family, accounts, route, current, offerReset, other, offerFork, offerOpenCode, autoSwitch: state.autoSwitch };
}

interface Face {
  face: Omit<PluginButton, "behavior">;
  /** The same as one string, to tell whether it changed. */
  key: string;
}
type Faces = Map<string, Face>;

/** `faceFor`, made once for all the agents that stand alike: a thousand agents share a few accounts. */
function sharedFace(state: StateView, standing: Standing, moving: Move | null, faces?: Faces): Face {
  const { current, route } = standing;
  const alike = moving ? null : `${current.id} ${route?.pendingAccountId ?? ""} ${route?.waiting ?? ""}`;
  const made = alike === null ? undefined : faces?.get(alike);
  if (made) return made;
  const face = faceFor(state, standing, moving);
  const result = { face, key: JSON.stringify([face.label, face.title, face.icon]) };
  if (alike !== null) faces?.set(alike, result);
  return result;
}

/**
 * The pill's label, tooltip and icon. The pill is 160 points wide at most: room for the usage, not
 * the account too, and the usage only without its percent signs (`5h 17 · 7d 37`; with them the
 * second window is cut off). So the tooltip has both: the provider and the account first (`Claude
 * account: work`; on a phone Paseo heads the menu with the tooltip's first line, and only that), then
 * a line a window counting down as the menu does, and the address Anthropic sees the agent's requests
 * come from now, as Claude Code's status line shows it. Paseo updates them in place as the store
 * polls. While a move is under way, from here (`moving`) or on the daemon, the pill names both
 * accounts instead. The icon is the same for every provider (see `accountTitle`).
 */
function faceFor(state: StateView, { family, accounts, route, current }: Standing, moving: Move | null): Omit<PluginButton, "behavior"> {
  const now = Date.now();
  const icon = current.status === "limited" ? "CircleAlert" : "CircleUserRound";
  const target = moving && (moving.accountId ?? accounts.find((account) => account.isDefault)?.id);
  if (moving && target !== current.id && !route?.pendingAccountId) {
    return { label: `${shortLabel(current, 12)} → ${shortLabel(moving, 12)}`, title: `${accountTitle(family)}: moving to ${moving.label}…`, icon };
  }
  return { label: pillLabel(state, current, route, now), title: pillTitle(state, current, route, now), icon };
}

/**
 * What the account button says: the account's usage without percent signs (`5h 17 · 7d 37`), else
 * its name, or both accounts while a move is under way. The Account control says the same
 * for a running agent (see composer-item.tsx).
 */
export function pillLabel(state: StateView, current: AccountView, route: StateView["agents"][number] | undefined, now: number): string {
  const running = route?.pendingAccountId ? state.accounts.find((account) => account.id === route.pendingAccountId) : undefined;
  const text = pillText(current, running ?? null, route?.waiting ?? (state.canReopen ? "idle" : "restart"));
  const windows = running ? [] : shownWindows(current, now);
  return windows.length > 0 ? windows.map(({ name, percent }) => `${name} ${formatPercent(percent).slice(0, -1)}`).join(" · ") : text.label;
}

/**
 * What the account button's tooltip says outside a move started here: the Account control
 * says the same for a running agent (see composer-item.tsx).
 */
export function pillTitle(state: StateView, current: AccountView, route: StateView["agents"][number] | undefined, now: number): string {
  const running = route?.pendingAccountId ? state.accounts.find((account) => account.id === route.pendingAccountId) : undefined;
  const text = pillText(current, running ?? null, route?.waiting ?? (state.canReopen ? "idle" : "restart"));
  const windows = running ? [] : shownWindows(current, now);
  return titleFor(text.title, windows, running ?? current, now);
}

/** The button's tooltip: the account, a line per window, and the address Anthropic sees. */
function titleFor(first: string, windows: ReturnType<typeof shownWindows>, account: AccountView, now: number): string {
  const details = windows.map(({ name, percent, resetsAt }) => {
    const at = formatResetAt(resetsAt, now);
    return `${name} ${formatPercent(percent)}${at ? ` · resets in ${formatCountdown(resetsAt, now)} (${at})` : ""}`;
  });
  const ip = egressText(account.egress, now);
  return [first, ...details, ...(ip ? [ip] : [])].join("\n");
}

/** The agent's menu: the provider's accounts, a way out when it's stuck on a limit, and the rest. */
function menuEntries(
  client: PluginClientContext,
  store: ZeroSubStore,
  state: StateView,
  { family, accounts, route, current, offerReset, other, offerFork, offerOpenCode, autoSwitch }: Standing,
  agent: TrackedAgent,
  moveStarted: MoveStarted,
): MenuEntry[] {
  const choose = (accountId: string | null, to: string) => async () => {
    const answer = store.rpc(setAgentAccount, { agentId: agent.id, accountId });
    moveStarted({ accountId, label: to }, answer);
    const summary = await answer.catch((error: unknown) => {
      // The move goes on without Paseo waiting for it, and the pill shows it under way.
      if (stoppedWaiting(error)) return null;
      throw error;
    });
    // The menu shows what an action throws: here, that the agent couldn't be reloaded.
    const problem = summary && moveProblem(summary, to);
    if (problem) throw new Error(problem);
  };

  // Codex threads can't change accounts in place; continue in this task's tab for that account.
  const movable = route?.movable ?? true;
  // Grok conversations stay on their account: the others are listed, not offered.
  const stays = !movable && !HAND_OFF[family];
  const now = Date.now();
  const items: MenuEntry[] = accounts.map((account, index) => ({
    kind: "item",
    id: `account-${index}`,
    title: account.id === current.id || movable || stays ? accountName(state, account, now) : family === "antigravity" ? `Switch to ${account.label}` : `Continue on ${account.label}`,
    detail: usageLine(account, now),
    icon: account.id === current.id ? "CircleCheck" : movable || stays ? "Circle" : "ArrowRightLeft",
    // With automatic switching on, an account at its limit would only pass the agent on (the server refuses it too).
    disabled:
      stays ||
      account.status === "signed_out" ||
      isDisabled(account) ||
      (autoSwitch && account.status === "limited") ||
      account.id === current.id,
    behavior: { kind: "action", onPress: choose(account.id, account.label) },
  }));
  // When the agent is stuck on a limit, a way out is the most useful thing in the menu.
  const wayOut: MenuEntry[] = [];
  const resets = current.usage?.resets ?? null;
  if (offerReset && resets) {
    const entry: MenuEntry = {
      kind: "item",
      id: "use-reset",
      title: `Use a banked reset on ${current.label} (${resets.available} left)…`,
      icon: "TimerReset",
      behavior: { kind: "popover", Content: resetPopover(store, current.id, agent.id) },
    };
    if (current.status === "limited") wayOut.push(entry);
    else items.push(entry);
  }
  if (offerFork && other) {
    wayOut.push({
      kind: "item",
      id: "fork-other",
      title: `Continue on ${FAMILY_LABEL[other]} (new agent)…`,
      icon: "GitFork",
      behavior: { kind: "popover", Content: forkPopover(store, agent.id, family, other) },
    });
  }
  if (wayOut.length > 0) items.unshift(...wayOut, { kind: "separator", id: "way-out-divider" });
  if (offerOpenCode) {
    items.push({
      kind: "item",
      id: "fork-opencode",
      title: "Continue on OpenCode (new agent)…",
      icon: "Bot",
      behavior: { kind: "popover", Content: openCodeForkPopover(store, agent.id) },
    });
  }
  const note = selectionNote(route?.selectionReason);
  if (note) {
    items.push({
      kind: "item", id: "selection-reason",
      title: `Started here: ${note.toLowerCase()}`,
      icon: "Info", disabled: true, behavior: { kind: "action", onPress() {} },
    });
  }
  if (stays) {
    items.push({
      kind: "item", id: "stays",
      title: `${FAMILY_LABEL[family]} conversations stay on their account; new agents follow your pick`,
      icon: "Info", disabled: true, behavior: { kind: "action", onPress() {} },
    });
  }
  items.push({ kind: "separator", id: "manage-divider" });
  if (route?.pinned && movable) {
    const fallback = accounts.find((account) => account.isDefault);
    items.push({
      kind: "item",
      id: "follow-default",
      title: fallback ? `Follow default (${fallback.label})` : "Follow default",
      icon: "Undo2",
      behavior: { kind: "action", onPress: choose(null, fallback?.label ?? "the default account") },
    });
  }
  items.push({
    kind: "item",
    id: "manage",
    title: "Manage accounts…",
    icon: "Users",
    behavior: {
      kind: "action",
      onPress() {
        client.openSurface("accounts");
      },
    },
  });
  return items;
}

/**
 * An account's usage, under its name in the menu: "5h 4% ↻2h40m · 7d 24% ↻1d17h", for each window
 * that stops the whole account and how long until it resets, then any ChatGPT credits. With no
 * reading (it failed, or there's none yet) the windows are there, empty, so every entry reads alike;
 * an account the provider reports no usage for (an API account, a Grok or Cursor account, any Pi
 * account; see `reportsUsage`) has none.
 */
export function usageLine(account: AccountView, now: number): string | null {
  const windows = shownWindows(account, now);
  const credits = account.status === "signed_out" ? null : (account.usage?.credits ?? null);
  const creditsText = credits ? ` · ${formatCredits(credits)}` : "";
  if (windows.length === 0) return reportsUsage(account) ? `5h – · 7d –${creditsText}` : null;
  return (
    windows
      .map(({ name, percent, resetsAt }) => {
        const left = formatCountdown(resetsAt, now);
        return `${name} ${formatPercent(percent)}${left ? ` ↻${left}` : ""}`;
      })
      .join(" · ") + creditsText
  );
}

/** The account, and why it can't be used, if it can't. */
export function accountName(state: StateView, account: AccountView, now: number): string {
  if (account.status === "signed_out") return `${account.label} (signed out${account.disabled ? ", disabled" : ""})`;
  if (isDisabled(account)) return `${account.label} (disabled)`;
  if (account.status === "limited") {
    const windows = shownWindows(account, now);
    // A full window says it already.
    if (windows.some((usageWindow) => usageWindow.percent >= 100)) return account.label;
    // With no reading to say when, the limit's own end does.
    const until = windows.length > 0 ? null : formatCountdown(account.limitedUntil, now);
    return `${account.label} (limit reached${until ? ` ↻${until}` : ""})`;
  }
  // While new agents are spread by pace: how this account stands for the next one.
  if (account.pace) {
    const verdict = paceVerdict(account.pace, state.pacedNext?.[account.family] === account.id);
    return `${account.label} (${verdict.charAt(0).toLowerCase()}${verdict.slice(1)})`;
  }
  return account.label;
}

/**
 * Account-wide windows, or Gemini windows for Antigravity, evaluated at `now`.
 * Signed-out accounts omit stale readings.
 */
function shownWindows(account: AccountView, now: number): { name: string; percent: number; resetsAt: string | null }[] {
  if (account.status === "signed_out" || !account.usage) return [];
  const antigravity = account.family === "antigravity";
  const windows = account.usage.windows.filter((usageWindow) =>
    antigravity ? usageWindow.id.startsWith("agy-gemini-") : capsAccount(usageWindow),
  );
  return windows.map((usageWindow) => ({
    name: shortWindowLabel(antigravity ? usageWindow.label.split(" · ")[0]! : usageWindow.label),
    // Past its reset, a window starts again from nothing; the next reading says how much since.
    percent: usageWindow.resetsAt && Date.parse(usageWindow.resetsAt) <= now ? 0 : usageWindow.usedPercent,
    resetsAt: usageWindow.resetsAt,
  }));
}
