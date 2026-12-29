import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { permissionsOf } from "../index.server";
import type { FamilyAdapter } from "./adapter";
import { absentPi } from "./fakes.test-support";
import type { FamilyResolver } from "./families";
import { detectClaudeLimit } from "./limits";
import { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, StoredAccountSchema } from "./state";
import type { SwitchRow } from "../shared/timeline";

const WORK = MAIN_ACCOUNT_ID.claude;
const HOME = "claude-home";
const WRITE = ["daemon.manage", "workspace.read", "workspace.write"];
const READ = ["daemon.manage", "workspace.read"];

let root: string;
let previousHome: string | undefined;
let previousLaunchers: string | undefined;
let service: Service | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-caller-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.PASEO_HOME = root;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  await service?.stop();
  service = undefined;
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Two Claude accounts and idle agents on the CLI login; reloads and banked resets take until a test lets them go. */
async function setUp(agentIds: string[]) {
  const account = (id: string, label: string, kind: "main" | "managed") =>
    StoredAccountSchema.parse({ id, family: "claude", label, kind, home: kind === "main" ? null : join(root, id), createdAt: "2026-09-23T00:00:00.000Z" });
  const store = new StateStore(join(root, "state.json"));
  await store.update((draft) => {
    draft.accounts = [account(WORK, "work", "main"), account(HOME, "home", "managed")];
    draft.defaults.claude = WORK;
    for (const id of agentIds) draft.sessions[id] = { accountId: WORK, family: "claude", openedAt: "2026-09-23T00:00:00.000Z" };
  });
  const notes: Array<{ agentId: string; row: SwitchRow }> = [];
  /** Reloads as they started, in order, and which connection each ran on. */
  const reloads: Array<{ agentId: string; on: string }> = [];
  const redeems: string[] = [];
  const sent: string[] = [];
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));

  /** A connection that shows only `scope`, and fails every call, one under way included, once closed. */
  const connection = (name: string, scope: string[] = agentIds) => {
    let close = () => {};
    let closed = false;
    const ended = new Promise<never>((_, reject) => {
      close = () => {
        closed = true;
        reject(new Error("Daemon client closed"));
      };
    });
    ended.catch(() => undefined);
    const call = <T>(work: () => Promise<T>): Promise<T> => (closed ? Promise.reject(new Error("Daemon client closed")) : Promise.race([work(), ended]));
    const agent = (id: string) => ({
      id, provider: "claude", status: "idle", archivedAt: null, lastUserMessageAt: null, updatedAt: "2026-09-23T00:00:00.000Z", title: id, labels: {},
      pendingPermissions: [], model: "claude-fable-5-2", currentModeId: "acceptEdits", workspaceId: `ws-${id}`, cwd: "/work",
    });
    const paseo = {
      config: { get: () => call(async () => ({ config: { providers: {} } })) },
      agents: {
        list: () => call(async () => ({ entries: scope.map((id) => ({ agent: agent(id) })), pageInfo: { hasMore: false, nextCursor: null } })),
        ref: (id: string) => ({
          refresh: () => call(async () => ({ agent: scope.includes(id) ? agent(id) : null })),
          reload: () => call(async () => {
            reloads.push({ agentId: id, on: name });
            // Paseo asks where the session opens first, and finishes the reload whoever is still waiting for it.
            await service!.onSessionOpen({ agentId: id, provider: "claude", reason: "refresh", purpose: "interactive", env: {} } as never, { paseo: own.paseo } as never);
            await held;
          }),
          timeline: {
            append: (item: { data: SwitchRow }) => call(async () => void notes.push({ agentId: id, row: item.data })),
            // Its last turn ended on the limit.
            refetch: () => call(async () => ({ entries: [{ item: { type: "user_message", text: "Go." }, turnId: "t" }, { item: { type: "assistant_message", text: "You've hit your 5-hour limit" }, turnId: "t" }] })),
          },
          send: () => call(async () => void sent.push(id)),
        }),
      },
    };
    return { paseo: paseo as never, close };
  };
  const own = connection("own");

  const claude = {
    family: "claude", portable: true, usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async () => null,
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null }),
    redeemReset: async () => {
      redeems.push("reset");
      await held;
      return { outcome: "reset", message: "Reset used.", left: 0 };
    },
    logout: async () => undefined,
    detectLimit: detectClaudeLimit,
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
  service = new Service(
    { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
    new Reopener(),
  );
  service.useOwnConnection(own.paseo);
  const on = async (id: string) => (await store.read()).sessions[id]?.accountId;
  return { service, store, own, connection, notes, reloads, redeems, sent, letGo, on };
}

/** Runs an RPC until it answers because what it started takes too long, then closes the caller's connection, as Paseo does. */
async function outlast<T>(caller: { close: () => void }, started: unknown[], rpc: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const answer = rpc();
  await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
  await vi.advanceTimersByTimeAsync(20_000);
  const reply = await answer;
  caller.close();
  vi.useRealTimers();
  return reply;
}

