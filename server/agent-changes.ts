import { randomUUID } from "node:crypto";
import type { AgentRoute, StateView } from "../shared/model";

/** How many agents that left the list are remembered; an app older than the oldest gets the whole list. */
const MAX_GONE = 5_000;
/** How many callers' lists are kept; one dropped gets every row at its next poll. */
const MAX_CALLERS = 32;

/**
 * Turns whole `zerosub.state` answers into what changed since the one an app already has. `agents`
 * has a row for every open agent, so on a host with a thousand of them it's nearly all of the answer,
 * the same at every poll. The answer names its list in `agentsSince`; an app that sends that back gets
 * only the rows changed since, and the IDs that left. Any other caller, and an app whose list this
 * process doesn't know (it restarted, say), gets every row.
 */
export class AgentChanges {
  private readonly id = randomUUID().slice(0, 8);
  private revision = 0;
  private readonly rows = new Map<string, { json: string; revision: number }>();
  /** Agents that left, oldest first, with the revision they left in. */
  private readonly gone = new Map<string, number>();
  /** Lists older than this may miss an agent that left. */
  private oldest = 0;

  constructor(private readonly maxGone = MAX_GONE) {}

  answer(view: StateView, since?: string): StateView {
    this.note(view.agents);
    const agentsSince = `${this.id}.${this.revision}`;
    const from = this.revisionOf(since);
    if (from === null) return { ...view, agentsSince };
    return {
      ...view,
      agentsSince,
      agents: view.agents.filter((route) => (this.rows.get(route.agentId)?.revision ?? 0) > from),
      agentsGone: [...this.gone].filter(([, revision]) => revision > from).map(([agentId]) => agentId),
    };
  }

  private note(routes: readonly AgentRoute[]): void {
    const next = this.revision + 1;
    let changed = false;
    const listed = new Set<string>();
    for (const route of routes) {
      listed.add(route.agentId);
      const json = JSON.stringify(route);
      if (this.rows.get(route.agentId)?.json === json) continue;
      this.rows.set(route.agentId, { json, revision: next });
      this.gone.delete(route.agentId);
      changed = true;
    }
    for (const agentId of this.rows.keys()) {
      if (listed.has(agentId)) continue;
      this.rows.delete(agentId);
      this.gone.set(agentId, next);
      changed = true;
    }
    for (const [agentId, revision] of this.gone) {
      if (this.gone.size <= this.maxGone) break;
      this.gone.delete(agentId);
      this.oldest = revision;
    }
    if (changed) this.revision = next;
  }

  /** The revision `since` names, or null when it can't be answered with changes. */
  private revisionOf(since: string | undefined): number | null {
    const [id, revision, ...rest] = since?.split(".") ?? [];
    if (id !== this.id || !revision || rest.length > 0 || !/^\d+$/.test(revision)) return null;
    const from = Number(revision);
    return from >= this.oldest && from <= this.revision ? from : null;
  }
}

/**
 * Each caller's own changes. Callers can be shown different agents (Paseo 0.23 and later keep each to
 * its scope), and in one list for all of them, every agent that one isn't shown would count as gone
 * and be named to it.
 */
export class ChangesByCaller {
  private readonly callers = new Map<string, AgentChanges>();

  constructor(private readonly maxCallers = MAX_CALLERS) {}

  answer(caller: string, view: StateView, since?: string): StateView {
    const changes = this.callers.get(caller) ?? new AgentChanges();
    // The caller heard from longest ago is dropped first.
    this.callers.delete(caller);
    this.callers.set(caller, changes);
    for (const oldest of this.callers.keys()) {
      if (this.callers.size <= this.maxCallers) break;
      this.callers.delete(oldest);
    }
    return changes.answer(view, since);
  }
}
