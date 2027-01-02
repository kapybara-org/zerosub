import { capsAccount, peakUsage, windowScope } from "../shared/format";
import { isAzureAccount, isBedrockAccount, onAnthropicApi, onCodexApiKey, OPENAI_API_IDENTITY, PACE_GATE_PERCENT, WEEK_NEARLY_USED_PERCENT, type Family, type PaceView, type Usage, type UsageWindow } from "../shared/model";
import { FIVE_HOUR_MINUTES, WEEK_MINUTES } from "./codex";
import {
  accountsOf,
  defaultAccount,
  findAccount,
  mainAccount,
  type Binding,
  type NextAgentPick,
  type StoredAccount,
  type StoredState,
} from "./state";

/** Weekly resets only steer a new agent when every account it could use was read this recently. */
const FRESH_READING_MS = 30 * 60_000;
/** How soon a weekly reset has to be for its account to be preferred. */
const NEAR_RESET_MS = 24 * 60 * 60_000;
/** The most a near-reset account may have used of any window, so it still has room to spare. */
const NEAR_RESET_MAX_USED_PERCENT = 80;
/**
 * An account that has used this much of its 5-hour window is about to run out of it: when spreading
 * new agents, any account under this ranks ahead of every account past it, unless a window that caps
 * it is full (see `mostAvailable`).
 */
const FIVE_HOUR_GATE_PERCENT = PACE_GATE_PERCENT;

const FIVE_HOUR_MS = FIVE_HOUR_MINUTES * 60_000;
const WEEK_MS = WEEK_MINUTES * 60_000;
/** Tunable: how far ahead the 5-hour use is projected. Rests on a low-confidence window size. */
const PACE_HORIZON_MS = 3_600_000;
/** Tunable: a young window's burn rate is measured over at least this long, so a first burst doesn't extrapolate wildly. */
const MIN_FIVE_HOUR_ELAPSED_MS = 1_800_000;
/** Tunable: the least share of the week that counts as elapsed, so a fresh week doesn't inflate the pace. */
const MIN_WEEK_SHARE = 1 / 7;
const UNKNOWN_SCORE = 50;
/** Tunable: 5-hour percent charged for each agent placed on an account since its reading. */
export const PENDING_FIVE_HOUR_PERCENT = 10;
/** Tunable: weekly percent charged for each agent placed on an account since its reading. */
export const PENDING_WEEKLY_PERCENT = 2;
/** How long a placement counts as pending, until a usage reading can show it. */
export const PENDING_MS = 600_000;
/**
 * The least weekly % an account must have left for its unused week to steer a new Claude agent, as
 * the near weekly reset rule asks of ChatGPT accounts.
 */
const WEEKLY_ROOM_MIN_LEFT_PERCENT = 100 - NEAR_RESET_MAX_USED_PERCENT;

export function isLimited(account: StoredAccount, now: number): boolean {
  if (!account.limitedUntil) return false;
  const until = Date.parse(account.limitedUntil);
  return Number.isFinite(until) && until > now;
}

function tokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 0);
}

/**
 * Splits a limit scope into alternative token branches: `"fable"` → `[["fable"]]`,
 * `"gemini models"` → `[["gemini"]]`, `"claude and gpt models"` → `[["claude"], ["gpt"]]`.
 * Only whitespace-separated trailing `model`/`models` is stripped so hyphenated model IDs like
 * `"synthetic-model"` stay intact.
 */
function scopeBranches(scope: string): string[][] {
  return scope
    .trim()
    .toLowerCase()
    .replace(/\s+models?$/, "")
    .split(/\s*,\s*(?:and|or)\s+|\s+(?:and|or)\s+|\s*[,&]\s*/)
    .map((part) => tokens(part.replace(/\s+models?$/, "")))
    .filter((branch) => branch.length > 0);
}

/**
 * Whether a model or quota-pool limit's scope ("fable", "gemini", "claude and gpt") covers a model
 * id ("claude-fable-5-2", "gemini-4-neon", "claude-opus-5-5-high"): every word of at least one
 * branch of the scope is a word of the model. An unknown or default model is covered by nothing, so
 * it's never kept off an account for a limit of one model.
 */
export function scopeCoversModel(scope: string, model: string | null | undefined): boolean {
  if (!model || model.toLowerCase() === "default") return false;
  const branches = scopeBranches(scope);
  if (branches.length === 0) return false;
  const have = new Set(tokens(model));
  return branches.some((wanted) => wanted.every((token) => have.has(token)));
}

/**
 * Maps an Antigravity model ID (e.g. "gemini-4-neon", "claude-opus-5-5-high") to the quota-pool
 * scope shared by its `/usage` windows ("gemini", "claude and gpt"). Checks the account's live
 * usage windows first so any new pool Antigravity adds works automatically, then falls back to the
 * known Gemini and Claude/GPT pools, returning null for unrecognized/synthetic models.
 */
export function antigravityQuotaScope(model: string, usage?: Usage | null): string | null {
  for (const window of usage?.windows ?? []) {
    if (!window.id.startsWith("agy-")) continue;
    const scope = windowScope(window);
    if (scopeCoversModel(scope, model)) return scope;
  }
  for (const scope of ["gemini", "claude and gpt"]) {
    if (scopeCoversModel(scope, model)) return scope;
  }
  return null;
}

