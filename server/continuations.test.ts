import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem, FamilyAdapter } from "./adapter";
import { CODEX_FAST_METADATA_KEY, HANDOFF_ACCOUNT_METADATA_KEY } from "./codex-fast";
import { CodexContinuations, fitInstructions, readUpdates } from "./continuations";
import { Service } from "./service";
import { StateStore, StoredAccountSchema, salvageState } from "./state";
import type { FamilyResolver } from "./families";
import { preferences } from "../shared/preferences";
import type { SwitchRow } from "../shared/timeline";
import { absentPi } from "./fakes.test-support";
import { AntigravityAdapter } from "./antigravity";
import * as antigravity from "./antigravity";

type PaseoApi = PluginHookContext["paseo"];
type Create = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type Snapshot = NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"];
type Entry = { item: AgentTimelineItem; timestamp: string; seqStart: number; seqEnd: number; turnId?: string };
let dir: string;
/** The services the current test made, stopped once it ends. */
const services: Service[] = [];
let previousLaunchers: string | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-continuations-"));
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(dir, "launchers");
  // Added Antigravity homes link main's ~/.gemini/config: the test's own, never the real one.
  vi.stubEnv("HOME", join(dir, "me"));
  vi.stubEnv("USERPROFILE", join(dir, "me"));
});
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  vi.unstubAllEnvs();
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retried: a write the test set off in the background can still be landing in it.
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function setup(family: "codex" | "antigravity" = "codex") {
  const path = join(dir, "state.json");
  let store = new StateStore(path);
  const accounts = ["a", "b", "c"].map((id) => StoredAccountSchema.parse({
    id, family, label: id.toUpperCase(), kind: "managed", home: join(dir, id),
    identity: `chatgpt|${id}`, email: `${id}@example.invalid`, createdAt: "2026-10-01T00:00:00Z",
  }));
  await store.update((draft) => {
    draft.accounts = accounts;
    draft.defaults[family] = "a";
    draft.bindings.root = { accountId: "a", source: "thread", at: "now" };
    draft.sessions.root = { accountId: "a", family, openedAt: "now" };
  });
  const agents = new Map<string, Snapshot>();
  const timelines = new Map<string, Entry[]>();
  const epochs = new Map<string, string>();
  let clock = 0;
  function addAgent(id: string, values: Partial<Snapshot> = {}) {
    const agent = {
      id, provider: family, model: "synthetic-model", title: "Fix the build", cwd: dir, workspaceId: "workspace-1",
      status: "idle", currentModeId: "full-access", thinkingOptionId: "high", labels: {},
      features: [{ type: "toggle", id: "fast_mode", value: true, label: "Fast" }],
      archivedAt: null, lastUserMessageAt: "2026-10-01T00:00:00Z", pendingPermissions: [], ...values,
    } as Snapshot;
    agents.set(id, agent);
    timelines.set(id, []);
    epochs.set(id, "epoch-1");
    return agent;
  }
  function add(id: string, item: AgentTimelineItem) {
    const entries = timelines.get(id)!;
    const seq = entries.length + 1;
    entries.push({ item, timestamp: new Date(1_700_000_000_000 + clock++ * 1000).toISOString(), seqStart: seq, seqEnd: seq, turnId: "accepted-turn" });
    if (item.type === "user_message") agents.get(id)!.lastUserMessageAt = entries.at(-1)!.timestamp;
  }
  addAgent("root");
  add("root", { type: "user_message", text: "Repair the build; preserve the public API." });
  add("root", { type: "assistant_message", text: "The parser has been repaired; tests still need work." });
  const created: Create[] = [];
  const sent: Array<{ id: string; text: string }> = [];
  const notes: Array<{ agentId: string; row: SwitchRow }> = [];
  const create = vi.fn(async (request: Create) => {
    created.push(request);
    const binding = (await store.read()).bindings[request.agentId!]!;
    // Assert the real routing prerequisite: pre-binding exists before create can open a session.
    expect(binding.accountId).toBeTruthy();
    addAgent(request.agentId!, { labels: request.labels, title: request.title, currentModeId: request.config.modeId ?? null, lastUserMessageAt: null });
    await store.update((draft) => { draft.sessions[request.agentId!] = { accountId: binding.accountId, family, openedAt: "now" }; });
    if (request.prompt) add(request.agentId!, { type: "user_message", text: request.prompt, clientMessageId: request.clientMessageId });
  });
  const send = vi.fn(async (id: string, text: string, options?: { messageId?: string }) => {
    sent.push({ id, text });
    add(id, { type: "user_message", text, clientMessageId: options?.messageId });
  });
  const refetch = vi.fn(async (id: string, options: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number }) => {
    const all = timelines.get(id);
    if (!all) throw new Error("missing timeline");
    const eligible = all.filter((entry) => options.direction !== "before" || entry.seqEnd < options.cursor!.seq);
    const entries = eligible.slice(-(options.limit ?? 500));
    const epoch = epochs.get(id)!;
    return {
      epoch, window: { minSeq: 1, maxSeq: all.length, nextSeq: all.length + 1 }, entries,
      startCursor: entries.length ? { epoch, seq: entries[0]!.seqStart } : null,
      endCursor: entries.length ? { epoch, seq: entries.at(-1)!.seqEnd } : null,
      hasOlder: eligible.length > entries.length, gap: false, staleCursor: false,
    };
  });
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "synthetic-model", isDefault: true }] }) },
    workspaces: { ref: () => ({ agents: { create } }) },
    agents: {
      create,
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => agents.has(id) ? { agent: structuredClone(agents.get(id)) } : null,
        send: (text: string, options?: { messageId?: string }) => send(id, text, options),
        timeline: { refetch: (options: Parameters<typeof refetch>[1]) => refetch(id, options), append: async (item: { data: SwitchRow }) => { notes.push({ agentId: id, row: item.data }); } },
      }),
    },
  } as unknown as PaseoApi;
  const manager = new CodexContinuations(store);
  const switchTo = (id: string, account: string, runner = manager) => runner.continue(paseo, id, accounts.find((a) => a.id === account)!, "you switched accounts", "user");
  const adapter = {
    family: "codex", portable: false, usageSpacingMs: 0, detectLimit: () => ({ kind: "budget", resetsAt: new Date(Date.now() + 60_000).toISOString(), message: "limit" }),
    detectSignOut: () => null, env: async (home: string) => ({ CODEX_HOME: home }), prepareHome: async () => {},
    redeemReset: async () => ({ outcome: "reset", message: "Synthetic reset", left: 0 }),
  } as unknown as FamilyAdapter;
  const service = (antigravity = new AntigravityAdapter()) => {
    const made = new Service({ codex: adapter, claude: adapter, pi: absentPi(), antigravity }, store, { resolve: async () => ({ [family]: family }) } as unknown as FamilyResolver);
    services.push(made);
    return made;
  };
  const restart = () => { store = new StateStore(path); return new CodexContinuations(store); };
  return { path, get store() { return store; }, accounts, agents, addAgent, timelines, epochs, add, created, sent, notes, create, send, refetch, paseo, switchTo, manager, service, restart };
}

it.each(["manual", "automatic", "rollback"] as const)("handles an Antigravity same-tab %s switch", async (mode) => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
  const service = t.service(adapter);
  const root = t.agents.get("root")!;
  const sessionId = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
  root.runtimeInfo = { provider: "antigravity", sessionId };
  const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockResolvedValue(true);
  const ref = t.paseo.agents.ref.bind(t.paseo.agents);
  const refs = vi.spyOn(t.paseo.agents, "ref").mockImplementation((id) => ({
    ...ref(id),
    async reload() {
      const agentId = typeof id === "string" ? id : id.id;
      await service.onSessionOpen({ agentId, workspaceId: root.workspaceId ?? null, provider: "antigravity", cwd: dir, reason: "refresh", purpose: "interactive", env: {} }, { paseo: t.paseo } as never);
      const account = (await t.store.read()).sessions[agentId]?.accountId;
      root.runtimeInfo = { provider: "antigravity", sessionId: mode === "rollback" && account === "b" ? "changed" : sessionId };
    },
  } as ReturnType<typeof ref>));
  try {
    if (mode === "automatic") {
      root.status = "running";
      setTimeout(() => { root.status = "idle"; }, 30);
      await service.onTurnEnded({
        agent: root, turnId: "quota-turn", timeline: [],
        outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
      } as never, { paseo: t.paseo } as never);
      expect(t.sent.at(-1)?.id).toBe("root");
    } else {
      const result = await service.setAgentAccount(t.paseo, "root", "b");
      expect(result.reopened).toEqual(mode === "rollback" ? [] : ["root"]);
    }
    expect(copy).toHaveBeenCalledWith(sessionId, join(dir, "a"), join(dir, "b"));
    expect((await t.store.read()).sessions.root?.accountId).toBe(mode === "rollback" ? "a" : "b");
    expect(t.created).toHaveLength(mode === "rollback" ? 1 : 0);
    expect(root.runtimeInfo.sessionId).toBe(sessionId);
  } finally {
    refs.mockRestore();
    copy.mockRestore();
  }
});

