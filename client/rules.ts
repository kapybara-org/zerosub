import type { PluginButton, PluginClientContext } from "@getpaseo/plugin/client";
import { accountTitle, isDisabled } from "../shared/format";
import { FAMILY_LABEL, shownFamilies, type AccountView, type Family, type StateView } from "../shared/model";
import { RULE_LABEL_MAX, setAccountRules } from "../shared/rpc";
import { ruleFor, type RuleMatch } from "../shared/rules";
import type { MenuEntry } from "./account-menu";
import type { ZeroSubStore } from "./store";

/** A workspace, as its header button pins accounts to it. */
export interface PinnedWorkspace {
  id: string;
  name: string;
  projectId: string;
  /** The project's root folder, which folder rules go by (a worktree's own folder is elsewhere). */
  root: string;
}

/** The choice that pins no account: new agents start as they would without a rule here. */
export const UNPINNED = "unpinned";

/** A project's or workspace's name as a rule keeps it: cut short, rather than have the pin refused. */
export function ruleLabel(name: string): string {
  return name.trim().slice(0, RULE_LABEL_MAX);
}

/**
 * The providers there's a choice to pin for: two accounts or more, in the order Accounts lists
 * them. None on a server without rules, which wouldn't take them.
 */
export function pinnableFamilies(state: StateView): Family[] {
  if (!state.rules) return [];
  return shownFamilies(state.accounts, state.antigravityAvailable).filter(
    (family) => state.accounts.filter((account) => account.family === family).length > 1,
  );
}

/** An account as a choice to pin: its name, and why it can't take agents now, when it can't. */
export function pinLabel(account: AccountView): string {
  if (account.status === "signed_out") return `${account.label} (signed out)`;
  if (isDisabled(account)) return `${account.label} (disabled)`;
  return account.label;
}

function labelOf(state: StateView, accountId: string): string {
  return state.accounts.find((account) => account.id === accountId)?.label ?? "a removed account";
}

/** Where new agents of `family` start without a rule: the default, or the account with the most room. */
export function usualStart(state: StateView, family: Family): string {
  const preferred = state.accounts.find((account) => account.family === family && account.isDefault);
  // An Antigravity gateway made the default goes before spreading, as in routing.
  const gatewayDefault = family === "antigravity" && preferred?.auth === "api";
  if (state.balanceNewAgents && !gatewayDefault) return "the account with the most room";
  return preferred ? `${preferred.label}, the default` : "the default";
}

/** Where a rule is set, as a sentence ends: "this workspace", "the project", or the folder as shown. */
export function ruleWhere(state: StateView, rule: Pick<RuleMatch, "scope" | "key">): string {
  if (rule.scope === "workspace") return "this workspace";
  if (rule.scope === "project") return "the project";
  return state.rules?.folders[rule.key]?.label ?? rule.key;
}

/** "work, pinned to the project", or where agents start without a rule. */
function startText(state: StateView, family: Family, rule: RuleMatch | null): string {
  return rule ? `${labelOf(state, rule.accountId)}, pinned to ${ruleWhere(state, rule)}` : usualStart(state, family);
}

/** The rule new agents of `family` in `workspace` follow, if one names an account. */
export function workspaceRule(state: StateView, family: Family, workspace: PinnedWorkspace): RuleMatch | null {
  return ruleFor(state.rules, family, { workspaceId: workspace.id, projectId: workspace.projectId, folder: workspace.root });
}

/** The header button's tooltip, a line per provider saying where new agents here start, and icon. */
export function workspaceFace(state: StateView, workspace: PinnedWorkspace): Omit<PluginButton, "behavior"> {
  const lines = pinnableFamilies(state).map(
    (family) => `${FAMILY_LABEL[family]}: ${startText(state, family, workspaceRule(state, family, workspace))}`,
  );
  return { title: ["Accounts new agents here start on", ...lines].join("\n"), icon: "CircleUserRound" };
}

/**
 * The header button's menu: for each provider, where new agents in the workspace start, the way
 * back to what the project uses, and the accounts to pin to this workspace alone; then the
 * Accounts screen, where projects and folders are pinned.
 */
export function workspaceEntries(client: PluginClientContext, store: ZeroSubStore, state: StateView, workspace: PinnedWorkspace): MenuEntry[] {
  const families = pinnableFamilies(state);
  const entries = families.flatMap((family, index): MenuEntry[] => [
    ...(index > 0 ? [{ kind: "separator", id: `divider-${family}` } as const] : []),
    ...familyEntries(store, state, workspace, family),
  ]);
  return [
    ...entries,
    { kind: "separator", id: "manage-divider" },
    {
      kind: "item",
      id: "manage",
      title: "Pin accounts to projects and folders…",
      icon: "Users",
      behavior: {
        kind: "action",
        onPress() {
          client.openSurface("accounts");
        },
      },
    },
  ];
}

/** One provider's part of the menu; made apart from the loop over providers, for Hermes (see `pillMenu` in pills.ts). */
function familyEntries(store: ZeroSubStore, state: StateView, workspace: PinnedWorkspace, family: Family): MenuEntry[] {
  const own = state.rules?.workspaces[workspace.id]?.accounts[family];
  const project = ruleFor(state.rules, family, { projectId: workspace.projectId, folder: workspace.root });
  const pin = (accountId: string | null) => async () => {
    await store.rpc(setAccountRules, {
      scope: "workspace",
      key: workspace.id,
      accounts: { [family]: accountId },
      label: ruleLabel(workspace.name),
      projectId: workspace.projectId,
    });
  };
  const accounts = state.accounts.filter((account) => account.family === family);
  return [
    {
      kind: "item",
      id: `${family}-starts`,
      title: `${accountTitle(family)} for new agents here`,
      detail: startText(state, family, workspaceRule(state, family, workspace)),
      icon: "CircleUserRound",
      disabled: true,
      behavior: { kind: "action", onPress() {} },
    },
    {
      kind: "item",
      id: `${family}-project`,
      title: "Same as the project",
      detail: startText(state, family, project),
      icon: own ? "Circle" : "CircleCheck",
      disabled: !own,
      behavior: { kind: "action", onPress: pin(null) },
    },
    ...accounts.map(
      (account, index): MenuEntry => ({
        kind: "item",
        id: `${family}-account-${index}`,
        title: pinLabel(account),
        icon: own === account.id ? "CircleCheck" : "Circle",
        disabled: own === account.id,
        behavior: { kind: "action", onPress: pin(account.id) },
      }),
    ),
  ];
}
