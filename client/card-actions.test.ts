import { describe, expect, it } from "vitest";
import type { AccountView } from "../shared/model";
import { cardActions, inOrder, claudeCardDetails, offersSignOut, removeText, splitCardActions } from "./card-actions";

type CardAccount = Parameters<typeof cardActions>[0];

const claude: CardAccount = {
  family: "claude",
  kind: "managed",
  auth: "subscription",
  plan: null,
  status: "ready",
  disabled: false,
  isDefault: false,
  nextAgentUntil: null,
  apiEditable: false,
  proxyEditable: true,
  azure: null,
  bedrock: null,
};
const pi: CardAccount = { ...claude, family: "pi", auth: "api", apiEditable: true };

describe("an account card's buttons", () => {
  it("only offers Mark as available when the quota ceiling allows it", () => {
    expect(cardActions({ ...claude, status: "limited" })).toContain("clear");
    expect(cardActions({ ...claude, status: "limited", ceilingHit: true })).not.toContain("clear");
  });

  it("offers Disable on an account another one can stand in for", () => {
    expect(cardActions(claude)).toContain("toggle");
    expect(cardActions({ ...claude, family: "codex" })).toContain("toggle");
  });

  it("offers no Disable on a Pi account, which nothing would stand in for, but still Enable on one disabled before", () => {
    expect(cardActions(pi)).not.toContain("toggle");
    expect(cardActions({ ...pi, kind: "main", auth: "subscription", apiEditable: false })).not.toContain("toggle");
    expect(cardActions({ ...pi, disabled: true })).toContain("toggle");
    expect(cardActions({ ...pi, status: "disabled" } as AccountView)).toContain("toggle");
  });

  it("offers Next new agent on an account that can take agents, and Cancel on a waiting pick whatever its account has become", () => {
    expect(cardActions(claude)).toContain("next");
    expect(cardActions(pi)).toContain("next");
    expect(cardActions({ ...claude, status: "signed_out" })).not.toContain("next");
    expect(cardActions({ ...claude, disabled: true })).not.toContain("next");
    const waiting = new Date(Date.now() + 60_000).toISOString();
    expect(cardActions({ ...claude, status: "signed_out", nextAgentUntil: waiting })).toContain("next");
    expect(cardActions({ ...claude, disabled: true, nextAgentUntil: waiting })).toContain("next");
  });
});

describe("an AWS Bedrock account's card", () => {
  const bedrock = { ...claude, auth: "api" as const, bedrock: {} as NonNullable<AccountView["bedrock"]> };

  it("opens its own settings form, not the API key one, and has no usage to refresh", () => {
    const keys = cardActions(bedrock);
    expect(keys).toContain("bedrock");
    expect(keys).not.toContain("api");
    expect(keys).not.toContain("usage");
  });

  it("says Remove deletes its folder and AWS settings, and its agents move to the default", () => {
    const text = removeText({ family: "claude", auth: "api", home: "/h", externalHome: false, launcher: null, azure: null, bedrock: bedrock.bedrock });
    expect(text.body).toBe(
      "This deletes the account's folder on this machine, with its AWS settings (and access key, if it has one) and its token counts. Agents using it move to the default account; their conversations are kept.",
    );
    expect(text.tooltip).toBe("Delete its AWS settings; its agents move to the default");
  });
});

describe("an added Claude account's sessions button", () => {
  it("is offered where the server says whether they're shared, and nowhere else", () => {
    expect(cardActions({ ...claude, sessionsShared: false })).toContain("sessions");
    expect(cardActions({ ...claude, sessionsShared: true })).toContain("sessions");
    expect(cardActions({ ...claude, sessionsShared: null })).not.toContain("sessions");
    expect(cardActions(claude)).not.toContain("sessions");
  });
});