/**
 * The usage windows that govern routing and pacing for an account: account-wide windows when the
 * provider has them (Claude, Codex, Muse), else for Antigravity the quota pool covering `model`
 * (defaulting to its Gemini pool when no model is specified). Narrower per-model windows of other
 * providers (Claude's "Weekly · Opus") are excluded so they never skew account-wide headroom.
 */
export function routingWindows(windows: readonly UsageWindow[], model?: string | null): UsageWindow[] {
  const wide = windows.filter(capsAccount);
  if (wide.length > 0) return wide;
  const agy = windows.filter((window) => window.id.startsWith("agy-"));
  if (agy.length === 0) return [];
  if (model && model.toLowerCase() !== "default") {
    const matched = agy.filter((window) => scopeCoversModel(windowScope(window), model));
    if (matched.length > 0) return matched;
    // If the model explicitly belongs to a known pool whose windows are absent/disabled,
    // leave its headroom unknown rather than scoring it with another pool's usage.
    if (antigravityQuotaScope(model, null) !== null) return [];
  }
  const gemini = agy.filter((window) => window.id.startsWith("agy-gemini-"));
  return gemini.length > 0 ? gemini : agy;
}

/**
 * The model/scope evaluated for limit and ceiling checks: explicit model when given, else
 * Antigravity's default Gemini pool when `model` is omitted/`null`/`"default"`.
 */
function effectiveModelFor(account: Pick<StoredAccount, "family">, model?: string | null): string | null {
  if (model && model.toLowerCase() !== "default") return model;
  return account.family === "antigravity" ? "gemini" : null;
}

function windowAtCeiling(account: StoredAccount, window: UsageWindow, now: number): boolean {
  const ceiling = account.quotaCeilings?.[window.id];
  return typeof ceiling === "number" && window.usedPercent >= ceiling && (!window.resetsAt || Date.parse(window.resetsAt) > now);
}

/** Omit model to check all windows, or pass null to check account-wide windows (and Antigravity's default Gemini pool). */
export function quotaCeilingHit(account: StoredAccount, usage: Usage | null | undefined, now: number, model?: string | null): UsageWindow | undefined {
  if (!account.quotaCeilings || !usage) return undefined;
  if (model === undefined) return usage.windows.find((window) => windowAtCeiling(account, window, now));
  const target = effectiveModelFor(account, model);
  return usage.windows.find(
    (window) => (capsAccount(window) || (target !== null && scopeCoversModel(windowScope(window), target))) && windowAtCeiling(account, window, now),
  );
}

/**
 * Whether a quota ceiling stops the whole account: an account-wide window for Claude/Codex/Muse, or
 * every present quota pool for Antigravity. Used for account-level status/badges and `clearLimit`.
 */
export function accountQuotaCeilingHit(account: StoredAccount, usage: Usage | null | undefined, now: number): UsageWindow | undefined {
  if (!account.quotaCeilings || !usage) return undefined;
  if (account.family !== "antigravity") {
    return usage.windows.find((window) => capsAccount(window) && windowAtCeiling(account, window, now));
  }
  const byScope = new Map<string, UsageWindow[]>();
  for (const window of usage.windows) {
    if (!window.id.startsWith("agy-")) continue;
    const scope = windowScope(window);
    const group = byScope.get(scope) ?? [];
    group.push(window);
    byScope.set(scope, group);
  }
  if (byScope.size === 0) return undefined;
  const hits: UsageWindow[] = [];
  for (const group of byScope.values()) {
    const hit = group.find((window) => windowAtCeiling(account, window, now));
    if (!hit) return undefined;
    hits.push(hit);
  }
  return hits.sort((a, b) => (Date.parse(b.resetsAt ?? "") || 0) - (Date.parse(a.resetsAt ?? "") || 0))[0];
}

/** The account is at a limit of its own, or at the limit of a model/pool window that covers `model`. */
export function isLimitedFor(account: StoredAccount, now: number, model?: string | null, usage?: Usage | null): boolean {
  if (isLimited(account, now) || quotaCeilingHit(account, usage, now, model ?? null)) return true;
  const target = effectiveModelFor(account, model);
  return Object.entries(account.modelLimits ?? {}).some(
    ([scope, limit]) => Date.parse(limit.until) > now && scopeCoversModel(scope, target),
  );
}

/**
 * The agent is pinned to `account` with `allowLimited` (see `Binding`), and the account may keep it
 * past a provider limit: it's signed in, enabled and under every quota maximum set for it. A quota
 * maximum is the user's own ceiling, so `allowLimited` never lifts it.
 */
export function keepsPastLimit(account: StoredAccount, binding: Binding | undefined, now: number, model?: string | null, usage?: Usage | null): boolean {
  return binding?.allowLimited === true && binding.accountId === account.id && account.signedIn && !account.disabled &&
    !quotaCeilingHit(account, usage, now, model ?? null);
}

export function isUsable(account: StoredAccount, now: number, model?: string | null, usage?: Usage | null): boolean {
  return account.signedIn && !account.disabled && !isLimitedFor(account, now, model, usage);
}

/**
 * Routing may put agents on this account by itself: it's usable and not billed per use. No Pi
 * account is ever picked that way: an added one is an API key, and Pi's own login may be one too,
 * so moving work onto either would move it onto a bill nobody chose. Nor is a ChatGPT login signed
 * in with an OpenAI API key (`onCodexApiKey`), as Codex's own login can be.
 */
export function canStandIn(account: StoredAccount, now: number, model?: string | null, usage?: Usage | null): boolean {
  return account.family !== "pi" && account.auth !== "api" && !onCodexApiKey(account) && isUsable(account, now, model, usage);
}

