import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listWorkspaces, ruleFolder } from "./rules";

/** Paseo's workspace list over `pages`, each a list of entries. */
function paseoWith(pages: unknown[][]) {
  const list = vi.fn(async ({ page }: { page: { cursor?: string } }) => {
    const index = page.cursor ? Number(page.cursor) : 0;
    const next = index + 1 < pages.length ? String(index + 1) : null;
    return { entries: pages[index] ?? [], pageInfo: { hasMore: next !== null, nextCursor: next, prevCursor: null } };
  });
  return { paseo: { workspaces: { list } } as never, list };
}

const workspace = (id: string, projectId = "p1") => ({ id, projectId, projectRootPath: `/repo/${projectId}`, workspaceDirectory: `/trees/${id}` });

describe("listing Paseo's workspaces for rules", () => {
  it("reads page by page, and stops once the one wanted is found", async () => {
    const { paseo, list } = paseoWith([[workspace("a")], [workspace("b")], [workspace("c")]]);
    expect((await listWorkspaces(paseo, "b")).map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0]![0]).toEqual({ page: { limit: 200 } });
    expect(list.mock.calls[1]![0]).toEqual({ page: { limit: 200, cursor: "1" } });
  });

  it("reads every page without one wanted, or while it isn't found", async () => {
    const { paseo, list } = paseoWith([[workspace("a")], [workspace("b")]]);
    expect((await listWorkspaces(paseo, null)).map((entry) => entry.id)).toEqual(["a", "b"]);
    expect((await listWorkspaces(paseo, "gone")).map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(list).toHaveBeenCalledTimes(4);
  });

  it("gives each workspace's project, root and folder, the root standing in for a folder it doesn't say", async () => {
    const { paseo } = paseoWith([[
      workspace("a"),
      { id: "b", projectId: "p2", projectRootPath: "/repo/p2" },
      // An entry without a project places nothing.
      { id: "c" },
      { projectId: "p3", projectRootPath: "/repo/p3" },
      { id: "d", projectId: "p4" },
    ]]);
    expect(await listWorkspaces(paseo, null)).toEqual([
      { id: "a", projectId: "p1", root: "/repo/p1", directory: "/trees/a" },
      { id: "b", projectId: "p2", root: "/repo/p2", directory: "/repo/p2" },
      { id: "d", projectId: "p4", root: "", directory: "" },
    ]);
  });
});

describe("a folder typed for a rule", () => {
  it("is kept as a full path, `~` being the home folder", () => {
    expect(ruleFolder(" ~/work/ ")).toBe(join(homedir(), "work"));
    expect(ruleFolder("~")).toBe(homedir());
    expect(ruleFolder("/srv/work/../clients")).toBe(resolve("/srv/clients"));
  });

  it("is refused unless it's a full path", () => {
    expect(() => ruleFolder("work")).toThrow("Enter a full path, like ~/work or /home/me/work.");
    expect(() => ruleFolder("./work")).toThrow(/full path/);
  });
});