describe("a ChatGPT account's Fast mode button", () => {
  const codex: CardAccount = { ...claude, family: "codex", proxyEditable: false };

  it("is offered on a subscription account, and on no other account", () => {
    expect(cardActions(codex)).toContain("fast");
    expect(cardActions({ ...codex, auth: "api", apiEditable: true })).not.toContain("fast");
    expect(cardActions({ ...codex, kind: "main", plan: "API key" })).not.toContain("fast");
    expect(cardActions({ ...codex, auth: "api", azure: {} as NonNullable<AccountView["azure"]> })).not.toContain("fast");
    expect(cardActions(claude)).not.toContain("fast");
    expect(cardActions(pi)).not.toContain("fast");
    expect(cardActions({ ...codex, family: "grok" })).not.toContain("fast");
    expect(cardActions({ ...codex, family: "cursor" })).not.toContain("fast");
  });
});

describe("a card's details and Remove dialog with Grok and Cursor", () => {
  const removable = (family: AccountView["family"], extra: Partial<AccountView> = {}) =>
    ({ family, kind: "managed", auth: "subscription", label: "Work", home: `/p/homes/${family}-a`, externalHome: false, launcher: null, ...extra }) as AccountView;

  it("offers Grok and Cursor accounts no usage, key or proxy button", () => {
    for (const family of ["grok", "cursor"] as const) {
      const keys = cardActions({ ...claude, family, proxyEditable: false });
      expect(keys).toEqual(expect.arrayContaining(["next", "default", "toggle", "rename", "remove"]));
      expect(keys).not.toContain("usage");
      expect(keys).not.toContain("api");
      expect(keys).not.toContain("proxy");
    }
  });

  it("says agents move only for families whose conversations can move", () => {
    for (const family of ["claude", "pi"] as const) {
      expect(removeText(removable(family)).body).toContain("their conversations are kept");
      expect(removeText(removable(family)).tooltip).toContain("its agents move to the default");
    }
    for (const family of ["codex", "grok", "cursor"] as const) {
      const { body, tooltip } = removeText(removable(family));
      expect(body).not.toContain("their conversations are kept");
      expect(body).toContain("conversations on it can't move");
      expect(tooltip).not.toContain("agents move");
    }
    expect(removeText(removable("cursor")).body).toContain("Existing Cursor conversations");
  });

  it("names ZeroSub and keeps an outside folder", () => {
    const outside = removeText(removable("claude", { externalHome: true, home: "/x/claude-work", launcher: "claude-work.sh" }));
    expect(outside.body).toContain("only removes the account from ZeroSub");
    expect(outside.tooltip).toContain("ZeroSub");
  });

  it("asks about signing out only where the folder stays, and says what happens either way", () => {
    const outside = removable("claude", { externalHome: true, home: "/x/claude-work", launcher: "claude-work.sh" });
    expect(offersSignOut(outside)).toBe(true);
    expect(offersSignOut(removable("claude"))).toBe(false);
    // A Pi account's key is in its folder, which stays.
    expect(offersSignOut(removable("pi", { externalHome: true }))).toBe(false);
    // Nor a Claude API account's: its key is in the folder too (settings.account.json, settings.json).
    expect(offersSignOut(removable("claude", { externalHome: true, auth: "api" }))).toBe(false);
    expect(removeText(outside).body).toContain("its sign-in, its files and its terminal script claude-work.sh stay as they are");
    const signingOut = removeText(outside, true);
    expect(signingOut.body).toContain("signs it out on this machine once no agent runs on it");
    expect(signingOut.body).toContain("its files and its terminal script claude-work.sh stay.");
    expect(signingOut.tooltip).toContain("Remove it from ZeroSub and sign it out");
    // Where it isn't asked, it changes nothing.
    expect(removeText(removable("pi", { externalHome: true }), true)).toEqual(removeText(removable("pi", { externalHome: true })));
  });

  it("says an API account's key is deleted, not signed out", () => {
    expect(removeText(removable("claude", { auth: "api" })).body).toContain("saved key");
    expect(removeText(removable("claude", { auth: "api" })).body).not.toContain("signs the account out");
  });

  it("gives an Azure OpenAI account its own settings button and says its key and endpoint are deleted", () => {
    const azure = { endpoint: "https://r.openai.azure.com/openai/v1" } as unknown as AccountView["azure"];
    const keys = cardActions({ ...claude, family: "codex", auth: "api", proxyEditable: false, azure });
    expect(keys).toContain("azure");
    expect(keys).not.toContain("api");
    const { body } = removeText(removable("codex", { auth: "api", azure }));
    expect(body).toContain("saved key and endpoint");
    expect(body).toContain("Existing ChatGPT conversations");
  });

  it("shows the address Anthropic sees on a Claude card, with its key, proxy and script", () => {
    const egress = { ip: "203.0.113.9", country: "US", checkedAt: new Date().toISOString(), error: null };
    const details = claudeCardDetails({
      family: "claude",
      api: { keyKind: "api_key", keyHint: "abcd", baseUrl: null },
      proxy: "http://127.0.0.1:7890",
      egress,
      launcher: "claude-work.sh",
    } as unknown as AccountView);
    expect(details).toBe("Key …abcd · Anthropic API · Via http://127.0.0.1:7890 · IP: 203.0.113.9 (US) · Terminal: claude-work.sh");
    expect(claudeCardDetails({ family: "claude", api: null, proxy: null, egress: null, launcher: null } as unknown as AccountView)).toBeNull();
    expect(claudeCardDetails({ family: "cursor", api: null, proxy: null, egress, launcher: null } as unknown as AccountView)).toBeNull();
  });
});

