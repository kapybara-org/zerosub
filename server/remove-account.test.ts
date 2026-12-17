import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

const accounts = () =>
  [
    { id: "codex-main", family: "codex", label: "CLI", autoLabel: false, kind: "main", home: null, createdAt: "2026-11-01T00:00:00Z" },
    { id: WORK, family: "codex", label: "work", autoLabel: false, kind: "managed", home: join(root, "zerosub", "homes", WORK), createdAt: "2026-11-01T00:00:00Z" },
  ] as StoredState["accounts"];

/** A Codex agent as Paseo lists it; `history`: it has been sent a message, so its thread is the account's. */
const agent = (id: string, title: string | null, history = true) => ({
  id,
  provider: "codex",
  status: "idle",
  title,
  labels: {},
  archivedAt: null,
  lastUserMessageAt: history ? "2026-11-30T18:00:00.000Z" : null,
  updatedAt: "2026-11-30T18:00:00.000Z",
});

async function setUp(state: Partial<StoredState>, agents: ReturnType<typeof agent>[]) {
  const store = new StateStore(join(root, "zerosub", "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  // A ChatGPT conversation can't change accounts in place.
  const codex: FamilyAdapter = { ...absentPi(), family: "codex", portable: false };
  const paseo = {
    agents: {
      list: async () => ({ entries: agents.map((entry) => ({ agent: entry })), pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({ refresh: async () => ({ agent: agents.find((entry) => entry.id === id) ?? null }) }),
    },
  };
  const service = new Service(
    { claude: { ...absentPi(), family: "claude" }, codex, pi: absentPi() },
    store,
    { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
    { locate: async () => null } as unknown as Reopener,
  );
  services.push(service);
  /** What removing the work account is refused with; null when it's removed. */
  const refusal = () => service.remove(paseo as never, WORK).then(() => null, (error: unknown) => (error as Error).message);
  return { store, refusal };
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
    const { store, refusal } = await setUp(state, [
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
        "Archive them (the work stays in your files) or continue them on another account from the account button, then remove work.",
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
  });

  it.each([
    ["spread over several lines", "“Fix the build”", "Fix\n  the   build "],
    ["blank", "Untitled agent", " \n "],
  ])("lists one whose title is %s on a line of its own, as %s", async (_, shown, title) => {
    const { refusal } = await setUp(
      { accounts: accounts(), bindings: { [NAMED]: { accountId: WORK, source: "thread", at: "2026-11-30T18:00:00Z" } } },
      [agent(NAMED, title)],
    );
    expect(await refusal()).toBe(
      [
        "1 ChatGPT conversation still runs on work and can't move to another account:",
        `• ${shown} (${NAMED})`,
        "Archive it (the work stays in your files) or continue it on another account from the account button, then remove work.",
      ].join("\n"),
    );
  });
});
