import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem, FamilyAdapter, RedeemReply, UsageRead } from "./adapter";
import type { FamilyResolver } from "./families";
import { PARENT_LABEL } from "./handoff";
import { detectClaudeLimit } from "./limits";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, StoredAccountSchema, type StoredAccount } from "./state";
import type { UsageWindow } from "../shared/model";
import { DEFAULT_CONTINUE_PROMPT, preferences } from "../shared/preferences";
import type { SwitchRow } from "../shared/timeline";
import { absentPi } from "./fakes.test-support";

const WORK = MAIN_ACCOUNT_ID.claude;
const HOME = "claude-home";
const AGENT = "agent-1";
/** Claude Code's notice for a full 5-hour window, as the reply that ends the turn. */
const NOTICE = "You've hit your 5-hour limit";
/** The fields every switch row has had since 1.0.0, and nothing else. */
const ROW_FIELDS = ["at", "continued", "continuedIn", "detail", "family", "from", "outcome", "reason", "resetsAt", "to", "toFamily", "toProvider"];

let root: string;
let previousHome: string | undefined;
let previousLaunchers: string | undefined;
/** The services the current test made, stopped once it ends. */
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-continue-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.PASEO_HOME = root; // saved usage lands here, never in the real ~/.paseo
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retried: a write the test set off in the background can still be landing in it.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function account(id: string, label: string, kind: "main" | "managed", values: Partial<StoredAccount> = {}): StoredAccount {
  return StoredAccountSchema.parse({
    id,
    family: "claude",
    label,
    kind,
    home: kind === "main" ? null : join(tmpdir(), id),
    createdAt: "2026-09-23T00:00:00.000Z",
    ...values,
  });
}

const inHours = (hours: number) => new Date(Date.now() + hours * 60 * 60_000).toISOString();
const limited = { limitedUntil: inHours(3), limitKind: "window" as const, limitedAt: new Date().toISOString() };

interface FakeAgent {
  id: string;
  provider: string;
  status: string;
  archivedAt: string | null;
  lastUserMessageAt: string | null;
  updatedAt: string;
  title: string;
  labels: Record<string, string>;
  pendingPermissions: unknown[];
  waitingOn: number;
  model: string | null;
  /** What the provider says it runs, which Paseo names first as it asks about a prompt. */
  runtimeInfo?: { model: string | null };
  currentModeId: string | null;
  workspaceId: string;
  cwd: string;
}

type Row = { item: AgentTimelineItem; turnId?: string };

/** Paseo with Claude agents (the ones `listed` leaves out run in a background workspace), their timelines, and what the plugin sent and noted. */
function fakePaseo(listed: (agentId: string) => boolean) {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Row[]>();
  const sent: Array<{ agentId: string; text: string }> = [];
  const notes: Array<{ agentId: string; row: SwitchRow }> = [];
  const add = (agentId: string, item: AgentTimelineItem, turnId?: string) => {
    const rows = timelines.get(agentId) ?? [];
    rows.push({ item, ...(turnId ? { turnId } : {}) });
    timelines.set(agentId, rows);
  };
  const agent = (agentId: string, values: Partial<FakeAgent> = {}): FakeAgent => {
    const made: FakeAgent = {
      id: agentId,
      provider: "claude",
      status: "idle",
      archivedAt: null,
      lastUserMessageAt: null,
      updatedAt: new Date().toISOString(),
      title: `Task ${agentId}`,
      labels: {},
      pendingPermissions: [],
      waitingOn: 0,
      model: "claude-fable-5-2",
      // Not Auto mode, which keeps paid fallback out of the picture.
      currentModeId: "acceptEdits",
      workspaceId: "ws-1",
      cwd: "/work",
      ...values,
    };
    agents.set(agentId, made);
    if (!timelines.has(agentId)) timelines.set(agentId, []);
    return made;
  };
  /** The plugin's `agent.prompt.before` hook, on a Paseo that runs one (see `SetUpOptions.checksPrompts`). */
  let beforePrompt: ((request: { agentId: string; provider: string; model: string | null }) => Promise<void>) | undefined;
  /**
   * A prompt reaching the agent, from the app or the plugin. A Paseo with `agent.prompt.before`
   * (getpaseo/paseo#10747) asks the hook first. It keeps a prompt the hook refused in the timeline all
   * the same, as the user's message with nothing to tell it was refused, followed by the hook's error
   * as a system error, which the sender gets too, each in the words Paseo wraps a plugin's error in.
   */
  const deliver = async (agentId: string, text: string, turnId?: string) => {
    const target = agents.get(agentId);
    const refused = beforePrompt
      ? await beforePrompt({ agentId, provider: target?.provider ?? "claude", model: target?.runtimeInfo?.model ?? target?.model ?? null }).then(
          () => null,
          (error: unknown) => ({ error: new Error(`Plugin zerosub agent.prompt.before failed: ${error instanceof Error ? error.message : String(error)}`) }),
        )
      : null;
    if (target) target.lastUserMessageAt = new Date().toISOString();
    add(agentId, { type: "user_message", text } as AgentTimelineItem, refused ? undefined : turnId);
    if (!refused) return;
    const failure = `[System Error] ${refused.error.message}`;
    const last = timelines.get(agentId)?.at(-1)?.item;
    if (!(last?.type === "assistant_message" && last.text === failure)) add(agentId, { type: "assistant_message", text: failure } as AgentTimelineItem);
    throw refused.error;
  };
  const checkPrompts = (hook: typeof beforePrompt) => {
    beforePrompt = hook;
  };
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({
        entries: [...agents.values()].filter((entry) => listed(entry.id)).map((entry) => ({ agent: structuredClone(entry) })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (agentId: string) => ({
        refresh: async () => ({ agent: agents.has(agentId) ? structuredClone(agents.get(agentId)!) : null }),
        send: async (text: string) => {
          await deliver(agentId, text);
          sent.push({ agentId, text });
        },
        timeline: {
          append: async (item: { data: SwitchRow }) => {
            notes.push({ agentId, row: item.data });
            add(agentId, { ...item, pluginId: "zerosub" } as unknown as AgentTimelineItem);
          },
          refetch: async (request: { limit?: number } = {}) => ({ entries: (timelines.get(agentId) ?? []).slice(-(request.limit ?? 500)) }),
        },
      }),
    },
  };
  return { paseo, agents, agent, add, sent, notes, timelines, deliver, checkPrompts };
}

/** `paseo` as Paseo 0.23 gives it to an RPC handler: once closed, every call on it fails, on handles from it too. */
function closing<T extends object>(paseo: T): { paseo: T; close: () => void } {
  let closed = false;
  const wrap = <V extends object>(target: V): V =>
    new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key) as unknown;
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            if (key === "ref") return wrap(value.apply(object, args) as object);
            if (closed) return Promise.reject(new Error("Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo."));
            return value.apply(object, args) as unknown;
          };
        }
        return value && typeof value === "object" ? wrap(value) : value;
      },
    });
  return { paseo: wrap(paseo), close: () => void (closed = true) };
}

