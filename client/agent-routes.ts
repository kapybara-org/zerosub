import type { AgentRoute, StateView } from "../shared/model";

const byAgent = new WeakMap<readonly AgentRoute[], Map<string, AgentRoute>>();

/** `agentId`'s row. Indexed once per list: every account button looks its agent up at every poll. */
export function routeOf(state: StateView, agentId: string): AgentRoute | undefined {
  let index = byAgent.get(state.agents);
  if (!index) {
    index = new Map(state.agents.map((route) => [route.agentId, route]));
    byAgent.set(state.agents, index);
  }
  return index.get(agentId);
}

/**
 * `next` with every agent's row: as it came, or, when the daemon sent only what changed
 * (`agentsGone` is there), over the rows `known` has. An unchanged list stays the same array.
 */
export function withEveryAgent(known: StateView | null, next: StateView): StateView {
  const { agentsGone, ...state } = next;
  if (!agentsGone || !known) return next;
  if (agentsGone.length === 0 && next.agents.length === 0) return { ...state, agents: known.agents };
  const rows = new Map(known.agents.map((route) => [route.agentId, route]));
  for (const agentId of agentsGone) rows.delete(agentId);
  for (const route of next.agents) rows.set(route.agentId, route);
  return { ...state, agents: [...rows.values()] };
}
