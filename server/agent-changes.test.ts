import { describe, expect, it } from "vitest";
import { routeOf, withEveryAgent } from "../client/agent-routes";
import type { AgentRoute, StateView } from "../shared/model";
import { callerOf } from "../index.server";
import { AgentChanges, ChangesByCaller } from "./agent-changes";

const row = (n: number, overrides: Partial<AgentRoute> = {}): AgentRoute => ({
  agentId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  family: "claude",
  accountId: "claude-main",
  pinned: false,
  pendingAccountId: null,
  waiting: null,
  movable: true,
  allowLimited: false,
  inComposer: true,
  workspaceId: `wks_${String(n).padStart(16, "0")}`,
  ...overrides,
});
const view = (agents: AgentRoute[]) => ({ version: 1, accounts: [], agents, logins: [], providers: {}, warnings: [] }) as unknown as StateView;
const rows = (count: number) => Array.from({ length: count }, (_, n) => row(n));
const ids = (state: StateView) => state.agents.map((route) => route.agentId).sort();

describe("only the agents that changed", () => {
  it("sends every row to a caller that names no list, or one this process doesn't know", () => {
    const changes = new AgentChanges();
    const first = changes.answer(view(rows(3)));
    expect(first.agents).toHaveLength(3);
    expect(first.agentsGone).toBeUndefined();
    const other = new AgentChanges().answer(view(rows(3))).agentsSince;
    const [id] = first.agentsSince!.split(".");
    for (const since of [undefined, "", "x", other, `${id}.99`, `${id}.-1`, `${id}.1.1`, `${id}.`]) {
      const answer = changes.answer(view(rows(3)), since);
      expect(answer.agents, String(since)).toHaveLength(3);
      expect(answer.agentsGone, String(since)).toBeUndefined();
    }
  });

  it("sends the rows that changed or came and the agents that left, to each app from its own list", () => {
    const changes = new AgentChanges();
    const start = changes.answer(view(rows(4)));
    const second = [row(0), row(1, { pinned: true }), row(3)];
    const a = changes.answer(view(second), start.agentsSince);
    expect(ids(a)).toEqual([row(1).agentId]);
    expect(a.agentsGone).toEqual([row(2).agentId]);
    const third = [...second, row(2), row(9)];
    // One app has the second list, the other still the first.
    const fromSecond = changes.answer(view(third), a.agentsSince);
    expect(ids(fromSecond)).toEqual([row(2).agentId, row(9).agentId]);
    expect(fromSecond.agentsGone).toEqual([]);
    const fromFirst = changes.answer(view(third), start.agentsSince);
    expect(ids(fromFirst)).toEqual([row(1).agentId, row(2).agentId, row(9).agentId]);
    for (const [known, answer] of [[withEveryAgent(start, a), fromSecond], [start, fromFirst]] as const) {
      const whole = withEveryAgent(known, answer);
      expect(ids(whole)).toEqual(ids(view(third)));
      for (const route of third) expect(routeOf(whole, route.agentId)).toEqual(route);
    }
  });

  it("ends up right whatever order two overlapping answers arrive in", () => {
    const changes = new AgentChanges();
    const start = changes.answer(view(rows(3)));
    const one = changes.answer(view([row(0, { pinned: true }), row(1), row(2)]), start.agentsSince);
    const two = changes.answer(view([row(0, { pinned: true }), row(1)]), start.agentsSince);
    // The newer list first, then the older one: the next answer puts it right.
    let shown = withEveryAgent(withEveryAgent(start, two), one);
    shown = withEveryAgent(shown, changes.answer(view([row(0, { pinned: true }), row(1)]), shown.agentsSince));
    expect(shown.agents).toEqual([row(0, { pinned: true }), row(1)]);
  });

  it("sends every row once it no longer remembers who left", () => {
    const changes = new AgentChanges(2);
    const start = changes.answer(view(rows(5)));
    const kept = changes.answer(view(rows(4)), start.agentsSince);
    expect(kept.agentsGone).toHaveLength(1);
    changes.answer(view(rows(2)));
    expect(changes.answer(view(rows(2)), start.agentsSince).agentsGone).toBeUndefined();
    expect(changes.answer(view(rows(2)), kept.agentsSince).agentsGone).toHaveLength(2);
  });

  it("stays small on a host with a thousand agents", () => {
    const changes = new AgentChanges();
    const agents = rows(1_000);
    const first = changes.answer(view(agents));
    const size = (state: StateView) => JSON.stringify(state).length;
    expect(size(first)).toBeGreaterThan(200_000);
    const idle = changes.answer(view(agents), first.agentsSince);
    expect(size(idle)).toBeLessThan(300);
    // Nothing changed, so views keyed on the list needn't look again.
    expect(withEveryAgent(first, idle).agents).toBe(first.agents);
    const busy = changes.answer(view([row(0, { pinned: true }), ...agents.slice(1)]), first.agentsSince);
    expect(size(busy)).toBeLessThan(600);
  });
});

describe("callers that are shown different agents", () => {
  it("never hear of an agent only another caller is shown", () => {
    const changes = new ChangesByCaller();
    const all = changes.answer("owner", view(rows(3)));
    const some = changes.answer("limited", view([row(0)]));
    expect(ids(some)).toEqual([row(0).agentId]);
    changes.answer("owner", view(rows(4)), all.agentsSince);
    const next = changes.answer("limited", view([row(0)]), some.agentsSince);
    expect(next.agents).toEqual([]);
    expect(next.agentsGone).toEqual([]);
  });

  it("get every row again once their list was dropped, or when they name another caller's", () => {
    const changes = new ChangesByCaller(2);
    const first = changes.answer("a", view(rows(2)));
    changes.answer("b", view(rows(2)));
    expect(changes.answer("a", view(rows(2)), first.agentsSince).agents).toEqual([]);
    changes.answer("c", view(rows(2))); // Drops b, heard from longest ago.
    expect(changes.answer("a", view(rows(2)), first.agentsSince).agents).toEqual([]);
    const foreign = changes.answer("b", view(rows(2)), first.agentsSince);
    expect(foreign.agents).toHaveLength(2);
    expect(foreign.agentsGone).toBeUndefined();
  });

  it("are told apart by account and session, where Paseo names them", () => {
    const of = (id?: string, sessionId?: string) => callerOf({ paseo: {}, ...(id ? { account: { id }, origin: { sessionId } } : {}) } as never);
    expect(new Set([of(), of("a", "1"), of("a", "2"), of("b", "1")]).size).toBe(4);
    expect(of("a", "1")).toBe(of("a", "1"));
  });
});