/**
 * A paid API account that stands in for a subscription (an Azure OpenAI account under ChatGPT, an AWS
 * Bedrock account under Claude), marked so when it was added. Like any API account it's billed per use, so routing never puts agents on it by itself
 * unless `paidApiFallback` is on, and then only as a last resort: once no subscription account of the
 * family can stand in (see `mostAvailable`). It can always be picked by hand, or made the default.
 */
export function isLastResort(account: StoredAccount): boolean {
  return isAzureAccount(account) || isBedrockAccount(account);
}

/**
 * An account `paidApiFallback` lets routing move work onto by itself once no subscription account of
 * the family can stand in: a marked stand-in (`isLastResort`), whatever `paidApi` (the preference)
 * says, as on main; and, only with it on, a Claude account on an API key or token that goes to
 * Anthropic's own API (`keyOnAnthropicApi`), or a ChatGPT account on an OpenAI API key
 * (`keyOnOpenAiApi`). Like the marked ones, it's billed per use, it's left
 * again once a subscription account has room, and it can always be picked by hand, or made the
 * default. With the preference off, a Claude key is an account like any other the user chose, and a
 * key on another endpoint (a gateway or a third-party service) always is: whole conversations don't
 * go there unasked. A Pi account never stands in (see `canStandIn`). Only the marked ones have their
 * own settings form, error and token counts (see `isLastResort`).
 */
export function isPaidStandIn(account: StoredAccount, paidApi: boolean): boolean {
  if (isLastResort(account)) return true;
  if (!paidApi || account.auth !== "api") return false;
  return account.family === "claude" ? keyOnAnthropicApi(account) : account.family === "codex" && keyOnOpenAiApi(account);
}

/**
 * Whether a ChatGPT API-key account's key goes to OpenAI's own API, as its identity records it
 * (`api|openai|<hash>`, written when it's added). An account without one counts as elsewhere.
 */
export function keyOnOpenAiApi(account: StoredAccount): boolean {
  return account.identity?.startsWith(`${OPENAI_API_IDENTITY}|`) === true;
}

/**
 * Whether a Claude API-key account's key goes to Anthropic's own API, as its identity records it:
 * `api|<where>|<hash>`, where is `anthropic` (or Anthropic's URL, as earlier versions saved it) or
 * the base URL. A kept key can't move to another base URL without being typed again, which saves a
 * new identity, so this holds. An account without an identity counts as elsewhere.
 */
export function keyOnAnthropicApi(account: StoredAccount): boolean {
  const [kind, where] = account.identity?.split("|") ?? [];
  return kind === "api" && where !== undefined && (where === "anthropic" || onAnthropicApi(where));
}

/**
 * Lower is better. Unknown usage ranks in the middle so a known-quiet account wins over a mystery.
 * A full window of one model only, such as "Weekly · Opus", leaves the account its room for the rest.
 * For Antigravity, scores the quota pool covering `model` (defaulting to its Gemini pool).
 * A window whose reset has passed since the reading starts again empty, so an account that just
 * reset ranks by what it has left, not by the full window its last reading showed.
 */
export function headroomScore(usage: Usage | null | undefined, now = Date.now(), model?: string | null): number {
  const windows = usage
    ? routingWindows(usage.windows, model).map((window) =>
        window.resetsAt && Date.parse(window.resetsAt) <= now ? { ...window, usedPercent: 0 } : window)
    : null;
  const peak = windows ? peakUsage(windows) : null;
  return peak ? peak.usedPercent : 50;
}

/** The 5-hour window: Codex and Antigravity say how long their windows are, Claude's is known by id. */
export function fiveHourWindow(usage: Usage, model?: string | null): UsageWindow | undefined {
  const windows = usage.windows.some((window) => window.id.startsWith("agy-"))
    ? routingWindows(usage.windows, model)
    : usage.windows;
  return windows.find((window) => window.minutes === FIVE_HOUR_MINUTES) ??
    windows.find((window) => window.minutes == null && (window.id === "five_hour" || window.id === "primary" || (window.id.startsWith("agy-") && window.id.endsWith("-5-hour"))));
}

/**
 * Whether the account has used `FIVE_HOUR_GATE_PERCENT` of its 5-hour window, and that window hasn't
 * reset yet. Unknown counts as under the gate.
 */
export function fiveHourGated(usage: Usage | null | undefined, now: number, model?: string | null): boolean {
  const short = usage ? fiveHourWindow(usage, model) : undefined;
  if (!short || !Number.isFinite(short.usedPercent)) return false;
  if (short.resetsAt && Date.parse(short.resetsAt) <= now) return false;
  return short.usedPercent >= FIVE_HOUR_GATE_PERCENT;
}

/** Agents ZeroSub placed on an account that its latest usage reading may not show yet. */
export interface Pacing {
  pendingOf(accountId: string): number;
}

export interface PaceScore {
  /** Projected 5-hour use an hour ahead, plus pending agents. */
  fiveHour: number;
  /** Weekly use against the share of the week that has passed, plus pending agents. */
  weekly: number;
  score: number;
  gated: boolean;
  /** The week has used WEEK_NEARLY_USED_PERCENT or more and hasn't reset. */
  weekHeld: boolean;
}

