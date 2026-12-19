import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { KnownWorkspace } from "../shared/rules";
import { typedPath } from "./placement";

type PaseoApi = PluginHookContext["paseo"];

/** The most pages of 200 workspaces looked through for a new agent's place. */
const WORKSPACE_PAGES = 10;

/** A folder typed for a rule, as a full path (`~` is the home folder); refused unless it's one. */
export function ruleFolder(typed: string): string {
  return typedPath(typed.trim(), "~/work or /home/me/work");
}

/**
 * The workspaces Paseo lists, with each one's project, root and folder, as rules place a new agent
 * by them (see `placeOf` in shared/rules.ts). Stops at `wanted` once it's found; without one, or
 * while it isn't, reads on to the last page.
 */
export async function listWorkspaces(paseo: PaseoApi, wanted: string | null): Promise<KnownWorkspace[]> {
  const found: KnownWorkspace[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < WORKSPACE_PAGES; page += 1) {
    const result = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const entry of result.entries) {
      // Read as loosely as Paseo's own client does: one entry without a project can't place anything.
      const { id, projectId, projectRootPath, workspaceDirectory } = entry as Partial<Record<"id" | "projectId" | "projectRootPath" | "workspaceDirectory", unknown>>;
      if (typeof id !== "string" || typeof projectId !== "string") continue;
      const root = typeof projectRootPath === "string" ? projectRootPath : "";
      found.push({ id, projectId, root, directory: typeof workspaceDirectory === "string" && workspaceDirectory ? workspaceDirectory : root });
      if (wanted && id === wanted) return found;
    }
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return found;
}
