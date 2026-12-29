import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import { absentPi } from "./fakes.test-support";
import type { FamilyResolver } from "./families";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, StoredAccountSchema } from "./state";

const WORK = MAIN_ACCOUNT_ID.claude;
const HOME = "claude-home";
let root: string;
let previousHome: string | undefined;
let service: Service;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-list-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  await service.stop();
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** A connection that lists only `scope`, as Paseo 0.23 does for each caller. */
function connection(scope: string[]) {
  const agent = (id: string) => ({
    id, provider: "claude", status: "idle", archivedAt: null, lastUserMessageAt: null, updatedAt: "2026-09-23T00:00:00.000Z", title: id, labels: {},
    pendingPermissions: [], model: "claude-fable-5-2", currentModeId: "acceptEdits", workspaceId: `ws-${id}`, cwd: "/work",
  });
  const list = vi.fn(async () => ({ entries: scope.map((id) => ({ agent: agent(id) })), pageInfo: { hasMore: false, nextCursor: null } }));
  const ref = (id: string) => ({
    refresh: async () => ({ agent: scope.includes(id) ? agent(id) : null }),
    timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
  });
  return { paseo: { config: { get: async () => ({ config: { providers: {} } }) }, agents: { list, ref } } as never, list };
}

async function setUp() {
  const store = new StateStore(join(root, "state.json"));
  const account = (id: string, kind: "main" | "managed") =>
    StoredAccountSchema.parse({ id, family: "claude", label: id, kind, home: kind === "main" ? null : join(root, id), createdAt: "2026-09-23T00:00:00.000Z" });
  await store.update((draft) => {
    draft.accounts = [account(WORK, "main"), account(HOME, "managed")];
    draft.defaults.claude = HOME;
    draft.accounts[0]!.disabled = true;
    for (const id of ["a", "b"]) draft.sessions[id] = { accountId: WORK, family: "claude", openedAt: "2026-09-23T00:00:00.000Z" };
  });
  const claude = {
    family: "claude", portable: true, usageSpacingMs: 0, available: async () => ({ ok: true, detail: null }), prepareHome: async () => undefined,
    env: async () => ({}), identity: async () => null, logout: async () => undefined, detectLimit: () => null, detectSignOut: () => null,
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null }),
  } as unknown as FamilyAdapter;
  const reopened: string[] = [];
  const reopener = { locate: async () => "/usr/local/bin/paseo", reopen: async (id: string) => (reopened.push(id), { ok: false, error: "not in this test", timedOut: false }) };
  service = new Service(
    { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
    reopener as unknown as Reopener,
  );
  return { reopened };
}

const shown = async (paseo: never) => (await service.view(paseo)).agents.map((route) => route.agentId).sort();

describe("the list of open agents", () => {
  it("shows each caller only the agents in its own scope, whoever asked just before", async () => {
    await setUp();
    const own = connection(["a", "b"]);
    service.useOwnConnection(own.paseo);
    expect(await shown(own.paseo)).toEqual(["a", "b"]);
    expect(await shown(connection(["b"]).paseo)).toEqual(["b"]);
    expect(await shown(connection(["a"]).paseo)).toEqual(["a"]);
  });

  it("has every agent for the upkeep, though a caller shown fewer asked just before", async () => {
    const { reopened } = await setUp();
    const own = connection(["a", "b"]);
    service.useOwnConnection(own.paseo);
    await shown(connection(["b"]).paseo);
    await service.alignSessions(own.paseo);
    expect(reopened.sort()).toEqual(["a", "b"]);
  });

  it("is still shared for a moment on an older Paseo, where every caller gets the plugin's connection", async () => {
    await setUp();
    const only = connection(["a", "b"]);
    await shown(only.paseo);
    only.list.mockClear();
    await shown(only.paseo);
    expect(only.list).not.toHaveBeenCalled();
  });
});