export function weeklyWindow(usage: Usage, model?: string | null): UsageWindow | undefined {
  const windows = usage.windows.some((window) => window.id.startsWith("agy-"))
    ? routingWindows(usage.windows, model)
    : usage.windows;
  return windows.find((window) => window.minutes === WEEK_MINUTES) ??
    windows.find((window) => window.minutes == null && (window.id === "seven_day" || window.id === "secondary" || (window.id.startsWith("agy-") && window.id.endsWith("-weekly"))));
}

/** Lower is better. Combines the 5-hour projection and the weekly pace; see the README. */
export function paceScore(usage: Usage | null | undefined, pending: number, now: number, model?: string | null): PaceScore {
  const fiveCharge = PENDING_FIVE_HOUR_PERCENT * pending;
  const weekCharge = PENDING_WEEKLY_PERCENT * pending;
  const short = usage ? fiveHourWindow(usage, model) : undefined;
  const long = usage ? weeklyWindow(usage, model) : undefined;
  if (!usage || usage.windows.length === 0 || (!short && !long)) {
    const fiveHour = UNKNOWN_SCORE + fiveCharge;
    return { fiveHour, weekly: 0, score: fiveHour, gated: fiveHour >= FIVE_HOUR_GATE_PERCENT, weekHeld: false };
  }
  const parsed = Date.parse(usage.fetchedAt);
  const fetched = Number.isFinite(parsed) ? Math.min(parsed, now) : now;
  const expired = (window: UsageWindow) => !!window.resetsAt && Date.parse(window.resetsAt) <= now;

  let fiveHour = fiveCharge;
  if (short && Number.isFinite(short.usedPercent) && !expired(short)) {
    const reset = Date.parse(short.resetsAt ?? "");
    if (!Number.isFinite(reset)) fiveHour = short.usedPercent + fiveCharge;
    else {
      const elapsed = Math.max(MIN_FIVE_HOUR_ELAPSED_MS, fetched - (reset - FIVE_HOUR_MS));
      const ahead = Math.min(now + PACE_HORIZON_MS, reset) - fetched;
      fiveHour = short.usedPercent + (short.usedPercent / elapsed) * ahead + fiveCharge;
    }
  }
  let weekly = 0;
  if (long && Number.isFinite(long.usedPercent) && !expired(long)) {
    const reset = Date.parse(long.resetsAt ?? "");
    if (!Number.isFinite(reset)) weekly = long.usedPercent + weekCharge;
    else {
      const share = 1 - (reset - fetched) / WEEK_MS;
      weekly = (long.usedPercent + weekCharge) / Math.min(1, Math.max(MIN_WEEK_SHARE, share));
    }
  }
  return {
    fiveHour,
    weekly,
    score: Math.max(fiveHour, weekly),
    gated: fiveHourGated(usage, now, model) || fiveHour >= FIVE_HOUR_GATE_PERCENT,
    weekHeld: !!long && Number.isFinite(long.usedPercent) && !expired(long) && long.usedPercent >= WEEK_NEARLY_USED_PERCENT,
  };
}

/**
 * How fast an account would have to use its week to use all of it: the weekly % it has left (less
 * agents just placed) per hour until its weekly reset. Higher means more of its week is at risk of
 * resetting unused. Only the account-wide weekly window counts, never one model's. The hours are
 * floored at one 5-hour window, since no account can use its week faster than that window lets it,
 * so a reset minutes away doesn't make the score explode. An account with less than `minLeft` left
 * (`WEEKLY_ROOM_MIN_LEFT_PERCENT` unless given) scores 0. Any reading whose weekly reset is still ahead
 * counts, Claude Code's cached copy too, which is often all an idle account has; `null` when there
 * is none, or its reset has passed.
 */
export function weeklyRoomScore(usage: Usage | null | undefined, pending: number, now: number, minLeft = WEEKLY_ROOM_MIN_LEFT_PERCENT, model?: string | null): number | null {
  const week = usage ? weeklyWindow(usage, model) : undefined;
  if (!week || !Number.isFinite(week.usedPercent) || !week.resetsAt) return null;
  const reset = Date.parse(week.resetsAt);
  if (!Number.isFinite(reset) || reset <= now) return null;
  const left = 100 - week.usedPercent - PENDING_WEEKLY_PERCENT * pending;
  if (left < minLeft) return 0;
  return left / (Math.max(FIVE_HOUR_MS, reset - now) / 3_600_000);
}

/** `paceScore` broken into the parts an account card draws. */
export function paceView(usage: Usage | null | undefined, pending: number, now: number, model?: string | null): PaceView {
  const pace = paceScore(usage, pending, now, model);
  const short = usage ? fiveHourWindow(usage, model) : undefined;
  const long = usage ? weeklyWindow(usage, model) : undefined;
  const expired = (window: UsageWindow) => !!window.resetsAt && Date.parse(window.resetsAt) <= now;
  const used = (window: UsageWindow | undefined) =>
    window && Number.isFinite(window.usedPercent) ? (expired(window) ? 0 : window.usedPercent) : null;
  const parsed = usage ? Date.parse(usage.fetchedAt) : Number.NaN;
  const fetched = Number.isFinite(parsed) ? Math.min(parsed, now) : now;
  const weekReset = long?.resetsAt ? Date.parse(long.resetsAt) : Number.NaN;
  const weekElapsed =
    long && Number.isFinite(long.usedPercent) && !expired(long) && Number.isFinite(weekReset)
      ? Math.min(100, Math.max(0, (1 - (weekReset - fetched) / WEEK_MS) * 100))
      : null;
  return {
    fiveHourUsed: used(short),
    fiveHourProjected: pace.fiveHour,
    pendingFiveHour: PENDING_FIVE_HOUR_PERCENT * pending,
    weeklyUsed: used(long),
    pendingWeekly: PENDING_WEEKLY_PERCENT * pending,
    weekElapsed,
    pending,
    gated: pace.gated,
  };
}