it("switches a closed Antigravity chat in place using persistence.sessionId, clears stale session, and handles A -> B -> A", async () => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
  const service = t.service(adapter);
  const root = t.agents.get("root")!;
  const sessionId = "5b243ec0-4580-4ba0-a155-a76508a2543a";
  root.status = "closed";
  root.runtimeInfo = undefined;
  (root as { persistence?: { provider: string; sessionId: string } }).persistence = {
    provider: "antigravity",
    sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`,
  };
  await t.store.update((draft) => {
    draft.bindings.root = { accountId: "b", source: "auto", at: "now" };
    // Stale session entry left behind before onAgentClosed arrived should be cleared on closed switch.
    draft.sessions.root = { accountId: "b", family: "antigravity", openedAt: "earlier" };
  });
  const convDir = join(dir, "b", ".gemini", "antigravity-cli", "conversations");
  await mkdir(convDir, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(convDir, `${sessionId}.db`));
  try {
    db.exec("CREATE TABLE history (msg); INSERT INTO history VALUES ('saved');");
  } finally {
    db.close();
  }
  const reload = vi.fn();
  const ref = t.paseo.agents.ref.bind(t.paseo.agents);
  const refs = vi.spyOn(t.paseo.agents, "ref").mockImplementation((id) => ({
    ...ref(id),
    reload,
  } as ReturnType<typeof ref>));
  try {
    // B -> A while closed (real copyAntigravityConversation + SQLite snapshot)
    const first = await service.setAgentAccount(t.paseo, "root", "a");
    expect(first.reopened).toEqual([]);
    expect(first.continuedIn).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    expect(t.created).toHaveLength(0);
    let state = await t.store.read();
    expect(state.bindings.root).toMatchObject({ accountId: "a", source: "user" });
    expect(state.sessions.root).toBeUndefined();
    expect(t.notes.at(-1)?.row).toMatchObject({ family: "antigravity", outcome: "switched", sameConversation: true });

    // Immediate reverse A -> B while still closed (guards against sub-ms mtime truncation)
    const back = await service.setAgentAccount(t.paseo, "root", "b");
    expect(back.reopened).toEqual([]);
    expect(back.continuedIn).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    expect(t.created).toHaveLength(0);
    state = await t.store.read();
    expect(state.bindings.root).toMatchObject({ accountId: "b", source: "user" });
    expect(state.sessions.root).toBeUndefined();
  } finally {
    refs.mockRestore();
  }
});

it("guards closed Antigravity switches against reopen races, provider mismatches, owner changes, and mid-copy transitions", async () => {
  const sessionId = "6c354fd1-5691-4cb1-b266-b87619b3654b";
  const wrapped = `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`;

  // 1. Closed agent on antigravity-main with no binding/session switches cleanly.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    await t.store.update((draft) => {
      draft.accounts[0]!.id = "antigravity-main";
      draft.accounts[0]!.kind = "main";
      draft.accounts[0]!.home = null;
      draft.defaults.antigravity = "antigravity-main";
      delete draft.bindings.root;
      delete draft.sessions.root;
    });
    const root = t.agents.get("root")!;
    root.status = "closed";
    root.runtimeInfo = undefined;
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockResolvedValue(true);
    try {
      const res = await service.setAgentAccount(t.paseo, "root", "b");
      expect(res.continuedIn).toBeNull();
      expect(copy).toHaveBeenCalledWith(sessionId, null, join(dir, "b"));
      expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "b", source: "user" });
    } finally {
      copy.mockRestore();
    }
  }

  // 2. Idle -> closed mid-copy (raw UUID in runtimeInfo -> wrapped in persistence) succeeds without reload.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.runtimeInfo = { provider: "antigravity", sessionId };
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockImplementation(async () => {
      root.status = "closed";
      root.runtimeInfo = undefined;
      return true;
    });
    try {
      const res = await service.setAgentAccount(t.paseo, "root", "b");
      expect(res.reopened).toEqual([]);
      expect(res.continuedIn).toBeNull();
      expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "b", source: "user" });
      expect((await t.store.read()).sessions.root).toBeUndefined();
    } finally {
      copy.mockRestore();
    }
  }

  // 3. Newly opened live session between snapshot() and store.update() is rejected without deleting it.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.status = "closed";
    root.runtimeInfo = undefined;
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    await t.store.update((draft) => {
      delete draft.sessions.root;
    });
    const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockImplementation(async () => {
      await t.store.update((draft) => {
        draft.sessions.root = { accountId: "a", family: "antigravity", openedAt: "fresh-live-open" };
      });
      return true;
    });
    try {
      await expect(service.setAgentAccount(t.paseo, "root", "b")).rejects.toThrow(/original chat changed/i);
      const state = await t.store.read();
      expect(state.sessions.root?.openedAt).toBe("fresh-live-open");
      expect(state.bindings.root?.accountId).toBe("a");
    } finally {
      copy.mockRestore();
    }
  }

  // 4. persistence.provider mismatch (e.g. Claude UUID) refuses in-place copy and falls back safely.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.status = "closed";
    root.runtimeInfo = undefined;
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "claude", sessionId };
    const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockResolvedValue(true);
    try {
      const res = await service.setAgentAccount(t.paseo, "root", "b");
      expect(copy).not.toHaveBeenCalled();
      expect(res.continuedIn).not.toBeNull();
    } finally {
      copy.mockRestore();
    }
  }

  // 5. source === "auto" closing mid-copy does not switch the closed tab in place or wake it via carryOn.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.runtimeInfo = { provider: "antigravity", sessionId };
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockImplementation(async () => {
      root.status = "closed";
      root.runtimeInfo = undefined;
      return true;
    });
    try {
      await service.onTurnEnded({
        agent: root, turnId: "quota-turn", timeline: [],
        outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
      } as never, { paseo: t.paseo } as never);
      expect(t.sent.some((m) => m.id === "root")).toBe(false);
      expect((await t.store.read()).bindings.root?.accountId).toBe("a");
    } finally {
      copy.mockRestore();
    }
  }

  // 6. Error-status agent without runtimeInfo (e.g. after a failed Windows taskkill reload) recovers via persistence.sessionId + reload retry.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.status = "error";
    root.runtimeInfo = undefined;
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    let reloadCalls = 0;
    const ref = t.paseo.agents.ref.bind(t.paseo.agents);
    const refs = vi.spyOn(t.paseo.agents, "ref").mockImplementation((id) => ({
      ...ref(id),
      reload: async () => {
        reloadCalls += 1;
        if (reloadCalls === 1) {
          throw new Error("Command failed: taskkill.exe /PID 71264 /T /F\nERROR: The process with PID 57592 (child process of PID 71264) could not be terminated.\r\nReason: There is no running instance of the task.");
        }
        root.status = "idle";
        root.runtimeInfo = { provider: "antigravity", sessionId };
        await service.onSessionOpen({ provider: "antigravity", agentId: root.id, workspaceId: "workspace-1", cwd: root.cwd, reason: "refresh", purpose: "interactive", env: {} }, { paseo: t.paseo } as never);
      },
    } as ReturnType<typeof ref>));
    const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockResolvedValue(true);
    try {
      const res = await service.setAgentAccount(t.paseo, "root", "b");
      expect(reloadCalls).toBe(2);
      expect(res.reopened).toEqual(["root"]);
      expect(res.continuedIn).toBeNull();
      expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "b", source: "user" });
      expect((await t.store.read()).sessions.root?.accountId).toBe("b");
    } finally {
      refs.mockRestore();
      copy.mockRestore();
    }
  }
});

it("continues an Antigravity chat on the selected account without changing its original binding", async () => {
  const t = await setup("antigravity");
  const result = await t.service().setAgentAccount(t.paseo, "root", "b");
  expect(t.created).toHaveLength(1);
  const request = t.created[0]!;
  expect(request.config.provider).toBe("antigravity/synthetic-model");
  expect(request.prompt).toBeUndefined();
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]?.id).toBe(request.agentId);
  expect(t.sent[0]?.text).toContain('your Antigravity account "B"');
  expect(t.sent[0]?.text).toContain("Repair the build; preserve the public API.");
  const state = await t.store.read();
  expect(state.bindings.root?.accountId).toBe("a");
  expect(state.bindings[result.continuedIn!.agentId]?.accountId).toBe("b");
  expect(t.notes.at(-1)?.row).toMatchObject({ family: "antigravity", outcome: "continued" });
});

it("does not send Antigravity history to a tab opened on the wrong account", async () => {
  const t = await setup("antigravity");
  t.create.mockImplementationOnce(async (request) => {
    await t.store.update((draft) => {
      draft.sessions[request.agentId!] = { accountId: "a", family: "antigravity", openedAt: "now" };
    });
  });
  await expect(t.service().setAgentAccount(t.paseo, "root", "b")).rejects.toThrow("not ready on B");
  expect(t.sent).toHaveLength(0);
});

it("automatically continues an Antigravity chat after its model hits a quota", async () => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
  const service = t.service(adapter);
  await service.onTurnEnded({
    agent: t.agents.get("root"), turnId: "quota-turn", timeline: [],
    outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
  } as never, { paseo: t.paseo } as never);
  expect(t.created).toHaveLength(1);
  expect(t.sent[0]?.text).toContain("its Antigravity account");
  const state = await t.store.read();
  expect(state.accounts[0]?.modelLimits).toHaveProperty("synthetic-model");
  expect(state.accounts[0]?.limitedUntil).toBeNull();
  expect(state.bindings[t.created[0]!.agentId!]?.accountId).toBe("b");
  expect(t.notes.at(-1)?.row).toMatchObject({ reason: "limit", outcome: "continued" });
});

it("scopes an Antigravity Gemini quota hit to the Gemini pool, reads its reset from usage, and keeps Claude/GPT models usable", async () => {
  const t = await setup("antigravity");
  const root = t.agents.get("root")!;
  root.model = "gemini-4-neon";
  const futureWeek = new Date(Date.now() + 5 * 86_400_000).toISOString();
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({
    fetchedAt: new Date().toISOString(),
    windows: [
      { id: "agy-gemini-models-weekly", label: "Weekly · Gemini Models", usedPercent: 100, resetsAt: futureWeek, minutes: 10_080 },
      { id: "agy-gemini-models-5-hour", label: "5-hour · Gemini Models", usedPercent: 10, resetsAt: null, minutes: 300 },
      { id: "agy-claude-and-gpt-models-weekly", label: "Weekly · Claude and GPT models", usedPercent: 0, resetsAt: null, minutes: 10_080 },
    ],
    cached: false, resets: null, error: null,
  });
  const service = t.service(adapter);
  await service.onTurnEnded({
    agent: root, turnId: "quota-turn", timeline: [],
    outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
  } as never, { paseo: t.paseo } as never);
  const state = await t.store.read();
  expect(state.accounts[0]?.modelLimits.gemini).toMatchObject({ until: futureWeek, source: "turn" });
  expect(state.accounts[0]?.modelLimits["gemini-4-neon"]).toBeUndefined();
  // Another Gemini model is refused on account A, while a Claude/GPT model can switch to A.
  const otherGemini = { ...root, id: "other-gemini", model: "gemini-helium", lastUserMessageAt: null };
  const claudeAgent = { ...root, id: "other-claude", model: "claude-opus-5-5-high", lastUserMessageAt: null };
  t.agents.set(otherGemini.id, otherGemini);
  t.agents.set(claudeAgent.id, claudeAgent);
  await expect(service.setAgentAccount(t.paseo, otherGemini.id, "a")).rejects.toThrow("reached its Gemini limit");
  await expect(service.setAgentAccount(t.paseo, claudeAgent.id, "a")).resolves.toBeDefined();
});

const hasNodeSqlite = await import("node:sqlite").then(() => true, () => false);

it.skipIf(!(process.platform === "linux" || process.platform === "win32") || !hasNodeSqlite)("transfers Antigravity conversations on closed resume, default change, disable, follow-default, and account removal", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const sessionId = "99999999-8888-7777-6666-555555555555";
  const wrapped = `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`;
  const seedConversation = async (home: string, id: string, note: string) => {
    const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
    const brainDir = join(home, ".gemini", "antigravity-cli", "brain", id);
    await mkdir(convDir, { recursive: true });
    await mkdir(brainDir, { recursive: true });
    const db = new DatabaseSync(join(convDir, `${id}.db`));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS history (msg); INSERT INTO history VALUES ('${note}');`);
    } finally {
      db.close();
    }
    await writeFile(join(brainDir, "artifact.md"), note);
  };

  // 1. Closed Antigravity agent waking up while its account is at its Gemini limit snapshots DB + brain onto B directly on open.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.status = "closed";
    root.model = "gemini-4-neon";
    root.runtimeInfo = undefined;
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    await seedConversation(join(dir, "a"), sessionId, "from-a");
    await t.store.update((draft) => {
      draft.accounts[0]!.modelLimits = { gemini: { until: new Date(Date.now() + 3_600_000).toISOString(), at: new Date().toISOString(), source: "turn" } };
      delete draft.sessions.root;
    });
    const opened = await service.onSessionOpen({
      agentId: "root", workspaceId: "workspace-1", provider: "antigravity", cwd: dir, reason: "resume", purpose: "interactive", env: {},
    }, { paseo: t.paseo } as never);
    expect(opened?.env?.HOME).toBe(join(dir, "b"));
    expect((await t.store.read()).sessions.root?.accountId).toBe("b");
    expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "b", source: "auto" });
    expect(await readFile(join(dir, "b", ".gemini", "antigravity-cli", "brain", sessionId, "artifact.md"), "utf8")).toBe("from-a");
  }

  // 2. Closed default-following Antigravity agent (no binding/session) switches in place and can be manually pinned to its current account.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.status = "closed";
    root.runtimeInfo = undefined;
    (root as { persistence?: { provider: string; sessionId: string } }).persistence = { provider: "antigravity", sessionId: wrapped };
    await seedConversation(join(dir, "a"), sessionId, "default-following");
    await t.store.update((draft) => {
      delete draft.bindings.root;
      delete draft.sessions.root;
    });
    // Pinning an unbound closed agent to its current default account (A) writes a user pin without allowLimited.
    const pinnedSame = await service.setAgentAccount(t.paseo, "root", "a");
    expect(pinnedSame.continuedIn).toBeNull();
    expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "a", source: "user" });
    expect((await t.store.read()).bindings.root?.allowLimited).toBeUndefined();

    // Clearing the pin and switching while closed + unbound (even with antigravity-main present) copies DB + brain to B in place.
    await t.store.update((draft) => {
      delete draft.bindings.root;
      draft.accounts.unshift(StoredAccountSchema.parse({
        id: "antigravity-main", family: "antigravity", label: "CLI", kind: "main", home: null,
        identity: "antigravity|cli", email: "cli@example.invalid", createdAt: "2026-10-01T00:00:00Z",
      }));
    });
    const movedClosed = await service.setAgentAccount(t.paseo, "root", "b");
    expect(movedClosed.continuedIn).toBeNull();
    expect(t.created).toHaveLength(0);
    expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "b", source: "user" });
    expect(await readFile(join(dir, "b", ".gemini", "antigravity-cli", "brain", sessionId, "artifact.md"), "utf8")).toBe("default-following");

    // Switching that closed pinned agent (on B) onto antigravity-main copies DB + brain to CLI home (HOME=join(dir, "me")).
    const movedToMain = await service.setAgentAccount(t.paseo, "root", "antigravity-main");
    expect(movedToMain.continuedIn).toBeNull();
    expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "antigravity-main", source: "user" });
    expect(await readFile(join(dir, "me", ".gemini", "antigravity-cli", "brain", sessionId, "artifact.md"), "utf8")).toBe("default-following");
  }

  // 3. setDefault moves legacy thread-pinned Antigravity agents when moveAgentsOnDefaultChange is true, and respects user pins + disable/remove.
  {
    const t = await setup("antigravity");
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
    const service = t.service(adapter);
    const root = t.agents.get("root")!;
    root.status = "idle";
    root.runtimeInfo = { provider: "antigravity", sessionId };
    await seedConversation(join(dir, "a"), sessionId, "before-default");
    const ref = t.paseo.agents.ref.bind(t.paseo.agents);
    const refs = vi.spyOn(t.paseo.agents, "ref").mockImplementation((id) => ({
      ...ref(id),
      async reload() {
        const agentId = typeof id === "string" ? id : id.id;
        await service.onSessionOpen({ agentId, workspaceId: "workspace-1", provider: "antigravity", cwd: dir, reason: "refresh", purpose: "interactive", env: {} }, { paseo: t.paseo } as never);
      },
    } as ReturnType<typeof ref>));
    try {
      // root starts with legacy source: "thread" on A; making B default releases it and moves root in place to B.
      const moved = await service.setDefault(t.paseo, "b");
      expect(moved.reopened).toEqual(["root"]);
      expect((await t.store.read()).sessions.root?.accountId).toBe("b");
      expect((await t.store.read()).bindings.root).toBeUndefined();
      expect(await readFile(join(dir, "b", ".gemini", "antigravity-cli", "brain", sessionId, "artifact.md"), "utf8")).toBe("before-default");

      // Disabling B moves root back to A with stayed === 0.
      const disabled = await service.setAccountEnabled(t.paseo, "b", false);
      expect(disabled.stayed).toBe(0);
      expect(disabled.reopened).toEqual(["root"]);
      expect((await t.store.read()).sessions.root?.accountId).toBe("a");

      // Re-enable B, pin root with allowLimited on B, then clear pin ("Follow default" with A default).
      await service.setAccountEnabled(t.paseo, "b", true);
      await service.setAgentAccount(t.paseo, "root", "b", { allowLimited: true });
      expect((await t.store.read()).bindings.root).toMatchObject({ accountId: "b", source: "user", allowLimited: true });
      await service.setDefault(t.paseo, "a");
      expect((await t.store.read()).sessions.root?.accountId).toBe("b"); // user-pinned stays on B
      const followed = await service.setAgentAccount(t.paseo, "root", null);
      expect(followed.reopened).toEqual(["root"]);
      expect((await t.store.read()).bindings.root).toBeUndefined();
      expect((await t.store.read()).sessions.root?.accountId).toBe("a");

      // Removing managed account B losslessly migrates a closed conversation stored only in B into A.
      const closedId = "22222222-3333-4444-5555-666666666666";
      await seedConversation(join(dir, "b"), closedId, "saved-before-remove");
      await service.remove(t.paseo, "b");
      expect(await readFile(join(dir, "a", ".gemini", "antigravity-cli", "brain", closedId, "artifact.md"), "utf8")).toBe("saved-before-remove");

      // Removing the last signed-in Antigravity account (even with a signed-out sibling) refuses when an unbound closed agent has history.
      root.status = "closed";
      await t.store.update((draft) => {
        draft.accounts = draft.accounts.map((entry) => entry.id === "a" ? entry : { ...entry, signedIn: false });
        delete draft.bindings.root;
        delete draft.sessions.root;
      });
      expect(await service.heldConversations(t.paseo, "a")).toEqual([{ agentId: "root", title: root.title }]);
      await expect(service.remove(t.paseo, "a")).rejects.toThrow(/conversation/i);
    } finally {
      refs.mockRestore();
    }
  }
});

