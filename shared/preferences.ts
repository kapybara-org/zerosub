import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Sent after a switch or a reset, so it must read right for both. */
export const DEFAULT_CONTINUE_PROMPT =
  "You were interrupted by a usage limit; that has been sorted out. Continue exactly where you left off.";

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Move an agent to another account of the same provider when its account hits a usage limit. */
    autoSwitch: z.boolean().default(true),
    /** After an automatic switch, send a follow-up so the interrupted turn keeps going. */
    autoContinue: z.boolean().default(true),
    continuePrompt: z.string().trim().min(1).max(500).default(DEFAULT_CONTINUE_PROMPT),
    /**
     * Off unless turned on, and only with `autoSwitch` and `autoContinue` on too. A Claude or ChatGPT
     * agent a 5-hour, weekly or one model's limit stopped, with nothing to take its work (no other
     * account, banked reset, paid account or fork), waits for an account to have room and gets the
     * follow-up then (in place, or in a ChatGPT task's tab for the account with room), unless someone
     * wrote to it, archived it or moved it first. Turned off, agents waiting are forgotten.
     */
    continueAfterReset: z.boolean().default(false),
    /**
     * When the default account changes, open agents that follow it move to the new one. Off, each
     * stays pinned to the account it runs on (so it stays there when it next opens too), unless that
     * account can't be used right now, and the new default is for new agents and ones that aren't
     * open at the time. Codex threads never move either way.
     */
    moveAgentsOnDefaultChange: z.boolean().default(true),
    /** New agents choose an account by usage instead of the default. */
    balanceNewAgents: z.boolean().default(false),
    /** When every account of a provider is at its limit, spend a banked reset instead of stopping. */
    autoRedeem: z.boolean().default(false),
    /**
     * A ChatGPT account at its limit stays in use while it has ChatGPT credits, so new agents may
     * spend paid credits even while another account still has room. A limit a turn ran into stands.
     */
    useCredits: z.boolean().default(false),
    /**
     * When every account of a provider is at its limit, carry the chat on in a new agent on the
     * other provider (Claude ↔ ChatGPT) or, for Claude, on OpenCode. ChatGPT gets a mode no looser than the original's; OpenCode runs the host's policy.
     */
    forkOtherProvider: z.boolean().default(false),
    /** Where a stopped Claude chat continues when the fork option is on. */
    claudeForkDestination: z.enum(["codex", "opencode"]).default("codex"),
    /** OpenCode model for that fork, from this host's catalog. Empty uses the host's default. */
    forkOpenCodeModel: z.string().default(""),
    /** Thinking option that model offers, from this host's catalog. Empty uses the model's default. */
    forkOpenCodeThinking: z.string().default(""),
    /**
     * Off unless turned on. Two ChatGPT accounts in one workspace may keep a Codex conversation:
     * a limit reloads that agent on the other account. Every other case, including a workspace
     * that is out of credits, still opens a new tab. A failed resume puts the agent back and
     * opens that tab.
     */
    codexSameConversation: z.boolean().default(false),
    /**
     * Off unless turned on. When every subscription account of a provider is out (at its limit,
     * signed out or disabled), routing may move agents onto a paid API account that stands in for
     * one (an Azure OpenAI account under ChatGPT; an AWS Bedrock account, or an API key or token
     * on Anthropic's own API, under Claude), billed per use; a banked reset goes first when
     * `autoRedeem` is on. Off, such an account is only used when picked for an agent or made the
     * default, and so is a key for another endpoint either way. Pi accounts never stand in.
     */
    paidApiFallback: z.boolean().default(false),
    /**
     * Off unless turned on. Claude accounts share MCP servers' OAuth sign-ins (Linear, Notion, …)
     * with the CLI login and each other: each server's newest sign-in is copied into every signed-in
     * Claude account's credential store, never the account's own Claude sign-in. Off, nothing is
     * copied, and sign-ins already copied stay where they are.
     */
    shareMcpSignIns: z.boolean().default(false),
    /**
     * Off unless turned on. A Claude provider entry whose only credential setting is a
     * `CLAUDE_CONFIG_DIR` of its own (a folder with other MCP servers, say) is routed over the same
     * accounts as the CLI login, each account running from a home ZeroSub makes for it in that
     * folder. Off, such an entry is left as configured, on whatever that folder is signed in to.
     * Not on macOS or Windows.
     */
    routeClaudeConfigDirs: z.boolean().default(false),
    /** Show the account pill in the composer of Claude and Codex agents. */
    showComposerPill: z.boolean().default(true),
    /**
     * On unless turned off. Where the composer has the Account control (Paseo 0.16 and
     * later), show the account pill on a running agent while the control isn't on screen: Paseo hides
     * it in a composer too narrow for it. Off, the pill steps back for the control as it did before,
     * on screen or not.
     */
    keepComposerPill: z.boolean().default(true),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;