/**
 * The usable account with the most room: one under the 5-hour gate before one past it (by peak alone,
 * an account at 81% of its 5 hours beats one at 88% of its week, and runs out minutes later), then
 * the lowest peak, preferring the default, then the CLI login, on ties. An account with a full window
 * that caps it ranks last, gate or not, though it's usable: its limit lifted at the 5-hour reset with
 * its week still full, say, or ChatGPT credits keep it going. With `pacing`, an account that has used
 * `WEEK_NEARLY_USED_PERCENT` of its week ranks behind the rest, like one past the 5-hour gate.
 *
 * The user's order (`StoredAccount.priority`) comes before the gate and the room left: of the accounts
 * without a full window, the lowest number wins, and unnumbered ones follow. With no numbers set the
 * order is the one above.
 *
 * With `paidFallback` (the `paidApiFallback` preference), a usable paid API account (`isPaidStandIn`)
 * is chosen once no subscription account can stand in; without it, never.
 *
 * With `weeklyRoom` (a new Claude agent, see `chooseAccount`), the accounts outside the 5-hour gate
 * rank by `weeklyRoomScore` first, highest first, and the usual ranking breaks ties. Only when every
 * candidate has a weekly reading: an account without one could be the one most at risk, so a guess
 * isn't made, and the usual ranking decides alone.
 */
/** `StoredAccount.priority` of an account without one: after every numbered account. */
const UNRANKED = 10;

export function mostAvailable(
  state: StoredState,
  family: Family,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
  exclude: ReadonlySet<string> = new Set(),
  paidFallback = false,
  pacing?: Pacing,
  model?: string | null,
  weeklyRoom = false,
): StoredAccount | undefined {
  const preferred = defaultAccount(state, family)?.id;
  const open = accountsOf(state, family).filter((account) => !exclude.has(account.id));
  const subscriptions = open.filter((account) => canStandIn(account, now, model, usageOf(account.id)));
  const candidates =
    subscriptions.length > 0 || !paidFallback ? subscriptions : open.filter((account) => isPaidStandIn(account, paidFallback) && isUsable(account, now, model, usageOf(account.id)));
  const pendingOf = (account: StoredAccount) => pacing?.pendingOf(account.id) ?? 0;
  const rooms = weeklyRoom ? candidates.map((account) => weeklyRoomScore(usageOf(account.id), pendingOf(account), now, undefined, model)) : [];
  const byRoom = rooms.length > 0 && rooms.every((room) => room !== null);
  const rank = (account: StoredAccount) => {
    const usage = usageOf(account.id);
    const score = headroomScore(usage, now, model);
    const pace = pacing ? paceScore(usage, pendingOf(account), now, model) : undefined;
    // Held back (a full window, past the 5-hour gate, or the week nearly used): it never ranks by its
    // week, so one about to run out doesn't win on it; these go by the room left, as without it.
    const held = score >= 100 || (pace ? pace.gated || pace.weekHeld : fiveHourGated(usage, now, model));
    return [
      score >= 100 ? 1 : 0,
      account.priority ?? UNRANKED,
      // Only accounts without a full window rank by the gate: full ones go by the room left, gate or not.
      score >= 100 ? 0 : (pace ? pace.gated || pace.weekHeld : fiveHourGated(usage, now, model)) ? 1 : 0,
      byRoom && !held ? -(weeklyRoomScore(usage, pendingOf(account), now, undefined, model) ?? 0) : 0,
      pace ? pace.score : score,
      account.id === preferred ? 0 : 1,
      account.kind === "main" ? 0 : 1,
      Date.parse(account.createdAt) || 0,
    ];
  };
  candidates.sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    for (let index = 0; index < left.length; index += 1) {
      const delta = (left[index] ?? 0) - (right[index] ?? 0);
      if (delta !== 0) return delta;
    }
    return 0;
  });
  return candidates[0];
}

/**
 * A subscription account at a usage-window limit (5-hour or weekly) whose latest reading shows a
 * banked reset it can spend right now. With `autoRedeem` on, a new agent opens on it rather than on
 * a paid stand-in: its first turn hits the limit and spends the reset, as it would with paid fallback
 * off. Signed-out, disabled and budget-limited accounts never count, nor does any API account or
 * login on an API key. Preferred: the user's order (`priority`), the default, then the CLI login,
 * then the most resets left.
 */
export function withBankedReset(
  state: StoredState,
  family: Family,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
): StoredAccount | undefined {
  const preferred = defaultAccount(state, family)?.id;
  const left = (account: StoredAccount) => usageOf(account.id)?.resets?.available ?? 0;
  return accountsOf(state, family)
    .filter((account) => account.family !== "pi" && account.auth !== "api" && !onCodexApiKey(account) && !isLastResort(account) &&
      account.signedIn && !account.disabled && account.limitKind === "window" && isLimited(account, now))
    .filter((account) => {
      const usage = usageOf(account.id);
      const resets = usage?.resets;
      return !quotaCeilingHit(account, usage, now, null) && !!resets && resets.available > 0 && resets.usableNow;
    })
    .sort((a, b) =>
      (a.priority ?? UNRANKED) - (b.priority ?? UNRANKED) ||
      (a.id === preferred ? 0 : 1) - (b.id === preferred ? 0 : 1) ||
      (a.kind === "main" ? 0 : 1) - (b.kind === "main" ? 0 : 1) ||
      left(b) - left(a))[0];
}

