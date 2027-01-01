import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import { absentPi } from "./fakes.test-support";
import type { FamilyResolver } from "./families";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore, findAccount, type StoredState } from "./state";

let root: string;
let previousHome: string | undefined;
/** The services the current test made, stopped once it ends. */
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-remove-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const WORK = "codex-aaaaaaaaaaaa";
/** Paseo agent IDs, whole, as the app and Paseo's CLI know them. */
const NAMED = "3f9c2a4e-1b7d-4c55-9a0e-2d8f6b1c7e90";
const UNTITLED = "b81e7d0c-55a2-4f3e-8c19-6a7d2e4f0b13";
const ELSEWHERE = "0d4e8f21-7c3a-4b9e-a512-9e6f3c2b1a07";
const UNSTARTED = "c7a1e5d9-2f4b-4e8a-b3c6-1d9e7f0a5b24";
/** Paseo's label naming the agent that started a sub-agent. */
const PARENT = "paseo.parent-agent-id";

/** What the refusal ends with, for one conversation or several. */
const ADVICE = {
  one: "Archive it (the work stays in your files), then remove work. To keep working on it, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.",
  many: "Archive them (the work stays in your files), then remove work. To keep working on one, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.",
};

const accounts = () =>
  [
    { id: "codex-main", family: "codex", label: "CLI", autoLabel: false, kind: "main", home: null, createdAt: "2026-11-01T00:00:00Z" },
    { id: WORK, family: "codex", label: "work", autoLabel: false, kind: "managed", home: join(root, "zerosub", "homes", WORK), createdAt: "2026-11-01T00:00:00Z" },
  ] as StoredState["accounts"];

/** A Codex agent as Paseo lists it; `history`: it has been sent a message, so its thread is the account's. */
const agent = (id: string, title: string | null, history = true, more: Record<string, unknown> = {}) => ({
  id,
  provider: "codex",
  status: "idle",
  title,
  labels: {} as Record<string, string>,
  archivedAt: null as string | null,
  lastUserMessageAt: history ? "2026-11-30T18:00:00.000Z" : null,
  updatedAt: "2026-11-30T18:00:00.000Z",
  /** Hidden from the UI (Paseo's `create_agent` with `background: true`). */
  background: false,
  ...more,
});
type Agent = ReturnType<typeof agent>;

/** Pins each agent to the work account, as its thread's. */
const onWork = (...ids: string[]): Partial<StoredState> => ({
  accounts: accounts(),
  bindings: Object.fromEntries(ids.map((id) => [id, { accountId: WORK, source: "thread" as const, at: "2026-11-30T18:00:00Z" }])),
});

/**
 * `archive`: runs as Paseo is asked to archive an agent, before it is (a rejection: Paseo refused).
 * `refresh`: the agent as Paseo describes it when asked about it alone, if not as it lists it.
 */