interface SetUpOptions {
  /** The preferences as saved; "Continue agents when a limit resets" is on unless they say otherwise. */
  prefs?: Record<string, unknown>;
  accounts?: StoredAccount[];
  /** An earlier run's registry, for a restart. */
  store?: StateStore;
  /** Whether Paseo's list of agents has the agent; background agents aren't in it. */
  listed?: (agentId: string) => boolean;
  /** How Paseo's reload of an agent ends; it lands unless a test says. */
  reload?: () => { ok: true } | { ok: false; error: string; timedOut: boolean };
  /** What spending a banked reset answers; there is none unless a test says. */
  redeemReset?: () => RedeemReply;
  /** Paseo runs ZeroSub's `agent.prompt.before` hook before each prompt, as getpaseo/paseo#10747 would. */
  checksPrompts?: boolean;
}

async function setUp(options: SetUpOptions = {}) {
  const store = options.store ?? new StateStore(join(root, "state.json"));
  if (!options.store) {
    await store.update((draft) => {
      draft.accounts = options.accounts ?? [account(WORK, "work", "main")];
      draft.defaults.claude = WORK;
    });
  }
  const fake = fakePaseo(options.listed ?? (() => true));
  /** What each home's usage reads (`null` is the CLI login's): no windows until a test says. */
  const readings = new Map<string | null, UsageWindow[]>();
  const reopened: string[] = [];
  let service: Service;
  const context = { paseo: fake.paseo } as never;
  const reopener = {
    locate: async () => "/usr/local/bin/paseo",
    reopen: async (agentId: string) => {
      reopened.push(agentId);
      await service.onSessionOpen({ agentId, provider: "claude", reason: "refresh", purpose: "interactive", env: {} } as never, context);
      return options.reload?.() ?? { ok: true as const };
    },
  };
  const claude = {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async () => null,
    usage: async (home: string | null): Promise<UsageRead> => ({ fetchedAt: new Date().toISOString(), windows: readings.get(home) ?? [], error: null, cached: false, resets: null }),
    redeemReset: async () => options.redeemReset?.() ?? { outcome: "none", message: "none", left: 0 },
    login: async () => {
      throw new Error("not in tests");
    },
    logout: async () => undefined,
    detectLimit: detectClaudeLimit,
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
  service = new Service(
    { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
    reopener as unknown as Reopener,
  );
  services.push(service);
  service.setPreferences(preferences.schema.parse(options.prefs ?? { continueAfterReset: true }));
  if (options.checksPrompts) {
    fake.checkPrompts((request) => service.checkPromptQuota(request, context));
    service.checksPrompts();
  }
  let turns = 0;
  /** A turn of the agent that Claude Code ends with `notice`, which Paseo 0.13 and later leave in the timeline. */
  const turn = async (agentId: string, notice = NOTICE) => {
    const turnId = `turn-${++turns}`;
    const target = fake.agents.get(agentId) ?? fake.agent(agentId);
    target.lastUserMessageAt = new Date().toISOString();
    fake.add(agentId, { type: "user_message", text: "Fix the build." } as AgentTimelineItem, turnId);
    await service.onTurnStarted({ id: agentId, provider: target.provider }, context);
    fake.add(agentId, { type: "assistant_message", text: notice } as AgentTimelineItem, turnId);
    await service.onTurnEnded({ agent: { id: agentId, provider: target.provider }, turnId, outcome: { kind: "completed" }, timeline: [] } as never, context);
  };
  /**
   * Someone writes to the agent in the app. A prompt Paseo lets through starts a turn, which Claude
   * Code ends with `notice` while the account is still at its limit; one refused never starts one.
   */
  const write = async (agentId: string, text: string, notice = NOTICE) => {
    const turnId = `turn-${++turns}`;
    const provider = fake.agents.get(agentId)?.provider ?? "claude";
    await fake.deliver(agentId, text, turnId);
    await service.onTurnStarted({ id: agentId, provider }, context);
    fake.add(agentId, { type: "assistant_message", text: notice } as AgentTimelineItem, turnId);
    await service.onTurnEnded({ agent: { id: agentId, provider }, turnId, outcome: { kind: "completed" }, timeline: [] } as never, context);
  };
  /** One pass of carrying waiting agents on, as each upkeep runs. */
  const resume = () => (service as unknown as { resumeWaiting(paseo: unknown): Promise<void> }).resumeWaiting(fake.paseo);
  /** The clock passes the account's reset time. */
  const reset = (accountId: string) =>
    store.update((draft) => {
      const target = draft.accounts.find((entry) => entry.id === accountId)!;
      target.limitedUntil = new Date(Date.now() - 1_000).toISOString();
    });
  const waits = async () => (await store.read()).waits;
  const rows = () => fake.notes.map((note) => note.row);
  return { service, store, context, readings, reopened, turn, write, resume, reset, waits, rows, ...fake };
}

describe("continuing agents when a limit resets", () => {
  describe("with the setting off, as it is unless turned on", () => {
    it("is off for preferences that never set it", () => {
      expect(preferences.schema.parse({}).continueAfterReset).toBe(false);
    });

    it("writes the same exhausted row as before, saves no wait, and sends nothing once the account resets", async () => {
      const t = await setUp({ prefs: {} });
      await t.turn(AGENT);
      const row = t.rows().at(-1)!;
      expect(row).toMatchObject({ reason: "exhausted", outcome: "stayed", from: "work", to: "work", continued: false, continuedIn: null });
      expect(Object.keys(row).sort()).toEqual(ROW_FIELDS);
      expect(await t.waits()).toEqual({});
      expect((await t.service.view(t.paseo as never)).agents.find((route) => route.agentId === AGENT)).not.toHaveProperty("continuesLater");

      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(t.rows()).toHaveLength(1);
    });

    it("leaves the agent stopped when only Keep going after a switch is off", async () => {
      const t = await setUp({ prefs: { continueAfterReset: true, autoContinue: false } });
      await t.turn(AGENT);
      expect(Object.keys(t.rows().at(-1)!).sort()).toEqual(ROW_FIELDS);
      expect(await t.waits()).toEqual({});
    });
  });

  describe("an agent every account is out for", () => {
    it("waits, says so in its row and in zerosub.state, and keeps the account's reset time", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      const row = t.rows().at(-1)!;
      expect(row).toMatchObject({ reason: "exhausted", outcome: "stayed", continued: false, continuesLater: true });
      const account = (await t.store.read()).accounts.find((entry) => entry.id === WORK)!;
      expect(row.resetsAt).toBe(account.limitedUntil);
      const wait = (await t.waits())[AGENT];
      expect(wait).toEqual({ family: "claude", accountId: WORK, stoppedAt: expect.any(String) });
      expect(Date.now() - Date.parse(wait!.stoppedAt)).toBeLessThan(60_000);
      expect((await t.service.view(t.paseo as never)).agents.find((route) => route.agentId === AGENT)).toMatchObject({ continuesLater: true });
    });

    it("is carried on in place once its account resets, and waits no longer", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.resume();
      expect(t.sent).toEqual([]); // Still at its limit.

      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
      expect(t.rows().at(-1)).toMatchObject({ reason: "limit", outcome: "stayed", from: "work", to: "work", continued: true, continuedIn: null, resumed: true });
      expect(await t.waits()).toEqual({});
      expect((await t.service.view(t.paseo as never)).agents.find((route) => route.agentId === AGENT)).not.toHaveProperty("continuesLater");
      // The row is written once the follow-up has gone out, so it never claims one that didn't.
      const timeline = t.timelines.get(AGENT)!.map((entry) => entry.item.type);
      expect(timeline.slice(-2)).toEqual(["user_message", "plugin"]);

      await t.resume();
      expect(t.sent).toHaveLength(1);
    });

    it("is carried on by the 30-second upkeep", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.reset(WORK);
      await (t.service as unknown as { tick(): Promise<void> }).tick();
      await vi.waitFor(() => expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]));
      await vi.waitFor(async () => expect(await t.waits()).toEqual({}));
    });

    it("is carried on by the 30-second upkeep on Paseo 0.23, whose app calls get a connection that closes as they return", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const t = await setUp();
      t.service.useOwnConnection(t.paseo as never);
      const call = closing(t.paseo);
      await t.service.view(call.paseo as never); // The app asks first, before any agent does anything.
      call.close();
      await t.turn(AGENT);
      await t.reset(WORK);
      await (t.service as unknown as { tick(): Promise<void> }).tick();
      await vi.waitFor(() => expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]));
      await vi.waitFor(async () => expect(await t.waits()).toEqual({}));
    });

    it("keeps waiting when a fresh reading shows the window still full, though the clock says it reset", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      // The notice gave no reset time, so it was guessed; a reading taken now says otherwise.
      await t.reset(WORK);
      const resetsAt = inHours(2);
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt }]);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect((await t.store.read()).accounts.find((entry) => entry.id === WORK)?.limitedUntil).toBe(resetsAt);
      expect((await t.waits())[AGENT]).toBeDefined();

      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 12, resetsAt: inHours(5) }]);
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toHaveLength(1);
    });

    it("waits for one model's own window, and is carried on once that model has room", async () => {
      const t = await setUp();
      await t.turn(AGENT, "You've hit your Fable limit");
      expect(t.rows().at(-1)).toMatchObject({ reason: "exhausted", continuesLater: true });
      expect((await t.waits())[AGENT]).toMatchObject({ accountId: WORK, scope: "fable" });
      await t.resume();
      expect(t.sent).toEqual([]);

      await t.store.update((draft) => {
        draft.accounts[0]!.modelLimits.fable!.until = new Date(Date.now() - 1_000).toISOString();
      });
      await t.resume();
      expect(t.sent).toHaveLength(1);
    });

    it("doesn't wait out a spend limit, which no reading shows lifting", async () => {
      const t = await setUp();
      await t.turn(AGENT, "You've hit your monthly spend limit");
      expect(t.rows().at(-1)).toMatchObject({ reason: "exhausted", outcome: "stayed" });
      expect(t.rows().at(-1)).not.toHaveProperty("continuesLater");
      expect(await t.waits()).toEqual({});
    });

    it("isn't added for an agent pinned past the limit, even once a quota maximum moves it off", async () => {
      const t = await setUp({ accounts: [account(WORK, "work", "main", { quotaCeilings: { five_hour: 50 } })] });
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 60, resetsAt: inHours(2) }]);
      await t.store.update((draft) => {
        draft.bindings[AGENT] = { accountId: WORK, source: "user", at: new Date().toISOString(), allowLimited: true };
      });
      await t.turn(AGENT);
      expect(t.rows().at(-1)).toMatchObject({ reason: "exhausted", outcome: "stayed" });
      expect(t.rows().at(-1)).not.toHaveProperty("continuesLater");
      expect(await t.waits()).toEqual({});
    });

    it("isn't added while it's pinned to its account past the limit", async () => {
      const t = await setUp();
      await t.store.update((draft) => {
        draft.bindings[AGENT] = { accountId: WORK, source: "user", at: new Date().toISOString(), allowLimited: true };
      });
      await t.turn(AGENT);
      expect(t.rows().at(-1)).toMatchObject({ reason: "limit", outcome: "stayed", allowLimited: true });
      expect(await t.waits()).toEqual({});
    });
  });

  describe("forgets a waiting agent, and sends nothing,", () => {
    it("once someone writes to it", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.service.onTurnStarted({ id: AGENT, provider: "claude" }, t.context);
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("once Paseo has a newer message for it, even one ZeroSub didn't see start a turn", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await new Promise((resolve) => setTimeout(resolve, 5));
      t.agents.get(AGENT)!.lastUserMessageAt = new Date().toISOString();
      // zerosub.state says so before an upkeep finds it out, while every account is still out, once
      // the list of agents it reads (kept 3 seconds) has the message.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
      expect((await t.service.view(t.paseo as never)).agents.find((route) => route.agentId === AGENT)).not.toHaveProperty("continuesLater");
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("once it's archived", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.service.onAgentArchived(AGENT);
      expect(await t.waits()).toEqual({});

      // One archived without the hook reaching ZeroSub is found archived on the pass.
      await t.turn("agent-2");
      t.agents.get("agent-2")!.archivedAt = new Date().toISOString();
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("once Paseo no longer has it", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      t.agents.delete(AGENT);
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("once someone picks an account for it", async () => {
      const t = await setUp({ accounts: [account(WORK, "work", "main"), account(HOME, "home", "managed", limited)] });
      await t.turn(AGENT);
      expect((await t.waits())[AGENT]).toBeDefined();
      await t.reset(HOME);
      await t.service.setAgentAccount(t.paseo as never, AGENT, HOME);
      expect(await t.waits()).toEqual({});
      await t.resume();
      expect(t.sent).toEqual([]);
    });

    it("once it's pinned past its account's limit", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.store.update((draft) => {
        draft.bindings[AGENT] = { accountId: WORK, source: "user", at: new Date().toISOString(), allowLimited: true };
      });
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("once the setting, or a switch it needs, is turned off", async () => {
      for (const off of [{ continueAfterReset: false }, { autoSwitch: false }, { autoContinue: false }]) {
        const t = await setUp();
        await t.turn(AGENT);
        t.service.setPreferences(preferences.schema.parse({ continueAfterReset: true, ...off }));
        await vi.waitFor(async () => expect(await t.waits()).toEqual({}));
        // Turned on again, the agents that waited before aren't picked up.
        t.service.setPreferences(preferences.schema.parse({ continueAfterReset: true }));
        await t.reset(WORK);
        await t.resume();
        expect(t.sent).toEqual([]);
        await t.service.stop();
      }
    });

    it("once the setting is turned off just as its wait is being saved", async () => {
      const t = await setUp();
      // Turned off while the registry write that saves the wait is still under way.
      const service = t.service as unknown as { noteWait(...args: unknown[]): Promise<boolean> };
      const noteWait = service.noteWait.bind(t.service);
      service.noteWait = (...args: unknown[]) => {
        const saving = noteWait(...args);
        t.service.setPreferences(preferences.schema.parse({}));
        return saving;
      };
      await t.turn(AGENT);
      await vi.waitFor(async () => expect(await t.waits()).toEqual({}));
      // Turned on again, the agent that waited before isn't picked up.
      t.service.setPreferences(preferences.schema.parse({ continueAfterReset: true }));
      await t.reset(WORK);
      await t.resume();
      expect(t.sent).toEqual([]);
    });

    it("once its ChatGPT task continues in another of its tabs", async () => {
      const chatgpt = { ...account(MAIN_ACCOUNT_ID.codex, "chatgpt", "main"), family: "codex" as const };
      const t = await setUp({ accounts: [account(WORK, "work", "main"), chatgpt] });
      t.agent(AGENT, { provider: "codex" });
      await t.turn(AGENT);
      expect((await t.waits())[AGENT]).toMatchObject({ family: "codex", accountId: chatgpt.id });
      // Someone carried the task on in another tab meanwhile, which makes this one a parked tab.
      const continuations = (t.service as unknown as { continuations: { continuesElsewhere(): Promise<unknown> } }).continuations;
      continuations.continuesElsewhere = async () => ({ agentId: "tab-2", title: "Fix the build" });
      await t.reset(chatgpt.id);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("as soon as a turn starts, while every account is still out, and zerosub.state says so at once", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.service.onTurnStarted({ id: AGENT, provider: "claude" }, t.context);
      expect(await t.waits()).toEqual({});
      expect((await t.service.view(t.paseo as never)).agents.find((route) => route.agentId === AGENT)).not.toHaveProperty("continuesLater");
    });

    it.each([
      ["lands", () => ({ ok: true as const })],
      ["outlasts the answer", () => ({ ok: false as const, error: "Command failed: paseo agent reload", timedOut: true })],
    ])("once another plugin moves it before a limit, and the reload %s", async (_how, reload) => {
      const t = await setUp({ accounts: [account(WORK, "work", "main"), account(HOME, "home", "managed", limited)], reload });
      await t.turn(AGENT);
      expect((await t.waits())[AGENT]).toBeDefined();
      await t.reset(HOME);
      expect(["moved", "pending"]).toContain((await t.service.moveBeforeLimit(t.paseo as never, AGENT, HOME)).outcome);
      expect(await t.waits()).toEqual({});
      await t.resume();
      expect(t.sent).toEqual([]);
    });

    it("after waiting 8 days", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.store.update((draft) => {
        draft.waits[AGENT]!.stoppedAt = new Date(Date.now() - 8 * 24 * 60 * 60_000 - 60_000).toISOString();
      });
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });
  });

  describe("keeps a waiting agent for a later pass", () => {
    it("while it's in a turn, or asking for permission", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.reset(WORK);
      t.agents.get(AGENT)!.status = "running";
      await t.resume();
      t.agents.get(AGENT)!.status = "idle";
      t.agents.get(AGENT)!.pendingPermissions = [{ id: "permission-1" }];
      await t.resume();
      expect(t.sent).toEqual([]);
      expect((await t.waits())[AGENT]).toBeDefined();

      t.agents.get(AGENT)!.pendingPermissions = [];
      await t.resume();
      expect(t.sent).toHaveLength(1);
    });

    it("while another move has it", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.reset(WORK);
      const release = (t.service as unknown as { tryClaim(id: string): (() => void) | null }).tryClaim(AGENT)!;
      await t.resume();
      expect(t.sent).toEqual([]);
      release();
      await t.resume();
      expect(t.sent).toHaveLength(1);
    });
  });

  describe("sends the follow-up only when it can", () => {
    it("not when a turn starts while ZeroSub saves that the agent no longer waits", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.reset(WORK);
      // Someone writes to the agent just as the wait comes off the record.
      const update = t.store.update.bind(t.store);
      let written = false;
      t.store.update = async (change) => {
        const next = await update(change);
        if (!written && !next.waits[AGENT]) {
          written = true;
          await t.service.onTurnStarted({ id: AGENT, provider: "claude" }, t.context);
        }
        return next;
      };
      await t.resume();
      expect(written).toBe(true);
      expect(t.sent).toEqual([]);
      expect(t.rows().some((row) => row.resumed)).toBe(false);
      expect(await t.waits()).toEqual({});
    });

    it("tries again at the next upkeeps when the follow-up can't be sent, and says so after the third", async () => {
      const t = await setUp();
      await t.turn(AGENT);
      await t.reset(WORK);
      const ref = t.paseo.agents.ref;
      t.paseo.agents.ref = (agentId: string) => ({
        ...ref(agentId),
        send: async () => {
          throw new Error("Daemon client closed.");
        },
      });
      for (let pass = 1; pass <= 2; pass += 1) {
        await t.resume();
        expect((await t.waits())[AGENT]).toBeDefined();
      }
      expect(t.rows().some((row) => row.continued)).toBe(false);
      await t.resume();
      expect(await t.waits()).toEqual({});
      expect(t.rows().at(-1)).toMatchObject({
        reason: "limit",
        outcome: "stayed",
        continued: false,
        detail: "ZeroSub couldn't send it the follow-up: Daemon client closed. Write to it to carry on.",
      });
      expect(t.rows().at(-1)).not.toHaveProperty("resumed");
    });

    it("once, when a banked reset spent for the agent carries it on while a pass has it", async () => {
      const reset = () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 });
      const redeem = async (t: Awaited<ReturnType<typeof setUp>>) => {
        // Held: the read a reset schedules for a few seconds later would land in another test.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          return await t.service.redeem(t.paseo as never, WORK, AGENT);
        } finally {
          vi.useRealTimers();
        }
      };
      const claim = (t: Awaited<ReturnType<typeof setUp>>) => (t.service as unknown as { tryClaim(id: string): (() => void) | null }).tryClaim(AGENT)!;

      const t = await setUp({ redeemReset: reset });
      await t.turn(AGENT);
      const release = claim(t);
      expect(await redeem(t)).toMatchObject({ outcome: "reset", continued: false });
      release();
      expect(t.sent).toEqual([]);
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);

      // With the setting off nothing waits, and the reset carries the agent on as before, claimed or not.
      const off = await setUp({ prefs: {}, redeemReset: reset });
      await off.turn(AGENT);
      const held = claim(off);
      expect(await redeem(off)).toMatchObject({ outcome: "reset", continued: true });
      held();
      expect(off.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });

    it("once, when a banked reset spent for the agent lands after a pass took its wait", async () => {
      const t = await setUp({ redeemReset: () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) });
      await t.turn(AGENT);
      await t.reset(WORK);
      // The pass has taken the wait and looks at the agent once more. Paseo answers with the agent as
      // it was, and before that answer arrives, a reset spent for the agent from its account button lands.
      const ref = t.paseo.agents.ref;
      let spent = false;
      let redeemed: Awaited<ReturnType<Service["redeem"]>> | undefined;
      t.paseo.agents.ref = (agentId: string) => {
        const handle = ref(agentId);
        return {
          ...handle,
          refresh: async () => {
            const answer = await handle.refresh();
            if (!spent && (await t.waits())[AGENT] === undefined) {
              spent = true;
              // Held: the read a reset schedules for a few seconds later would land in another test.
              vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
              try {
                redeemed = await t.service.redeem(t.paseo as never, WORK, AGENT);
              } finally {
                vi.useRealTimers();
              }
            }
            return answer;
          },
        };
      };
      await t.resume();
      expect(redeemed).toMatchObject({ outcome: "reset" });
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });
  });

  it("carries on at most three agents a pass, the longest waiting first", async () => {
    const t = await setUp();
    const ids = ["a-1", "a-2", "a-3", "a-4", "a-5"];
    for (const id of ids) await t.turn(id);
    expect(Object.keys(await t.waits()).sort()).toEqual(ids);
    await t.reset(WORK);
    await t.resume();
    expect(t.sent.map((entry) => entry.agentId)).toEqual(["a-1", "a-2", "a-3"]);
    await t.resume();
    expect(t.sent.map((entry) => entry.agentId)).toEqual(ids);
  });

  describe("a sub-agent and the parent waiting on it", () => {
    it.each([
      ["the parent", ["parent", "child"]],
      ["the sub-agent", ["child", "parent"]],
    ])("carries only the sub-agent on when %s stopped first: its result wakes the parent", async (_first, order) => {
      const t = await setUp();
      t.agent("parent", { waitingOn: 1 });
      t.agent("child", { labels: { [PARENT_LABEL]: "parent" } });
      for (const id of order) await t.turn(id);
      await t.reset(WORK);
      await t.resume();
      expect(t.sent.map((entry) => entry.agentId)).toEqual(["child"]);
      // The parent waits for the sub-agent's result now, not for ZeroSub's follow-up.
      expect(await t.waits()).toEqual({});
      await t.resume();
      expect(t.sent.map((entry) => entry.agentId)).toEqual(["child"]);
    });

    it("carries both on when the parent isn't waiting on the sub-agent", async () => {
      const t = await setUp();
      t.agent("parent", { waitingOn: 0 });
      t.agent("child", { labels: { [PARENT_LABEL]: "parent" } });
      await t.turn("parent");
      await t.turn("child");
      await t.reset(WORK);
      await t.resume();
      expect(t.sent.map((entry) => entry.agentId)).toEqual(["parent", "child"]);
    });
  });

  it("finds a background agent, which Paseo's list leaves out, by its ID", async () => {
    const t = await setUp({ listed: (agentId) => agentId !== AGENT });
    await t.turn(AGENT);
    expect((await t.waits())[AGENT]).toBeDefined();
    await t.reset(WORK);
    await t.resume();
    expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
  });

  it("leaves the move to another account to alignment, and carries the agent on where that put it", async () => {
    const t = await setUp({ accounts: [account(WORK, "work", "main"), account(HOME, "home", "managed", limited)] });
    await t.turn(AGENT);
    expect((await t.waits())[AGENT]).toMatchObject({ accountId: WORK });
    // Home has room first, while work is still at its limit.
    await t.reset(HOME);
    await t.resume();
    expect(t.sent).toEqual([]);
    expect(t.reopened).toEqual([]);

    // A minute on, alignment moves the quiet agent off the account it can't work on.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    expect((await t.service.alignSessions(t.paseo as never)).reopened).toEqual([AGENT]);
    expect((await t.store.read()).sessions[AGENT]?.accountId).toBe(HOME);
    expect(t.rows().at(-1)).toMatchObject({ reason: "limit", outcome: "switched", to: "home", continued: false });
    await t.resume();
    expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    expect(t.rows().at(-1)).toMatchObject({ reason: "limit", outcome: "stayed", from: "home", to: "home", continued: true, resumed: true });
  });

  describe("after a restart", () => {
    /** A first run in which the agent stopped and waits, and a second one on the same registry, with Paseo's agent closed. */
    async function restart(change: (agent: FakeAgent, timeline: Row[]) => void = () => undefined) {
      const first = await setUp();
      await first.turn(AGENT);
      await first.service.stop();
      const second = await setUp({ store: first.store });
      const timeline = [...first.timelines.get(AGENT)!];
      const agent = second.agent(AGENT, { ...first.agents.get(AGENT)!, status: "closed" });
      second.timelines.set(AGENT, timeline);
      change(agent, timeline);
      await second.reset(WORK);
      return second;
    }

    it("carries on an agent that waited across it, which reopens on the send", async () => {
      const t = await restart();
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
      expect(t.rows().at(-1)).toMatchObject({ outcome: "stayed", to: "work", continued: true, resumed: true });
      expect(await t.waits()).toEqual({});
    });

    it("forgets one written to while ZeroSub was off", async () => {
      const t = await restart((agent) => {
        agent.lastUserMessageAt = new Date(Date.now() + 1_000).toISOString();
      });
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("forgets one whose later turn, started without a message, ended otherwise", async () => {
      const t = await restart((_agent, timeline) => {
        // A scheduled prompt Paseo fired while ZeroSub was off, and the reply that finished the work.
        timeline.push(
          { item: { type: "tool_call", name: "heartbeat", callId: "paseo-system:1", status: "completed", detail: { type: "plain_text", text: "Check on the build." } } as unknown as AgentTimelineItem },
          { item: { type: "assistant_message", text: "The build is green." } as AgentTimelineItem },
        );
      });
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });
  });

  describe("on a Paseo that asks ZeroSub before each prompt goes out (getpaseo/paseo#10747)", () => {
    /** Held: the read a reset schedules for a few seconds later would land in another test. */
    const redeem = async (t: Awaited<ReturnType<typeof setUp>>) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        return await t.service.redeem(t.paseo as never, WORK, AGENT);
      } finally {
        vi.useRealTimers();
      }
    };
    /** The agent's turn ran into work's limit, and `window` is full, past the maximum set for it too. */
    const stopped = async (options: SetUpOptions = {}, window: UsageWindow = { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inHours(2) }, notice = NOTICE) => {
      const t = await setUp({ accounts: [account(WORK, "work", "main", { quotaCeilings: { [window.id]: 80, seven_day: 90 } })], checksPrompts: true, ...options });
      t.readings.set(null, [window]);
      await t.turn(AGENT, notice);
      // Paseo's times are in milliseconds: a message in the same one as the stop wouldn't be newer than it.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return t;
    };
    /** Someone writes to the agent: "sent", or the error Paseo answered with. */
    const written = (t: Awaited<ReturnType<typeof setUp>>) =>
      t.write(AGENT, "Are you still there?").then(() => "sent", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    /** ZeroSub's refusal, as Paseo answers the sender with it. */
    const refusal = (window: string, percent: number) =>
      `Plugin zerosub agent.prompt.before failed: work is at its ZeroSub maximum for ${window} (${percent}%). Wait for the window to reset, choose another account, or raise the maximum in Accounts.`;
    /** A second run on `first`'s registry, Paseo's agent closed meanwhile, with `window` read once the account has reset. */
    const restarted = async (first: Awaited<ReturnType<typeof setUp>>, window: UsageWindow) => {
      await first.service.stop();
      const t = await setUp({ store: first.store, checksPrompts: true });
      t.agent(AGENT, { ...first.agents.get(AGENT)!, status: "closed" });
      t.timelines.set(AGENT, [...first.timelines.get(AGENT)!]);
      t.readings.set(null, [window]);
      await t.reset(WORK);
      return t;
    };

    /** Another agent's turn reads work at `usedPercent` right before ZeroSub's follow-up to the agent goes out. */
    const readBeforeFollowUp = (t: Awaited<ReturnType<typeof setUp>>, usedPercent: number) => {
      const ref = t.paseo.agents.ref;
      t.paseo.agents.ref = (agentId: string) => {
        const handle = ref(agentId);
        const send = handle.send;
        handle.send = async (text: string) => {
          t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt: inHours(5) }]);
          await t.service.refreshUsage(WORK, true);
          return send(text);
        };
        return handle;
      };
      return () => {
        t.paseo.agents.ref = ref;
      };
    };
    /** The account has room again: its 5-hour window reset. */
    const roomAgain = async (t: Awaited<ReturnType<typeof setUp>>) => {
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: inHours(5) }]);
      await t.reset(WORK);
      await t.service.refreshUsage(WORK, true);
    };
    const route = async (t: Awaited<ReturnType<typeof setUp>>) => (await t.service.view(t.paseo as never)).agents.find((entry) => entry.agentId === AGENT);

    it("refuses a prompt to a waiting agent at the maximum, which then waits no more: someone wrote to it", async () => {
      const t = await stopped();
      expect(await route(t)).toMatchObject({ continuesLater: true });
      expect(await written(t)).toBe(refusal("5-hour", 80));
      // Paseo keeps it as the user's message, though no turn ran.
      expect(t.timelines.get(AGENT)!.slice(-2)).toEqual([
        { item: { type: "user_message", text: "Are you still there?" } },
        { item: { type: "assistant_message", text: `[System Error] ${refusal("5-hour", 80)}` } },
      ]);
      // As zerosub.state says once the list of agents it reads (kept 3 seconds) has the message.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
      expect((await route(t))?.continuesLater).toBeUndefined();

      await roomAgain(t);
      await t.resume();
      // What they wrote never reached the agent: carrying its old task on would go past it.
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("takes a queued message refused as the limit's turn ended for someone writing to the agent too", async () => {
      const t = await setUp({ accounts: [account(WORK, "work", "main", { quotaCeilings: { five_hour: 80 } })], checksPrompts: true });
      // Read during the turn, which used the account up.
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inHours(2) }]);
      await t.service.refreshUsage(WORK, true);
      // Paseo sends the message queued behind the turn as it ends, while ZeroSub reads that turn.
      const ref = t.paseo.agents.ref;
      let queued: Promise<string> | undefined;
      t.paseo.agents.ref = (agentId: string) => {
        const handle = ref(agentId);
        const refetch = handle.timeline.refetch;
        handle.timeline.refetch = async (request) => {
          queued ??= new Promise((resolve) => setTimeout(resolve, 5)).then(() => t.deliver(AGENT, "Then run the tests.")).then(
            () => "sent",
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          );
          await queued;
          return refetch(request);
        };
        return handle;
      };
      await t.turn(AGENT);
      expect(await queued).toBe(refusal("5-hour", 80));
      t.paseo.agents.ref = ref;

      await roomAgain(t);
      await t.resume();
      // Paseo holds the refused message for the agent's next prompt, after a follow-up's turn.
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("still waits after refusing its own follow-up over the maximum, and carries the agent on once there's room", async () => {
      const t = await stopped();
      await roomAgain(t);
      const restore = readBeforeFollowUp(t, 85);
      await t.resume();
      restore();
      expect(t.sent).toEqual([]);
      // Paseo keeps it as the user's message, though it never reached the agent.
      expect(t.timelines.get(AGENT)!.slice(-2)).toEqual([
        { item: { type: "user_message", text: DEFAULT_CONTINUE_PROMPT } },
        { item: { type: "assistant_message", text: `[System Error] ${refusal("5-hour", 80)}` } },
      ]);
      expect(await t.waits()).toHaveProperty(AGENT);

      await roomAgain(t);
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
      expect(await t.waits()).toEqual({});
    });

    it("still carries the agent on after a restart, its wait keeping the follow-up of its own it refused", async () => {
      const first = await stopped();
      await roomAgain(first);
      const restore = readBeforeFollowUp(first, 85);
      await first.resume();
      restore();
      expect(first.sent).toEqual([]);
      expect((await first.waits())[AGENT]).toMatchObject({ refusedAt: expect.any(String) });

      const t = await restarted(first, { id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: inHours(5) });
      expect(await route(t)).toMatchObject({ continuesLater: true });
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
      expect(await t.waits()).toEqual({});
    });

    it("still forgets a waiting agent once Paseo has a message for it newer than its own follow-up ZeroSub refused", async () => {
      const t = await stopped();
      await roomAgain(t);
      const restore = readBeforeFollowUp(t, 85);
      await t.resume();
      restore();
      // Minutes on, a message ZeroSub wasn't asked about.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
      t.agents.get(AGENT)!.lastUserMessageAt = new Date().toISOString();
      await roomAgain(t);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("takes someone's message refused soon after ZeroSub's own follow-up for someone writing to the agent all the same", async () => {
      const t = await stopped();
      await roomAgain(t);
      const restore = readBeforeFollowUp(t, 85);
      await t.resume();
      restore();
      // Seconds on, someone writes to it, and that's refused too.
      expect(await written(t)).toBe(refusal("5-hour", 80));
      await roomAgain(t);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("still carries the agent on past a heartbeat refused after ZeroSub's own follow-up, which leaves no message", async () => {
      const t = await stopped();
      await roomAgain(t);
      const restore = readBeforeFollowUp(t, 85);
      await t.resume();
      restore();
      // A millisecond on at least (Paseo's times are in milliseconds), a heartbeat (or another agent's
      // message) is refused: Paseo keeps only its error, the same as the last one.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const heartbeat = await t.service.checkPromptQuota({ agentId: AGENT, provider: "claude", model: null }, t.context).then(
        () => "sent",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      expect(heartbeat).toContain("is at its ZeroSub maximum for 5-hour (80%)");
      await roomAgain(t);
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });

    it("takes a prompt checked as ZeroSub's own follow-up is refused for someone else's", async () => {
      const t = await stopped();
      await roomAgain(t);
      // The follow-up meets a reading past the maximum, and the message queued behind it comes up, and
      // is checked, before the follow-up's refusal reaches ZeroSub.
      const ref = t.paseo.agents.ref;
      let queued: Promise<string> | undefined;
      t.paseo.agents.ref = (agentId: string) => {
        const handle = ref(agentId);
        const send = handle.send;
        handle.send = async (text: string) => {
          t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 85, resetsAt: inHours(5) }]);
          await t.service.refreshUsage(WORK, true);
          await send(text).finally(() => {
            queued = t.deliver(AGENT, "Stop, don't touch the build.").then(
              () => "sent",
              (error: unknown) => (error instanceof Error ? error.message : String(error)),
            );
            return queued;
          });
        };
        return handle;
      };
      await t.resume();
      t.paseo.agents.ref = ref;
      expect(await queued).toBe(refusal("5-hour", 80));
      await roomAgain(t);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("doesn't take a later prompt for ZeroSub's own follow-up when that one failed before Paseo checked it", async () => {
      const t = await stopped();
      await roomAgain(t);
      const ref = t.paseo.agents.ref;
      t.paseo.agents.ref = (agentId: string) => ({
        ...ref(agentId),
        send: async () => {
          throw new Error("Paseo didn't answer");
        },
      });
      await t.resume();
      t.paseo.agents.ref = ref;
      // The account is past its maximum again, and someone writes to the agent.
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 85, resetsAt: inHours(5) }]);
      await t.service.refreshUsage(WORK, true);
      expect(await written(t)).toBe(refusal("5-hour", 80));
      await roomAgain(t);
      await t.resume();
      expect(t.sent).toEqual([]);
      expect(await t.waits()).toEqual({});
    });

    it("waits on without sending while Paseo would refuse the follow-up over a maximum of the model it names", async () => {
      // The agent's model is the default, on which Claude runs Fable, whose own weekly window has an 80% maximum.
      const t = await setUp({ accounts: [account(WORK, "work", "main", { quotaCeilings: { weekly_fable: 80 } })], checksPrompts: true });
      t.agent(AGENT, { model: "default", runtimeInfo: { model: "claude-fable-5-2" } });
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inHours(2) }]);
      await t.turn(AGENT);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const fable = (usedPercent: number) => ({ id: "weekly_fable", label: "Weekly · Fable", usedPercent, resetsAt: inHours(30) });
      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: inHours(5) }, fable(85)]);
      await t.reset(WORK);
      await t.service.refreshUsage(WORK, true);
      for (let pass = 0; pass < 4; pass += 1) await t.resume();
      expect(t.sent).toEqual([]);
      // Nothing went out to be refused, so no refusals pile up in its timeline either.
      expect(t.timelines.get(AGENT)!.some((row) => row.item.type === "assistant_message" && row.item.text.startsWith("[System Error]"))).toBe(false);
      expect(await t.waits()).toHaveProperty(AGENT);

      t.readings.set(null, [{ id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: inHours(5) }, fable(10)]);
      await t.service.refreshUsage(WORK, true);
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });

    it("carries on an agent its limit stopped once a reset is spent from its account button, letting its follow-up through", async () => {
      const t = await stopped({ prefs: {}, redeemReset: () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) });
      expect(await redeem(t)).toMatchObject({ outcome: "reset", continued: true });
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });

    it("doesn't carry on, for a reset spent from its account button, an agent someone wrote to since its limit", async () => {
      const t = await stopped({ prefs: {}, redeemReset: () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) });
      expect(await written(t)).toBe(refusal("5-hour", 80));
      expect(await redeem(t)).toMatchObject({ outcome: "reset", continued: false });
      expect(t.sent).toEqual([]);
    });

    it("still finds the limit in Paseo's error row that a refusal with no message of its own ran into", async () => {
      const t = await stopped({ prefs: {}, redeemReset: () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) });
      // A limit Paseo reports as an error (ChatGPT's, say), and the refusal of a heartbeat right
      // after it, which keeps no message: Paseo reads the two errors as one row.
      const rows = t.timelines.get(AGENT)!;
      const notice = rows.findIndex((row) => row.item.type === "assistant_message" && row.item.text === NOTICE);
      rows[notice] = { item: { type: "assistant_message", text: `[System Error] ${NOTICE}[System Error] ${refusal("5-hour", 80)}` } as AgentTimelineItem };
      expect(await redeem(t)).toMatchObject({ outcome: "reset", continued: true });
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });

    it("leaves the agent waiting when a reading since the reset shows a maximum it didn't lift, which would refuse the follow-up", async () => {
      const t = await stopped({ redeemReset: () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) });
      // Read since the reset as the follow-up was about to go (as another agent's turn on the account
      // ended, say): the 5-hour window refilled, the weekly one is past its 90% maximum. Right after a
      // reset, a reading from before it doesn't count, and the follow-up goes.
      const ref = t.paseo.agents.ref;
      t.paseo.agents.ref = (agentId: string) => {
        const handle = ref(agentId);
        const refetch = handle.timeline.refetch;
        handle.timeline.refetch = async (request) => {
          t.readings.set(null, [
            { id: "five_hour", label: "5-hour", usedPercent: 0, resetsAt: inHours(5) },
            { id: "seven_day", label: "Weekly", usedPercent: 95, resetsAt: inHours(30) },
          ]);
          await t.service.refreshUsage(WORK, true);
          return refetch(request);
        };
        return handle;
      };
      expect(await redeem(t)).toMatchObject({ outcome: "reset", continued: false });
      t.paseo.agents.ref = ref;
      expect(t.sent).toEqual([]);
      expect(t.rows()).not.toContainEqual(expect.objectContaining({ outcome: "reset" }));
      expect(await t.waits()).toHaveProperty(AGENT);

      // Once the weekly window resets too, its wait carries it on.
      t.readings.set(null, [
        { id: "five_hour", label: "5-hour", usedPercent: 0, resetsAt: inHours(5) },
        { id: "seven_day", label: "Weekly", usedPercent: 10, resetsAt: inHours(200) },
      ]);
      await t.reset(WORK);
      await t.service.refreshUsage(WORK, true);
      await t.resume();
      expect(t.sent).toEqual([{ agentId: AGENT, text: DEFAULT_CONTINUE_PROMPT }]);
    });

    it("still refuses a prompt past a maximum once the account has room for Claude to take it", async () => {
      const t = await stopped();
      // The 5-hour window reset; the weekly one is past its 90% maximum.
      t.readings.set(null, [
        { id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: inHours(5) },
        { id: "seven_day", label: "Weekly", usedPercent: 95, resetsAt: inHours(30) },
      ]);
      await t.reset(WORK);
      await t.service.refreshUsage(WORK, true);
      expect(await written(t)).toBe(refusal("Weekly", 90));
      await t.resume();
      expect(t.sent).toEqual([]);
    });
  });
});