/**
 * Prefer a weekly reset within a day only when every usable account has fresh, complete usage. Of
 * those, the user's order (`priority`) first, then the soonest reset.
 */
function soonestWeeklyReset(state: StoredState, family: Family, usageOf: RouteInput["usageOf"], now: number): StoredAccount | undefined {
  // An API account, or a login on an API key, has no plan windows, and is never preferred for a reset coming up.
  const candidates = accountsOf(state, family).filter((account) => isUsable(account, now, null, usageOf(account.id)) && account.auth !== "api" && !onCodexApiKey(account));
  const readings = candidates.map((account) => ({ account, usage: usageOf(account.id) }));
  const complete = readings.every(({ usage }) => {
    if (!usage || usage.error || usage.cached) return false;
    const age = now - Date.parse(usage.fetchedAt);
    const short = usage.windows.find((window) => window.minutes === FIVE_HOUR_MINUTES);
    const weekly = usage.windows.find((window) => window.minutes === WEEK_MINUTES);
    return Number.isFinite(age) && age >= 0 && age <= FRESH_READING_MS && !!short && !!weekly &&
      [short, weekly].every((window) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0 &&
        window.usedPercent <= 100 && window.resetsAt !== null && Date.parse(window.resetsAt) > now);
  });
  if (!complete) return undefined;
  return readings.filter(({ usage }) => {
    const weekly = usage!.windows.find((window) => window.minutes === WEEK_MINUTES)!;
    return usage!.windows.every((window) => window.usedPercent <= NEAR_RESET_MAX_USED_PERCENT) &&
      Date.parse(weekly.resetsAt!) - now <= NEAR_RESET_MS;
  }).sort((a, b) => (a.account.priority ?? UNRANKED) - (b.account.priority ?? UNRANKED) ||
    Date.parse(a.usage!.windows.find((window) => window.minutes === WEEK_MINUTES)!.resetsAt!) -
    Date.parse(b.usage!.windows.find((window) => window.minutes === WEEK_MINUTES)!.resetsAt!))[0]?.account;
}

export interface RouteInput {
  agentId: string;
  family: Family;
  reason: "create" | "resume" | "refresh" | "import";
  now: number;
  autoSwitch: boolean;
  balanceNewAgents: boolean;
  /**
   * Whether an existing conversation can open on a different account. When it can't (Codex), a
   * thread stays on the account it started on, and only brand-new agents are balanced or rerouted.
   */
  portable: boolean;
  /**
   * Conversations aren't stored in a shared folder (`portable: false`), but ZeroSub can transfer
   * them between accounts on open/reload (Antigravity SQLite snapshot + brain sync). Lets routing
   * follow default and swap limited/disabled/signed-out accounts without force-pinning `"thread"`.
   */
  transferable?: boolean;
  usageOf(accountId: string): Usage | null | undefined;
  /**
   * The account the agent's session runs on now. When the account it's routed to has to be skipped
   * and this one can stand in, the agent stays on it rather than following whichever account ranks
   * first at the moment, which would move it again each time two accounts swap places.
   */
  current?: string;
  /** A paid API account may stand in once every subscription account is out (`paidApiFallback`). */
  paidFallback?: boolean;
  /**
   * The `paidApiFallback` preference itself, which decides whether a Claude API key is a paid
   * stand-in at all (see `isPaidStandIn`); `paidFallback` when left out. `paidFallback` may be off
   * for one agent (Claude's Auto mode, which Bedrock can't run) while the key it's on still is one.
   */
  paidApi?: boolean;
  /**
   * Banked resets are spent when every account is out (`autoRedeem`). With it, a new agent opens on a
   * limited subscription with a usable reset before a paid stand-in (see `withBankedReset`).
   */
  autoRedeem?: boolean;
  /**
   * The account named for this agent when it was created (`ACCOUNT_METADATA_KEY` in its metadata):
   * chosen in its composer before it existed. Only a new agent without an account takes it.
   */
  requested?: string;
  /**
   * Whether this session may take the one-time "next new agent" pick: one the user's own agents
   * open, not Paseo's helpers (see `takesNextPick` in service.ts). Only a new agent takes it.
   */
  allowNextPick?: boolean;
  /** Agents recently placed on an account; only read while `balanceNewAgents` is on. */
  pendingOf?(accountId: string): number;
  /**
   * The model the agent runs, when known. A limit of that model's own window keeps the agent off the
   * account; without it only limits of the whole account count.
   */
  model?: string | null;
}

export interface RouteDecision {
  account: StoredAccount;
  /** A binding to persist so the agent stays where it was routed. */
  bind: Binding | null;
  /** Why the preferred account was skipped, if it was. */
  skipped: { account: StoredAccount; why: "limited" | "signed_out" | "disabled" } | null;
  /**
   * The "next new agent" pick routing looked at, to be cleared: it's spent whether the agent starts
   * on its account or that account couldn't take it.
   */
  nextPick?: NextAgentPick;
}

/**
 * Which account a session opens on: the agent's own binding, else (for a new agent) the account
 * named for it or the one-time pick, else (for balanced new agents) the
 * roomiest account, else the default (the CLI login for an existing Codex thread ZeroSub never
 * routed). An exhausted or signed-out choice is swapped for the roomiest usable account when
 * automatic switching is on — for new agents always, and for existing ones only when their
 * conversation can move between accounts. A disabled choice is always swapped,
 * and the agent keeps its own binding so it returns once the account is enabled again. An agent
 * already running on a usable stand-in keeps it (see `RouteInput.current`).
 */
