import type { AccountRule, AccountRules, Family, RuleScope } from "./model";

/** Where a new agent opens, as far as rules go. */
export interface RulePlace {
  workspaceId?: string | null;
  projectId?: string | null;
  /** The project's root folder, or the folder the agent opens in when its project isn't known. */
  folder?: string | null;
}

/** The rule that names a new agent's account: where it's set, and the account. */
export interface RuleMatch {
  scope: RuleScope;
  /** The workspace's or project's ID, or the folder's full path. */
  key: string;
  accountId: string;
}

/** A workspace the daemon lists, as rules place an agent by it. */
export interface KnownWorkspace {
  id: string;
  projectId: string;
  /** The project's root folder. A worktree's lives elsewhere (under `~/.paseo/worktrees`, say). */
  root: string;
  /** The folder the workspace's agents work in. */
  directory: string;
}

/** The key of each scope's rules in `AccountRules`. */
export const RULE_LIST: Record<RuleScope, keyof AccountRules> = { project: "projects", workspace: "workspaces", folder: "folders" };

/**
 * A full path as rules compare them: `/` separators, no doubled or trailing one, and a Windows
 * drive's path in lower case, since Windows paths ignore case.
 */
function comparable(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const trimmed = slashed.length > 1 && slashed.endsWith("/") ? slashed.slice(0, -1) : slashed;
  return /^[a-zA-Z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** Whether `path` is `folder` or inside it, both full paths on the daemon's machine. `/work` doesn't hold `/workshop`. */
export function inFolder(path: string, folder: string): boolean {
  const inner = comparable(path);
  const outer = comparable(folder);
  if (!inner || !outer) return false;
  return inner === outer || inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`);
}

/** How deep a folder is, so the deepest of several holding one path wins. */
function depth(path: string): number {
  return comparable(path).split("/").filter(Boolean).length;
}

function accountIn(rule: AccountRule | undefined, family: Family): string | undefined {
  const accountId = rule?.accounts[family];
  return typeof accountId === "string" && accountId ? accountId : undefined;
}

/** Every folder rule naming an account of `family` that holds `path`, the deepest first. */
function folderRulesFor(rules: AccountRules | null | undefined, family: Family, path: string | null | undefined): RuleMatch[] {
  if (!rules || !path) return [];
  const found: Array<{ match: RuleMatch; depth: number }> = [];
  for (const [folder, rule] of Object.entries(rules.folders)) {
    const accountId = accountIn(rule, family);
    if (accountId && inFolder(path, folder)) found.push({ match: { scope: "folder", key: folder, accountId }, depth: depth(folder) });
  }
  return found.sort((a, b) => b.depth - a.depth).map((entry) => entry.match);
}

/** The deepest folder rule naming an account of `family` that holds `path`. */
export function folderRuleFor(rules: AccountRules | null | undefined, family: Family, path: string | null | undefined): RuleMatch | null {
  return folderRulesFor(rules, family, path)[0] ?? null;
}

/**
 * The rules naming an account of `family` at `place`, in the order a new agent tries them, for each
 * family on its own: the workspace's, its project's, then each folder holding `place.folder`, the
 * deepest first. The first whose account can take the agent decides (see `chooseAccount`).
 */
export function rulesFor(rules: AccountRules | null | undefined, family: Family, place: RulePlace): RuleMatch[] {
  if (!rules) return [];
  const { workspaceId, projectId } = place;
  const found: RuleMatch[] = [];
  const own = workspaceId ? accountIn(rules.workspaces[workspaceId], family) : undefined;
  if (workspaceId && own) found.push({ scope: "workspace", key: workspaceId, accountId: own });
  const project = projectId ? accountIn(rules.projects[projectId], family) : undefined;
  if (projectId && project) found.push({ scope: "project", key: projectId, accountId: project });
  return [...found, ...folderRulesFor(rules, family, place.folder)];
}

/** The first of `rulesFor`: where new agents of `family` at `place` start, while its account can take them. */
export function ruleFor(rules: AccountRules | null | undefined, family: Family, place: RulePlace): RuleMatch | null {
  return rulesFor(rules, family, place)[0] ?? null;
}

/** Every account a rule names for `family`. */
export function ruledAccounts(rules: AccountRules | null | undefined, family: Family): Set<string> {
  const ids = new Set<string>();
  if (!rules) return ids;
  for (const list of [rules.projects, rules.workspaces, rules.folders]) {
    for (const rule of Object.values(list)) {
      const accountId = accountIn(rule, family);
      if (accountId) ids.add(accountId);
    }
  }
  return ids;
}

/**
 * Where a session opens: its workspace's project and root, the workspace found by its ID, else by
 * the folder the session opens in (the deepest workspace folder holding it, as Paseo's helpers open
 * in one with no workspace); else the project whose root holds that folder; else just the folder.
 * Several workspaces in that one folder (checkouts of one repository, say) give their project, but
 * none of them is the session's own, so no workspace's own pin applies. A workspace whose root isn't
 * known goes by its own folder.
 */
export function placeOf(workspaces: readonly KnownWorkspace[], workspaceId: string | null | undefined, cwd: string | null | undefined): RulePlace {
  const listed = workspaceId ? workspaces.find((workspace) => workspace.id === workspaceId) : undefined;
  if (listed) return { workspaceId: listed.id, projectId: listed.projectId, folder: listed.root || listed.directory };
  // The workspaces whose `folderOf` holds `cwd` the deepest down: one, or several sharing that folder.
  const deepest = (folderOf: (workspace: KnownWorkspace) => string): KnownWorkspace[] => {
    let best: KnownWorkspace[] = [];
    let bestDepth = -1;
    for (const workspace of workspaces) {
      const folder = folderOf(workspace);
      if (!cwd || !folder || !inFolder(cwd, folder)) continue;
      const deep = depth(folder);
      if (deep > bestDepth) {
        best = [workspace];
        bestDepth = deep;
      } else if (deep === bestDepth) {
        best.push(workspace);
      }
    }
    return best;
  };
  // The first of `found` when they're all one project's; none for none, or several projects'.
  const oneProject = (found: KnownWorkspace[]) => (found.every((workspace) => workspace.projectId === found[0]?.projectId) ? found[0] : undefined);
  const opensIn = deepest((workspace) => workspace.directory);
  const inProject = oneProject(opensIn);
  if (inProject) {
    const own = opensIn.length === 1 ? inProject.id : null;
    return { workspaceId: workspaceId ?? own, projectId: inProject.projectId, folder: inProject.root || inProject.directory };
  }
  const project = oneProject(deepest((workspace) => workspace.root));
  if (project) return { workspaceId: workspaceId ?? null, projectId: project.projectId, folder: project.root };
  return { workspaceId: workspaceId ?? null, projectId: null, folder: cwd ?? null };
}

/** Rules that name `accountId` lose it; a rule left naming none goes. */
export function dropAccountFromRules(rules: AccountRules, accountId: string): void {
  for (const list of [rules.projects, rules.workspaces, rules.folders]) {
    for (const [key, rule] of Object.entries(list)) {
      for (const [family, named] of Object.entries(rule.accounts)) if (named === accountId) delete rule.accounts[family];
      if (Object.keys(rule.accounts).length === 0) delete list[key];
    }
  }
}
