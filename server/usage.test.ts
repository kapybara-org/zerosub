import { describe, expect, it } from "vitest";
import { UsageSchema, type Usage } from "../shared/model";
import { SwitchGuard } from "./switch-guard";
import { mergeUsage, retryDelayMs, showLimit } from "./usage";

const reading = (patch: Partial<Usage> = {}): Usage => ({
  fetchedAt: "2026-09-23T08:00:00.000Z",
  windows: [
    { id: "five_hour", label: "5-hour", usedPercent: 92, resetsAt: "2026-09-23T08:10:00.000Z" },
    { id: "seven_day", label: "Weekly", usedPercent: 9, resetsAt: "2026-09-29T20:00:00.000Z" },
    { id: "weekly_fable", label: "Weekly · Fable", usedPercent: 0, resetsAt: "2026-09-29T20:00:00.000Z" },
  ],
  error: null,
  cached: false,
  resets: null,
  credits: null,
  ...patch,
});

describe("showLimit", () => {
  it("fills the window that resets when the limit notice says", () => {
    const shown = showLimit(reading(), "2026-09-23T08:10:00.000Z");
    expect(shown.windows.map((window) => window.usedPercent)).toEqual([100, 9, 0]);
  });

  it("picks the fullest of windows resetting together", () => {
    const shown = showLimit(reading(), "2026-09-29T20:00:00.000Z");
    expect(shown.windows.map((window) => window.usedPercent)).toEqual([92, 100, 0]);
  });

  it("leaves the reading alone when no window matches or the time is unknown", () => {
    expect(showLimit(reading(), "2026-09-25T00:00:00.000Z")).toEqual(reading());
    expect(showLimit(reading(), null)).toEqual(reading());
  });
});

describe("extra usage in usage.json", () => {
  const extra = { enabled: true, spend: 12, limit: null, currency: "USD" };

  it("is kept from a live read when Claude Code's cached copy comes in after it", () => {
    const live = reading({ extraUsage: extra });
    const cachedNewer = reading({ fetchedAt: "2026-09-23T08:05:00.000Z", cached: true });
    expect(mergeUsage(live, cachedNewer).extraUsage).toEqual(extra);
    const off = { ...extra, enabled: false };
    expect(mergeUsage(live, reading({ fetchedAt: "2026-09-23T08:05:00.000Z", extraUsage: off })).extraUsage).toEqual(off);
  });

  it("round-trips through the saved shape, and readings saved before it still load", () => {
    expect(UsageSchema.parse(JSON.parse(JSON.stringify(reading({ extraUsage: extra })))).extraUsage).toEqual(extra);
    expect(UsageSchema.parse(JSON.parse(JSON.stringify(reading()))).extraUsage).toBeUndefined();
    expect(UsageSchema.parse({ ...reading(), extraUsage: { enabled: false } }).extraUsage).toEqual({
      enabled: false, spend: null, limit: null, currency: null,
    });
  });
});

describe("mergeUsage", () => {
  it("keeps the last windows through a failed or rate-limited refresh", () => {
    const merged = mergeUsage(reading(), reading({ fetchedAt: "2026-09-23T08:05:00.000Z", windows: [], error: "offline" }));
    expect(merged.windows).toHaveLength(3);
    expect(merged.error).toBe("offline");
    expect(merged.fetchedAt).toBe("2026-09-23T08:00:00.000Z");
  });

  it("only lets the CLI's cached copy replace an older reading", () => {
    const older = reading({ fetchedAt: "2026-09-23T07:00:00.000Z", cached: true });
    expect(mergeUsage(reading(), older)).toEqual(reading());
    const newer = reading({ fetchedAt: "2026-09-23T08:30:00.000Z", cached: true });
    expect(mergeUsage(reading(), newer)).toBe(newer);
    expect(mergeUsage(undefined, older)).toBe(older);
  });

  it("says a refresh was rate limited when Claude Code's older cached copy came back in its place", () => {
    const limited = reading({ fetchedAt: "2026-09-23T07:00:00.000Z", cached: true, error: "Rate limited by Anthropic." });
    const shown = mergeUsage(reading(), limited);
    // The last live windows stay up, read when they were, but no longer pass for current.
    expect(shown).toEqual({ ...reading(), error: "Rate limited by Anthropic." });
    // A later refresh that isn't turned down says nothing of it, whether it gets through or not.
    expect(mergeUsage(shown, reading({ fetchedAt: "2026-09-23T07:30:00.000Z", cached: true })).error).toBeNull();
    expect(mergeUsage(shown, reading({ fetchedAt: "2026-09-23T09:00:00.000Z" })).error).toBeNull();
  });
});

describe("retryDelayMs", () => {
  it("reads seconds and dates, within sane bounds", () => {
    const now = Date.parse("2026-09-23T08:00:00Z");
    expect(retryDelayMs("120", now)).toBe(120_000);
    expect(retryDelayMs("1", now)).toBe(30_000);
    expect(retryDelayMs("86400", now)).toBe(6 * 60 * 60_000);
    expect(retryDelayMs("Wed, 23 Sep 2026 08:05:00 GMT", now)).toBe(5 * 60_000);
    expect(retryDelayMs(null, now)).toBe(2 * 60_000);
    expect(retryDelayMs("soon", now)).toBe(2 * 60_000);
  });

  it("waits the whole hour Anthropic asks for, rather than asking again halfway through it", () => {
    const now = Date.parse("2026-09-23T08:00:00Z");
    expect(retryDelayMs("3600", now)).toBe(60 * 60_000);
    expect(retryDelayMs("Wed, 23 Sep 2026 09:00:00 GMT", now)).toBe(60 * 60_000);
  });
});

describe("SwitchGuard", () => {
  it("counts only moves that happened, within the window", () => {
    const guard = new SwitchGuard(2, 10_000);
    expect(guard.allows("a", 0)).toBe(true);
    guard.note("a", 0);
    guard.note("a", 1_000);
    expect(guard.allows("a", 2_000)).toBe(false);
    expect(guard.allows("b", 2_000)).toBe(true);
    expect(guard.allows("a", 10_500)).toBe(true);
    guard.forget("a");
    expect(guard.allows("a", 2_000)).toBe(true);
  });
});