export function chooseAccount(state: StoredState, input: RouteInput): RouteDecision | null {
  const accounts = accountsOf(state, input.family);
  if (accounts.length === 0) return null;
  const at = new Date(input.now).toISOString();
  const fresh = input.reason === "create";
  const pacing: Pacing | undefined = input.balanceNewAgents
    ? { pendingOf: (id) => input.pendingOf?.(id) ?? 0 }
    : undefined;

  // Whether an account is a paid stand-in, by the preference rather than this one choice's `paidFallback`.
  const paidApi = input.paidApi ?? input.paidFallback ?? false;
  const standIn = (candidate: StoredAccount) => isPaidStandIn(candidate, paidApi);

  const binding = state.bindings[input.agentId];
  const bound = findAccount(state, binding?.accountId);
  let account = bound && bound.family === input.family ? bound : undefined;
  let bind: Binding | null = null;
  // A paid stand-in (Bedrock) that ZeroSub bound the agent to by itself (a ChatGPT chat continued on
  // Claude while every subscription was out) only holds it until a subscription account can take it:
  // one with room, or, with `autoRedeem`, a limited one with a banked reset to spend. Then the agent
  // routes as an unbound one would, and alignment takes it off the bill. One the user put there stays.
  // A binding marked as a stand-in's is let go of the same way after the setting is turned off.
  if (
    account && binding?.source === "auto" && input.portable && (standIn(account) || binding.standIn === true) &&
    (accounts.some((other) => canStandIn(other, input.now, input.model, input.usageOf(other.id))) || (input.autoRedeem && withBankedReset(state, input.family, input.usageOf, input.now)))
  ) {
    account = undefined;
  }

  // The account named for this very agent outranks the pick, which waits for an agent that names
  // none. One that can't take the agent is passed over, and the agent routes as usual.
  const takes = (candidate: StoredAccount | undefined): candidate is StoredAccount =>
    candidate?.family === input.family && candidate.signedIn && !candidate.disabled && !(input.autoSwitch && isLimitedFor(candidate, input.now, input.model, input.usageOf(candidate.id)));
  const requested = !account && fresh ? findAccount(state, input.requested) : undefined;
  if (takes(requested)) {
    account = requested;
    bind = { accountId: requested.id, source: "user", at };
  }

  // A pick whose account can't take the agent (at its limit, signed out, disabled, removed) is spent
  // all the same, and the agent routes as usual: kept, it would send every new agent to whichever
  // account stands in for its own until it expires.
  const nextPick = !account && fresh && input.allowNextPick ? (state.nextAgent?.[input.family] ?? undefined) : undefined;
  if (nextPick && Date.parse(nextPick.until) > input.now) {
    const picked = findAccount(state, nextPick.accountId);
    if (takes(picked)) {
      account = picked;
      bind = { accountId: picked.id, source: "user", at };
    }
  }
  const preferred = defaultAccount(state, input.family);
  // A gateway-only model may be absent on Google's login. Respect an explicitly chosen
  // Antigravity gateway default before balancing across the subscription accounts.
  const gatewayDefault = input.family === "antigravity" && preferred?.auth === "api" && state.defaults.antigravity === preferred.id;
  if (!account && fresh && input.balanceNewAgents && accounts.length > 1 && !gatewayDefault) {
    const ranked = mostAvailable(state, input.family, input.usageOf, input.now, new Set(), input.paidFallback, pacing, input.model);
    const near = input.family === "codex" ? soonestWeeklyReset(state, input.family, input.usageOf, input.now) : undefined;
    // The order comes first: a reset coming up only chooses between accounts with the same number.
    const nearReset = near && (near.priority ?? UNRANKED) <= (ranked?.priority ?? UNRANKED) ? near : undefined;
    // A new Claude agent goes where the most of a week would otherwise reset unused (see
    // `weeklyRoomScore`), if that's more than the usual pick's own, counted without the 20% it needs:
    // under that, an account can't win on its week, but isn't passed over for one with less at risk.
    // It says so only when that changed the pick.
    const weeklyRoom = input.family === "claude" && !nearReset
      ? mostAvailable(state, input.family, input.usageOf, input.now, new Set(), input.paidFallback, pacing, input.model, true)
      : undefined;
    const rate = (candidate: StoredAccount) => weeklyRoomScore(input.usageOf(candidate.id), input.pendingOf?.(candidate.id) ?? 0, input.now, 0) ?? 0;
    const byWeek = weeklyRoom && ranked && rate(weeklyRoom) > rate(ranked) ? weeklyRoom : undefined;
    account = nearReset ?? byWeek ?? ranked;
    // A banked reset is free, so it goes before a paid stand-in, as it does when a turn hits a limit.
    if (account && standIn(account) && input.autoRedeem) {
      account = withBankedReset(state, input.family, input.usageOf, input.now) ?? account;
    }
    // An agent that can move isn't bound to a paid stand-in (Bedrock): it's only there until a
    // subscription account has room. A thread that can't move (Azure's) is, as it lives there.
    if (account && !(input.portable && standIn(account))) {
      const selectionReason = nearReset ? "weekly_reset" : account.id === byWeek?.id ? "weekly_room" : "headroom";
      bind = { accountId: account.id, source: "balance", at, selectionReason };
    }
  }
  const movable = input.portable || input.transferable === true;
  if (!account) {
    // An existing Codex thread ZeroSub never routed (imported from the user's own CLI, or started
    // while ZeroSub was off) ran on the CLI login, so it belongs to that login: on any other account
    // its encrypted reasoning can't be read. Only a brand-new agent follows the default.
    const session = state.sessions[input.agentId];
    const unrouted = !movable && !fresh && !session ? mainAccount(state, input.family) : undefined;
    if (input.family === "antigravity" && !fresh) {
      if (!movable) {
        // A CLI conversation may predate ZeroSub and its account row. Leave the
        // original launch environment in place instead of opening it on a gateway.
        const previous = session ? findAccount(state, session.accountId) : unrouted;
        if (previous?.family !== input.family) return null;
        account = previous;
      } else if (!session && preferred?.auth === "api" && !mainAccount(state, "antigravity")) {
        // Never move an unrouted pre-ZeroSub CLI conversation onto a gateway when no CLI login exists.
        return null;
      }
    }
    account ??= unrouted ?? preferred;
    // A thread that can't move is pinned to the account it first opened on.
    if (account && !movable) bind = { accountId: account.id, source: "thread", at };
    // A new Antigravity agent created on a gateway retains a binding so closing and resuming it
    // stays on the gateway instead of matching the unrouted pre-ZeroSub CLI guard above.
    else if (account && input.family === "antigravity" && fresh && account.auth === "api") bind = { accountId: account.id, source: "auto", at };
  }
  if (!account) return null;

  let skipped: RouteDecision["skipped"] = null;
  const why = !account.signedIn ? "signed_out" : account.disabled ? "disabled" : isLimitedFor(account, input.now, input.model, input.usageOf(account.id)) ? "limited" : null;
  const mayMove = fresh || movable;
  // Pinned with `allowLimited`: the agent runs on this account past its limit on purpose.
  const keepLimited = why === "limited" && account === bound && keepsPastLimit(account, binding, input.now, input.model, input.usageOf(account.id));
  if (why && mayMove && !keepLimited && (input.autoSwitch || why !== "limited")) {
    const staying = findAccount(state, input.current);
    // A paid stand-in is only kept while no subscription account could take over from it.
    const keeps = (stand: StoredAccount) =>
      !standIn(stand) || !accountsOf(state, input.family).some((other) => other.id !== account!.id && canStandIn(other, input.now, input.model, input.usageOf(other.id)));
    const stays = (stand: StoredAccount) => {
      const usage = input.usageOf(stand.id);
      return canStandIn(stand, input.now, input.model, usage) ||
        (standIn(stand) && isUsable(stand, input.now, input.model, usage));
    };
    let alternative =
      staying && staying.family === input.family && staying.id !== account.id && stays(staying) && keeps(staying)
        ? staying
        : mostAvailable(state, input.family, input.usageOf, input.now, new Set([account.id]), input.paidFallback, pacing, input.model);
    // Before a paid stand-in, a limited subscription with a usable banked reset: the account itself
    // (it stays, and its first turn spends the reset) or another one.
    if (alternative && standIn(alternative) && input.autoRedeem) {
      const banked = withBankedReset(state, input.family, input.usageOf, input.now);
      if (banked) alternative = banked.id === account.id ? undefined : banked;
    }
    if (alternative) {
      skipped = { account, why };
      account = alternative;
      // A thread that can't move lives where it starts. Otherwise a disabled account keeps its
      // agents' bindings, so they return when it's enabled again; a limit re-pins them, except onto
      // a paid stand-in (Bedrock), which they leave again once a subscription account has room.
      bind =
        !movable
          ? { accountId: alternative.id, source: "thread", at }
          : why === "disabled" || standIn(alternative)
            ? null
            : { accountId: alternative.id, source: "auto", at };
    }
  }
  return { account, bind, skipped, nextPick };
}

