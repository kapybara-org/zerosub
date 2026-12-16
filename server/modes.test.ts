import { describe, expect, it } from "vitest";
import { equivalentMode, withinMode } from "./modes";

// As Paseo 0.9.1 lists them.
const CLAUDE = [
  { id: "plan", colorTier: "planning" },
  { id: "default", colorTier: "safe" },
  { id: "acceptEdits", colorTier: "moderate" },
  { id: "auto", colorTier: "moderate" },
  { id: "bypassPermissions", colorTier: "dangerous" },
];
const CODEX = [
  { id: "auto", colorTier: "moderate" },
  { id: "auto-review", colorTier: "moderate" },
  { id: "full-access", colorTier: "dangerous" },
];

describe("equivalentMode", () => {
  it("keeps the same permission tier across providers", () => {
    expect(equivalentMode(CLAUDE, "bypassPermissions", CODEX)).toBe("full-access");
    expect(equivalentMode(CLAUDE, "acceptEdits", CODEX)).toBe("auto");
    expect(equivalentMode(CODEX, "full-access", CLAUDE)).toBe("bypassPermissions");
    expect(equivalentMode(CODEX, "auto-review", CLAUDE)).toBe("acceptEdits");
  });

  it("never picks a more permissive mode than the original had", () => {
    expect(equivalentMode(CLAUDE, "plan", CODEX)).toBeNull();
    expect(equivalentMode(CLAUDE, "default", CODEX)).toBeNull();
  });

  it("falls back to a more careful tier when the same one is missing", () => {
    expect(equivalentMode(CODEX, "full-access", CLAUDE.filter((mode) => mode.colorTier !== "dangerous"))).toBe("acceptEdits");
  });

  it("refuses to guess an unknown mode", () => {
    expect(equivalentMode(CLAUDE, null, CODEX)).toBeNull();
    expect(equivalentMode(CLAUDE, "mystery", CODEX)).toBeNull();
    expect(equivalentMode([{ id: "x" }], "x", CODEX)).toBeNull();
  });

  it("lets a preferred mode win a tie at the tier it picks", () => {
    expect(equivalentMode(CODEX, "auto-review", CLAUDE, "auto")).toBe("auto");
    expect(equivalentMode(CODEX, "full-access", CLAUDE.filter((mode) => mode.colorTier !== "dangerous"), "auto")).toBe("auto");
    // Listed first or not, as long as it's at that tier.
    expect(equivalentMode(CODEX, "auto-review", [...CLAUDE].reverse(), "auto")).toBe("auto");
  });

  it("never changes the tier for a preferred mode", () => {
    expect(equivalentMode(CODEX, "full-access", CLAUDE, "auto")).toBe("bypassPermissions");
    expect(equivalentMode(CLAUDE, "default", CLAUDE, "auto")).toBe("default");
    expect(equivalentMode(CLAUDE, "plan", CLAUDE, "auto")).toBe("plan");
    expect(equivalentMode(CLAUDE, "plan", CODEX, "auto")).toBeNull();
    // One Paseo ranks looser than the tier picked is never taken.
    const looserAuto = CLAUDE.map((mode) => (mode.id === "auto" ? { ...mode, colorTier: "dangerous" } : mode));
    expect(equivalentMode(CODEX, "auto-review", looserAuto, "auto")).toBe("acceptEdits");
  });

  it("falls back to the first listed when the preferred mode isn't at that tier", () => {
    expect(equivalentMode(CODEX, "auto-review", CLAUDE.filter((mode) => mode.id !== "auto"), "auto")).toBe("acceptEdits");
    expect(equivalentMode(CODEX, "auto-review", CLAUDE, "mystery")).toBe("acceptEdits");
    expect(equivalentMode(CODEX, "auto-review", CLAUDE, null)).toBe("acceptEdits");
  });
});

describe("withinMode", () => {
  it("accepts the same or a more careful tier and refuses a broader or unknown one", () => {
    expect(withinMode(CLAUDE, "bypassPermissions", CODEX, "full-access")).toBe(true);
    expect(withinMode(CLAUDE, "bypassPermissions", CODEX, "auto")).toBe(true);
    expect(withinMode(CLAUDE, "plan", CODEX, "auto")).toBe(false);
    expect(withinMode(CLAUDE, "acceptEdits", CODEX, "full-access")).toBe(false);
    expect(withinMode(CLAUDE, "bypassPermissions", CODEX, "mystery")).toBe(false);
    expect(withinMode(CLAUDE, "mystery", CODEX, "auto")).toBe(false);
  });
});
