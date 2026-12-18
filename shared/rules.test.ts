import { describe, expect, it } from "vitest";
import { AccountRulesSchema, type AccountRules } from "./model";
import { dropAccountFromRules, folderRuleFor, inFolder, placeOf, ruleFor, ruledAccounts, rulesFor, type KnownWorkspace } from "./rules";

const rules = (partial: { projects?: object; workspaces?: object; folders?: object }): AccountRules => AccountRulesSchema.parse(partial);

describe("inFolder", () => {
  it("holds the folder itself and what's inside it, not a folder that only starts with its name", () => {
    expect(inFolder("/home/me/work", "/home/me/work")).toBe(true);
    expect(inFolder("/home/me/work/app", "/home/me/work")).toBe(true);
    expect(inFolder("/home/me/work/app/src", "/home/me/work/")).toBe(true);
    expect(inFolder("/home/me/workshop", "/home/me/work")).toBe(false);
    expect(inFolder("/home/me", "/home/me/work")).toBe(false);
    expect(inFolder("/home/other/work", "/home/me/work")).toBe(false);
  });

  it("reads doubled and trailing separators as one, and the root as holding everything", () => {
    expect(inFolder("/home//me/work/", "/home/me/work")).toBe(true);
    expect(inFolder("/anything/at/all", "/")).toBe(true);
  });

  it("takes Windows paths either way round and in any case, as Windows does", () => {
    expect(inFolder("C:\\Users\\me\\work\\app", "c:/users/me/work")).toBe(true);
    expect(inFolder("C:\\Users\\me\\workshop", "C:\\Users\\me\\work")).toBe(false);
    expect(inFolder("D:\\work", "C:\\work")).toBe(false);
  });

  it("holds nothing for an empty path", () => {
    expect(inFolder("", "/home/me")).toBe(false);
    expect(inFolder("/home/me", "")).toBe(false);
  });
});

describe("ruleFor", () => {
  const set = rules({
    projects: { "project-work": { accounts: { claude: "claude-work" } }, "project-both": { accounts: { claude: "claude-work", codex: "codex-work" } } },
    workspaces: { "ws-side": { accounts: { claude: "claude-personal" }, projectId: "project-work" } },
    folders: {
      "/home/me/work": { accounts: { claude: "claude-work", codex: "codex-work" } },
      "/home/me/work/client-a": { accounts: { claude: "claude-client" } },
    },
  });

  it("takes the workspace's own rule over its project's", () => {
    expect(ruleFor(set, "claude", { workspaceId: "ws-side", projectId: "project-work" })).toEqual({ scope: "workspace", key: "ws-side", accountId: "claude-personal" });
    expect(ruleFor(set, "claude", { workspaceId: "ws-other", projectId: "project-work" })).toEqual({ scope: "project", key: "project-work", accountId: "claude-work" });
  });

  it("goes on to the project's, then a folder's, for each provider on its own", () => {
    // The workspace pins Claude only, so ChatGPT goes by the folder holding the project.
    expect(ruleFor(set, "codex", { workspaceId: "ws-side", projectId: "project-work", folder: "/home/me/work/app" })).toEqual({ scope: "folder", key: "/home/me/work", accountId: "codex-work" });
    expect(ruleFor(set, "codex", { projectId: "project-both", folder: "/elsewhere" })).toEqual({ scope: "project", key: "project-both", accountId: "codex-work" });
  });

  it("takes the deepest folder holding the project's root, whichever was added first", () => {
    expect(ruleFor(set, "claude", { projectId: "project-new", folder: "/home/me/work/client-a/api" })?.accountId).toBe("claude-client");
    expect(ruleFor(set, "claude", { projectId: "project-new", folder: "/home/me/work/client-b" })?.accountId).toBe("claude-work");
    const reversed = rules({ folders: { "/home/me/work/client-a": { accounts: { claude: "claude-client" } }, "/home/me/work": { accounts: { claude: "claude-work" } } } });
    expect(folderRuleFor(reversed, "claude", "/home/me/work/client-a/api")?.accountId).toBe("claude-client");
  });

  it("lists every rule that applies in the order they're tried: the workspace's, the project's, then each folder's, deepest first", () => {
    expect(rulesFor(set, "claude", { workspaceId: "ws-side", projectId: "project-work", folder: "/home/me/work/client-a/api" })).toEqual([
      { scope: "workspace", key: "ws-side", accountId: "claude-personal" },
      { scope: "project", key: "project-work", accountId: "claude-work" },
      { scope: "folder", key: "/home/me/work/client-a", accountId: "claude-client" },
      { scope: "folder", key: "/home/me/work", accountId: "claude-work" },
    ]);
    expect(rulesFor(set, "codex", { workspaceId: "ws-side", projectId: "project-work", folder: "/home/me/work/client-a" })).toEqual([
      { scope: "folder", key: "/home/me/work", accountId: "codex-work" },
    ]);
    expect(rulesFor(undefined, "claude", { workspaceId: "ws-side" })).toEqual([]);
  });

  it("names nothing where no rule names an account of the provider", () => {
    expect(ruleFor(set, "claude", { projectId: "project-new", folder: "/home/me/personal" })).toBeNull();
    expect(ruleFor(set, "grok", { workspaceId: "ws-side", projectId: "project-work", folder: "/home/me/work" })).toBeNull();
    expect(ruleFor(undefined, "claude", { workspaceId: "ws-side" })).toBeNull();
    expect(ruleFor(set, "claude", {})).toBeNull();
  });

  it("lists every account a rule names for a provider", () => {
    expect([...ruledAccounts(set, "claude")].sort()).toEqual(["claude-client", "claude-personal", "claude-work"]);
    expect([...ruledAccounts(set, "codex")]).toEqual(["codex-work"]);
    expect(ruledAccounts(set, "pi").size).toBe(0);
    expect(ruledAccounts(undefined, "claude").size).toBe(0);
  });
});

