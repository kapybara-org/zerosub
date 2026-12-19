import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { accountMenu } from "./account-menu";
import { pinnableFamilies, workspaceEntries, workspaceFace, type PinnedWorkspace } from "./rules";
import type { ZeroSubStore } from "./store";

/** The most workspaces Paseo returns per page. */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;

/** A workspace as Paseo lists it, as far as its button reads it. */
interface ListedWorkspace {
  id: string;
  name: string;
  projectId: string;
  projectRootPath: string;
}

/**
 * A button in each workspace's header that pins accounts to that workspace alone, over its
 * project's (see `workspaceEntries`). It shows once a provider has two accounts or more, so a
 * single-account setup looks like stock Paseo, and only with a server that keeps rules.
 */
export function contributeWorkspaceButtons(client: PluginClientContext, store: ZeroSubStore): () => void {
  const workspaces = new Map<string, PinnedWorkspace>();
  /** `face` is the button's tooltip and icon, which Paseo updates in place. The menu reads the store itself. */
  const buttons = new Map<string, { registration: PluginButtonRegistration; face: string }>();
  let release: (() => Promise<void>) | null = null;
  let stopped = false;

  function sync(): void {
    if (stopped) return;
    const state = store.current.state;
    const shown = state && pinnableFamilies(state).length > 0 ? state : null;
    for (const [workspaceId, button] of buttons) {
      if (shown && workspaces.has(workspaceId)) continue;
      button.registration.remove();
      buttons.delete(workspaceId);
    }
    if (!shown) return;
    for (const workspace of workspaces.values()) {
      const face = workspaceFace(shown, workspace);
      const key = JSON.stringify([face.title, face.icon]);
      const existing = buttons.get(workspace.id);
      if (existing) {
        if (existing.face !== key) {
          // No behavior, so Paseo leaves an open menu open.
          existing.registration.update(face);
          existing.face = key;
        }
        continue;
      }
      try {
        const registration = client.addHeaderButton({
          id: "accounts",
          workspaceId: workspace.id,
          button: { ...face, behavior: { kind: "popover", Content: workspaceMenu(client, store, workspaces, workspace.id) } },
        });
        buttons.set(workspace.id, { registration, face: key });
      } catch (error) {
        console.warn("[ZeroSub] could not add the accounts button to a workspace's header", error);
      }
    }
  }

  const unsubscribeStore = store.subscribe(sync);

  const track = (workspace: ListedWorkspace) => {
    workspaces.set(workspace.id, { id: workspace.id, name: workspace.name, projectId: workspace.projectId, root: workspace.projectRootPath });
  };

  // The subscription covers the first page and every later change; the rest come page by page.
  let snapshots = 0;
  async function loadMore(cursor: string | null, generation: number): Promise<void> {
    for (let page = 1; cursor && page < MAX_PAGES; page += 1) {
      const result = await client.paseo.workspaces.list({ page: { limit: PAGE_SIZE, cursor } });
      if (stopped || generation !== snapshots) return;
      for (const workspace of result.entries) track(workspace);
      sync();
      cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? null) : null;
    }
  }

  void client.paseo.workspaces
    .list({ subscribe: {}, page: { limit: PAGE_SIZE } })
    .then(({ subscription }) => {
      if (stopped) {
        void subscription.release().catch(() => undefined);
        return;
      }
      release = () => subscription.release();
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          const generation = ++snapshots;
          workspaces.clear();
          for (const workspace of entries) track(workspace);
          sync();
          const next = pageInfo.hasMore ? (pageInfo.nextCursor ?? null) : null;
          void loadMore(next, generation).catch((error: unknown) => {
            if (!stopped) console.warn("[ZeroSub] could not list more workspaces", error);
          });
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          const update = message.payload;
          if (update.kind === "remove") workspaces.delete(update.id);
          else track(update.workspace);
          sync();
        },
      });
    })
    .catch((error: unknown) => {
      if (!stopped) console.error("[ZeroSub] workspace observation failed", error);
    });

  return () => {
    stopped = true;
    unsubscribeStore();
    void release?.().catch(() => undefined);
    for (const button of buttons.values()) button.registration.remove();
    buttons.clear();
  };
}

/**
 * `workspaceId`'s menu, reading the workspace as it is when opened. Made here rather than in
 * `sync`'s loop: Hermes on the phone scopes `let` and `const` to the function, not the block, so a
 * closure made in a loop sees the loop's last workspace.
 */
function workspaceMenu(client: PluginClientContext, store: ZeroSubStore, workspaces: ReadonlyMap<string, PinnedWorkspace>, workspaceId: string) {
  return accountMenu(store, (state) => {
    const workspace = workspaces.get(workspaceId);
    return workspace ? workspaceEntries(client, store, state, workspace) : [];
  });
}