/** Recheck a fresh Codex route with the catalogs read under its candidate logins. */
export function chooseCodexAccount(
  state: StoredState,
  input: RouteInput,
  catalogs: ReadonlyMap<string, ReadonlySet<string>>,
): RouteDecision | null {
  const route = chooseAccount(state, input);
  const model = input.model;
  if (!route || !model || catalogs.get(route.account.id)?.has(model) !== false) return route;

  // A deliberate account choice must report the mismatch instead of moving the new conversation.
  if (route.bind?.source === "user" || state.bindings[input.agentId]?.accountId === route.account.id) {
    throw new CodexModelUnavailable(model, route.account.label);
  }
  const accounts = state.accounts.filter((account) => catalogs.get(account.id)?.has(model));
  const alternate = chooseAccount({ ...state, accounts }, input);
  if (alternate && canStandIn(alternate.account, input.now, model, input.usageOf(alternate.account.id))) {
    return alternate;
  }
  throw new CodexModelUnavailable(model, route.account.label);
}

export class CodexModelUnavailable extends Error {
  constructor(model: string, account: string) {
    super(`Codex model "${model}" is unavailable on "${account}". Choose a model that account offers, or select an eligible account that offers "${model}".`);
  }
}

/** The account an agent is routed to right now, without side effects (for display). */
export function effectiveAccountId(state: StoredState, agentId: string, family: Family): string | undefined {
  const bound = findAccount(state, state.bindings[agentId]?.accountId);
  if (bound && bound.family === family) return bound.id;
  return defaultAccount(state, family)?.id;
}