describe("a wide card's buttons beside the name", () => {
  it("are the most used three, in the card's order, with the rest under \"…\"", () => {
    const all = ["clear", "next", "default", "toggle", "usage", "proxy", "rename", "remove"] as const;
    expect(splitCardActions(all)).toEqual({
      inline: ["clear", "default", "usage"],
      more: ["next", "toggle", "proxy", "rename", "remove"],
    });
    // Without the most used ones, the first others take their place.
    expect(splitCardActions(["toggle", "api", "proxy", "rename", "remove"])).toEqual({ inline: ["toggle", "api", "proxy"], more: ["rename", "remove"] });
  });

  it("are all of them when one more than three would take the place of \"…\"", () => {
    expect(splitCardActions(["next", "default", "rename", "remove"])).toEqual({ inline: ["next", "default", "rename", "remove"], more: [] });
    expect(splitCardActions(["rename"])).toEqual({ inline: ["rename"], more: [] });
  });
});

describe("inOrder", () => {
  it("keeps limited cards in order and puts disabled and signed-out cards after even unnumbered accounts", () => {
    const accounts = [
      { ...claude, label: "Disabled", disabled: true, priority: 3 },
      { ...claude, label: "Personal", priority: 4 },
      { ...claude, label: "Signed out", status: "signed_out", priority: 1 },
      { ...claude, label: "Team", priority: 3 },
      { ...claude, label: "Backup" },
      { ...claude, label: "Limited", status: "limited", priority: 1 },
    ] as const;
    expect(inOrder(accounts).map((a) => a.label)).toEqual(["Limited", "Team", "Personal", "Backup", "Signed out", "Disabled"]);
    expect(accounts[0].label).toBe("Disabled");
  });

  it("sorts ties and unnumbered cards by name, keeping identical names stable", () => {
    const accounts = [
      { ...claude, label: "Z" },
      { ...claude, label: "Team 10", priority: 2 },
      { ...claude, label: "A" },
      { ...claude, label: "team 2", priority: 2 },
      { ...claude, label: "A" },
    ] as const;
    expect(inOrder(accounts).map((a) => accounts.indexOf(a))).toEqual([3, 1, 2, 4, 0]);
  });
});