it("keeps Antigravity chats pinned to a gateway on it when the default changes", async () => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
  const service = t.service(adapter);
  t.agents.get("root")!.status = "closed";
  t.addAgent("gateway-chat", { status: "closed" });
  await t.store.update((draft) => {
    draft.accounts.find((account) => account.id === "c")!.auth = "api";
    draft.bindings["gateway-chat"] = { accountId: "c", source: "thread", at: "now" };
  });
  await service.setDefault(t.paseo, "b");
  const { bindings } = await t.store.read();
  // A sign-in's old pin is let go of, so its chat follows the new default; a gateway's chat stays there.
  expect(bindings.root).toBeUndefined();
  expect(bindings["gateway-chat"]).toMatchObject({ accountId: "c", source: "thread" });
});

it("waits to move an Antigravity agent whose turn started while its conversation was being copied", async () => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: null });
  const service = t.service(adapter);
  const root = t.agents.get("root")!;
  root.runtimeInfo = { provider: "antigravity", sessionId: "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b" };
  // A message is sent while the conversation is copied to the new default, before the reload.
  const copy = vi.spyOn(antigravity, "ensureAntigravityConversation").mockImplementation(async () => {
    root.status = "running";
    return { ok: true, copied: true };
  });
  const reloadedWhile: string[] = [];
  const ref = t.paseo.agents.ref.bind(t.paseo.agents);
  const refs = vi.spyOn(t.paseo.agents, "ref").mockImplementation((id) => ({
    ...ref(id),
    async reload() {
      reloadedWhile.push(root.status);
    },
  } as ReturnType<typeof ref>));
  try {
    const moved = await service.setDefault(t.paseo, "b");
    expect(copy).toHaveBeenCalled();
    // Reloading now would cancel the turn that just started: the move waits for it instead.
    expect(reloadedWhile).toEqual([]);
    expect(moved.reopened).toEqual([]);
    expect((await t.store.read()).sessions.root?.accountId).toBe("a");
  } finally {
    refs.mockRestore();
    copy.mockRestore();
  }
});