async function setUp(
  state: Partial<StoredState>,
  agents: Agent[],
  options: { archive?(id: string): Promise<void>; refresh?(id: string): Agent | undefined } = {},
) {
  const store = new StateStore(join(root, "zerosub", "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  // A ChatGPT conversation can't change accounts in place.
  const codex: FamilyAdapter = { ...absentPi(), family: "codex", portable: false };
  /** The agents Paseo archived, in order. */
  const archived: string[] = [];
  const paseo = {
    agents: {
      // As Paseo lists agents unless asked for archived ones too, and background ones only when asked.
      list: async (request?: { filter?: { includeBackground?: boolean } }) => ({
        entries: agents.filter((entry) => !entry.archivedAt && (!entry.background || request?.filter?.includeBackground)).map((entry) => ({ agent: entry })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: options.refresh?.(id) ?? agents.find((entry) => entry.id === id) ?? null }),
        archive: async () => {
          await options.archive?.(id);
          const entry = agents.find((candidate) => candidate.id === id)!;
          entry.archivedAt = "2026-12-01T00:00:00.000Z";
          archived.push(id);
          return { archivedAt: entry.archivedAt };
        },
        timeline: { append: async () => ({ seq: 1, epoch: "1" }) },
      }),
    },
  };
  const service = new Service(
    { claude: { ...absentPi(), family: "claude" }, codex, pi: absentPi() },
    store,
    { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
    // Nothing here reloads: an agent left on a removed account moves when its session next opens.
    { locate: async () => null, reopen: async () => ({ ok: false, error: "no reloads in this test", timedOut: false }) } as unknown as Reopener,
  );
  services.push(service);
  /** What removing the work account (first archiving `archive`) is refused with; null when it's removed. */
  const refusal = (archive?: string[]) => service.remove(paseo as never, WORK, false, archive).then(() => null, (error: unknown) => (error as Error).message);
  return { store, refusal, service, paseo, archived };
}

describe("removing a ChatGPT account its conversations still run on", () => {
  it("names each one by its title, or as untitled, with its full agent ID, and keeps the account", async () => {
    const state = {
      accounts: accounts(),
      // Its binding says where an agent runs; without one, the account its session opened on.
      bindings: {
        [NAMED]: { accountId: WORK, source: "thread", at: "2026-11-30T18:00:00Z" },
        [ELSEWHERE]: { accountId: "codex-main", source: "user", at: "2026-11-30T18:00:00Z" },
      },
      sessions: {
        [UNTITLED]: { accountId: WORK, family: "codex", openedAt: "2026-11-30T18:00:00Z" },
        [UNSTARTED]: { accountId: WORK, family: "codex", openedAt: "2026-11-30T18:00:00Z" },
      },
    } satisfies Partial<StoredState>;
    const { store, refusal, archived } = await setUp(state, [
      agent(NAMED, "Fix the build"),
      agent(UNTITLED, null),
      // On another account, and one with nothing said yet, which can move: neither keeps it.
      agent(ELSEWHERE, "Release notes"),
      agent(UNSTARTED, "Try the new parser", false),
    ]);

    const message = await refusal();
    expect(message).toBe(
      [
        "2 ChatGPT conversations still run on work and can't move to another account:",
        `• “Fix the build” (${NAMED})`,
        `• Untitled agent (${UNTITLED})`,
        ADVICE.many,
      ].join("\n"),
    );
    expect(message).not.toContain(ELSEWHERE);
    expect(message).not.toContain("Release notes");
    expect(message).not.toContain(UNSTARTED);

    const after = await store.read();
    expect(findAccount(after, WORK)).toMatchObject({ label: "work", kind: "managed" });
    expect(after.bindings).toEqual(state.bindings);
    expect(after.sessions).toEqual(state.sessions);
    expect(after.cleanup).toEqual({});
    // Nothing is archived unless asked.
    expect(archived).toEqual([]);
  });

  it.each([
    ["spread over several lines", "“Fix the build”", "Fix\n  the   build "],
    ["blank", "Untitled agent", " \n "],
  ])("lists one whose title is %s on a line of its own, as %s", async (_, shown, title) => {
    const { refusal } = await setUp(onWork(NAMED), [agent(NAMED, title)]);
    expect(await refusal()).toBe(
      ["1 ChatGPT conversation still runs on work and can't move to another account:", `• ${shown} (${NAMED})`, ADVICE.one].join("\n"),
    );
  });
});

describe("archiving the conversations that keep a ChatGPT account, then removing it", () => {
  /** Two conversations on the work account, one on another and one not started yet. */
  const four = () => [agent(NAMED, "Fix the build"), agent(UNTITLED, null), agent(ELSEWHERE, "Release notes"), agent(UNSTARTED, "Try the new parser", false)];
  const state = (): Partial<StoredState> => ({
    accounts: accounts(),
    bindings: {
      [NAMED]: { accountId: WORK, source: "thread", at: "2026-11-30T18:00:00Z" },
      [ELSEWHERE]: { accountId: "codex-main", source: "user", at: "2026-11-30T18:00:00Z" },
    },
    sessions: {
      [UNTITLED]: { accountId: WORK, family: "codex", openedAt: "2026-11-30T18:00:00Z" },
      [UNSTARTED]: { accountId: WORK, family: "codex", openedAt: "2026-11-30T18:00:00Z" },
    },
  });

  it("lists the ones that keep it, by ID and title, for the Remove dialog", async () => {
    const { service, paseo } = await setUp(state(), four());
    expect(await service.heldConversations(paseo as never, WORK)).toEqual([
      { agentId: NAMED, title: "Fix the build" },
      { agentId: UNTITLED, title: null },
    ]);
    expect(await service.heldConversations(paseo as never, "codex-main")).toEqual([{ agentId: ELSEWHERE, title: "Release notes" }]);
    await expect(service.heldConversations(paseo as never, "codex-gone")).rejects.toThrow("That account no longer exists.");
  });

  it("treats agent-spawned threads with turns or token usage as holding the account, but not untouched zero-usage ones", async () => {
    const spawned = { ...agent(NAMED, "Worker", false), lastSettledTurnId: "acp:turn-1" };
    const zeroUsage = { ...agent(UNSTARTED, "Idle empty", false), lastSettledTurnId: null, lastUsage: { contextWindowUsedTokens: 0 } };
    const { service, paseo } = await setUp(
      {
        accounts: accounts(),
        bindings: {
          [NAMED]: { accountId: WORK, source: "thread", at: "2026-11-30T18:00:00Z" },
          [UNSTARTED]: { accountId: WORK, source: "thread", at: "2026-11-30T18:00:00Z" },
        },
        sessions: {},
      },
      [spawned, zeroUsage],
    );
    expect(await service.heldConversations(paseo as never, WORK)).toEqual([{ agentId: NAMED, title: "Worker" }]);
  });

  it("archives the ones it's asked to that keep it, then removes the account; it never touches any other", async () => {
    const { service, paseo, store, archived } = await setUp(state(), four());
    // Asked about all four, it archives only the two that keep the account.
    const result = await service.remove(paseo as never, WORK, false, [NAMED, UNTITLED, ELSEWHERE, UNSTARTED]);
    expect(archived.sort()).toEqual([NAMED, UNTITLED].sort());
    expect(result.archived).toBe(2);
    // The one that hadn't started stays open, to move when its session next opens.
    expect(result.affected).toBe(1);
    const after = await store.read();
    expect(findAccount(after, WORK)).toBeUndefined();
    expect(after.bindings[NAMED]).toBeUndefined();
    expect(after.bindings[ELSEWHERE]).toEqual({ accountId: "codex-main", source: "user", at: "2026-11-30T18:00:00Z" });
  });

  it("never archives one it wasn't asked to, which still keeps the account", async () => {
    // One that started on the account after the Remove dialog listed the others, say.
    const { refusal, archived, store } = await setUp(state(), four());
    expect(await refusal([NAMED])).toBe(
      [
        "Archived 1 conversation. 1 ChatGPT conversation still runs on work and can't move to another account:",
        `• Untitled agent (${UNTITLED})`,
        ADVICE.one,
      ].join("\n"),
    );
    expect(archived).toEqual([NAMED]);
    expect(findAccount(await store.read(), WORK)).toMatchObject({ label: "work" });
  });

  it.each([
    ["working", { status: "running" }, "it's working right now"],
    ["starting a turn", { status: "initializing" }, "it's working right now"],
    ["waiting for permission", { pendingPermissions: [{ id: "permission-1" }] }, "it's waiting for your permission"],
    ["running background work", { backgroundWork: { count: 1 } }, "it has background work still running"],
    // Following an agent it started or subscribed to: archiving drops that, so it would never be woken.
    ["waiting on agents it started or follows", { waitingOn: 1 }, "it's waiting on agents it started or follows"],
  ])("leaves one that's %s as it is, since archiving would stop that, and says so", async (_, doing, why) => {
    const { refusal, archived, store } = await setUp(onWork(NAMED, UNTITLED), [agent(NAMED, "Fix the build"), agent(UNTITLED, null, true, doing)]);
    expect(await refusal([NAMED, UNTITLED])).toBe(
      [
        "Archived 1 conversation. 1 ChatGPT conversation still runs on work and can't move to another account:",
        `• Untitled agent (${UNTITLED}): ${why}`,
        ADVICE.one,
      ].join("\n"),
    );
    expect(archived).toEqual([NAMED]);
    expect(findAccount(await store.read(), WORK)).toMatchObject({ label: "work" });
  });

  it("looks at each one again right before archiving it", async () => {
    // Idle when Paseo listed it, it has started a turn since.
    const { refusal, archived } = await setUp(onWork(NAMED, UNTITLED), [agent(NAMED, "Fix the build"), agent(UNTITLED, null)], {
      refresh: (id) => (id === UNTITLED ? agent(UNTITLED, null, true, { status: "running" }) : undefined),
    });
    expect(await refusal([NAMED, UNTITLED])).toContain(`• Untitled agent (${UNTITLED}): it's working right now`);
    expect(archived).toEqual([NAMED]);
  });

  it("archives a sub-agent before the agent that started it", async () => {
    const child = agent(UNTITLED, null, true, { labels: { [PARENT]: NAMED } });
    const { service, paseo, store, archived } = await setUp(onWork(NAMED, UNTITLED), [agent(NAMED, "Fix the build"), child]);
    expect((await service.remove(paseo as never, WORK, false, [NAMED, UNTITLED])).archived).toBe(2);
    expect(archived).toEqual([UNTITLED, NAMED]);
    expect(findAccount(await store.read(), WORK)).toBeUndefined();
  });

  it.each([
    ["isn't one of them", agent(ELSEWHERE, "Release notes", true, { labels: { [PARENT]: NAMED } }), [NAMED]],
    ["is one of them, but working", agent(UNTITLED, null, true, { status: "running", labels: { [PARENT]: NAMED } }), [NAMED, UNTITLED]],
    ["is a background one, which Paseo lists only when asked", agent(ELSEWHERE, "Check the logs", true, { background: true, status: "running", labels: { [PARENT]: NAMED } }), [NAMED]],
  ])("keeps one whose sub-agent stays open, as Paseo would archive that too: the sub-agent %s", async (_, child, asked) => {
    const state = onWork(NAMED, UNTITLED);
    state.bindings![ELSEWHERE] = { accountId: "codex-main", source: "user", at: "2026-11-30T18:00:00Z" };
    const { refusal, archived } = await setUp(state, [agent(NAMED, "Fix the build"), child]);
    const message = await refusal(asked);
    expect(message).toContain(`• “Fix the build” (${NAMED}): its sub-agents are still open, and Paseo would archive them with it`);
    expect(message).not.toMatch(/^Archived/);
    expect(archived).toEqual([]);
  });

  it("names one Paseo wouldn't archive", async () => {
    const { refusal, archived } = await setUp(onWork(NAMED, UNTITLED), [agent(NAMED, "Fix the build"), agent(UNTITLED, null)], {
      archive: async (id) => {
        if (id === UNTITLED) throw new Error("Agent is being deleted.");
      },
    });
    expect(await refusal([NAMED, UNTITLED])).toContain(`• Untitled agent (${UNTITLED}): it couldn't be archived (Agent is being deleted)`);
    expect(archived).toEqual([NAMED]);
  });

  it("counts one archived meanwhile as gone, not as one it archived", async () => {
    const untitled = agent(UNTITLED, null);
    const { service, paseo, archived } = await setUp(onWork(NAMED, UNTITLED), [agent(NAMED, "Fix the build"), untitled], {
      // Archived from Paseo itself just before ZeroSub looks at it again.
      refresh: (id) => {
        if (id === UNTITLED) untitled.archivedAt = "2026-12-01T00:00:00.000Z";
        return undefined;
      },
    });
    await expect(service.remove(paseo as never, WORK, false, [NAMED, UNTITLED])).resolves.toMatchObject({ archived: 1 });
    expect(archived).toEqual([NAMED]);
  });

  it("stops starting more once archiving has taken a while, so it answers in time; the rest wait for another try", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `00000000-0000-4000-8000-00000000000${index}`);
    const real = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
    const { refusal, archived } = await setUp(onWork(...ids), ids.map((id, index) => agent(id, `Task ${index}`)), {
      // The first ones take longer than archiving may go on for.
      archive: async () => {
        skew = 13_000;
      },
    });
    expect(await refusal(ids)).toBe(
      [
        "Archived 8 conversations. 2 ChatGPT conversations still run on work and can't move to another account:",
        `• “Task 8” (${ids[8]})`,
        `• “Task 9” (${ids[9]})`,
        ADVICE.many,
      ].join("\n"),
    );
    expect(archived).toEqual(ids.slice(0, 8));
  });
});