describe("placeOf", () => {
  const workspaces: KnownWorkspace[] = [
    { id: "ws-main", projectId: "project-app", root: "/home/me/work/app", directory: "/home/me/work/app" },
    // Paseo's worktrees live outside the project's folder.
    { id: "ws-tree", projectId: "project-app", root: "/home/me/work/app", directory: "/home/me/.paseo/worktrees/app/feature" },
    { id: "ws-lib", projectId: "project-lib", root: "/home/me/work/app/packages/lib", directory: "/home/me/work/app/packages/lib" },
  ];

  it("places a workspace's agent by its project and the project's root, a worktree's too", () => {
    expect(placeOf(workspaces, "ws-tree", "/home/me/.paseo/worktrees/app/feature")).toEqual({ workspaceId: "ws-tree", projectId: "project-app", folder: "/home/me/work/app" });
  });

  it("places a session in no workspace by the deepest workspace folder holding where it opens", () => {
    expect(placeOf(workspaces, null, "/home/me/.paseo/worktrees/app/feature")).toEqual({ workspaceId: "ws-tree", projectId: "project-app", folder: "/home/me/work/app" });
    expect(placeOf(workspaces, null, "/home/me/work/app/packages/lib/src")).toEqual({ workspaceId: "ws-lib", projectId: "project-lib", folder: "/home/me/work/app/packages/lib" });
  });

  it("gives a folder several workspaces share their project, but none of them as the session's own", () => {
    const shared: KnownWorkspace[] = [
      { id: "ws-a", projectId: "project-app", root: "/repo", directory: "/repo" },
      { id: "ws-b", projectId: "project-app", root: "/repo", directory: "/repo" },
    ];
    expect(placeOf(shared, null, "/repo/src")).toEqual({ workspaceId: null, projectId: "project-app", folder: "/repo" });
    // The session's own workspace, when Paseo says which, still counts.
    expect(placeOf(shared, "ws-b", "/repo")).toEqual({ workspaceId: "ws-b", projectId: "project-app", folder: "/repo" });
    // Workspaces of different projects in one folder give neither project.
    const mixed: KnownWorkspace[] = [...shared, { id: "ws-c", projectId: "project-other", root: "/elsewhere", directory: "/repo" }];
    expect(placeOf(mixed, null, "/repo/src")).toEqual({ workspaceId: null, projectId: "project-app", folder: "/repo" });
    const apart: KnownWorkspace[] = [
      { id: "ws-a", projectId: "project-app", root: "/repo", directory: "/repo" },
      { id: "ws-c", projectId: "project-other", root: "/repo", directory: "/repo" },
    ];
    expect(placeOf(apart, null, "/repo/src")).toEqual({ workspaceId: null, projectId: null, folder: "/repo/src" });
  });

  it("goes by a workspace's own folder when its project's root isn't known", () => {
    expect(placeOf([{ id: "ws-new", projectId: "project-app", root: "", directory: "/trees/new" }], "ws-new", "/trees/new")).toEqual({
      workspaceId: "ws-new", projectId: "project-app", folder: "/trees/new",
    });
  });

  it("keeps a workspace Paseo didn't list for its own rule, and finds its project by folder", () => {
    expect(placeOf(workspaces, "ws-unlisted", "/home/me/work/app/docs")).toEqual({ workspaceId: "ws-unlisted", projectId: "project-app", folder: "/home/me/work/app" });
  });

  it("falls back to the folder a session opens in when no workspace or project holds it", () => {
    expect(placeOf(workspaces, null, "/home/me/scratch")).toEqual({ workspaceId: null, projectId: null, folder: "/home/me/scratch" });
    expect(placeOf([], "ws-main", "/home/me/work/app")).toEqual({ workspaceId: "ws-main", projectId: null, folder: "/home/me/work/app" });
    expect(placeOf([], null, null)).toEqual({ workspaceId: null, projectId: null, folder: null });
  });
});

describe("dropAccountFromRules", () => {
  it("takes the account out of every rule, and a rule left naming none goes", () => {
    const set = rules({
      projects: { a: { accounts: { claude: "gone", codex: "kept" } }, b: { accounts: { claude: "gone" }, label: "B" } },
      workspaces: { w: { accounts: { claude: "gone" } } },
      folders: { "/f": { accounts: { claude: "other" } } },
    });
    dropAccountFromRules(set, "gone");
    expect(set).toEqual({ projects: { a: { accounts: { codex: "kept" } } }, workspaces: {}, folders: { "/f": { accounts: { claude: "other" } } } });
  });
});