describe("app calls that answer before their moves are done, on Paseo 0.23", () => {
  it("moves every agent a new default moves, the ones not reached by the answer too", async () => {
    const t = await setUp(["a", "b"]);
    const caller = t.connection("caller");
    const reply = await outlast(caller, t.reloads, () => t.service.setDefault(caller.paseo, HOME, WRITE));
    expect(reply.pending).toEqual(["a", "b"]);
    t.letGo();
    await vi.waitFor(() => expect(t.notes.map((note) => [note.agentId, note.row.outcome])).toEqual([["a", "switched"], ["b", "switched"]]));
    expect(t.reloads).toEqual([{ agentId: "a", on: "own" }, { agentId: "b", on: "own" }]);
    expect([await t.on("a"), await t.on("b")]).toEqual([HOME, HOME]);
  });

  it("moves every agent back to an account that's enabled again, which alignment wouldn't", async () => {
    const t = await setUp(["a", "b"]);
    await t.store.update((draft) => {
      draft.accounts[1]!.disabled = true;
      for (const id of ["a", "b"]) draft.bindings[id] = { accountId: HOME, source: "user", at: "2026-09-23T00:00:00.000Z" };
    });
    const caller = t.connection("caller");
    await outlast(caller, t.reloads, () => t.service.setAccountEnabled(caller.paseo, HOME, true, WRITE));
    t.letGo();
    await vi.waitFor(() => expect(t.notes).toHaveLength(2));
    expect([await t.on("a"), await t.on("b")]).toEqual([HOME, HOME]);
  });

  it("finishes the move under way when an account is disabled, and leaves the rest to alignment", async () => {
    const t = await setUp(["a", "b"]);
    const caller = t.connection("caller");
    await outlast(caller, t.reloads, () => t.service.setAccountEnabled(caller.paseo, WORK, false, WRITE));
    t.letGo();
    await vi.waitFor(() => expect(t.notes).toHaveLength(1));
    expect([await t.on("a"), await t.on("b")]).toEqual([HOME, WORK]);
    await vi.waitFor(async () => {
      await t.service.alignSessions(t.own.paseo);
      expect(await t.on("b")).toBe(HOME);
    });
  });

  it.each(["setAgentAccount", "moveBeforeLimit"] as const)("finishes moving one agent (%s)", async (move) => {
    const t = await setUp(["a"]);
    const caller = t.connection("caller");
    await outlast(caller, t.reloads, async (): Promise<unknown> => t.service[move](caller.paseo, "a", HOME, { permissions: WRITE }));
    t.letGo();
    await vi.waitFor(() => expect(t.notes.map((note) => note.row.outcome)).toEqual(["switched"]));
    expect(await t.on("a")).toBe(HOME);
  });

  it("carries the agent on after a banked reset that took a while", async () => {
    const t = await setUp(["a"]);
    const caller = t.connection("caller");
    const reply = await outlast(caller, t.redeems, () => t.service.redeem(caller.paseo, WORK, "a", WRITE));
    expect(reply).toMatchObject({ outcome: "pending" });
    expect(reply.message).toContain("the agent carries on");
    t.letGo();
    await vi.waitFor(() => expect(t.sent).toEqual(["a"]));
    expect(t.notes.map((note) => note.row.outcome)).toEqual(["reset"]);
  });
});

describe("agents a caller may not change", () => {
  it("are left out of the moves when they're outside its workspaces", async () => {
    const t = await setUp(["a", "b"]);
    t.letGo();
    const caller = t.connection("caller", ["b"]);
    // The list the upkeep just read as the plugin, which has every agent.
    await t.service.view(t.own.paseo);
    const reply = await t.service.setDefault(caller.paseo, HOME, WRITE);
    expect(reply).toMatchObject({ reopened: ["b"], failed: [], pending: [] });
    expect(t.reloads).toEqual([{ agentId: "b", on: "own" }]);
  });

  it("aren't moved for one without permission to write", async () => {
    const t = await setUp(["a"]);
    t.letGo();
    const { paseo } = t.connection("caller");
    for (const permissions of [READ, undefined]) {
      await expect(t.service.setAgentAccount(paseo, "a", HOME, { permissions })).rejects.toThrow("isn't allowed to change this agent");
      expect(await t.service.moveBeforeLimit(paseo, "a", HOME, { permissions })).toMatchObject({ outcome: "refused", reason: "not_allowed", retryable: false });
      expect(await t.service.setDefault(paseo, HOME, permissions)).toMatchObject({ reopened: [], failed: [], pending: [] });
    }
    expect(t.reloads).toEqual([]);
    expect((await t.store.read()).bindings).toEqual({});
  });
});

describe("the caller's permissions", () => {
  it("are read from the call, where Paseo says them", () => {
    expect(permissionsOf({ paseo: {}, account: { id: "acc", permissions: WRITE } } as never)).toEqual(WRITE);
    expect(permissionsOf({ paseo: {} } as never)).toBeUndefined();
  });
});