describe("Codex account continuations", () => {
  it("starts a hand-off from ZeroSub's Fast at Standard and names its account for the create hook", async () => {
    const t = await setup();
    const root = t.agents.get("root")!;
    Object.assign(root, {
      features: [{ type: "select", id: "service_tier", value: "priority", label: "Speed" }],
      metadata: { [CODEX_FAST_METADATA_KEY]: true },
    });
    await t.switchTo("root", "b");
    expect(t.created[0]!.config).toEqual({ provider: "codex/synthetic-model", modeId: "full-access", thinkingOptionId: "high", featureValues: {} });
    expect((t.created[0] as { metadata?: unknown }).metadata).toEqual({ [HANDOFF_ACCOUNT_METADATA_KEY]: "b" });
  });

  it("reuses A/B/A/B tabs and sends current instructions and progress without recursive transcripts", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    expect(t.created[0]!.config).toEqual({ provider: "codex/synthetic-model", modeId: "full-access", thinkingOptionId: "high", featureValues: { fast_mode: true } });
    t.add(b.agentId, { type: "user_message", text: "Only change the test now. Keep the parser." });
    t.add(b.agentId, { type: "assistant_message", text: "Added the regression test; it passes." });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    const updateA = t.sent.at(-1)!.text;
    expect(updateA).toContain("Only change the test now");
    expect(updateA).toContain("Added the regression test");
    expect(updateA).toContain("git status and diff");
    expect(updateA).not.toContain("Repair the build");
    t.add("root", { type: "assistant_message", text: "Committed the tested change." });
    expect((await t.switchTo("root", "b")).agentId).toBe(b.agentId);
    expect(t.created).toHaveLength(1);
    expect(t.sent.at(-1)!.text).toContain("Committed the tested change");
    expect(t.sent.at(-1)!.text).not.toContain("The parser has been repaired");
    expect(t.sent.at(-1)!.text).not.toContain("Added the regression test");
    expect(t.sent.at(-1)!.text.length).toBeLessThan(updateA.length + 100);
    const persisted = await readFile(t.path, "utf8");
    expect(persisted).not.toContain("Repair the build");
    expect(persisted).not.toContain("regression test");
    expect((await t.store.read()).bindings.root?.accountId).toBe("a");
    expect((await t.store.read()).bindings[b.agentId]?.source).toBe("user");
  });

  it("reuses tabs for an agent in a workspace subfolder", async () => {
    const t = await setup();
    t.agents.get("root")!.cwd = join(dir, "packages", "app");
    // As in the SDK, a workspace's new agent starts in the workspace's own directory.
    const b = await t.switchTo("root", "b");
    expect(t.agents.get(b.agentId)!.cwd).toBe(dir);
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect((await t.switchTo("root", "b")).agentId).toBe(b.agentId);
    expect(t.created).toHaveLength(1);
  });

  it("keeps an intermediate account's instructions across a three-account round trip", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "user_message", text: "Use the compatibility API." });
    const c = await t.switchTo(b.agentId, "c");
    t.add(c.agentId, { type: "assistant_message", text: "Compatibility checks are green." });
    expect((await t.switchTo(c.agentId, "a")).agentId).toBe("root");
    expect(t.sent.at(-1)!.text).toContain("Use the compatibility API");
    expect(t.sent.at(-1)!.text).toContain("Compatibility checks are green");
    expect(t.created).toHaveLength(2);
  });

  it("persists reuse and watermarks across a plugin restart", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "Latest work after restart." });
    const restarted = t.restart();
    expect((await t.switchTo(b.agentId, "a", restarted)).agentId).toBe("root");
    expect(t.created).toHaveLength(1);
    expect(t.sent.at(-1)!.text).toContain("Latest work after restart");
  });

  it("isolates independent tasks in the same workspace and account", async () => {
    const t = await setup();
    const first = await t.switchTo("root", "b");
    t.addAgent("independent");
    t.add("independent", { type: "user_message", text: "A different task." });
    await t.store.update((draft) => { draft.bindings.independent = { accountId: "a", source: "thread", at: "now" }; });
    const second = await t.switchTo("independent", "b");
    expect(second.agentId).not.toBe(first.agentId);
    expect(t.sent.at(-1)!.text).not.toContain("Repair the build");
  });

  it("deduplicates concurrent manual and automatic switch requests", async () => {
    const t = await setup();
    const target = t.accounts[1]!;
    const [a, b] = await Promise.all([
      t.switchTo("root", "b"),
      t.manager.continue(t.paseo, "root", target, "its account reached a limit", "auto"),
    ]);
    expect(a.agentId).toBe(b.agentId);
    expect(t.created).toHaveLength(1);
    // As in the daemon, an accepted message starts a turn in its tab.
    const send = t.send.getMockImplementation()!;
    t.send.mockImplementation(async (id, text, options) => { await send(id, text, options); t.agents.get(id)!.status = "running"; });
    const results = await Promise.allSettled([t.switchTo(a.agentId, "a"), t.switchTo(a.agentId, "c")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(t.sent).toHaveLength(2);
    expect(t.created).toHaveLength(1);
  });

  it.each(["archived", "deleted", "workspace", "provider", "identity", "member", "binding"])("creates a replacement for a %s target without moving its old thread", async (reason) => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    const original = t.agents.get("root")!;
    if (reason === "archived") original.archivedAt = "2026-10-01T00:00:00Z";
    if (reason === "deleted") t.agents.delete("root");
    if (reason === "workspace") original.workspaceId = "another-workspace";
    if (reason === "provider") original.provider = "another-codex-provider";
    if (reason === "identity") await t.store.update((draft) => { draft.accounts[0]!.identity = "chatgpt|replacement"; });
    // Another member of the same ChatGPT workspace.
    if (reason === "member") await t.store.update((draft) => { draft.accounts[0]!.identity = "chatgpt|a|someone-else@example.invalid"; });
    if (reason === "binding") await t.store.update((draft) => { draft.bindings.root!.accountId = "c"; });
    if (reason === "deleted") {
      // History can still be read from the persisted timeline after the tab disappears.
      t.agents.delete("root");
    }
    const result = await t.switchTo(b.agentId, "a");
    expect(result.agentId).not.toBe("root");
    expect(t.created).toHaveLength(2);
    expect(t.agents.get("root")?.archivedAt).toBe(reason === "deleted" ? undefined : original.archivedAt);
  });

  it.each(["before", "during"])("reuses a tab recorded under the workspace-only key when the account's key gains its email %s the switch", async (when) => {
    const t = await setup();
    // As on 1.4.0, the task's record keeps the workspace-only key chatgpt|a.
    const b = await t.switchTo("root", "b");
    const upgrade = () => t.store.update((draft) => { draft.accounts[0]!.identity = "chatgpt|a|a@example.invalid"; });
    if (when === "before") await upgrade();
    else {
      const read = t.refetch.getMockImplementation()!;
      t.refetch.mockImplementationOnce(async (...args) => { await upgrade(); return read(...args); });
    }
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect(t.created).toHaveLength(1);
  });

  it.each(["running", "initializing", "permission"])("does not start another copy while the destination is %s", async (status) => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    if (status === "permission") t.agents.get("root")!.pendingPermissions = [{}] as never;
    else t.agents.get("root")!.status = status as Snapshot["status"];
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/working|permission/);
    expect(t.created).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
  });

  it.each(["disabled", "signedOut", "limited", "removed"])("rejects a destination account that becomes %s", async (reason) => {
    const t = await setup();
    await t.store.update((draft) => {
      if (reason === "disabled") draft.accounts[1]!.disabled = true;
      if (reason === "signedOut") draft.accounts[1]!.signedIn = false;
      if (reason === "limited") draft.accounts[1]!.limitedUntil = new Date(Date.now() + 60_000).toISOString();
      if (reason === "removed") draft.accounts.splice(1, 1);
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/no longer available/);
    expect(t.created).toHaveLength(0);
  });

  it("does not auto-resume canceled turns or switch when automatic continuation is disabled", async () => {
    const t = await setup();
    const service = t.service();
    const event = { agent: t.agents.get("root"), turnId: "turn-1", outcome: { kind: "canceled" }, timeline: [] };
    await service.onTurnEnded(event as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(0);
    service.setPreferences(preferences.schema.parse({ autoContinue: false }));
    await service.onTurnEnded({ ...event, outcome: { kind: "failed" } } as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(0);
  });

  it("uses the same path for manual selection and limit failover", async () => {
    const t = await setup();
    const service = t.service();
    const b = (await service.setAgentAccount(t.paseo, "root", "b")).continuedIn!;
    t.add(b.agentId, { type: "user_message", text: "Current user correction before the limit." });
    await service.onTurnEnded({ agent: t.agents.get(b.agentId), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(1);
    expect(t.sent.at(-1)?.id).toBe("root");
    expect(t.sent.at(-1)?.text).toContain("Current user correction before the limit");
  });

  it("counts a limit hand-off to a new tab once, as that tab opens, and a stay not at all", async () => {
    const pending = (service: Service) =>
      ["a", "b", "c"].reduce((sum, id) => sum + (service as unknown as { pendingOn(id: string, now: number): number }).pendingOn(id, Date.now()), 0);
    const t = await setup();
    const service = t.service();
    const limit = { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] };
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true, autoContinue: false }));
    await service.onTurnEnded(limit as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(0);
    expect(pending(service)).toBe(0);
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    await service.onTurnEnded({ ...limit, turnId: "limit-turn-2" } as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(1);
    expect(pending(service)).toBe(0);
    const tab = t.created[0]!.agentId!;
    await service.onSessionOpen(
      { agentId: tab, provider: "codex", reason: "create", purpose: "interactive", workspaceId: "workspace-1", env: {} } as never,
      { paseo: t.paseo } as never,
    );
    expect(pending(service)).toBe(1);
  });

  it("continues an account-limit turn in error status into an available account's existing error-status tab", async () => {
    const t = await setup();
    const service = t.service();
    const b = (await service.setAgentAccount(t.paseo, "root", "b")).continuedIn!;
    t.agents.get("root")!.status = "error";
    t.agents.get(b.agentId)!.status = "error";
    await service.onTurnEnded({ agent: t.agents.get(b.agentId), turnId: "failed-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    expect(t.sent.at(-1)?.id).toBe("root");
    expect(t.created).toHaveLength(1);
  });

  it("deduplicates public manual switching against cross-provider and automatic triggers", async () => {
    const t = await setup();
    const service = t.service();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const create = t.create.getMockImplementation()!;
    t.create.mockImplementationOnce(async (request) => { started(); await gate; await create(request); });
    const switching = service.setAgentAccount(t.paseo, "root", "b");
    await entered;
    await expect(service.forkAgent(t.paseo, "root")).rejects.toThrow(/already switching/);
    // The limit waits for the switch, which continues the task once: failover then finds it continued.
    const limited = service.onTurnEnded({ agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    await vi.waitFor(async () => expect((await t.store.read()).accounts.find((account) => account.id === "a")!.limitedUntil).not.toBeNull());
    release();
    await switching;
    await limited;
    expect(t.created).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect((await t.store.read()).accounts.find((account) => account.id === "a")!.limitedUntil).not.toBeNull();
    expect((await t.store.read()).accounts.find((account) => account.id === "b")!.limitedUntil).toBeNull();
  });

  it.each([
    ["finishes it", null, { outcome: "continued", to: "B", continued: true }],
    ["says so when it can't finish it", new Error("The workspace is gone"), { outcome: "stayed", to: "B", detail: "Couldn't continue on B: The workspace is gone" }],
  ])("answers a switch before Paseo gives up, and %s in the background", async (_, failure, row) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = await setup();
      const service = t.service();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const entered = new Promise<void>((resolve) => { started = resolve; });
      const create = t.create.getMockImplementation()!;
      t.create.mockImplementationOnce(async (request) => {
        started();
        await gate;
        if (failure) throw failure;
        await create(request);
      });
      const switching = service.setAgentAccount(t.paseo, "root", "b");
      await entered;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await switching).toMatchObject({ pending: ["root"], continuedIn: null });
      expect(t.notes).toEqual([]);

      release();
      await vi.waitFor(() => expect(t.notes.at(-1)).toMatchObject({ agentId: "root", row }));
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("does not send a snapshot made before a newer source instruction", async () => {
    const t = await setup();
    const read = t.refetch.getMockImplementation()!;
    t.refetch.mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      t.add("root", { type: "user_message", text: "Pause this task." });
      return page;
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/changed during the handoff/);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.created).toHaveLength(0);
  });

  it("does not advance discarded watermarks when falling back to the source handoff", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    const c = await t.switchTo(b.agentId, "c");
    const before = (await t.store.read()).continuations.root!.members[b.agentId]!.seen.root;
    t.add("root", { type: "assistant_message", text: "A late parked-tab update." });
    await t.store.update((draft) => {
      draft.continuations.root!.members.deleted = { accountId: "a", identity: null, email: null, seen: {} };
    });
    await t.switchTo(c.agentId, "b");
    expect((await t.store.read()).continuations.root!.members[b.agentId]!.seen.root).toEqual(before);
    expect(t.sent.at(-1)!.text).toContain("An earlier tab is unavailable or moved");
  });

  it("returns to deltas after replacing deleted history, without losing the task for a new account", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.delete("root");
    t.timelines.delete("root");
    const a = await t.switchTo(b.agentId, "a");
    await t.switchTo(a.agentId, "b");
    t.add(b.agentId, { type: "assistant_message", text: "Only this progress is new now." });
    await t.switchTo(b.agentId, "a");
    expect(t.sent.at(-1)!.text).toContain("Only this progress is new now");
    expect(t.sent.at(-1)!.text).not.toContain("Repair the build");
    expect(t.sent.at(-1)!.text).not.toContain("An earlier tab is unavailable or moved");
    await t.switchTo(a.agentId, "c");
    expect(t.sent.at(-1)!.text).toContain("Repair the build");
    expect(t.created).toHaveLength(3); // B, replacement A and first C.
  });

  it("retains the inherited original task after a downgrade discarded reuse metadata and the original tab is gone", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.delete("root");
    t.timelines.delete("root");
    await t.store.update((draft) => { draft.continuations = {}; });
    const restarted = t.restart();
    const a = await t.switchTo(b.agentId, "a", restarted);
    expect(t.sent.at(-1)!.text).toContain("Repair the build");
    await t.switchTo(a.agentId, "b", restarted);
    t.add(b.agentId, { type: "assistant_message", text: "New progress after re-upgrading." });
    await t.switchTo(b.agentId, "a", restarted);
    expect(t.sent.at(-1)!.text).toContain("New progress after re-upgrading");
    expect(t.sent.at(-1)!.text).not.toContain("Repair the build");
  });

  it("recovers a delivered handoff after its acknowledgement is lost, without sending twice", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockImplementationOnce(async (id, text, options) => {
      t.add(id, { type: "user_message", text, clientMessageId: options?.messageId });
      throw new Error("connection lost after delivery");
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/connection lost/);
    const restarted = t.restart();
    expect((await t.switchTo(b.agentId, "a", restarted)).agentId).toBe("root");
    expect(t.send).toHaveBeenCalledTimes(2);
    expect((await new StateStore(t.path).read()).continuations.root?.pending).toBeUndefined();
  });

  it("blocks uncertain failed dispatches until the user archives the destination", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/could not be confirmed/);
    expect(t.send).toHaveBeenCalledTimes(2);
    t.agents.get("root")!.archivedAt = "2026-10-01T00:00:00Z";
    expect((await t.switchTo(b.agentId, "a")).agentId).not.toBe("root");
  });

  it("stops when timeline reading fails instead of starting with stale context", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.refetch.mockRejectedValueOnce(new Error("timeline unavailable"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/timeline unavailable/);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("does not create a continuation with missing task instructions", async () => {
    const t = await setup();
    t.timelines.set("root", []);
    await expect(t.switchTo("root", "b")).rejects.toThrow(/instructions/);
    expect(t.created).toHaveLength(0);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("shortens very long instructions instead of refusing the handoff", async () => {
    const t = await setup();
    for (let i = 0; i < 30; i++) t.add("root", { type: "user_message", text: `Pasted log ${i}: ${"x".repeat(5_000)}` });
    t.add("root", { type: "user_message", text: "Latest: only fix the flaky test." });
    const b = await t.switchTo("root", "b");
    const prompt = t.sent.at(-1)!.text;
    expect(t.sent.at(-1)!.id).toBe(b.agentId);
    expect(prompt).toContain("Repair the build; preserve the public API.");
    expect(prompt).toContain("Latest: only fix the flaky test.");
    expect(prompt).toMatch(/\[… \d+ earlier instructions omitted to fit this update …\]/);
    expect(prompt.length).toBeLessThan(70_000);
  });

  it("reopens a closed destination through the same SDK send without changing its pin", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.get("root")!.status = "closed";
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect((await t.store.read()).bindings.root?.accountId).toBe("a");
    expect(t.created).toHaveLength(1);
  });

  it("does not continue in a tab with a different permission mode", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.get(b.agentId)!.currentModeId = "auto";
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/different permission mode/);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("switches back to a parked tab the user typed in, sending only the other tab's updates", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "B finished the parser." });
    t.add("root", { type: "user_message", text: "Also update the changelog." });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect(t.sent.at(-1)!.text).toContain("B finished the parser");
    expect(t.sent.at(-1)!.text).not.toContain("Also update the changelog");
    expect(t.created).toHaveLength(1);
  });

  it("lets a parked tab the user typed in take the task over", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "B finished the parser." });
    t.add("root", { type: "user_message", text: "Also update the changelog." });
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    expect((await t.manager.continuesElsewhere(t.paseo, b.agentId))?.agentId).toBe("root");
    expect((await t.switchTo("root", "b")).agentId).toBe(b.agentId);
    expect(t.sent.at(-1)!.text).toContain("Also update the changelog");
    expect(t.sent.at(-1)!.text).not.toContain("B finished the parser");
    expect(t.created).toHaveLength(1);
  });

  it("doesn't let a tab moved to another workspace take the task over", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.get("root")!.workspaceId = "another-workspace";
    t.add("root", { type: "user_message", text: "Work on something else here." });
    expect(await t.manager.continuesElsewhere(t.paseo, b.agentId)).toBeNull();
    const c = await t.manager.continue(t.paseo, b.agentId, t.accounts[2]!, "a limit", "auto");
    expect(t.sent.at(-1)!.id).toBe(c.agentId);
    expect(t.sent.at(-1)!.text).not.toContain("Work on something else here");
  });

  it("fails over automatically from a parked tab the user typed in", async () => {
    const t = await setup();
    const service = t.service();
    const b = (await service.setAgentAccount(t.paseo, "root", "b")).continuedIn!;
    t.add("root", { type: "user_message", text: "Also update the changelog." });
    await service.onTurnEnded({ agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    expect(t.sent.at(-1)!.text).toContain("Also update the changelog");
    expect([b.agentId, t.created.at(-1)!.agentId]).toContain(t.sent.at(-1)!.id);
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).not.toBeNull();
  });

  it("lets the user switch from a parked tab without waking it", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "B finished the parser." });
    const c = await t.switchTo("root", "c");
    expect(c.agentId).not.toBe(b.agentId);
    expect(t.sent.at(-1)!.text).toContain("B finished the parser");
    expect(t.sent.map(({ id }) => id)).not.toContain("root");
    await expect(t.manager.continue(t.paseo, b.agentId, t.accounts[0]!, "a limit", "auto")).rejects.toThrow(/now continues in/);
  });

  it("retries failed creation using its reserved ID, with no work dispatched before creation", async () => {
    const t = await setup();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    const reserved = (await t.store.read()).continuations.root!.pending!.agentId;
    expect(t.send).not.toHaveBeenCalled();
    const restarted = t.restart();
    expect((await t.switchTo("root", "b", restarted)).agentId).toBe(reserved);
    expect(t.created[0]!.prompt).toBeUndefined();
    expect(t.created[0]!.idempotencyKey).toBe(reserved);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("doesn't mistake a rejected submitted prompt for accepted delivery", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockImplementationOnce(async (id, text, options) => {
      t.add(id, { type: "user_message", text, clientMessageId: options?.messageId });
      delete t.timelines.get(id)!.at(-1)!.turnId;
      throw new Error("prompt rejected");
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/prompt rejected/);
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/could not be confirmed/);
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it("waits for a busy pending destination instead of suggesting its archive", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    t.agents.get("root")!.status = "running";
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/may still be starting/);
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it("can retarget a failed unstarted creation to another account", async () => {
    const t = await setup();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    const c = await t.switchTo("root", "c");
    expect((await t.store.read()).bindings[c.agentId]!.accountId).toBe("c");
    expect(t.created).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("keeps a late unstarted creation available after retargeting", async () => {
    const t = await setup();
    const create = t.create.getMockImplementation()!;
    t.create.mockImplementationOnce(async (request) => { await create(request); throw new Error("lost create reply"); });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/lost create reply/);
    const earlierB = t.created[0]!.agentId;
    const c = await t.switchTo("root", "c");
    expect((await t.switchTo(c.agentId, "b")).agentId).toBe(earlierB);
    expect(t.created).toHaveLength(2);
    expect(t.sent.at(-1)!.text).toContain("Repair the build");
  });

  it("recovers a recent receipt without rereading a long old timeline", async () => {
    const t = await setup();
    for (let i = 0; i < 600; i++) t.add("root", { type: "assistant_message", text: `Old progress ${i}` });
    const b = await t.switchTo("root", "b");
    t.send.mockImplementationOnce(async (id, text, options) => {
      t.add(id, { type: "user_message", text, clientMessageId: options?.messageId });
      throw new Error("lost reply");
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/lost reply/);
    t.refetch.mockClear();
    expect((await t.switchTo(b.agentId, "a", t.restart())).agentId).toBe("root");
    expect(t.refetch).toHaveBeenCalledTimes(1);
  });

  it("records a parked tab's limit but does not resume it after a reset, and says why once", async () => {
    const t = await setup();
    const service = t.service();
    const log = vi.spyOn(console, "log");
    await service.setAgentAccount(t.paseo, "root", "b");
    const b = t.created[0]!.agentId!;
    const limit = { agent: t.agents.get("root"), turnId: "parked-limit", outcome: { kind: "failed" }, timeline: [] };
    await service.onTurnEnded(limit as never, { paseo: t.paseo } as never);
    expect((await t.store.read()).accounts[0]!.limitedUntil).not.toBeNull();
    expect(t.send).toHaveBeenCalledTimes(1);
    const skipped = t.notes.filter(({ agentId, row }) => agentId === "root" && row.outcome === "stayed");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.row.detail).toContain(`continues in “${t.agents.get(b)!.title}”`);
    expect(log.mock.calls.some(([line]) => String(line).includes(`not switching root automatically: its task continues in ${b}`))).toBe(true);
    await service.onTurnEnded({ ...limit, turnId: "parked-limit-2" } as never, { paseo: t.paseo } as never);
    expect(t.notes.filter(({ agentId, row }) => agentId === "root" && row.outcome === "stayed")).toHaveLength(1);
    log.mockRestore();
    vi.useFakeTimers();
    try {
      expect((await service.redeem(t.paseo, "a", "root")).continued).toBe(false);
      expect(t.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("resumes a tab after a reset once the tab its task moved to is archived", async () => {
    const t = await setup();
    const service = t.service();
    await service.setAgentAccount(t.paseo, "root", "b");
    const b = t.created[0]!.agentId!;
    await service.onTurnEnded({ agent: t.agents.get("root"), turnId: "parked-limit", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    t.agents.get(b)!.archivedAt = "2026-10-02T00:00:00Z";
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    const notes = t.notes.length;
    vi.useFakeTimers();
    try {
      expect((await service.redeem(t.paseo, "a", "root")).continued).toBe(true);
      expect(t.sent.at(-1)!.id).toBe("root");
      expect(t.notes.slice(notes).some(({ row }) => row.detail?.includes("continues in"))).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("fails over automatically once the tab its task moved to is archived", async () => {
    const t = await setup();
    const service = t.service();
    const b = (await service.setAgentAccount(t.paseo, "root", "b")).continuedIn!;
    t.agents.get(b.agentId)!.archivedAt = "2026-10-02T00:00:00Z";
    await service.onTurnEnded({ agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    expect((await t.store.read()).accounts[0]!.limitedUntil).not.toBeNull();
    expect(t.send).toHaveBeenCalledTimes(2);
    expect(["root", b.agentId]).not.toContain(t.sent.at(-1)!.id);
    expect(t.notes.some(({ agentId, row }) => agentId === "root" && row.outcome === "stayed")).toBe(false);
  });

  it("resumes after a reset when an automatic hand-off couldn't create its tab", async () => {
    const t = await setup();
    const service = t.service();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await service.onTurnEnded({ agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    expect((await t.store.read()).continuations.root!.pending?.stage).toBe("creating");
    expect(t.notes.some(({ agentId, row }) => agentId === "root" && row.detail?.includes("creation failed"))).toBe(true);
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    const notes = t.notes.length;
    vi.useFakeTimers();
    try {
      expect((await service.redeem(t.paseo, "a", "root")).continued).toBe(true);
      expect(t.sent.at(-1)!.id).toBe("root");
      expect(t.notes.slice(notes).some(({ row }) => row.detail?.includes("continues in"))).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(["rejected", "checked"])("fails over again after an automatic hand-off's creation was %s", async (failure) => {
    const t = await setup();
    const service = t.service();
    const create = t.create.getMockImplementation()!;
    if (failure === "rejected") t.create.mockRejectedValueOnce(new Error("creation failed"));
    else {
      // The tab is made, but its account is disabled before the prompt can go.
      t.create.mockImplementationOnce(async (request) => {
        await create(request);
        await t.store.update((draft) => { draft.accounts[1]!.disabled = true; });
      });
    }
    const limit = { agent: t.agents.get("root"), outcome: { kind: "failed" }, timeline: [] };
    await service.onTurnEnded({ ...limit, turnId: "limit-1" } as never, { paseo: t.paseo } as never);
    expect(t.send).not.toHaveBeenCalled();
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    await service.onTurnEnded({ ...limit, turnId: "limit-2" } as never, { paseo: t.paseo } as never);
    expect(t.send).toHaveBeenCalledTimes(1);
    const next = t.created.at(-1)!.agentId!;
    expect(t.sent[0]!.id).toBe(next);
    expect((await t.store.read()).bindings[next]!.accountId).toBe(failure === "rejected" ? "b" : "c");
    expect((await t.store.read()).continuations.root!.pending).toBeUndefined();
    expect((await t.manager.continuesElsewhere(t.paseo, "root"))?.agentId).toBe(next);
  });

  it("doesn't let an archived destination of an unconfirmed send hold the task", async () => {
    const t = await setup();
    const service = t.service();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    expect((await t.manager.continuesElsewhere(t.paseo, b.agentId))?.agentId).toBe("root");
    t.agents.get("root")!.archivedAt = "2026-10-02T00:00:00Z";
    expect(await t.manager.continuesElsewhere(t.paseo, b.agentId)).toBeNull();
    await service.onTurnEnded({ agent: t.agents.get(b.agentId), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
    expect(t.send).toHaveBeenCalledTimes(3);
    expect(["root", b.agentId]).not.toContain(t.sent.at(-1)!.id);
    expect((await t.store.read()).continuations.root!.pending).toBeUndefined();
  });

  it("prunes a finished task whose last hand-off never created its tab", async () => {
    const t = await setup();
    const service = t.service();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    t.agents.get("root")!.archivedAt = "2026-10-02T00:00:00Z";
    await (service as unknown as { prune(paseo: PaseoApi): Promise<void> }).prune(t.paseo);
    expect((await t.store.read()).continuations.root).toBeUndefined();
  });

  it("records a limit even when looking up the task's other tabs fails", async () => {
    const t = await setup();
    const service = t.service();
    const b = (await service.setAgentAccount(t.paseo, "root", "b")).continuedIn!;
    const ref = t.paseo.agents.ref;
    t.paseo.agents.ref = ((id: string) => id === b.agentId ? { ...ref(id), refresh: async () => { throw new Error("daemon unreachable"); } } : ref(id)) as typeof ref;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await service.onTurnEnded({ agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" }, timeline: [] } as never, { paseo: t.paseo } as never);
      expect((await t.store.read()).accounts[0]!.limitedUntil).not.toBeNull();
      expect(error.mock.calls.some(([line]) => String(line).includes("could not find where root's task continues"))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it("allows an explicit retry after an uncertain destination was deleted", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    t.agents.delete("root");
    t.timelines.delete("root");
    expect((await t.switchTo(b.agentId, "a")).agentId).not.toBe("root");
    expect(t.sent.at(-1)!.text).toContain("Repair the build");
  });

  it("stops on a gap in the first timeline page even when older pages are available", async () => {
    const t = await setup();
    const read = t.refetch.getMockImplementation()!;
    t.refetch.mockImplementationOnce(async (...args) => ({ ...await read(...args), gap: true, hasOlder: true }));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/history has a gap/);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("rechecks the destination binding after collecting its update", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    const read = t.refetch.getMockImplementation()!;
    t.refetch.mockImplementationOnce(async (...args) => {
      await t.store.update((draft) => { draft.bindings.root!.accountId = "c"; });
      return read(...args);
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/changed during the handoff/);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("stops if the account becomes unavailable while creating its tab, then reuses that unstarted tab", async () => {
    const t = await setup();
    const create = t.create.getMockImplementation()!;
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      await t.store.update((draft) => { draft.accounts[1]!.disabled = true; });
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/changed while its tab was being created/);
    expect(t.send).not.toHaveBeenCalled();
    const reserved = t.created[0]!.agentId;
    await t.store.update((draft) => { draft.accounts[1]!.disabled = false; });
    expect((await t.switchTo("root", "b")).agentId).toBe(reserved);
    expect(t.created).toHaveLength(1);
  });

  it("waits for a new tab that is still initializing after creation", async () => {
    const t = await setup();
    const create = t.create.getMockImplementation()!;
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      const agent = t.agents.get(request.agentId!)!;
      agent.status = "initializing";
      setTimeout(() => { agent.status = "idle"; }, 400);
    });
    const b = await t.switchTo("root", "b");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.id).toBe(b.agentId);
    expect((await t.store.read()).continuations.root!.pending).toBeUndefined();
  });

  it("doesn't send a handoff when creation opened the target on a different account", async () => {
    const t = await setup();
    const create = t.create.getMockImplementation()!;
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      await t.store.update((draft) => { draft.sessions[request.agentId!]!.accountId = "c"; });
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/changed while its tab was being created/);
    expect(t.send).not.toHaveBeenCalled();
  });

  it.each(["message", "workspace"])("doesn't take over a reserved tab changed by a %s before retry", async (change) => {
    const t = await setup();
    const create = t.create.getMockImplementation()!;
    t.create.mockImplementationOnce(async (request) => { await create(request); throw new Error("lost create reply"); });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/lost create reply/);
    const id = t.created[0]!.agentId!;
    if (change === "message") t.add(id, { type: "user_message", text: "A new task in this tab." });
    else t.agents.get(id)!.workspaceId = "another-workspace";
    await expect(t.switchTo("root", "b")).rejects.toThrow(/archive it before retrying/);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.created).toHaveLength(1);
  });

  it("adopts an older destination when the first switch after upgrade starts in the original tab", async () => {
    const t = await setup();
    t.addAgent("legacy-b", { labels: { "zerosub.continued-from": "root" } });
    await t.store.update((draft) => { draft.bindings["legacy-b"] = { accountId: "b", source: "thread", at: "now" }; });
    expect((await t.switchTo("root", "b")).agentId).toBe("legacy-b");
    expect(t.created).toHaveLength(0);
  });

  it("paginates updates so early user corrections in a busy interval are not lost", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "user_message", text: "Do not publish anything." });
    for (let i = 0; i < 510; i++) t.add(b.agentId, { type: "assistant_message", text: `Progress ${i}` });
    await t.switchTo(b.agentId, "a");
    expect(t.sent.at(-1)!.text).toContain("Do not publish anything");
    expect(t.refetch.mock.calls.some(([, options]) => options.direction === "before")).toBe(true);
  });

  it("conservatively rereads a replaced timeline epoch", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    await t.switchTo(b.agentId, "a");
    t.epochs.set("root", "epoch-2");
    t.timelines.set("root", []);
    t.add("root", { type: "user_message", text: "Replacement history with a newer instruction." });
    await t.switchTo("root", "b");
    expect(t.sent.at(-1)!.text).toContain("Replacement history with a newer instruction");
  });

  it("adopts the existing continuation label on older state without merging unrelated tasks", async () => {
    const t = await setup();
    t.addAgent("legacy-b", { labels: { "zerosub.continued-from": "root" } });
    t.add("legacy-b", { type: "user_message", text: "This task is continuing from an earlier Codex session that stopped because a limit. OLD FULL COPY" });
    t.add("legacy-b", { type: "assistant_message", text: "Work since the legacy handoff." });
    await t.store.update((draft) => { draft.bindings["legacy-b"] = { accountId: "b", source: "user", at: "now" }; });
    expect((await t.switchTo("legacy-b", "a")).agentId).toBe("root");
    expect(t.created).toHaveLength(0);
    expect(t.sent.at(-1)!.text).toContain("Work since the legacy handoff");
    expect(t.sent.at(-1)!.text).not.toContain("OLD FULL COPY");
    expect(salvageState({ accounts: [], bindings: {}, sessions: {} }).state.continuations).toEqual({});
  });
});

describe("Codex continuations of a sub-agent", () => {
  const PARENT = "paseo.parent-agent-id";
  const FROM = "zerosub.continued-from";

  /** Makes root a sub-agent of a lead agent with a task and a ChatGPT tab of its own. */
  async function withLead(t: Awaited<ReturnType<typeof setup>>) {
    t.agents.get("root")!.labels = { [PARENT]: "lead" };
    t.addAgent("lead", { title: "Lead the release" });
    t.add("lead", { type: "user_message", text: "Split the release work between sub-agents." });
    await t.store.update((draft) => {
      draft.bindings.lead = { accountId: "a", source: "thread", at: "now" };
      draft.sessions.lead = { accountId: "a", family: "codex", openedAt: "now" };
    });
  }

  it("creates its new tab under the same parent, and keeps the two tasks apart", async () => {
    const t = await setup();
    await withLead(t);
    const b = await t.switchTo("root", "b");
    expect(t.created[0]!.labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
    // The lead has no parent, so its own continuation gets none.
    const lead = await t.switchTo("lead", "c");
    expect(t.created[1]!.labels).toEqual({ [FROM]: "lead" });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect(t.created).toHaveLength(2);
    const { continuations } = await t.store.read();
    expect(Object.keys(continuations.root!.members).sort()).toEqual(["root", b.agentId].sort());
    expect(Object.keys(continuations.lead!.members).sort()).toEqual(["lead", lead.agentId].sort());
  });

  it("creates it under the tab where the parent's own task carries on", async () => {
    const t = await setup();
    await withLead(t);
    const lead = await t.switchTo("lead", "c");
    const b = await t.switchTo("root", "b");
    expect(t.created.at(-1)!.labels).toEqual({ [FROM]: "root", [PARENT]: lead.agentId });
    // Typing in the lead's first tab takes its task back there, so the next tab goes under it.
    t.add("lead", { type: "user_message", text: "Back here: hold the release." });
    const c = await t.switchTo(b.agentId, "c");
    expect(t.created.at(-1)).toMatchObject({ agentId: c.agentId, labels: { [FROM]: b.agentId, [PARENT]: "lead" } });
  });

  it("goes back to the parent itself once the tab its task moved to is archived", async () => {
    const t = await setup();
    await withLead(t);
    const lead = await t.switchTo("lead", "c");
    t.agents.get(lead.agentId)!.archivedAt = "2026-10-02T00:00:00Z";
    await t.switchTo("root", "b");
    expect(t.created.at(-1)!.labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
  });

  it.each(["archived", "deleted"])("creates it without a parent when the parent is %s", async (reason) => {
    const t = await setup();
    await withLead(t);
    if (reason === "archived") t.agents.get("lead")!.archivedAt = "2026-10-02T00:00:00Z";
    else t.agents.delete("lead");
    await t.switchTo("root", "b");
    expect(t.created[0]!.labels).toEqual({ [FROM]: "root" });
  });

  it("follows a parent that ZeroSub continued on the other provider", async () => {
    const t = await setup();
    await withLead(t);
    t.addAgent("old-fork", { provider: "claude", labels: { [FROM]: "lead" }, archivedAt: "2026-10-02T00:00:00Z" });
    t.addAgent("lead-on-claude", { provider: "claude", labels: { [FROM]: "lead" } });
    await t.switchTo("root", "b");
    expect(t.created[0]!.labels).toEqual({ [FROM]: "root", [PARENT]: "lead-on-claude" });
  });

  it("stops at a loop in the continuation records", async () => {
    const t = await setup();
    await withLead(t);
    t.agents.get("lead")!.labels = { [FROM]: "lead-on-claude" };
    t.addAgent("lead-on-claude", { provider: "claude", labels: { [FROM]: "lead" } });
    // Lookups wait on the daemon, as real ones do, so an endless walk times out instead of starving the test's timer.
    const ref = t.paseo.agents.ref;
    t.paseo.agents.ref = ((id: string) => ({ ...ref(id), refresh: () => new Promise((resolve) => setTimeout(resolve, 1)).then(() => ref(id).refresh()) })) as typeof ref;
    await t.switchTo("root", "b");
    expect(t.created[0]!.labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
  });

  it("goes ahead without a parent when the parent can't be looked up", async () => {
    const t = await setup();
    await withLead(t);
    const ref = t.paseo.agents.ref;
    t.paseo.agents.ref = ((id: string) => id === "lead" ? { ...ref(id), refresh: async () => { throw new Error("daemon unreachable"); } } : ref(id)) as typeof ref;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const b = await t.switchTo("root", "b");
      expect(t.created[0]!.labels).toEqual({ [FROM]: "root" });
      expect(t.sent.at(-1)!.id).toBe(b.agentId);
      expect(error.mock.calls.some(([line]) => String(line).includes("couldn't look up the parent of root"))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it.each(["archived", "continued in another tab"])("keeps the parent a failed creation reserved when the parent is %s before the retry", async (change) => {
    const t = await setup();
    await withLead(t);
    // As in Paseo, a creation is recorded under its key before it runs, and a retry must repeat it exactly.
    const create = t.create.getMockImplementation()!;
    const recorded = new Map<string, string>();
    let failNext = true;
    t.create.mockImplementation(async (request) => {
      const fingerprint = JSON.stringify(request);
      if (recorded.has(request.idempotencyKey!) && recorded.get(request.idempotencyKey!) !== fingerprint) throw new Error("agent_request_key_conflict");
      recorded.set(request.idempotencyKey!, fingerprint);
      if (failNext && request.labels?.[FROM] === "root") {
        failNext = false;
        throw new Error("creation failed");
      }
      await create(request);
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    expect((await t.store.read()).continuations.root!.pending).toMatchObject({ stage: "creating", parent: "lead" });
    // A new creation wouldn't use the lead now, but this one already has.
    if (change === "archived") t.agents.get("lead")!.archivedAt = "2026-10-02T00:00:00Z";
    else await t.switchTo("lead", "c");
    const b = await t.switchTo("root", "b");
    expect(t.created.find((request) => request.agentId === b.agentId)!.labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
    expect((await t.store.read()).continuations.root!.pending).toBeUndefined();
  });

  function agentMessage(
    text: string,
    options: { event?: string; id?: string; title?: string; legacy?: boolean } = {},
  ): AgentTimelineItem {
    const { event = "message", id = "lead", title = "Lead the release", legacy = false } = options;
    return {
      type: "tool_call",
      callId: `paseo-agent-message:${id}-${Math.random().toString(36).slice(2)}`,
      name: "agent_message",
      status: "completed",
      error: null,
      ...(!legacy
        ? {
            agentMessage: {
              event,
              sender: { id, ...(title ? { title } : {}) },
              text,
            },
          }
        : {}),
      detail: { type: "plain_text", text, icon: "bot" },
    } as AgentTimelineItem;
  }

  function heartbeat(text: string): AgentTimelineItem {
    return {
      type: "tool_call",
      callId: "paseo-system:nightly-check",
      name: "heartbeat",
      status: "completed",
      error: null,
      detail: { type: "plain_text", text, icon: "sparkles" },
    } as AgentTimelineItem;
  }

  it("continues a sub-agent whose instructions came only from its orchestrator, across tabs and fallback", async () => {
    const t = await setup();
    await withLead(t);
    // Paseo projects agent-to-agent prompts as tool_call items and leaves lastUserMessageAt null.
    t.timelines.set("root", []);
    t.agents.get("root")!.lastUserMessageAt = null;
    t.add("root", agentMessage("Implement the parser for the new wire format."));
    t.add("root", { type: "assistant_message", text: "Lexer is done; parser AST next." });

    const b = await t.switchTo("root", "b");
    const firstHandoff = t.sent.at(-1)!.text;
    expect(firstHandoff).toContain("<user-updates>\nFrom Lead the release (lead):\nImplement the parser for the new wire format.\n</user-updates>");
    expect(firstHandoff).toContain("<progress-updates>\nAssistant: Lexer is done; parser AST next.\n</progress-updates>");
    expect(firstHandoff).not.toContain("[agent_message]");

    t.add(b.agentId, agentMessage("Skip benchmarks; only unit tests."));
    t.add(b.agentId, { type: "assistant_message", text: "Unit tests added." });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    const returnHandoff = t.sent.at(-1)!.text;
    expect(returnHandoff).toContain("<user-updates>\nFrom Lead the release (lead):\nSkip benchmarks; only unit tests.\n</user-updates>");
    expect(returnHandoff).toContain("<progress-updates>\nAssistant: Unit tests added.\n</progress-updates>");
    expect(returnHandoff).not.toContain("Implement the parser for the new wire format.");

    // If the original tab is gone, switching from B to a fresh C keeps the earlier handoff as origin.
    t.agents.delete("root");
    await t.switchTo(b.agentId, "c");
    const fallbackHandoff = t.sent.at(-1)!.text;
    expect(fallbackHandoff).toContain("Implement the parser for the new wire format.");
    expect(fallbackHandoff).toContain("Skip benchmarks; only unit tests.");
  });

  it("reads legacy agent_message envelopes without provenance and scheduled heartbeat prompts", async () => {
    const t = await setup();
    t.timelines.set("root", []);
    t.agents.get("root")!.lastUserMessageAt = null;
    t.add("root", agentMessage("Audit the migration scripts.", { legacy: true }));
    t.add("root", { type: "assistant_message", text: "Checked 3 of 5 scripts." });
    await t.switchTo("root", "b");
    expect(t.sent.at(-1)!.text).toContain("<user-updates>\nAudit the migration scripts.\n</user-updates>");

    t.addAgent("scheduled", { lastUserMessageAt: null, title: "Nightly check" });
    await t.store.update((draft) => {
      draft.bindings.scheduled = { accountId: "a", source: "thread", at: "now" };
      draft.sessions.scheduled = { accountId: "a", family: "codex", openedAt: "now" };
    });
    t.add("scheduled", heartbeat("Run the nightly regression check and open a summary."));
    t.add("scheduled", { type: "assistant_message", text: "Suite started." });
    await t.switchTo("scheduled", "b");
    expect(t.sent.at(-1)!.text).toContain("<user-updates>\nRun the nightly regression check and open a summary.\n</user-updates>");
  });

  it("keeps child finish notifications in progress updates, and still refuses a fresh switch with no task instructions", async () => {
    const t = await setup();
    t.timelines.set("root", []);
    t.agents.get("root")!.lastUserMessageAt = null;
    t.add("root", agentMessage("   "));
    t.add(
      "root",
      agentMessage("Agent sub-1 (Parser) finished.\n\n<agent-response>\nAll 14 parser tests pass.\n</agent-response>", {
        event: "finished",
        id: "sub-1",
        title: "Parser",
      }),
    );
    await expect(t.switchTo("root", "b")).rejects.toThrow(/Couldn't read the task's instructions/);

    t.add("root", { type: "user_message", text: "Coordinate the parser and CLI changes." });
    await t.switchTo("root", "b");
    const handoff = t.sent.at(-1)!.text;
    expect(handoff).toContain("<user-updates>\nCoordinate the parser and CLI changes.\n</user-updates>");
    expect(handoff).toContain("[agent_message: finished from Parser (sub-1)]\nAgent sub-1 (Parser) finished.");
    expect(handoff).toContain("All 14 parser tests pass.");
  });
});

describe("fitting pending instructions", () => {
  it("keeps them all when they fit", () => {
    expect(fitInstructions(["one", "two"])).toBe("one\n\ntwo");
  });

  it("keeps the start and end of one oversized message", () => {
    const text = fitInstructions([`START ${"x".repeat(100_000)} END`], 10_000);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text).toMatch(/^START/);
    expect(text).toMatch(/END$/);
    expect(text).toContain("omitted");
  });

  it("keeps the first and the latest instruction even when the latest alone is too long", () => {
    const text = fitInstructions(["ORIGINAL", "middle", `LATEST ${"y".repeat(50_000)} TAIL`], 10_000);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text).toMatch(/^ORIGINAL/);
    expect(text).toContain("[… 1 earlier instruction omitted to fit this update …]");
    expect(text).not.toContain("middle");
    expect(text).toMatch(/TAIL$/);
  });
});

describe("reading a source's updates", () => {
  it("refuses older history it can't page instead of treating the scan as complete", async () => {
    // Older rows exist past the watermark, but the page gives no cursor to reach them.
    const page = {
      epoch: "e1", window: { maxSeq: 900 }, hasOlder: true, startCursor: null, gap: false, staleCursor: false,
      entries: [{ item: { type: "user_message", text: "STOP" }, seqStart: 400, seqEnd: 900 }],
    };
    const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => page } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source", { epoch: "e1", seq: 5 })).rejects.toThrow(/complete handoff history/);
  });
});
