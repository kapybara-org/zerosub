import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  PluginBeforeRequests,
  PluginHookContext,
  PluginLifecycleEvents,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { inOrder, orderSnapshot, type OrderEntry } from "../shared/account-order";
import { codexFastExpiresAt } from "../shared/codex-fast-date";
import {
  ACCOUNT_METADATA_KEY,
  AGENT_METADATA_KEY,
  FAMILIES,
  FAMILY_LABEL,
  HAND_OFF,
  OPENCODE_LABEL,
  OPENCODE_PROVIDER,
  OPTIONAL,
  OTHER_FAMILY,
  type AccountView,
  type ApiPrice,
  type ApiSummary,
  ApiSummarySchema,
  type AzureSummary,
  type BedrockModels,
  type BedrockSource,
  type BedrockSummary,
  ANTHROPIC_API,
  OPENAI_API_IDENTITY,
  isAzureAccount,
  isBedrockAccount,
  onCodexApiKey,
  type AgentRoute,
  type ApiKeyKind,
  type Egress,
  type Family,
  type LoginMethod,
  type LoginView,
  type StateView,
  type TrafficSwitches,
  type Usage,
  type UsageWindow,
} from "../shared/model";
import { capsAccount, limitedModelPick, limitedPick, windowScope } from "../shared/format";
import { DEFAULT_CONTINUE_PROMPT, type Preferences } from "../shared/preferences";
import type { BackgroundJob, MoveBeforeLimitReason, MoveBeforeLimitResult, RedeemResult, ReopenSummary } from "../shared/rpc";
import { SWITCH_ROW_KIND, SWITCH_ROW_VERSION, type SwitchRow } from "../shared/timeline";
import {
  applyEnv,
  missingAdapter,
  type AgentTimelineItem,
  type FamilyAdapter,
  type Identity,
  type LimitHit,
  type LimitKind,
  type LoginHandle,
  type ProxyState,
  type RedeemReply,
  type UsageRead,
} from "./adapter";
import { normalizeAntigravityGatewayUrl } from "./antigravity";
import { FamilyResolver, claudeCliFolderEnv, claudeMainDirs, claudeMainEnvs, claudeMainsSupported, claudeMainOf, setAccountHomes, setClaudeMains } from "./families";
import { sameAccountIdentity, withoutWorkspace } from "./account-identity";
import { ApiUsageStore, currentMonth, type ApiUsageFile } from "./api-usage";
import {
  azureIdentity,
  azureSummary,
  checkAzureKey,
  findRollout,
  isAzureHome,
  normalizeAzureEndpoint,
  parseRollout,
  readAzureAccount,
  writeAzureAccount,
} from "./azure";
import {
  HOST_AWS,
  bedrockIdentity,
  bedrockSummary,
  findClaudeSession,
  isBedrockHome,
  normalizeRegion,
  parseClaudeSession,
  readBedrockAccount,
  writeBedrockAccount,
  type BedrockAccount,
  type BedrockCheck,
  type BedrockHost,
  type RegionSource,
} from "./bedrock";
import { claudeCliCredentialConflict } from "./claude";
import { codexHandoffMode, encryptedResumeFailure, sameWorkspace, turnFailedText } from "./codex-same-conversation";
import { CodexContinuations, MESSAGE_PREFIX, UnresolvableEpochError, fitInstructions, matchesTransfer, readUpdates, ready, sentDigestOf, snapshot, transferMarker, waitForCreated, waitForSource, type Agent } from "./continuations";
import { CODEX_FAST_METADATA_KEY, HANDOFF_ACCOUNT_METADATA_KEY, canUseCodexFast, codexFastChoice, standardSpeed, syncCodexSpeed, type CodexSpeedCatalog, type CodexSpeedHandle, type CodexSpeedState } from "./codex-fast";
import { CONTINUED_FROM_LABEL, PARENT_LABEL, buildTranscript, continueInNewAgent, continuationPrompt, promptInstruction, updatePrompt, type Continuation } from "./handoff";
import { launcherDir, launcherNames, piLauncherDir, writeLaunchers, type LauncherAccount, type LauncherKind } from "./launchers";
import { PI_ACCOUNT_FILE, codexSessionsShared, claudeMainHome, claudeMainSignedIn, claudeMainsOnDisk, forgetSyncs, hasClaudeMainHome, prepareClaudeHome, prepareClaudeMainHome, pruneClaudeMainHomes, crossesInheritedProxy, isAccountHome, moveHome, normalizeBaseUrl, plainHttp, readPiAccount, readPiAccountForAgents, removeHome, sentInTheClear, setShareMcpSignIns } from "./homes";
import { Mutex } from "./json-file";
import { detectAzureLimit, detectAzureSignOut, detectBedrockAutoModeRefusal, detectBedrockLimit, detectBedrockModelUnavailable, detectBedrockRefusal, detectOpenAiKeyRefusal, turnRows } from "./limits";
import { canSignInWithBrowser } from "./machine";
import { readMainProxy } from "./main-proxy";
import { equivalentMode, withinMode } from "./modes";
import { antigravityConversationId, copyAntigravityBrain, copyAntigravityConversation, ensureAntigravityConversation, forgetAntigravitySignIn, freshestAntigravityHome, migrateAllAntigravityConversations, sameAntigravityHome } from "./antigravity";
import { homesDir, inHomesDir, isOwnHome, reachesCliHome, shownPath } from "./paths";
import { chooseHomesDir, chooseImportedHome, chooseImportedPiHome, homesDirFor, PLACED, placeFor, type PlacedFamily } from "./placement";
import { maskProxy, normalizeProxy } from "./proxy";
import { Reopener, hostCanReload } from "./reopen";
import { SwitchGuard } from "./switch-guard";
import { loadReadings, mergeUsage, pastReset, saveReadings, showLimit } from "./usage";
import { accountQuotaCeilingHit, antigravityQuotaScope, canStandIn, chooseAccount, chooseCodexAccount, CodexModelUnavailable, fiveHourWindow, headroomScore, isLastResort, isLimited, isPaidStandIn, isLimitedFor, isUsable, keepsPastLimit, mostAvailable, paceScore, paceView, PENDING_MS, quotaCeilingHit, scopeCoversModel, weeklyRoomScore, weeklyWindow, withBankedReset, type Pacing, type RouteDecision, type RouteInput } from "./routing";
import {
  ALL_SOURCES,
  MAIN_ACCOUNT_ID,
  StateStore,
  accountsOf,
  defaultAccount,
  findAccount,
  mainAccount,
  type Binding,
  type Cleanup,
  type Move,
  type ContinuationChain,
  type OpenCodeFork,
  type LiveSession,
  type NextAgentPick,
  type StoredAccount,
  type StoredState,
  type TimelineMark,
  type Wait,
} from "./state";

type PaseoApi = PluginHookContext["paseo"];
type TurnEnded = Omit<PluginLifecycleEvents["agent.turn_ended"], "timeline"> & { timeline?: readonly AgentTimelineItem[] };

const PROVIDER_NAME: Record<Family, string> = { claude: "Claude Code", codex: "Codex", pi: "Pi", grok: "Grok", cursor: "Cursor", antigravity: "Antigravity", muse: "Muse Code" };
/** How often to read usage: accounts in use, the defaults, and the rest. Adapters space reads further. */
const USAGE_BUSY_MS = 60_000;
const USAGE_DEFAULT_MS = 5 * 60_000;
const USAGE_IDLE_MS = 20 * 60_000;
/** Background reads renew an expired sign-in (slow) at most this often per account. Explicit refreshes (↻) aren't limited. */
const RENEW_LOGIN_MS = 30 * 60_000;
/** An account counts as in use for this long after one of its agents starts or ends a turn. */
const ACTIVE_WINDOW_MS = 15 * 60_000;
const UPKEEP_MS = 30_000;
const IDENTITY_MS = 30 * 60_000;
/**
 * How long to wait before reading a sign-in again when a signed-in account reads as signed out. Every
 * process on the account's home shares its token, and one reading taken while another process renews
 * it can say signed out for a moment; a sign-out stands only when a second reading says so too.
 */
const SIGN_OUT_RECHECK_MS = 10_000;
const AVAILABILITY_MS = 10 * 60_000;
/** Assumed length of a window limit whose reset time couldn't be read. */
const WINDOW_LIMIT_MS = 60 * 60_000;
/** Budget limits (spend caps, credits) don't show in usage; retry after this long. */
const BUDGET_LIMIT_MS = 3 * 60 * 60_000;
/** A fresh limit isn't second-guessed by usage readings for this long. */
const LIMIT_TRUST_MS = 15 * 60_000;
const LOGIN_TTL_MS = 15 * 60_000;
const LOGIN_GRACE_MS = 3_000;
const REMOVED_WHILE_SIGNING_IN = "That account was removed while you were signing in, so it wasn't added back.";
const PRUNE_MS = 10 * 60_000;
/** The most agents one pruning pass looks up by ID, as many as a page of Paseo's list holds; the rest wait for a later pass. */
const PRUNE_LOOKUPS = 200;
/**
 * An agent Paseo has but doesn't list as open (archived, or in a background workspace) isn't looked
 * up again for this long, unless it's listed in between: a host can keep tens of thousands of
 * archived agents, and seldom deletes one.
 */
const PRUNE_RECHECK_MS = 24 * 60 * 60_000;
/** Cleanup passes a home's sign-out (or sign-in check) may fail in before it's given up on. */
const CLEANUP_TRIES = 3;
/**
 * How many upkeeps Paseo may fail to say what became of an agent before the record of its session from
 * an earlier run is left as it is (see `forgetEndedSessions`).
 */
const ENDED_TRIES = 3;
/** After a reset, limit notices from turns that were already running are stale. */
const RESET_GRACE_MS = 5 * 60_000;
/** How long Paseo may take to keep a prompt ZeroSub refused as the user's message (see `usedSince`). */
const REFUSED_PROMPT_MS = 60_000;
/** The error Paseo keeps after a prompt ZeroSub refused over a quota maximum (see `checkPromptQuota`). */
const REFUSED_OVER_MAXIMUM = /^\[System Error\][\s\S]* is at its ZeroSub maximum for /;
/** Paseo refuses a prompt whose hook takes 30 s, so a check that can't tell sooner lets it go ahead. */
const PROMPT_CHECK_MS = 10_000;
const AGENT_LIST_MS = 3_000;
/** Paseo answers an availability read by probing every provider, so the state view reuses one for this long. */
const OPENCODE_AVAILABLE_MS = 60_000;
/** How long a default change waits for sessions already being routed to record their account. */
const ROUTING_WAIT_MS = 5_000;
/** How long the end of a turn waits for Paseo to page the agent's timeline. The SDK itself waits 60 s. */
const TURN_READ_MS = 10_000;
/** How long routing waits for Paseo to say an agent's mode before taking it for Auto (see `paidFor`). */
const MODE_READ_MS = 3_000;
/** An agent whose move to an account didn't land isn't moved there again for this long. */
const ALIGN_RETRY_MS = 30 * 60_000;
/**
 * How many reloads failover tries to move an agent off an account at its limit, and how long it waits
 * before the second one, doubling before each one after that (see `retryFailover`).
 */
const FAILOVER_RELOADS = 4;
const FAILOVER_RELOAD_WAIT_MS = 15_000;
/**
 * Just after a turn starts or ends, or the user sends a message, alignment leaves the agent alone:
 * failover and waiting switches own it, and a reload would cancel a turn that is about to start.
 */
const TURN_SETTLE_MS = 60_000;
/**
 * An agent idle this long has no warm prompt cache on any account (Anthropic keeps one 5 minutes,
 * or an hour), so moving it costs its next turn nothing extra. A pacing move only takes these.
 */
const CACHE_COLD_MS = 60 * 60_000;
/** The most agents one pacing pass moves; the next live reading starts another if the account is still paced. */
const PACING_MOVES_PER_PASS = 3;
/** A pacing pass leaves an agent idle longer than this where it is. */
const PACING_MOVE_MAX_IDLE_MS = 24 * 60 * 60_000;
/**
 * The most waiting agents one upkeep carries on once an account has room (see `resumeWaiting`), so a
 * window that just reset isn't spent all at once; the next upkeep, 30 s later, takes more.
 */
const RESUMES_PER_PASS = 3;
/** An agent waiting for an account to have room is given up on after this long: a week's window has reset by then. */
const WAIT_MAX_MS = 8 * 24 * 60 * 60_000;
/** How many upkeeps in a run try to carry a waiting agent on when its follow-up can't be sent, before its timeline says so. */
const RESUME_TRIES = 3;
/**
 * How long an RPC that moves agents or spends a reset waits for that before answering, since Paseo
 * gives up on an RPC after 30 s. The work carries on, and timeline notes and the state say how it went.
 */
const REPLY_WAIT_MS = 20_000;
/**
 * How long removing an account goes on archiving the conversations it was asked to before it stops
 * starting more, so the answer still comes in time. Ones left keep the account, for another try.
 */
const ARCHIVE_WAIT_MS = 12_000;
/** Conversations archived at once while removing an account. */
const ARCHIVE_BATCH = 8;
/** How long a usage refresh asked for by hand waits for readings; renewing a sign-in can take a minute. */
const USAGE_REPLY_MS = 15_000;
/**
 * How often to check the address each added Pi account's requests come from, besides once the
 * daemon starts and when its proxy changes. Each check is a request Anthropic's edge sees without a key.
 */
const EGRESS_MS = 30 * 60_000;
/** A home an agent was routed to this recently isn't moved yet: its session may only now be starting. */
const ROUTED_SETTLE_MS = 30_000;
/** A home that has to stay where it is (see `FamilyAdapter.homeStays`) is asked about again after this long. */
const HOME_STAYS_MS = 30 * 60_000;
const USAGE_HISTORY_SIZE = 12;

const DEFAULT_PREFERENCES: Preferences = {
  autoSwitch: true,
  autoContinue: true,
  continuePrompt: DEFAULT_CONTINUE_PROMPT,
  continueAfterReset: false,
  moveAgentsOnDefaultChange: true,
  balanceNewAgents: false,
  shareMcpSignIns: false,
  routeClaudeConfigDirs: false,
  showComposerPill: true,
  keepComposerPill: true,
  autoRedeem: false,
  useCredits: false,
  forkOtherProvider: false,
  claudeForkDestination: "codex",
  forkOpenCodeModel: "",
  forkOpenCodeThinking: "",
  codexSameConversation: false,
  paidApiFallback: false,
};

interface LoginSession {
  id: string;
  family: Family;
  /** Existing account being signed back in. */
  accountId: string | null;
  /** Where the CLI writes credentials; null for the CLI's own login. */
  home: string | null;
  handle: LoginHandle | null;
  view: LoginView;
  finishedAt: number | null;
  /** The account is being written to the registry: its home is in use for as long as that takes. */
  saving: boolean;
  /** Signing the account in in its home in this config folder of an entry's own (see `startLogin`). */
  scope?: string;
}

/** A move of an account's home under way; once `committed`, the account uses `to`. */
interface HomeMove {
  from: string;
  to: string;
  committed: boolean;
}

/** A move that gave way to something started on the home meanwhile (see `moveAccountHome`). */
class MoveGaveWay extends Error {}

/** Where the registry keeps the folder each family's added accounts' homes are kept in. */
const HOMES_KEY = { claude: "claudeHomes", pi: "piHomes" } as const satisfies Record<PlacedFamily, keyof StoredState>;

interface AgentInfo {
  id: string;
  provider: string;
  workspaceId: string | null;
  status: string;
  archived: boolean;
  /** The conversation has started (human or agent-spawned turn), so a non-portable thread holds account-bound history. */
  hasHistory: boolean;
  title: string | null;
  /** The agent this one carries on from, when ZeroSub started it as a continuation. */
  continuedFrom: string | null;
  /** The agent that started this one, for a sub-agent (Paseo's `PARENT_AGENT_ID_LABEL`); Paseo archives it with that one. */
  parentId: string | null;
  /** It's waiting for the user to allow or deny something. */
  asking: boolean;
  /** When the user last sent it a message (ms), or 0. */
  lastMessageAt: number;
  /** When Paseo last changed the agent (ms), or 0. */
  updatedAt: number;
  /** Shells and monitors it left running after its turn (Paseo 0.16+; 0 before). A reload cancels them. */
  backgroundWork: number;
  /**
   * What it still waits to hear back from: its background work and the agents it started or follows
   * (Paseo's `waitingOn`; 0 before). Archiving it drops those subscriptions, so it's never woken.
   */
  waitingOn: number;
  /** Its permission mode now, as Paseo names it (Claude's `auto`, say), or null when Paseo gives none. */
  modeId: string | null;
  /** Its metadata holds its own ID (see `AGENT_METADATA_KEY`). Null when Paseo sends no metadata (before 0.16). */
  named: boolean | null;
  /** The model the agent runs, when Paseo says (a limit of one model's own window depends on it). */
  model: string | null;
  /** The model Paseo names as it asks about a prompt to the agent (`agent.prompt.before`): the one running first. */
  promptModel: string | null;
  codexSpeed: CodexSpeedState;
}

/**
 * Whether a fork's conversation was delivered: `sent` and confirmed on the fork's timeline,
 * `up-to-date` (nothing new to send), or `found` (an existing fork without a provable checkpoint, so
 * nothing was sent). `detail` says why nothing was sent.
 */
type ForkDelivery = "sent" | "up-to-date" | "found" | "uncertain";
type OpenCodeCreateConfig = NonNullable<NonNullable<OpenCodeFork["pending"]>["config"]>;

/** What a fork attempt settles on: the new (or found) continuation and where the row says it went, or `skipped` with the reason nothing was started. */
type ForkOutcome =
  | {
      fork: Continuation;
      to: string;
      toFamily: Family | null;
      toProvider: string | null;
      delivery: ForkDelivery;
      detail?: string;
    }
  | { skipped: string };

const UP_TO_DATE_DETAIL = "No update was sent: the OpenCode continuation already has everything from this agent.";
/** Canonical pages one receipt search may read before it stops, uncertain. */
const RECEIPT_PAGES = 10;
const FOUND_DETAIL =
  "Found the existing OpenCode continuation, but couldn't tell what it has already received. Nothing was sent; open that chat to inspect it against this agent's latest instructions.";
const HISTORY_GAP_DETAIL =
  "ZeroSub couldn't read this agent's handoff history, so it can't prove what the continuation has. Nothing was sent; check both chats.";
const uncertainDetail = (title: string, messageId: string): string =>
  `The last handoff to “${title}” couldn't be confirmed (transfer ${messageId}). Open that chat before retrying; ZeroSub won't send it a second copy. To continue in a new chat instead, archive that one.`;
const alreadyContinued = (title: string): string =>
  `This agent was already continued in “${title}”. Nothing was started; carry on in that chat.`;
/** An agent as a message lists it: by its title (or as an untitled one) and its full ID. */
const agentLine = (agent: Pick<AgentInfo, "id" | "title">): string => {
  const title = agent.title?.replace(/\s+/g, " ").trim();
  return `• ${title ? `“${title}”` : "Untitled agent"} (${agent.id})`;
};
/** Why a conversation that keeps an account is left alone rather than archived: archiving would stop what it's doing. */
function atWork(agent: AgentInfo): string | null {
  if (busy(agent)) return "it's working right now";
  if (agent.asking) return "it's waiting for your permission";
  if (hasBackgroundWork(agent)) return "it has background work still running";
  if (agent.waitingOn > 0) return "it's waiting on agents it started or follows";
  return null;
}
const SUBAGENTS_OPEN = "its sub-agents are still open, and Paseo would archive them with it";
/**
 * Why `account` can't be removed: `held`, the conversations that still keep it, each named, with why
 * it was left alone (`leftAlone`) when it was asked to be archived. `archived`: how many were, just now.
 */
function heldRefusal(account: StoredAccount, held: readonly AgentInfo[], archived = 0, leftAlone: ReadonlyMap<string, string> = new Map()): string {
  const one = held.length === 1;
  const done = archived > 0 ? `Archived ${archived} conversation${archived === 1 ? "" : "s"}. ` : "";
  // Each one named, so the user can tell which conversations to deal with first.
  const listed = held.map((agent) => `${agentLine(agent)}${leftAlone.has(agent.id) ? `: ${leftAlone.get(agent.id)}` : ""}`).join("\n");
  // Continuing one elsewhere leaves its old tab here, which still holds the account.
  const elsewhere = HAND_OFF[account.family]
    ? ` To keep working on ${one ? "it" : "one"}, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.`
    : "";
  return `${done}${held.length} ${FAMILY_LABEL[account.family]} conversation${one ? "" : "s"} still ${one ? "runs" : "run"} on ${account.label} and can't move to another account:\n${listed}\nArchive ${
    one ? "it" : "them"
  } (the work stays in your files), then remove ${account.label}.${elsewhere}`;
}
const MOVED_REFUSAL = "The existing OpenCode continuation moved, is working or is waiting for permission. Check that chat before retrying.";
const MODE_REFUSAL =
  "This agent's mode changed since the OpenCode continuation was set up. Nothing was sent; check both chats before retrying.";
const HOLD_REFUSAL =
  "ZeroSub's record of what it sent to OpenCode for this agent is damaged or incomplete, so it can't tell whether a continuation already has this work. Nothing was sent. Check this agent's OpenCode chats; to start a new continuation anyway, choose Continue on OpenCode again.";
const OPENCODE_IN_FLIGHT = "A continuation of this agent on OpenCode is being set up. Wait for it to finish, then check that chat.";
const SOURCE_BUSY_REFUSAL = "This agent is working or waiting for permission. Wait for it to stop, then continue it on OpenCode.";
const NEWER_REFUSAL = "This agent received a newer message while ZeroSub prepared the handoff. Nothing was sent; try again.";

/** The conversation a handoff carries: no plugin rows, and none of our own handoff prompts. */
function meaningful<T extends { item: AgentTimelineItem }>(entries: readonly T[]): T[] {
  return entries
    .filter((entry) => ["user_message", "assistant_message", "tool_call", "todo"].includes(entry.item.type))
    .filter((entry) => !(entry.item.type === "user_message" && entry.item.clientMessageId?.startsWith(MESSAGE_PREFIX)));
}

/** A reference a person can find: the fork's title, or its known agent ID when it has none. */
const forkRef = (fork: { id: string; title?: string | null }): string =>
  fork.title?.trim() ? fork.title : `${OPENCODE_LABEL} agent ${fork.id}`;

/** Whether two OpenCode creates send Paseo the same request: everything but the prompt's reason. */
function sameCreate(reserved: OpenCodeCreateConfig | undefined, next: OpenCodeCreateConfig): boolean {
  const keys = ["provider", "modeId", "thinkingOptionId", "workspaceId", "cwd", "parentId", "title"] as const;
  return reserved !== undefined && keys.every((key) => (reserved[key] ?? null) === (next[key] ?? null));
}

/**
 * The same place for a fork on another provider: the same workspace, or the same directory when
 * neither sits in one. (`samePlace` also demands the same provider, which a fork never shares.)
 */
function sameForkPlace(left: Agent, right: Agent): boolean {
  if (left.workspaceId !== right.workspaceId) return false;
  return Boolean(left.workspaceId) || left.cwd === right.cwd;
}

/** `unchecked`: Paseo couldn't say how the agent was doing, so it wasn't reloaded at all. */
type ReopenResult =
  | { outcome: "reopened"; speedError?: string }
  | { outcome: "deferred" | "closed" }
  | { outcome: "failed"; error: string; timedOut: boolean; unchecked?: boolean };
/**
 * A move left for the end of the agent's turn: its timeline note, and whether nobody asked for it
 * (alignment), so it also waits for background work when it's finished (see `reopenAgent`).
 */
interface Deferred {
  row: SwitchRow | null;
  unattended: boolean;
}
/** A reload under way: sessions opened since it started, and what the first one recorded in place of what. */
interface Reload {
  opens: number;
  opened?: { replaced: LiveSession | undefined; wrote: LiveSession };
}
/** What routing an interactive session recorded, taken back if the session opens without it (see `onSessionOpen`). */
interface Opening {
  startedAt: number;
  session?: LiveSession;
  /** A Codex thread's pin it wrote, and the one that pin replaced. */
  pin?: { wrote: Binding; replaced: Binding | undefined };
  /** Routing left the session alone: its family isn't available here, or no account is signed in in its entry's own config folder (see `route`). */
  unavailable?: boolean;
}
type Problem = { kind: "limit"; hit: LimitHit } | { kind: "signed_out" };

/** Why a conversation of a provider without hand-off (Grok's, Cursor's) can't be given another account. */
function stays(family: Family, on: string | null): string {
  return `${FAMILY_LABEL[family]} conversations stay on the account they started on${on ? ` (${on})` : ""}. Start a new agent to use another account; new agents follow your pick and the default.`;
}

/** What a same-conversation reload has to put back if the other account cannot read the thread. */
interface ConversationMemberPin {
  chainId: string;
  accountId: string;
  identity: string | null;
  email: string | null;
}

interface SameConversationProbe {
  fromAccountId: string;
  toAccountId: string;
  previousBinding: Binding | undefined;
  members: ConversationMemberPin[];
}

/**
 * Whether the agent has a session open. One whose last turn failed ("error": an API key out of
 * credit, say) still does, and its next message goes to that session as it is, so it's moved like an
 * idle one: by a reload.
 */
function isLive(status: string): boolean {
  return status === "idle" || status === "error" || status === "running" || status === "initializing";
}

/** Open and between turns: idle, or stopped by a failed turn. */
function settled(status: string): boolean {
  return status === "idle" || status === "error";
}

function emptySummary(): ReopenSummary {
  return { reopened: [], deferred: [], failed: [], pending: [], continuedIn: null };
}

/** In a turn (or starting one), which a reload would cancel. Every move waits for it. */
function busy(agent: AgentInfo): boolean {
  return agent.status === "running" || agent.status === "initializing";
}

/**
 * Between turns with background work still running (Paseo 0.16+: shells or monitors left after a
 * turn), which a reload would also cancel. Only moves nobody asked for wait for it: a dev server can
 * run for hours, so failover at a limit and switches the user makes go ahead.
 */
function hasBackgroundWork(agent: AgentInfo): boolean {
  return agent.backgroundWork > 0;
}

/** Reasons a caller can retry as they are: the agent or ZeroSub is busy, not the request wrong. */
const RETRYABLE_MOVE_REASONS: ReadonlySet<MoveBeforeLimitReason | null> = new Set(["busy_turn", "background_work", "switch_guard", "in_progress", "reload_failed"]);

/** `zerosub.agents.move_before_limit`'s reply (see the RPC). */
type MoveBeforeLimitReply = MoveBeforeLimitResult;

/** One item of Paseo's background-work list, as a plugin's agent handle returns it. */
interface ListedWork { id: string; kind?: string; description?: string | null; command?: string; canStop?: boolean }
interface BackgroundWorkHandle {
  list(options?: { timeout?: number }): Promise<ListedWork[]>;
  stop(item: ListedWork, options?: { timeout?: number }): Promise<void>;
}

/**
 * Work the daemon itself runs for an agent, by the id prefix Paseo gives it: its own jobs (`daemon:`)
 * and heartbeats (`heartbeat:`). It outlives a reopen.
 */
const DAEMON_WORK_PREFIXES = ["daemon:", "heartbeat:"];

function daemonOwned(item: ListedWork): boolean {
  const id = String(item.id);
  return DAEMON_WORK_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** The agent's background-work handle, on a Paseo that has one; null otherwise. */
function backgroundWorkOf(paseo: PaseoApi, agentId: string): BackgroundWorkHandle | null {
  try {
    const handle = (paseo.agents.ref(agentId) as { backgroundWork?: Partial<BackgroundWorkHandle> }).backgroundWork;
    return typeof handle?.list === "function" && typeof handle.stop === "function" ? (handle as BackgroundWorkHandle) : null;
  } catch {
    return null;
  }
}

/** The background work a reopen would end: Paseo's list less the daemon's own work. Null when it can't be listed. */
async function workAReopenEnds(paseo: PaseoApi, agentId: string): Promise<ListedWork[] | null> {
  const handle = backgroundWorkOf(paseo, agentId);
  if (!handle) return null;
  try {
    const items = await handle.list({ timeout: 5_000 });
    return Array.isArray(items) ? items.filter((item) => !daemonOwned(item)) : null;
  } catch {
    return null;
  }
}

/** The jobs as the caller reads them; unnamed ones fill up to the count Paseo reported. */
function describeWork(listed: ListedWork[] | null, count: number): BackgroundJob[] {
  const jobs: BackgroundJob[] = (listed ?? []).map(describeJob);
  while (listed === null && jobs.length < count) jobs.push({ kind: "other", description: null, command: null });
  return jobs;
}

function describeJob(item: ListedWork): BackgroundJob {
  return { kind: item.kind ?? "other", description: item.description ?? null, command: item.command ?? null };
}

/** Longest a single stop of background work is waited for. */
const STOP_WORK_MS = 10_000;
/** Time kept back for the reload itself when stopping background work before a move. */
const RELOAD_RESERVE_MS = 5_000;

function sameBinding(a: Binding | undefined, b: Binding | undefined): boolean {
  return a?.accountId === b?.accountId && a?.at === b?.at;
}

/** How long a "next new agent" pick waits to be used. */
const NEXT_PICK_MS = 10 * 60_000;

function nextPickUntil(state: StoredState, accountId: string, family: Family, now: number): string | null {
  const pick = state.nextAgent?.[family];
  return pick && pick.accountId === accountId && Date.parse(pick.until) > now ? pick.until : null;
}

function samePick(a: NextAgentPick | null | undefined, b: NextAgentPick | null | undefined): boolean {
  return a?.accountId === b?.accountId && a?.until === b?.until;
}

/** Forgets the "next new agent" pick of an account that can't take agents any more. */
function dropNextPick(state: StoredState, account: StoredAccount): void {
  if (state.nextAgent[account.family]?.accountId === account.id) state.nextAgent[account.family] = null;
}

/**
 * Whether a session may take the "next new agent" pick: one of the user's own agents, which always
 * open in a workspace. Paseo's helpers for branch names, commit messages and PR text open in none.
 * From Paseo 0.16 a helper hidden from tabs and lists says `background: true`, and older hosts don't
 * send `background` at all, so only `false` or no `background` lets a session take the pick.
 */
function takesNextPick(request: PluginSessionOpenRequest): boolean {
  const { background } = request as { background?: unknown };
  return request.purpose === "interactive" && Boolean(request.workspaceId) && (background === undefined || background === false);
}

/** Whether this host's Paseo keeps agent metadata (0.16 and later): its SDK can then write it. */
function takesAgentMetadata(paseo: PaseoApi): boolean {
  try {
    return typeof (paseo.agents.ref("zerosub") as unknown as { setMetadata?: unknown }).setMetadata === "function";
  } catch {
    return false;
  }
}

/**
 * Agent metadata (Paseo 0.16 and later) carrying the permission mode a new Claude agent was created
 * in, from `agent.create` to its first session: Paseo can't say the mode of an agent it hasn't made
 * yet, and Bedrock can't run Claude's Auto mode (see `paidFor`). Only read when that session opens.
 */
const CREATED_MODE_METADATA_KEY = "zerosub.created-mode";
const CREATED_MODEL_METADATA_KEY = "zerosub.created-model";

type AgentCreateRequest = PluginBeforeRequests["agent.create"];

/** The mode a new agent's create request stashed in its metadata (see `CREATED_MODE_METADATA_KEY`). */
function createdMode(request: PluginSessionOpenRequest): string | undefined {
  const { metadata } = request as { metadata?: Readonly<Record<string, unknown>> | null };
  const value = metadata?.[CREATED_MODE_METADATA_KEY];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * The account named in a new agent's metadata: the one its composer's account control was set to
 * before the agent existed. A Paseo before 0.16 sends no metadata.
 */
function requestedAccount(request: PluginSessionOpenRequest | AgentCreateRequest): string | undefined {
  const { metadata } = request as { metadata?: Readonly<Record<string, unknown>> | null };
  const value = metadata?.[ACCOUNT_METADATA_KEY];
  return typeof value === "string" && value ? value : undefined;
}

/** The permission Paseo asks for on every request that changes an agent. */
const WRITE_PERMISSION = "workspace.write";

/** The connection to change an agent on for a caller, or null when the caller may not change it (see `Service.reach`). */
type Reach = (agentId: string) => Promise<PaseoApi | null>;

export class Service {
  private readonly continuations: CodexContinuations;
  private paseo: PaseoApi | null = null;
  /** The plugin's own connection, where Paseo gives it one (see `useOwnConnection`). */
  private own: PaseoApi | null = null;
  private prefs: Preferences = DEFAULT_PREFERENCES;
  private syncingCodexSpeed = false;
  private codexSpeedRescan = false;
  private codexSpeedExpiry: ReturnType<typeof setTimeout> | undefined;
  private readonly codexSpeedLocks = new Map<string, { mutex: Mutex; users: number }>();
  private readonly codexReloads = new Set<string>();
  private readonly codexReloadRescans = new Set<string>();
  private readonly usage = new Map<string, Usage>();
  private loadingReadings?: Promise<void>;
  /** Agents whose metadata was asked to hold their ID, so each is asked once. */
  private readonly naming = new Set<string>();
  /** Those for which that failed: their composer can't show the Account control. */
  private readonly unnamed = new Set<string>();
  private readonly usageAttemptAt = new Map<string, number>();
  private readonly usageInFlight = new Map<string, Promise<void>>();
  private readonly identityCheckedAt = new Map<string, number>();
  private readonly availability = new Map<Family, { ok: boolean; detail: string | null; at: number }>();
  private readonly logins = new Map<string, LoginSession>();
  /**
   * By config folder of a provider entry's own (see `claudeMainOf`): the subscription accounts not
   * signed in in their home there, which routing takes as signed out for that entry's agents only.
   */
  private readonly scopeSignedOut = new Map<string, Set<string>>();
  /** The config folder of its own each agent's provider entry runs Claude in, as its session last opened. */
  private readonly agentMains = new Map<string, string>();
  private readonly loginLocks: Record<Family, Mutex> = { claude: new Mutex(), codex: new Mutex(), pi: new Mutex(), grok: new Mutex(), cursor: new Mutex(), antigravity: new Mutex(), muse: new Mutex() };
  /** Homes of API accounts being set up, which cleanup must leave alone. */
  private readonly creatingHomes = new Set<string>();
  /**
   * Agents whose account changed mid-turn (or while starting); reopened when the turn ends, or by
   * alignment once they're idle without one.
   */
  private readonly deferred = new Map<string, Deferred>();
  /**
   * Agents being moved right now (failover, a switch, alignment), so nothing else moves them at the
   * same time. Each resolves when its move is done. See `claim` and `tryClaim`.
   */
  private readonly switching = new Map<string, Promise<void>>();
  /** When alignment last tried a reload of each agent that didn't land, to which account, and whether it said so. */
  private readonly alignedAt = new Map<string, { accountId: string; at: number; noted?: boolean }>();
  /** Agents whose last reload didn't work, and the account it was for; cleared when their session next opens. */
  private readonly failedMoves = new Map<string, string>();
  /** Reloads under way, by agent: sessions opened since, and what the first one recorded and replaced. */
  private readonly reloads = new Map<string, Reload>();
  /**
   * Agents whose live session opened without routing's answer (routing failed, or Paseo stopped
   * waiting for it), so on the CLI login. Cleared when routing next opens one. See `onSessionOpen`.
   */
  private readonly unrouted = new Set<string>();
  /** When each agent's last turn started or ended; see `noteTurn`. */
  private readonly turnAt = new Map<string, number>();
  /**
   * When ZeroSub last refused each agent its own follow-up over a quota maximum (`own`), and anyone
   * else's prompt (`other`), until it lets one through (see `checkPromptQuota`). Paseo keeps a refused
   * prompt as the user's message, though it never reached the agent: ZeroSub's own is as if never
   * sent (see `usedSince` and `withoutRefusedFollowUps`), anyone else's is someone writing to it.
   */
  private readonly promptRefusals = new Map<string, { own?: number; other?: number }>();
  /** Follow-ups ZeroSub is sending each agent that its prompt hook hasn't checked yet (see `sendFollowUp`). */
  private readonly followingUp = new Map<string, number>();
  /** Paseo asks ZeroSub before each prompt goes out (`agent.prompt.before`, see `checksPrompts`). */
  private promptHook = false;
  /** When each agent's current or last turn started, to count a Bedrock turn's messages (see `countBedrockTurn`). */
  private readonly turnStartedAt = new Map<string, number>();
  /**
   * The account a Codex agent reloaded off, until the first turn after that reload ends. A decrypt
   * or resume failure pins it back and opens today's new tab. Any other ending drops the record.
   */
  private readonly sameConversationProbe = new Map<string, SameConversationProbe>();
  /** This agent already failed to resume on the other account, so the next limit uses a new tab. */
  private readonly sameConversationBlocked = new Set<string>();
  private aligning = false;
  /** A pass carrying on agents that wait for an account to have room is running (see `resumeWaiting`). */
  private resuming = false;
  /** Agents that pass has claimed to carry on, their waits possibly taken already (see `resumeOne`). */
  private readonly carrying = new Set<string>();
  /** Upkeeps this run whose follow-up for a waiting agent couldn't be sent, by agent (see `resumeFailed`). */
  private readonly resumeFailures = new Map<string, number>();
  /**
   * Default changes pinning open agents right now. Until they're pinned, an agent that follows the
   * default looks due to move, so moves nobody asked for (alignment, waiting switches) hold off.
   */
  private pinning = 0;
  /** Where each added Pi account's requests were last seen coming from (see `checkEgress`). */
  private readonly egress = new Map<string, Egress>();
  private readonly egressCheckedAt = new Map<string, number>();
  /** A pass moving homes to where they're kept (see `placeHomes`); a call during one gets that one. */
  private placing: Promise<void> | null = null;
  /** The move of each account's home under way now (see `moveAccountHome`). */
  private readonly moving = new Map<string, HomeMove>();
  /** Recorded moves being finished, by account (see `finishOne`). */
  private readonly finishing = new Map<string, Promise<void>>();
  /** Each account's last finished move, for a session routed from a registry read before it. */
  private readonly moved = new Map<string, { from: string; to: string }>();
  /** ZeroSub's own calls running on each home (see `onAccount`), which a move of it gives way to. */
  private readonly homeCalls = new Map<string, number>();
  /** When routing last opened a session on each account. */
  private readonly routedAt = new Map<string, number>();
  /** Why each account whose home is due to move hasn't moved yet: what it waits for, or what went wrong. */
  private readonly moveNotes = new Map<string, { waiting: string | null; error: string | null }>();
  /** Accounts whose home has to stay where it is: which home, why, and when that was asked (see `whyStays`). */
  private readonly staying = new Map<string, { home: string; why: string; at: number }>();
  /** Each account's script, as the launchers were last written. */
  private launcherFiles: Map<string, string> | null = null;
  /** OpenCode fork handoffs in flight, by source agent; duplicate requests join the first call. */
  private readonly openCodeForkInFlight = new Map<string, Promise<ForkOutcome>>();
  /** Interactive sessions being routed right now, and their agents. Where each opens isn't recorded yet. */
  private readonly routing = new Map<Promise<unknown>, string>();
  /** One failover at a time per exhausted account. */
  private readonly failoverLocks = new Map<string, Mutex>();
  private readonly switchGuard = new SwitchGuard();
  /** When ZeroSub last told an agent's timeline why it didn't switch, by agent and notice, so it says so once. */
  private readonly guardNoticeAt = new Map<string, number>();
  /** When each account's agents last started or ended a turn, to read busy accounts often. */
  private readonly activeAt = new Map<string, number>();
  /** The provider asked us not to read this account's usage again before then. */
  private readonly usageRetryAt = new Map<string, number>();
  /** When a usage read last asked each account's CLI to renew its sign-in. */
  private readonly renewAttemptAt = new Map<string, number>();
  /** Accounts whose last usage read was live, rather than an error or the CLI's cached copy. */
  private readonly usageLive = new Set<string>();
  private usageSave: ReturnType<typeof setTimeout> | null = null;
  private readonly lastRedeemAt = new Map<string, number>();
  private readonly redeemLocks = new Map<string, Mutex>();
  /** Accounts a banked reset is being spent on right now. */
  private readonly redeeming = new Set<string>();
  private readonly browserSignIn = canSignInWithBrowser();
  private agentCache: { at: number; agents: Promise<AgentInfo[]> } | null = null;
  /** Each agent's permission mode as last seen, for routing that can't take some modes (Bedrock and Claude's Auto mode). */
  private readonly agentModes = new Map<string, string | null>();
  /**
   * The model each agent runs, as last seen. Routing, alignment and the account button all decide
   * with this one value, so a session that opens somewhere is never moved again by another reading.
   */
  private readonly agentModels = new Map<string, string | null>();
  /** Cached native Antigravity conversation UUID per Paseo agent ID, for fast resume transfers. */
  private readonly agentNativeIds = new Map<string, string>();
  private openCodeCache: { at: number; available: boolean } | null = null;
  private lastPrune = 0;
  /**
   * When pruning last asked Paseo about each agent with a record that it doesn't list as open, and
   * whether Paseo said it still has it (`false`: it couldn't say). See `unlistedGone`.
   */
  private readonly lookedUp = new Map<string, { at: number; found: boolean }>();
  private cleaning: Promise<void> | null = null;
  /** Failed cleanup attempts this run, by home. */
  private readonly cleanupFailures = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  /** Startup's steps have all worked; until they have, each upkeep tries them again. See `startUp`. */
  private started = false;
  private starting: Promise<void> | null = null;
  /** When this run began: a session recorded before it may have ended while ZeroSub was off. */
  private readonly startedAt = Date.now();
  /** Whether records of sessions that ended while ZeroSub was off are forgotten yet (once a run). */
  private endedForgotten = false;
  /** How many upkeeps Paseo failed to say what became of each agent in (see `forgetEndedSessions`). */
  private readonly endedUnanswered = new Map<string, number>();

  private readonly adapters: Record<Family, FamilyAdapter>;

  /** A family left out of `adapters` is never available here (see `missingAdapter`). */
  constructor(
    adapters: Partial<Record<Family, FamilyAdapter>> & Record<"claude" | "codex", FamilyAdapter>,
    private readonly store = new StateStore(),
    private readonly families = new FamilyResolver(),
    private readonly reopener = new Reopener(),
    private readonly apiUsage = new ApiUsageStore(),
    /** The host's AWS setup, for Bedrock accounts: its region and the credential check. */
    private readonly aws: BedrockHost = HOST_AWS,
  ) {
    this.adapters = Object.fromEntries(FAMILIES.map((family) => [family, adapters[family] ?? missingAdapter(family)])) as Record<Family, FamilyAdapter>;
    this.continuations = new CodexContinuations(store);
  }

  /** Tests shorten it; see `SIGN_OUT_RECHECK_MS`. */
  signOutRecheckMs = SIGN_OUT_RECHECK_MS;
  /** Tests shorten it; see `FAILOVER_RELOAD_WAIT_MS`. */
  failoverReloadWaitMs = FAILOVER_RELOAD_WAIT_MS;

  setPreferences(prefs: Preferences): void {
    const routingChanged = prefs.autoSwitch !== this.prefs.autoSwitch || prefs.paidApiFallback !== this.prefs.paidApiFallback;
    const resumed = this.resumes();
    this.prefs = prefs;
    setShareMcpSignIns(prefs.shareMcpSignIns);
    setClaudeMains(prefs.routeClaudeConfigDirs);
    // Turned off (or a switch it needs), agents waiting for an account to have room are forgotten:
    // turned on again, none of them is carried on.
    if (resumed && !this.resumes()) void this.forgetWaits().catch((error: unknown) => log("could not forget the agents waiting for an account", error));
    // Whether limited accounts are skipped, and paid API accounts may stand in, decides where agents
    // belong: move them now, not at the next upkeep.
    if (routingChanged && this.paseo) void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
  }

  /**
   * Has background work run on the plugin's own connection (`server.paseo`, Paseo 0.23 and later).
   * That Paseo closes the one an RPC handler gets once the handler returns, so it can't be kept.
   */
  useOwnConnection(paseo: PaseoApi): void {
    this.own = paseo;
  }

  /**
   * Remember a connection for background work (cleanup, failover): the plugin's own, or on an older
   * Paseo, where every handler gets the plugin's, the one given.
   */
  attach(paseo: PaseoApi): void {
    if (this.paseo) return;
    this.paseo = this.own ?? paseo;
    this.checkCodexSpeed();
  }

  /**
   * Which connection an RPC's work on an agent runs on when it can outlast the answer. The caller's
   * closes with the answer on Paseo 0.23 and later, and a reload cut off there counts as failed though
   * Paseo finishes it. The plugin's own lasts, but may change any agent, so an agent gets it only once
   * the caller's shows it, which it does only within the caller's scope, and only with the permission
   * to change agents. An older Paseo gives every caller the plugin's.
   */
  private reach(caller: PaseoApi, permissions: readonly string[] | undefined): Reach {
    const own = this.own;
    if (!own || caller === own) return async () => caller;
    if (!permissions?.includes(WRITE_PERMISSION)) return async () => null;
    return async (agentId) => ((await findAgent(caller, agentId)) ? own : null);
  }

  async start(): Promise<void> {
    // Upkeep runs even when a startup step fails (the registry can't be read or written for a
    // moment, say): it tries the step again until it works.
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => log("upkeep failed", error)), UPKEEP_MS);
    this.timer.unref?.();
    await this.startUp();
    void this.tick().catch(() => undefined);
  }

  /** Shows the last readings and registers the CLIs' own logins, once it all works. */
  private startUp(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.starting ??= (async () => {
      // The last readings show right away; fresh ones replace them as they arrive.
      this.loadingReadings = loadReadings().then((readings) => {
        for (const [accountId, reading] of readings) if (!this.usage.has(accountId)) this.usage.set(accountId, reading);
      });
      await this.loadingReadings;
      await Promise.all(FAMILIES.map((family) => this.ensureFamily(family)));
      this.started = true;
      await this.reportStrayHomes().catch(() => undefined);
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    clearTimeout(this.codexSpeedExpiry);
    if (this.usageSave) {
      clearTimeout(this.usageSave);
      await saveReadings(this.usage).catch(() => undefined);
    }
    for (const login of this.logins.values()) login.handle?.cancel();
  }

  // ------------------------------------------------------------------ upkeep

  /** Checks the CLI is installed and registers its own login as an account. */
  private async ensureFamily(family: Family): Promise<void> {
    const adapter = this.adapters[family];
    const availability = await adapter.available().catch((error: unknown) => ({ ok: false, detail: describe(error) }));
    this.availability.set(family, { ...availability, at: Date.now() });
    if (!availability.ok) return;
    const identity = await adapter.identity(null, { livePlan: family === "claude" }).catch(() => null);
    this.identityCheckedAt.set(MAIN_ACCOUNT_ID[family], Date.now());
    let handedOver = false;
    await this.store.update((draft) => {
      let main = findAccount(draft, MAIN_ACCOUNT_ID[family]);
      if (!main) {
        // Antigravity can run on a gateway or on an isolated login. Leave the CLI out of its
        // account list while a probe finds it signed out; a check that failed proves nothing.
        if (family === "antigravity" && identity && !identity.signedIn) return;
        main = newAccount({ id: MAIN_ACCOUNT_ID[family], family, kind: "main", home: null });
        main.signedIn = false;
        // Kept until a sign-in names it: Pi's never does.
        main.label = `${FAMILY_LABEL[family]} (CLI login)`;
        draft.accounts.unshift(main);
      }
      if (identity) handedOver = this.updateAccountIdentity(draft, main, identity);
      if (!main.label) main.label = `${FAMILY_LABEL[family]} (CLI login)`;
    });
    if (handedOver) this.forgetReading(MAIN_ACCOUNT_ID[family]);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (!this.started) await this.startUp().catch((error: unknown) => log("startup still didn't finish; trying again in 30 s", error));
    const now = Date.now();
    for (const family of FAMILIES) {
      const availability = this.availability.get(family);
      if (availability && !availability.ok && now - availability.at > AVAILABILITY_MS) {
        void this.ensureFamily(family).catch(() => undefined);
      }
    }
    // Moves a stop cut short are finished first: the checks below read an account's folder, and the
    // sync further down would make the old one again.
    if (this.hasRecordedMoves(await this.store.read())) await this.finishRecordedMoves();
    const state = await this.store.read();
    if (!mainAccount(state, "antigravity") && this.availability.get("antigravity")?.ok &&
        now - (this.identityCheckedAt.get(MAIN_ACCOUNT_ID.antigravity) ?? 0) > IDENTITY_MS) {
      void this.ensureFamily("antigravity").catch(() => undefined);
    }
    for (const account of state.accounts) {
      // One still on record (both folders there, say) waits: its folder isn't settled.
      if (state.moves[account.id]) continue;
      const attempted = this.usageAttemptAt.get(account.id) ?? 0;
      const busy = now - (this.activeAt.get(account.id) ?? 0) < ACTIVE_WINDOW_MS;
      const isDefault = defaultAccount(state, account.family)?.id === account.id;
      const every = account.disabled ? USAGE_IDLE_MS : busy ? USAGE_BUSY_MS : isDefault ? USAGE_DEFAULT_MS : USAGE_IDLE_MS;
      if (account.signedIn && now - attempted > every) {
        void this.refreshUsage(account.id).catch((error: unknown) => log(`usage refresh for ${account.label} failed`, error));
      }
      if (now - (this.identityCheckedAt.get(account.id) ?? 0) > IDENTITY_MS) {
        void this.refreshIdentity(account.id, true).catch(() => undefined);
      }
      if (account.signedIn && now - (this.egressCheckedAt.get(account.id) ?? 0) >= EGRESS_MS) void this.checkEgress(account);
    }
    for (const [id, login] of this.logins) {
      if (login.finishedAt && now - login.finishedAt > LOGIN_TTL_MS) this.logins.delete(id);
      else if (!login.finishedAt && now - Date.parse(login.view.startedAt) > LOGIN_TTL_MS) void this.cancelLogin(id);
    }
    // Keep added Claude and Pi homes in step with main (shared entries, generated settings; a Pi home's
    // sign-ins too) even when they're only used from a terminal, which ZeroSub never sees start.
    for (const account of (await this.store.read()).accounts) {
      if ((account.family === "claude" || account.family === "pi") && account.kind === "managed" && account.home && !this.moving.has(account.id)) {
        await this.adapters[account.family]
          .prepareHome(account.home, this.stillHas(account))
          .catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      }
    }
    await this.syncClaudeMainHomes().catch((error: unknown) => log("could not refresh Claude homes in other config folders", error));
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    if (this.paseo) {
      this.checkCodexSpeed();
      await this.forgetEndedSessions(this.paseo).catch((error: unknown) => log("could not check which agents closed while ZeroSub was off", error));
      void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
      void this.resumeWaiting(this.paseo).catch((error: unknown) => log("carrying on agents that waited for an account failed", error));
      await this.cleanUpHomes(this.paseo);
    }
  }

  /**
   * Keeps each Claude account's homes in other config folders (see `prepareClaudeMainHome`) in step
   * and reads which are signed in. Only homes already made: one is made when an agent first runs
   * there. A removed account's go once no session runs on it, and so do a folder's once no entry uses
   * it (see `pruneClaudeMainHomes`).
   */
  private async syncClaudeMainHomes(): Promise<void> {
    const state = await this.store.read();
    this.noteAccountHomes(state);
    const claude = state.accounts.filter((account) => account.family === "claude");
    // Folders no entry uses any more only go once the config has been read with the preference on:
    // turned off, or before the config is first read, every home and its sign-in stays.
    const configured = claudeMainDirs();
    // A removed account's homes stay while a session still runs on it, as its own home does (see
    // `cleanUpHome`): its turn finishes before it's moved, and signing out there would cut that short.
    const running = Object.values(state.sessions).filter((session) => session.family === "claude").map((session) => session.accountId);
    await pruneClaudeMainHomes(
      new Set([...claude.map((account) => account.id), ...running]),
      this.prefs.routeClaudeConfigDirs && configured ? new Set(configured) : undefined,
      (home) => this.adapters.claude.logout(home),
    );
    // Turned off, no agent runs in them: they're kept as they are. A folder that's gone (the user
    // deleted it) isn't made again by refreshing its homes.
    if (!this.prefs.routeClaudeConfigDirs) return;
    for (const main of await claudeMainsOnDisk()) {
      if (!(await stat(main).catch(() => null))?.isDirectory()) continue;
      for (const account of claude) {
        if (this.moving.has(account.id) || !(await hasClaudeMainHome(main, account.id))) continue;
        await this.prepareMainHome(main, account, this.homeNow(account)).catch((error: unknown) =>
          log(`could not refresh the home of ${account.label} in ${main}`, error),
        );
      }
      await this.checkScopeSignIns(main, state);
    }
  }

  /** Tells `FamilyResolver` which folders are accounts' homes, so none is taken for a config folder of an entry's own. */
  private noteAccountHomes(state: StoredState): void {
    const homes: string[] = [];
    for (const account of state.accounts) {
      if (account.home) homes.push(account.home);
      const now = this.homeNow(account);
      if (now) homes.push(now);
    }
    for (const move of Object.values(state.moves)) homes.push(move.from, move.to);
    setAccountHomes(homes);
  }

  /**
   * Reads which subscription accounts aren't signed in in their home in `main`, as themselves (see
   * `scopeSignedOut`, `claudeMainSignedIn`). An API or AWS Bedrock account needs no sign-in there, but
   * an API account whose key would cross a proxy there as plain http:// is out too (see `folderClearText`).
   */
  private async checkScopeSignIns(main: string, state: StoredState): Promise<Set<string>> {
    const out = new Set<string>();
    for (const account of state.accounts) {
      if (account.family !== "claude") continue;
      if (account.auth === "api" ? await this.folderClearText(main, account) : !(await claudeMainSignedIn(main, account.id, account.identity))) out.add(account.id);
    }
    this.scopeSignedOut.set(main, out);
    return out;
  }

  /**
   * The proxy an API account's key would cross as plain http:// in `main`, read from its home there
   * (made from `main`'s settings, whose env may carry a proxy) or, before it has one, from `main`'s
   * own settings, also under the env of each entry that runs Claude there (see `claudeMainEnvs`);
   * null when none would. A proxy of the account's own is the user's to trust, as when it was added
   * (see `refuseClearText`).
   */
  private async folderClearText(main: string, account: StoredAccount): Promise<string | null> {
    const adapter = this.adapters.claude;
    const home = this.homeNow(account);
    if (!home || account.auth !== "api" || isBedrockAccount(account) || !adapter.clearTextProxy) return null;
    const api = await adapter.api?.(home).catch(() => null);
    if (!api || !plainHttp(api.baseUrl) || (await adapter.proxyState?.(home).catch(() => null))?.own) return null;
    const there = (await hasClaudeMainHome(main, account.id)) ? claudeMainHome(main, account.id) : main;
    for (const entryEnv of [{}, ...claudeMainEnvs(main)]) {
      const through = await adapter.clearTextProxy(there, api.baseUrl, undefined, entryEnv);
      if (through) return through;
    }
    return null;
  }

  /**
   * As `folderClearText`, for a session of `provider` opening on `home`, the account's own home, when
   * the config folder of its own `provider` is routed for is the CLI's (see `claudeCliFolderEnv`):
   * Paseo starts it with that entry's env, whose proxy would carry the key too. While the home is being
   * moved its key can't be read, and a session opening on it makes the move give way, folder and key
   * coming back, so an API account isn't opened there then.
   */
  private async cliFolderClearText(provider: string, account: StoredAccount, home: string | null): Promise<string | null> {
    const adapter = this.adapters.claude;
    const entryEnv = claudeCliFolderEnv(provider);
    if (!entryEnv || !home || account.auth !== "api" || isBedrockAccount(account) || !adapter.clearTextProxy) return null;
    if (this.moving.has(account.id) || (await this.store.read()).moves[account.id] !== undefined) {
      throw new Error(`${account.label}'s folder is being moved. Try again once that's done (its card says when).`);
    }
    const api = await adapter.api?.(home).catch(() => null);
    if (!api || !plainHttp(api.baseUrl) || (await adapter.proxyState?.(home).catch(() => null))?.own) return null;
    return adapter.clearTextProxy(home, api.baseUrl, undefined, entryEnv);
  }

  /**
   * Whether no subscription account is signed in in its home in `main`, a config folder of an entry's
   * own (see `scopeSignedOut`): that entry's agents then run on whatever the folder itself is signed
   * in to, which paid fallback doesn't take them off. A paid account the user chose still takes them.
   */
  private noneSignedIn(state: StoredState, main: string | null | undefined): boolean {
    const out = main ? this.scopeSignedOut.get(main) : undefined;
    return !!out && state.accounts.every((account) => account.family !== "claude" || account.auth === "api" || out.has(account.id));
  }

  /**
   * `state` as routing sees it for an agent of an entry with a config folder of its own: an account
   * not signed in in that folder reads as signed out, for this agent only.
   */
  private scopedState(state: StoredState, main: string | null | undefined): StoredState {
    const out = main ? this.scopeSignedOut.get(main) : undefined;
    if (!out || out.size === 0) return state;
    return { ...state, accounts: state.accounts.map((account) => (out.has(account.id) ? { ...account, signedIn: false } : account)) };
  }

  /** `state` as every choice for this agent sees it (see `scopedState`). */
  private agentState(state: StoredState, agentId: string): StoredState {
    return this.scopedState(state, this.agentMains.get(agentId));
  }

  /**
   * Notes the config folder of its own an agent's entry runs Claude in (see `agentMains`) for one
   * whose session hasn't opened since the entry was routed (it opened before the preference was on),
   * so it's judged by the sign-ins there too.
   */
  private async noteAgentMain(agent: { id: string; provider: string }, family: Family, state: StoredState): Promise<void> {
    const main = family === "claude" && !this.agentMains.has(agent.id) ? claudeMainOf(agent.provider) : null;
    if (!main) return;
    this.agentMains.set(agent.id, main);
    if (!this.scopeSignedOut.has(main)) await this.checkScopeSignIns(main, state);
  }

  /**
   * Whether an agent runs on its config folder's own sign-in, which no account stands for: one of an
   * entry with a config folder of its own (see `agentMains`) with no session on record, as it opened
   * while no account was signed in there, or before the preference was on (see `unrecordedOn`).
   */
  private onFolderLogin(state: StoredState, agentId: string): boolean {
    return this.agentMains.has(agentId) && !state.sessions[agentId];
  }

  private async refreshIdentity(accountId: string, livePlan = false): Promise<void> {
    this.identityCheckedAt.set(accountId, Date.now());
    const account = findAccount(await this.store.read(), accountId);
    // A Pi API account's key is only known to work from a turn: a refused one is learned from a failed turn.
    if (!account || account.auth === "api") return;
    // A check that can't tell (Claude's keychain unreadable just now, say) changes nothing; the next one may.
    const read = () =>
      this.adapters[account.family].identity(account.home, { livePlan: livePlan && account.family === "claude" }).catch((error: unknown) => {
        log(`could not check whether ${account.label} is signed in`, error);
        return null;
      });
    let identity = await read();
    if (identity && !identity.signedIn && account.signedIn) {
      // One reading taken while another process renews the token can say signed out (see `SIGN_OUT_RECHECK_MS`).
      await delay(this.signOutRecheckMs);
      identity = await read();
    }
    if (!identity) return;
    let handedOver = false;
    await this.store.update((draft) => {
      const target = findAccount(draft, accountId);
      if (target) handedOver = this.updateAccountIdentity(draft, target, identity);
    });
    if (handedOver) this.forgetReading(accountId);
  }

  private updateAccountIdentity(state: StoredState, account: StoredAccount, identity: Identity): boolean {
    const handedOver = applyIdentity(account, identity, state);
    if (account.family !== "antigravity" || account.auth !== "subscription") return handedOver;

    for (const paused of accountsOf(state, "antigravity")) {
      if (!paused.pausedFor || (paused.id !== account.id && paused.pausedFor !== account.id)) continue;
      const preferred = findAccount(state, paused.pausedFor);
      if (preferred?.signedIn && (!preferred.identity || !paused.identity || canPairSubscription("antigravity", preferred, paused))) continue;
      delete paused.pausedFor;
      paused.disabled = false;
    }

    const cli = mainAccount(state, "antigravity");
    if (!cli?.signedIn || cli.disabled) return handedOver;
    const peer = subscriptionLoginPeer(state, cli);
    if (!peer?.signedIn || peer.disabled) return handedOver;
    const next = state.nextAgent.antigravity;
    if (next && Date.parse(next.until) > Date.now() && (next.accountId === cli.id || next.accountId === peer.id)) return handedOver;
    if (state.defaults.antigravity === cli.id) preferSubscriptionLogin(state, cli, peer, this.adapters.antigravity.portable);
    else preferSubscriptionLogin(state, peer, cli, this.adapters.antigravity.portable);
    return handedOver;
  }

  /** The CLI login now belongs to someone else, so the last reading, its refresh timing and a reset just spent were the previous person's. */
  private forgetReading(accountId: string): void {
    console.log(`[ZeroSub] the CLI login for ${accountId} changed hands; dropping its old usage and limit`);
    this.setUsage(accountId, null);
    this.usageLive.delete(accountId);
    this.usageRetryAt.delete(accountId);
    this.usageAttemptAt.delete(accountId);
    this.lastRedeemAt.delete(accountId);
    void this.refreshUsage(accountId, true).catch(() => undefined);
  }

  /**
   * Forgets records from before this run of sessions that have ended since: an agent that closed
   * while ZeroSub was off sent no `agent.closed`, and opened again while ZeroSub is off it runs on
   * the CLI login. Once a run, once Paseo has said what became of each. Only open agents are listed,
   * and the others with a record looked up: listing archived agents too would page through every
   * agent the host has ever had. One that closed and opened again while ZeroSub was off looks like
   * one that stayed open, so its record stays until its session next opens.
   */
  private async forgetEndedSessions(paseo: PaseoApi): Promise<void> {
    if (this.endedForgotten) return;
    // Every session routing opens this run is recorded afresh, so only older records can be stale.
    const older = (session: LiveSession) => Date.parse(session.openedAt) < this.startedAt;
    const tries = (agentId: string) => this.endedUnanswered.get(agentId) ?? 0;
    // One Paseo couldn't say about is asked about after the rest, and left as it is after ENDED_TRIES.
    const recorded = Object.entries((await this.store.read()).sessions)
      .filter(([agentId, session]) => older(session) && tries(agentId) < ENDED_TRIES)
      .map(([agentId]) => agentId)
      .sort((left, right) => tries(left) - tries(right));
    let answered = true;
    if (recorded.length > 0) {
      const open = new Map((await listAgents(paseo, false)).agents.map((agent) => [agent.id, agent]));
      const ended = new Set<string>();
      for (const agentId of recorded) {
        const agent = open.get(agentId) ?? (await findAgent(paseo, agentId));
        // Paseo isn't answering: the rest are asked about at the next upkeep.
        if (agent === undefined) {
          this.endedUnanswered.set(agentId, tries(agentId) + 1);
          answered = false;
          break;
        }
        if (agent && (agent.archived || agent.status === "closed")) ended.add(agentId);
      }
      if (ended.size > 0) {
        await this.store.update((draft) => {
          for (const [agentId, session] of Object.entries(draft.sessions)) if (ended.has(agentId) && older(session)) delete draft.sessions[agentId];
        });
      }
    }
    if (answered) this.endedForgotten = true;
  }

  /**
   * Forget bindings and sessions of agents that no longer exist (including Paseo's internal helpers),
   * and tasks none of whose tabs is open any more.
   */
  private async prune(paseo: PaseoApi): Promise<void> {
    const now = Date.now();
    if (now - this.lastPrune < PRUNE_MS) return;
    this.lastPrune = now;
    // Only open agents are listed: with archived ones too, the list is every agent the host has ever
    // had, and paging through tens of thousands of them kept Paseo busy for a minute each pass.
    const { agents, complete } = await listAgents(paseo, false);
    if (!complete) return; // Can't tell "not open" from "not listed".
    const listed = new Set(agents.map((agent) => agent.id));
    const active = new Set(agents.filter((agent) => !agent.archived).map((agent) => agent.id));
    const state = await this.store.read();
    const old = (at: string) => now - (Date.parse(at) || 0) > PRUNE_MS;
    // A task none of whose tabs is open or switching is over. A hand-off that may have sent its prompt
    // stays on record while its tab could come back. A failed creation sent nothing, so it doesn't keep
    // the task's record alive.
    const over = (chain: ContinuationChain) => Object.keys(chain.members).every((id) => !active.has(id) && !this.switching.has(id));
    const sentTo = (chain: ContinuationChain) => (chain.pending?.stage === "sending" ? chain.pending.agentId : undefined);
    const finished = Object.entries(state.continuations).filter(([, chain]) => over(chain));
    // An agent that isn't listed is archived, gone, or in a background workspace (which Paseo's list
    // leaves out, though it still runs and opens sessions), so one with a record is looked up: only
    // one Paseo doesn't know, or one of its hidden helpers, is gone.
    const unlisted = new Set(
      [
        ...Object.entries(state.sessions).filter(([, session]) => old(session.openedAt)).map(([id]) => id),
        ...Object.entries(state.bindings).filter(([, binding]) => old(binding.at)).map(([id]) => id),
        ...finished.flatMap(([, chain]) => sentTo(chain) ?? []),
      ].filter((id) => !listed.has(id)),
    );
    const gone = await this.unlistedGone(paseo, unlisted, now);
    const staleSessions = Object.entries(state.sessions).filter(([id, session]) => gone.has(id) && old(session.openedAt));
    const staleBindings = Object.entries(state.bindings).filter(([id, binding]) => gone.has(id) && old(binding.at));
    // An archived agent's folder is dropped when it's archived (see `onAgentArchived`).
    for (const id of this.agentMains.keys()) if (gone.has(id)) this.agentMains.delete(id);
    for (const id of this.agentNativeIds.keys()) if (gone.has(id)) this.agentNativeIds.delete(id);
    const staleChains = finished.filter(([, chain]) => {
      const tab = sentTo(chain);
      // Asked again: a switch may have started on one of its tabs while Paseo was being asked.
      return over(chain) && (tab === undefined || gone.has(tab));
    });
    if (staleSessions.length === 0 && staleBindings.length === 0 && staleChains.length === 0) return;
    await this.store.update((draft) => {
      for (const [id] of staleSessions) delete draft.sessions[id];
      for (const [id] of staleBindings) delete draft.bindings[id];
      // A task a hand-off has changed since (a tab added, a prompt on its way) stays for a later pass.
      for (const [id, chain] of staleChains) if (isDeepStrictEqual(draft.continuations[id], chain)) delete draft.continuations[id];
    });
  }

  /**
   * The agents among these, none of them listed as open, that Paseo says are gone. One it still has
   * isn't asked about again for PRUNE_RECHECK_MS, and a pass asks about at most PRUNE_LOOKUPS: ones
   * never asked about first, then those asked about longest ago. A pass stops at the first one Paseo
   * can't say about, rather than keep a daemon that isn't answering busy; that one waits behind the
   * others next time.
   */
  private async unlistedGone(paseo: PaseoApi, unlisted: ReadonlySet<string>, now: number): Promise<Set<string>> {
    // One listed since (unarchived, say) is asked about afresh once it leaves the list again.
    for (const id of this.lookedUp.keys()) if (!unlisted.has(id)) this.lookedUp.delete(id);
    const askedAt = (id: string) => this.lookedUp.get(id)?.at ?? 0;
    const due = [...unlisted]
      .filter((id) => {
        const last = this.lookedUp.get(id);
        return !last?.found || now - last.at >= PRUNE_RECHECK_MS;
      })
      .sort((left, right) => askedAt(left) - askedAt(right))
      .slice(0, PRUNE_LOOKUPS);
    const gone = new Set<string>();
    for (const id of due) {
      const agent = await findAgent(paseo, id);
      if (agent === null) {
        gone.add(id);
        this.lookedUp.delete(id);
        continue;
      }
      this.lookedUp.set(id, { at: now, found: agent !== undefined });
      if (agent === undefined) break;
    }
    return gone;
  }

  /**
   * Signs out and deletes the homes listed for cleanup (see `StoredState.cleanup`): a removed
   * account's, and a new account's whose sign-in never finished, once no live agent session runs on
   * it any more. A home that isn't listed is never touched, whatever the registry says about it: a
   * damaged or hand-edited registry may simply be missing its account. One pass at a time.
   */
  cleanUpHomes(paseo: PaseoApi): Promise<void> {
    this.cleaning ??= this.cleanUpPass(paseo).finally(() => {
      this.cleaning = null;
    });
    return this.cleaning;
  }

  private async cleanUpPass(paseo: PaseoApi): Promise<void> {
    const state = await this.store.read();
    const owned = new Set(state.accounts.map((account) => account.home));
    const busy = new Set<string>();
    for (const login of this.logins.values()) {
      const active = !login.finishedAt || login.saving || Date.now() - login.finishedAt < LOGIN_GRACE_MS;
      if (active && login.home) busy.add(login.home);
    }
    for (const home of this.creatingHomes) busy.add(home);
    for (const [home, entry] of Object.entries(state.cleanup)) {
      if (busy.has(home)) continue;
      // A removed account's folder of the user's is only signed out, and never a CLI's own login.
      const signOutOnly = entry.signOutOnly === true && entry.why === "removed" && isAbsolute(home) && !(await reachesCliHome(home));
      if (!signOutOnly && !isAccountHome(home, entry.family)) {
        // Only a folder ZeroSub made in homes/ is ever signed out or deleted. An entry naming anything
        // else (a hand edit, say) could otherwise sign out the CLI's own login, keychain entry and all.
        await this.store.update((draft) => {
          delete draft.cleanup[home];
        });
        console.error(`[ZeroSub] left ${home} alone: it isn't an account home in ${homesDir()}`);
        continue;
      }
      if (owned.has(home)) {
        // An account uses it again (put back by hand, say), so it's never signed out from under it.
        await this.store.update((draft) => {
          if (draft.accounts.some((account) => account.home === home)) delete draft.cleanup[home];
        });
        continue;
      }
      await this.cleanUpHome(paseo, home, entry, state).catch((error: unknown) => log(`cleaning up ${home} failed`, error));
    }
  }

  private async cleanUpHome(paseo: PaseoApi, home: string, entry: Cleanup, state: StoredState): Promise<void> {
    const users = Object.entries(state.sessions)
      .filter(([, session]) => session.accountId === entry.accountId)
      .map(([agentId]) => agentId);
    for (const agentId of users) {
      const info = await agentInfo(paseo, agentId);
      if (info && !info.archived && info.status !== "closed") return; // Still in use: a later pass.
    }
    // The registry this pass read may be out of date by now (Paseo took a while to answer, say).
    if (!(await this.stillToCleanUp(home))) return;
    // A sign-in this run saw end without an account is its own to undo. One left by an earlier run
    // only goes if it isn't signed in: a registry restored from an older copy can still list a
    // sign-in that has since become an account the registry no longer knows.
    // An API account (every Pi one) is saved, and its entry dropped, in one write (see `addApiAccount`):
    // an entry left means it never became an account, so its home goes, key and all, though Claude
    // Code calls a home with a key signed in.
    // So is an Azure OpenAI or AWS Bedrock account's (its home holds azure.json or bedrock.json):
    // nothing in it signs in.
    const apiHome =
      entry.family === "pi" ||
      (entry.family === "codex" && isAzureHome(home)) ||
      (entry.family === "claude" && isBedrockHome(home)) ||
      (await this.adapters[entry.family].api?.(home).catch(() => null)) != null;
    const earlier = entry.why === "unfinished" && !apiHome && !this.endedHere(home);
    // The user's folder stays (see `remove`); only its sign-in goes.
    const keep = entry.signOutOnly === true;
    let deleteFolder = !keep;
    if (entry.family === "antigravity" && entry.why === "removed" && deleteFolder) {
      // A busy agent on a removed home may have written turns before closing; migrate any newer DBs/brains first.
      const latest = await this.store.read();
      const dest = this.antigravityMigrationTarget(latest, entry.accountId);
      const destHome = dest ? this.homeNow(dest) : null;
      const migrated = await migrateAllAntigravityConversations(home, destHome).catch(() => ({ migrated: 0, failed: ["*"], incomplete: [] }));
      const left = migrated.failed.length + migrated.incomplete.length;
      if (left > 0) {
        // The account is gone, so its sign-in goes now (agy's sign-out is deleting it): only the folder
        // waits, for a later pass to move what's left of its conversations.
        await forgetAntigravitySignIn(home).catch((error: unknown) => log(`could not delete the sign-in in ${home}`, error));
        console.warn(`[ZeroSub] deferring cleanup of ${home}: could not migrate ${left} Antigravity conversation(s); its sign-in is deleted`);
        return;
      }
    }
    let outcome: string;
    try {
      if (earlier) {
        const signedIn = (await this.adapters[entry.family].identity(home)).signedIn;
        if (signedIn) deleteFolder = false;
        outcome = signedIn
          ? `left ${home} alone: no account uses it, but it's signed in, so it may be an account missing from the registry`
          : `deleted ${home}, left by a sign-in that never finished`;
      } else {
        await this.adapters[entry.family].logout(home);
        // The folder stays, so a sign-out that didn't take would leave the account working: one that
        // still reads as signed in (or can't be read) fails like a sign-out that threw, and is retried.
        if (keep && (await this.adapters[entry.family].identity(home)).signedIn) throw new Error(`${home} is still signed in after signing out`);
        outcome = keep
          ? `signed out ${home}; its folder is the user's, so it stays`
          : entry.why === "unfinished" && apiHome
            ? `deleted ${home}, left by an API account that was never saved`
            : `signed out and deleted ${home}`;
      }
    } catch (error) {
      const failures = (this.cleanupFailures.get(home) ?? 0) + 1;
      this.cleanupFailures.set(home, failures);
      log(`cleaning up ${home} failed`, error);
      if (failures < CLEANUP_TRIES) return;
      // A removed account's home goes anyway, as before; one that may be a lost account stays.
      if (earlier) deleteFolder = false;
      outcome = earlier
        ? `gave up checking whether ${home} is signed in, and left it alone`
        : keep
          ? `gave up signing out ${home}, so its sign-in may still be valid; its folder stays`
          : `gave up signing out ${home}, so its sign-in may still be valid; deleted it anyway`;
    }
    this.cleanupFailures.delete(home);
    // Checked again just before the folder goes: signing out can take a while too.
    if (deleteFolder && !(await this.stillToCleanUp(home))) return;
    if (deleteFolder) await removeHome(home);
    await this.store.update((draft) => {
      delete draft.cleanup[home];
      for (const agentId of users) if (draft.sessions[agentId]?.accountId === entry.accountId) delete draft.sessions[agentId];
    });
    console.log(`[ZeroSub] ${outcome}`);
  }

  /**
   * Whether `home` is still listed for cleanup with no account using it, read from the registry as it
   * is now. One an account uses again comes off the list, as in `cleanUpPass`.
   */
  private async stillToCleanUp(home: string): Promise<boolean> {
    const state = await this.store.read();
    if (!state.cleanup[home]) return false;
    if (!state.accounts.some((account) => account.home === home)) return true;
    await this.store.update((draft) => {
      if (draft.accounts.some((account) => account.home === home)) delete draft.cleanup[home];
    });
    return false;
  }

  /** Whether a sign-in into `home` ran in this process and has ended. */
  private endedHere(home: string): boolean {
    return [...this.logins.values()].some((login) => login.home === home && login.finishedAt !== null);
  }

  /**
   * Folders in `homesDir()` that no account uses and nothing will clean up: leftovers of an earlier
   * version, or homes of accounts a damaged registry lost. They are only ever reported.
   */
  async strayHomes(): Promise<string[]> {
    const state = await this.store.read();
    const known = new Set<string | null>([...state.accounts.map((account) => account.home), ...Object.keys(state.cleanup)]);
    const names = await readdir(homesDir()).catch(() => [] as string[]);
    return names.filter((name) => !name.startsWith(".") && !known.has(join(homesDir(), name)));
  }

  private async reportStrayHomes(): Promise<void> {
    const stray = await this.strayHomes();
    if (stray.length === 0) return;
    console.error(
      `[ZeroSub] no account uses ${stray.join(", ")} in ${homesDir()}, so ${stray.length === 1 ? "it is" : "they are"} left alone. ` +
        "If accounts are missing, restore state.json; otherwise sign them out and delete them yourself.",
    );
  }

  private scheduleCleanup(): void {
    const paseo = this.paseo;
    if (!paseo) return;
    setTimeout(
      () => void this.cleanUpHomes(paseo).catch((error: unknown) => log("cleanup failed", error)),
      LOGIN_GRACE_MS + 500,
    ).unref?.();
  }

  // ------------------------------------------------------------------ hooks

  /**
   * Applies the temporary speed at creation before the provider starts the first turn. A hand-off
   * names the account it's bound to (`handoffAccount`): only that account decides.
   */
  private async codexFastOnCreate(request: AgentCreateRequest, paseo: PaseoApi, handoffAccount: string | undefined): Promise<AgentCreateRequest | undefined> {
    const catalog = paseo.providers as CodexSpeedCatalog | undefined;
    if (!catalog?.listControls || !takesAgentMetadata(paseo) || (await this.families.resolve(paseo))[request.config.provider] !== "codex") return undefined;
    const state = await this.store.read();
    if (!state.accounts.some((account) => account.codexFastUntil)) return undefined;
    const config = request.config as typeof request.config & { providerOptions?: Record<string, unknown> };

    const now = Date.now();
    const canUse = (account: StoredAccount | undefined) => this.canUseFast(account, now);
    // Every account the new agent may run on must allow Fast.
    let accounts: (StoredAccount | undefined)[];
    if (handoffAccount !== undefined) {
      // A hand-off is bound to its account before it's created.
      accounts = [findAccount(state, handoffAccount)];
    } else {
      // A late account decision may pick a different login when spreading, or consume a one-time
      // pick before this opens.
      const input: RouteInput = {
        agentId: "",
        family: "codex",
        reason: "create",
        now,
        portable: false,
        autoSwitch: this.prefs.autoSwitch,
        balanceNewAgents: this.prefs.balanceNewAgents,
        paidFallback: this.prefs.paidApiFallback,
        autoRedeem: this.prefs.autoRedeem,
        requested: requestedAccount(request),
        model: config.model,
        usageOf: (id) => this.usage.get(id),
        pendingOf: (id) => this.pendingOn(id, now),
      };
      // It may also go to a login whose catalog has its model: the open reads the same catalogs, kept a minute.
      const catalogs = await this.codexCatalogs(state, config.provider, config.model) ?? new Map<string, ReadonlySet<string>>();
      let route: RouteDecision | null;
      let next: RouteDecision | null;
      try {
        route = chooseCodexAccount(state, input, catalogs);
        next = chooseCodexAccount(state, { ...input, allowNextPick: true }, catalogs);
      } catch (error) {
        // Its open will refuse the model (see `onSessionOpen`), so there's no speed to set.
        if (error instanceof CodexModelUnavailable) return undefined;
        throw error;
      }
      if (this.prefs.balanceNewAgents && route?.bind?.source !== "user" && accountsOf(state, "codex").some(
        (account) => account.signedIn && !account.disabled && !canUse(account),
      )) return undefined;
      accounts = [route?.account, next?.account];
    }
    // The session can fall back to the CLI login if routing fails.
    const main = mainAccount(state, "codex");
    if (main?.signedIn) accounts.push(main);
    if (!accounts.every(canUse)) return undefined;

    const providerOptions = { ...config.featureValues, ...config.providerOptions };
    const provider = config.model ? `${config.provider}/${config.model}` : config.provider;
    const speed = await deadline(catalog.listControls({ provider, cwd: config.cwd, providerOptions }), 3_000, "Codex speed catalog timed out");
    if (speed.error || !codexFastChoice(speed) || !standardSpeed(speed)) return undefined;
    const latest = await this.store.read();
    const checkedAt = Date.now();
    if (!accounts.every((account) => this.canUseFast(findAccount(latest, account!.id), checkedAt))) return undefined;

    const { metadata } = request as { metadata?: Record<string, unknown> | null };
    return {
      ...request,
      config: { ...config, providerOptions: { ...providerOptions, service_tier: "fast" } },
      metadata: { ...metadata, [CODEX_FAST_METADATA_KEY]: true },
    } as AgentCreateRequest;
  }

  private canUseFast(account: StoredAccount | undefined, now: number): boolean {
    return canUseCodexFast(account, account && this.usage.get(account.id), now);
  }

  /** Adjust an open agent without reloading its session. Codex reads its new speed on its next turn. */
  private checkCodexSpeed(rescan = false): void {
    const paseo = this.paseo;
    if (!paseo || this.stopped) return;
    if (this.syncingCodexSpeed) {
      this.codexSpeedRescan ||= rescan;
      return;
    }
    if (typeof (paseo.agents?.ref?.("zerosub") as CodexSpeedHandle | undefined)?.setOptions !== "function") return;
    this.syncingCodexSpeed = true;
    void this.syncCodexAgents(paseo)
      .catch((error: unknown) => log("could not check Codex speed", error))
      .finally(() => {
        this.syncingCodexSpeed = false;
        if (!this.codexSpeedRescan) return;
        this.codexSpeedRescan = false;
        this.checkCodexSpeed();
      });
  }

  private async syncCodexAgents(paseo: PaseoApi): Promise<void> {
    const state = await this.store.read();
    if (this.stopped) return;
    const now = Date.now();
    clearTimeout(this.codexSpeedExpiry);
    const nextExpiry = Math.min(...state.accounts.map((account) => codexFastExpiresAt(account.codexFastUntil)).filter((expiry) => expiry > now));
    if (Number.isFinite(nextExpiry)) {
      this.codexSpeedExpiry = setTimeout(() => this.checkCodexSpeed(true), Math.min(nextExpiry - now, 2_147_483_647));
      this.codexSpeedExpiry.unref?.();
    }
    const { agents } = await listAgents(paseo, false, true);
    const candidates = agents.filter(({ id, status, archived, codexSpeed }) =>
      !archived && isLive(status) && (
        codexSpeed.metadata?.[CODEX_FAST_METADATA_KEY] === true || (
          codexFastChoice(codexSpeed) !== undefined && standardSpeed(codexSpeed) &&
          this.canUseFast(findAccount(state, this.runningOn(state, id, "codex")), now)
        )
      ),
    );
    if (candidates.length === 0) return;
    const families = await this.families.resolve(paseo);
    for (const candidate of candidates) {
      if (this.stopped) return;
      if (families[candidate.provider] !== "codex" && candidate.codexSpeed.metadata?.[CODEX_FAST_METADATA_KEY] !== true) continue;
      try {
        await this.syncCodexAgent(paseo, candidate.id, families);
      } catch (error) {
        log(`could not set Codex speed for ${candidate.id}`, error);
      }
    }
  }

  /** Serialize reload and background speed changes, reading the live account inside the lock. */
  private async syncCodexAgent(
    paseo: PaseoApi,
    agentId: string,
    families: Record<string, Family>,
    reload?: Reload,
    wasManaged = false,
  ): Promise<void> {
    let lock = this.codexSpeedLocks.get(agentId);
    if (!lock) this.codexSpeedLocks.set(agentId, (lock = { mutex: new Mutex(), users: 0 }));
    lock.users += 1;
    try {
      await lock.mutex.run(async () => {
        const agent = paseo.agents.ref(agentId);
        const handle: CodexSpeedHandle = agent as CodexSpeedHandle;
        const current = await agent.refresh().then((result) => result?.agent).catch((error: unknown) => {
          if (!reload || wasManaged) throw error;
          log(`could not refresh ${agentId} to check Codex speed`, error);
          return undefined;
        });
        if (!current || current.archivedAt || !isLive(current.status) || (!reload && current.status === "initializing")) {
          if (reload && wasManaged) throw new Error("Paseo couldn't check the reopened agent");
          return;
        }
        const speed: CodexSpeedState = current as CodexSpeedState;
        const managed = speed.metadata?.[CODEX_FAST_METADATA_KEY] === true;
        if (reload && wasManaged && !speed.metadata) throw new Error("Paseo didn't report the agent's speed metadata");
        if (reload && !managed) return;
        if (typeof handle.setMetadata !== "function" || typeof handle.setOptions !== "function") {
          if (managed && reload) throw new Error("Paseo can't update the managed Codex speed");
          return;
        }
        if (managed && !speed.options) throw new Error("Paseo didn't report the managed Codex speed");
        const latest = await this.store.read();
        if (!reload && this.codexReloads.has(agentId)) {
          this.codexReloadRescans.add(agentId);
          return;
        }
        const session = latest.sessions[agentId];
        if (reload && (this.unrouted.has(agentId) || !session || session.family !== "codex" ||
          (reload.opens === 1 && (session.accountId !== reload.opened?.wrote.accountId || session.openedAt !== reload.opened.wrote.openedAt)))) {
          throw new Error("the reopened session's account changed before its speed could be checked");
        }
        const account = findAccount(latest, this.runningOn(latest, agentId, "codex"));
        const enable = families[current.provider] === "codex" && this.canUseFast(account, Date.now());
        if (reload && enable) return;
        const tier = speed.options?.service_tier;
        if (managed && !enable && tier != null && tier !== "default" && tier !== "fast" && !codexFastChoice(speed)) {
          throw new Error("Paseo didn't report the Fast speed choice");
        }
        await syncCodexSpeed(handle as Required<CodexSpeedHandle>, speed, enable);
        if (reload) {
          const after = (await this.store.read()).sessions[agentId];
          if (this.unrouted.has(agentId) || !after || after.accountId !== session?.accountId || after.openedAt !== session.openedAt) {
            throw new Error("the reopened session's account changed while its speed was being checked");
          }
        }
      });
    } finally {
      if (--lock.users === 0) this.codexSpeedLocks.delete(agentId);
    }
  }

  /**
   * Routes every provider session (create, resume, refresh, import) to the agent's account. When
   * routing fails, or `abandoned` says Paseo stopped waiting for it, Paseo opens an interactive
   * session as it asked: on the CLI login. Then nothing routing recorded for it stands.
   */
  /**
   * Before Paseo creates an agent: a new Claude agent's mode goes into its metadata, so routing knows
   * it when the first session opens (see `CREATED_MODE_METADATA_KEY`). Only while paid fallback could
   * put it on Bedrock, and only on a Paseo that keeps metadata (0.16 and later, where the request
   * always carries it); otherwise the request is left as it is.
   */
  async onAgentCreate(original: AgentCreateRequest, context: PluginHookContext): Promise<AgentCreateRequest | undefined> {
    this.attach(context.paseo);
    // A hand-off's account is only for this hook: it isn't kept on the agent.
    const { metadata: sent } = original as { metadata?: Record<string, unknown> | null };
    const named = sent?.[HANDOFF_ACCOUNT_METADATA_KEY];
    const handoffAccount = typeof named === "string" ? named : undefined;
    let request = original;
    if (sent && HANDOFF_ACCOUNT_METADATA_KEY in sent) {
      const { [HANDOFF_ACCOUNT_METADATA_KEY]: _removed, ...rest } = sent;
      request = { ...original, metadata: rest } as AgentCreateRequest;
    }
    const model = request.config.model;
    if (request.config.provider === "codex" && sent && !handoffAccount && model && model !== "default") {
      const { metadata } = request as { metadata?: Record<string, unknown> | null };
      request = {
        ...request,
        metadata: { ...metadata, [CREATED_MODEL_METADATA_KEY]: model },
      } as AgentCreateRequest;
    }
    const unchanged = request === original ? undefined : request;

    const codex = await this.codexFastOnCreate(request, context.paseo, handoffAccount).catch((error: unknown) => {
      log("could not set speed for a new Codex agent", error);
      return undefined;
    });
    if (codex) return codex;
    const { metadata } = request as { metadata?: Record<string, unknown> | null };
    const modeId = request.config.modeId;
    if (!metadata || typeof metadata !== "object" || typeof modeId !== "string" || !modeId) return unchanged;
    if (!this.prefs.paidApiFallback || !(await this.store.read()).accounts.some((account) => isBedrockAccount(account))) return unchanged;
    if ((await this.families.resolve(context.paseo))[request.config.provider] !== "claude") return unchanged;
    return { ...request, metadata: { ...metadata, [CREATED_MODE_METADATA_KEY]: modeId } } as AgentCreateRequest;
  }

  async onSessionOpen(
    request: PluginSessionOpenRequest,
    context: PluginHookContext,
    abandoned?: AbortSignal,
  ): Promise<PluginSessionOpenRequest | undefined> {
    if (request.purpose !== "interactive") return this.route(request, context);
    const { agentId } = request;
    const opening: Opening = { startedAt: Date.now() };
    const routed = this.route(request, context, opening, abandoned);
    this.routing.set(routed, agentId);
    // Noted before Paseo goes on to open the session, so a reload waiting for it knows (see `reopenAgent`).
    const giveUp = () => this.unrouted.add(agentId);
    abandoned?.addEventListener("abort", giveUp, { once: true });
    try {
      const result = await routed;
      if (opening.unavailable) {
        await this.openedUnavailable(request, opening);
        return result;
      }
      if (!abandoned?.aborted) {
        if (result) {
          // A fresh session already runs on the routed account, so any pending switch is done.
          this.deferred.delete(agentId);
          this.failedMoves.delete(agentId);
          this.unrouted.delete(agentId);
        }
        return result;
      }
    } catch (error) {
      if (error instanceof CodexModelUnavailable) throw error;
      this.unrouted.add(agentId);
      await this.openedUnrouted(context.paseo, request, opening).catch((undo: unknown) => log(`could not undo routing ${agentId}`, undo));
      throw error;
    } finally {
      abandoned?.removeEventListener("abort", giveUp);
      this.routing.delete(routed);
    }
    await this.openedUnrouted(context.paseo, request, opening).catch((undo: unknown) => log(`could not undo routing ${agentId}`, undo));
    return undefined;
  }

  /**
   * A session routing didn't answer for runs on the CLI login. Forgets the account recorded for it
   * (by this routing, or for the session before when routing never got that far), so `runningOn`
   * reads the CLI login, unless a session opened since replaced the record. A Codex thread's new pin
   * goes too: the thread starts out where it runs. A Codex thread with no history yet (a new one, or
   * a ChatGPT hand-off pinned before it first opened) writes its history on the CLI login, which no
   * other account can read, so it's pinned there instead.
   */
  private async openedUnrouted(paseo: PaseoApi, request: PluginSessionOpenRequest, opening: Opening): Promise<void> {
    const { agentId } = request;
    const family = (await this.families.resolve(paseo))[request.provider];
    let startsHere: Family | null = null;
    if (family && !this.canMoveInPlace(family)) {
      const info = request.reason === "create" ? null : await agentInfo(paseo, agentId);
      if (request.reason === "create" || (info && !info.hasHistory)) startsHere = family;
    }
    const ours = (session: LiveSession) => session.accountId === opening.session?.accountId && session.openedAt === opening.session.openedAt;
    await this.store.update((draft) => {
      const recorded = draft.sessions[agentId];
      if (recorded && (ours(recorded) || Date.parse(recorded.openedAt) < opening.startedAt)) delete draft.sessions[agentId];
      const { pin } = opening;
      if (pin && sameBinding(draft.bindings[agentId], pin.wrote)) {
        if (pin.replaced) draft.bindings[agentId] = pin.replaced;
        else delete draft.bindings[agentId];
      }
      const cliLogin = startsHere && !draft.sessions[agentId] ? mainAccount(draft, startsHere) : undefined;
      if (cliLogin) draft.bindings[agentId] = { accountId: cliLogin.id, source: "thread", at: new Date().toISOString() };
    });
  }

  /** Agents placed on an account in the last `PENDING_MS`, which its latest usage reading may not show yet. */
  private readonly placements: { accountId: string; at: number }[] = [];

  private notePlacement(accountId: string, now: number): { accountId: string; at: number } {
    const placement = { accountId, at: now };
    this.placements.push(placement);
    while (this.placements.length > 0 && this.placements[0]!.at <= now - PENDING_MS) this.placements.shift();
    return placement;
  }

  private pendingOn(accountId: string, now: number): number {
    return this.placements.filter((placement) => placement.accountId === accountId && placement.at > now - PENDING_MS).length;
  }

  private pacing(now: number): Pacing | undefined {
    return this.prefs.balanceNewAgents ? { pendingOf: (id) => this.pendingOn(id, now) } : undefined;
  }

  /** The latest live readings per account, oldest first, for tuning the pacing constants from the log. */
  private readonly usageHistory = new Map<string, { at: number; fiveHour: number | null; weekly: number | null }[]>();

  private noteHistory(accountId: string, usage: Usage): void {
    const list = this.usageHistory.get(accountId) ?? [];
    list.push({ at: Date.parse(usage.fetchedAt) || Date.now(), fiveHour: fiveHourWindow(usage)?.usedPercent ?? null, weekly: weeklyWindow(usage)?.usedPercent ?? null });
    while (list.length > USAGE_HISTORY_SIZE) list.shift();
    this.usageHistory.set(accountId, list);
  }

  /** One log line per balanced placement: every candidate's pace scores (and a Claude account's weekly room) and recent 5-hour readings. */
  private logPlacement(state: StoredState, family: Family, agentId: string, chosen: StoredAccount, now: number, why: string, model?: string | null): void {
    const parts = accountsOf(state, family).filter((account) => canStandIn(account, now, model ?? null, this.usage.get(account.id))).map((account) => {
      const pace = paceScore(this.usage.get(account.id), this.pendingOn(account.id, now), now, model);
      const seen = (this.usageHistory.get(account.id) ?? []).slice(-4).map((entry) => entry.fiveHour ?? "?").join("/") || "none";
      const room = family === "claude" ? weeklyRoomScore(this.usage.get(account.id), this.pendingOn(account.id, now), now, undefined, model) : null;
      return `${account.label} 5h ${pace.fiveHour.toFixed(1)} wk ${pace.weekly.toFixed(1)} score ${pace.score.toFixed(1)} gated ${pace.gated ? "yes" : "no"} pending ${this.pendingOn(account.id, now)} seen 5h ${seen}${family === "claude" ? ` week room ${room === null ? "?" : room.toFixed(2)}` : ""}`;
    });
    console.log(`[ZeroSub] placed ${agentId} on ${chosen.label} (${why}): ${parts.join("; ")}`);
  }

  /**
   * A session of a family that isn't available here runs on the CLI login, like any session ZeroSub
   * didn't route: so the account recorded for the session before goes, unless a session opened since
   * replaced it, and a reload of ours counts as not landed. Bindings stay, so the agent goes back to
   * its account once the family is available again.
   */
  private async openedUnavailable(request: PluginSessionOpenRequest, opening: Opening): Promise<void> {
    const { agentId } = request;
    this.unrouted.add(agentId);
    const ended = (session: LiveSession | undefined) => session !== undefined && Date.parse(session.openedAt) < opening.startedAt;
    if (!ended((await this.store.read()).sessions[agentId])) return;
    await this.store.update((draft) => {
      if (ended(draft.sessions[agentId])) delete draft.sessions[agentId];
    });
  }

  /**
   * The model catalog of each Codex login a new agent of `provider` asking for `model` could open on,
   * for `chooseCodexAccount`; null when its model isn't checked. Each login's is kept a minute, so the
   * create hook's speed check and the session open that follows share one read.
   */
  private async codexCatalogs(state: StoredState, provider: string, model: string | null | undefined): Promise<Map<string, ReadonlySet<string>> | null> {
    const adapter = this.adapters.codex;
    if (provider !== "codex" || !model || model === "default" || !adapter.models) return null;
    const readModels = adapter.models.bind(adapter);
    const catalogs = new Map<string, ReadonlySet<string>>();
    const candidates = accountsOf(state, "codex").filter((account) =>
      account.signedIn && !account.disabled && account.auth !== "api" && !onCodexApiKey(account));
    await Promise.all(candidates.map(async (account) => {
      const models = await readModels(this.homeNow(account));
      if (models) catalogs.set(account.id, models);
    }));
    return catalogs;
  }

  private async route(
    request: PluginSessionOpenRequest,
    context: PluginHookContext,
    opening?: Opening,
    abandoned?: AbortSignal,
  ): Promise<PluginSessionOpenRequest | undefined> {
    this.attach(context.paseo);
    this.noteAccountHomes(await this.store.read());
    const family = (await this.families.resolve(context.paseo))[request.provider];
    if (!family) return undefined;
    // A family known not to work here (Cursor off Linux, with a registry made on Linux, say) gives an
    // added account no env of its own: the session runs on the CLI login, so it isn't routed or
    // recorded. Until availability is first checked, sessions are routed as usual.
    if (this.availability.get(family)?.ok === false) {
      if (opening) opening.unavailable = true;
      console.log(`[ZeroSub] ${request.provider} agent ${request.agentId} not routed: ${PROVIDER_NAME[family]} isn't available here (${request.reason})`);
      return undefined;
    }
    const adapter = this.adapters[family];
    // A move a stop cut short is finished first, so no session opens on a folder that has moved.
    if (this.hasRecordedMoves(await this.store.read())) await this.finishRecordedMoves();
    const now = Date.now();
    const interactive = request.purpose === "interactive";
    // The first session a reload of ours opens is the one it rolls back if the reload fails.
    const reload = interactive ? this.reloads.get(request.agentId) : undefined;
    if (reload) reload.opens += 1;
    const ownReload = reload?.opens === 1;
    // An entry with a Claude config folder of its own runs each account from its home there, which
    // has a sign-in of its own: an account not signed in there can't take this agent.
    const main = family === "claude" ? claudeMainOf(request.provider) : null;
    if (main) {
      this.agentMains.set(request.agentId, main);
      await this.checkScopeSignIns(main, await this.store.read());
    } else {
      this.agentMains.delete(request.agentId);
    }
    let state = this.scopedState(await this.store.read(), main);
    const { metadata: openingMetadata } = request as { metadata?: Readonly<Record<string, unknown>> | null };
    // A session-open request omits the model. A new agent's own create puts it in its metadata, but Paseo
    // also opens an existing chat switched to another provider as "create", with the chat's metadata and
    // no agent.create hook: only an agent not seen before (no known model, not named in its metadata) is new.
    const firstOpen = request.reason === "create" && !this.agentModels.has(request.agentId) && openingMetadata?.[AGENT_METADATA_KEY] !== request.agentId;
    const createdModel = firstOpen ? openingMetadata?.[CREATED_MODEL_METADATA_KEY] : undefined;
    if (typeof createdModel !== "string") await withTimeout(this.modelOf(context.paseo, request.agentId), 3_000);
    const input: RouteInput = {
      agentId: request.agentId,
      family,
      reason: request.reason,
      now,
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      paidFallback: this.prefs.paidApiFallback && !this.noneSignedIn(state, main),
      paidApi: this.prefs.paidApiFallback,
      autoRedeem: this.prefs.autoRedeem,
      portable: adapter.portable,
      transferable: family === "antigravity",
      usageOf: (id) => this.usage.get(id),
      // Alignment and the account button decide with the same stand-in rule, so a reopen lands where they expect.
      current: request.reason === "create" ? undefined : this.standingIn(state, request.agentId, family, request.reason === "refresh"),
      requested: request.reason === "create" ? requestedAccount(request) : undefined,
      allowNextPick: takesNextPick(request),
      pendingOf: (id) => this.pendingOn(id, now),
      model: typeof createdModel === "string" ? createdModel : this.agentModels.get(request.agentId) ?? null,
    };
    // Only the model a new agent was created with is checked: one known for a switched chat is its old provider's.
    const catalogs = typeof createdModel === "string" && interactive ? await this.codexCatalogs(state, request.provider, createdModel) : null;
    if (catalogs) {
      abandoned?.throwIfAborted();
      state = this.scopedState(await this.store.read(), main);
      input.now = Date.now();
    }
    const selectAccount = (current: StoredState) => chooseCodexAccount(current, input, catalogs ?? new Map());
    let first = selectAccount(state);
    // Paid fallback would put a Claude agent on Bedrock by itself: not one in Auto mode, which Bedrock
    // can't run (see `paidFor`). Its mode is asked for only then.
    if (first && family === "claude" && input.paidFallback && isBedrockAccount(first.account)) {
      const unpaid = chooseAccount(state, { ...input, paidFallback: false });
      if (unpaid?.account.id !== first.account.id && runsAutoMode(await this.modeAtOpen(context.paseo, request))) {
        console.log(`[ZeroSub] ${request.agentId} not routed to ${first.account.label}: it's in Claude's Auto mode, which Bedrock can't run`);
        input.paidFallback = false;
        first = unpaid;
      }
    }
    if (!first) return undefined;
    if (main && !first.account.signedIn) {
      // Every account is out for this entry: its agent runs on whatever its folder is signed in to,
      // which no account stands for, so the account recorded for its last session goes (see `openedUnavailable`).
      if (opening) opening.unavailable = true;
      console.log(`[ZeroSub] ${request.provider} agent ${request.agentId} not routed: no account is signed in in ${shownPath(main)}`);
      return undefined;
    }
    if (first.bind?.source === "balance") this.logPlacement(state, family, request.agentId, first.account, now, first.bind.selectionReason ? `new agent, ${first.bind.selectionReason}` : "new agent", input.model);
    let decision: RouteDecision | undefined = first;
    const sameAccountRefresh = request.reason === "refresh" && state.sessions[request.agentId]?.accountId === decision.account.id;
    if (family === "antigravity" && request.reason !== "create" && !sameAccountRefresh) {
      decision = await this.transferAntigravityForOpen(context.paseo, state, request.agentId, decision, abandoned);
      if (!decision || abandoned?.aborted) return undefined;
    }
    // Recorded before any await, so concurrent creates see each other's placements, and moved below
    // if the session opens elsewhere. Only the user's own agents count, not Paseo's helpers.
    const placement =
      takesNextPick(request) && (request.reason === "create" || decision.skipped) ? this.notePlacement(decision.account.id, now) : undefined;
    const prepare = async (account: StoredAccount) => {
      // Taken before anything else waits, so a move of this home that hasn't finished gives way (see
      // `moveAccountHome`); one that has is followed. Routing itself never waits for a move.
      const home = this.homeNow(account);
      this.routedAt.set(account.id, Date.now());
      if (account.kind === "managed" && home && home === account.home && !this.moving.has(account.id)) {
        await adapter.prepareHome(home, this.stillHas(account)).catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      }
    };

    const preparedId = decision.account.id;
    await prepare(decision.account);
    const seenBinding = state.bindings[request.agentId]?.accountId;
    const bindingChanged = (bind: Binding | null) => bind !== null && seenBinding !== bind.accountId;
    // An interactive session is recorded even when it opens on the account the last one did: when it
    // opened tells it from a session that has ended since (see `onAgentClosed`, `forgetEndedSessions`).
    if (bindingChanged(decision.bind) || interactive) {
      await this.store.update((draft) => {
        // The pick is claimed here, with the binding it brings, so only one session gets it: one that
        // finds it taken or changed since it decided decides again on what's there now.
        if (decision!.nextPick && !samePick(draft.nextAgent[family], decision!.nextPick)) {
          decision = selectAccount(this.scopedState(draft, main)) ?? { ...decision!, nextPick: undefined };
        }
        if (decision!.nextPick) draft.nextAgent[family] = null;
        const { bind } = decision!;
        // Don't overwrite a choice the user made while this decision was being taken.
        if (bind && bindingChanged(bind) && draft.bindings[request.agentId]?.accountId === seenBinding) {
          if (opening && !this.canMoveInPlace(family)) opening.pin = { wrote: bind, replaced: draft.bindings[request.agentId] };
          draft.bindings[request.agentId] = bind;
        }
        // Paseo has opened the session without waiting: `onSessionOpen` sorts out its record.
        if (!interactive || abandoned?.aborted) return;
        const session: LiveSession = { accountId: decision!.account.id, family, openedAt: new Date(now).toISOString() };
        if (this.fellBackTo(draft, request.agentId, family, decision!.account)) session.standIn = true;
        if (reload && ownReload) reload.opened = { replaced: draft.sessions[request.agentId], wrote: session };
        draft.sessions[request.agentId] = session;
        if (opening) opening.session = session;
      });
    }
    const { account } = decision;
    if (placement) placement.accountId = account.id;
    if (account.id !== preparedId) await prepare(account);
    if (decision.nextPick && Date.parse(decision.nextPick.until) > now) {
      console.log(`[ZeroSub] next-agent pick ${decision.bind?.source === "user" ? "used" : "dropped, as its account can't take agents now"}: ${request.agentId}`);
    }
    // An agent is named as its session opens rather than all of them at once: the write counts as
    // a change to the agent, and would put every agent at the top of lists sorted by their last one.
    // Not waited for: Paseo applies a write to the agent being opened once it has opened.
    const { metadata } = request as { metadata?: Readonly<Record<string, unknown>> | null };
    if (interactive && metadata && metadata[AGENT_METADATA_KEY] !== request.agentId) this.nameAgent(context.paseo, request.agentId);
    // A new agent is in the next state the app reads, so its composer has its account at once. Paseo
    // lists the agent only after this, so the list is dropped again once it says so (`onAgentCreated`).
    if (request.reason === "create") this.agentCache = null;
    if (input.requested && seenBinding === undefined && !(decision.bind?.source === "user" && account.id === input.requested)) {
      console.log(`[ZeroSub] the account chosen for ${request.agentId} before it started can't take it now, so it starts as any new agent would`);
    }
    this.activeAt.set(account.id, now);
    console.log(
      `[ZeroSub] ${request.provider} agent ${request.agentId} → ${account.label} (${request.reason}${
        decision.skipped ? `; skipped ${decision.skipped.account.label}: ${decision.skipped.why}` : ""
      })`,
    );
    const home = this.homeNow(account);
    const session = typeof request.cwd === "string" && request.cwd ? { cwd: request.cwd } : undefined;
    const patch = await adapter.env(home, session);
    // One that can't be made throws, as a missing Bedrock setting does: the session isn't opened on
    // whatever that folder itself is signed in to.
    if (main) {
      const own = await this.claudeMainHomeFor(main, account, home);
      // Read again as just made: a proxy the folder gained since its sign-ins were read would carry the key too.
      const through = await this.folderClearText(main, account);
      if (through) throw new Error(`${account.label} sends its key over plain http://, and in ${shownPath(main)} it would go through ${maskProxy(through)}, which could read it.`);
      patch.CLAUDE_CONFIG_DIR = own;
      patch.CLAUDE_SECURESTORAGE_CONFIG_DIR = own;
    } else if (family === "claude") {
      const through = await this.cliFolderClearText(request.provider, account, home);
      if (through) throw new Error(`${account.label} sends its key over plain http://, and for ${request.provider} it would go through ${maskProxy(through)}, which could read it.`);
    }
    return { ...request, env: applyEnv(patch, request.env) };
  }

  /**
   * Makes or brings in step the account's home in `main` (see `prepareClaudeMainHome`), with the
   * overrides of `home`, its own home now. The CLI login has none: its own proxy, the one its card
   * shows (see `readMainProxy`), goes there instead.
   */
  private async prepareMainHome(main: string, account: StoredAccount, home: string | null): Promise<string> {
    const proxy = account.kind === "main" ? (await readMainProxy()).proxy : null;
    return prepareClaudeMainHome(main, account.id, home, this.stillHas(account), proxy);
  }

  /**
   * The account's home in `main` for a session opening there (see `prepareClaudeMainHome`). Routing
   * doesn't wait for a move of the account's own home, which that home's settings are made from: while
   * one is under way or on record, the home in `main` is used as it was last made, and one not made
   * yet has to wait for the move. So does an API account's: whether its key would cross a proxy
   * there as plain http:// is read from its own home (see `folderClearText`), which may be gone meanwhile.
   */
  private async claudeMainHomeFor(main: string, account: StoredAccount, home: string | null): Promise<string> {
    const moving = async () => this.moving.has(account.id) || (await this.store.read()).moves[account.id] !== undefined;
    if (!(await moving())) {
      try {
        return await this.prepareMainHome(main, account, home);
      } catch (error) {
        // A move that started meanwhile is why, not the account being gone.
        if (!(await moving())) throw error;
      }
    }
    const key = account.auth === "api" && !isBedrockAccount(account);
    if (!key && (await hasClaudeMainHome(main, account.id))) return claudeMainHome(main, account.id);
    throw new Error(`${account.label}'s folder is being moved. Try again once that's done (its card says when).`);
  }

  /**
   * Notes a turn starting or ending on the agent, at a time no earlier event of the agent's shares, so
   * the time an event was noted at also tells whether another came after it (see `untouchedSince`).
   */
  private noteTurn(agentId: string): number {
    const at = Math.max(Date.now(), (this.turnAt.get(agentId) ?? 0) + 1);
    this.turnAt.set(agentId, at);
    return at;
  }

  /** Paseo runs `checkPromptQuota` before each prompt goes out (`agent.prompt.before`, getpaseo/paseo#10747). */
  checksPrompts(): void {
    this.promptHook = true;
  }

  /**
   * Paseo's `agent.prompt.before`: refuses a prompt to an agent whose account is at a quota maximum.
   * Only that refuses one. When ZeroSub can't tell in time (its registry can't be read, say), the
   * prompt goes ahead, as it would on a Paseo without the hook.
   */
  async checkPromptQuota(
    request: { agentId: string; provider: string; model: string | null },
    context: PluginHookContext,
  ): Promise<void> {
    // Paseo checks each prompt once, so the first check while ZeroSub sends its follow-up is that one's.
    const own = this.takeFollowUp(request.agentId);
    const refusal = await deadline(this.promptRefusal(request, context.paseo), PROMPT_CHECK_MS, "that took too long").catch((error: unknown) => {
      log(`could not check ${request.agentId}'s prompt against its account's quota maximums; sending it`, error);
      return null;
    });
    if (!refusal) {
      this.promptRefusals.delete(request.agentId);
      return;
    }
    // ZeroSub's own follow-up never reached the agent, so it's as if never sent. Anyone else's prompt
    // that Paseo keeps as the user's message is someone writing to it all the same (see `usedSince`).
    this.promptRefusals.set(request.agentId, { ...this.promptRefusals.get(request.agentId), [own ? "own" : "other"]: Date.now() });
    throw new Error(refusal);
  }

  /** Whether a follow-up ZeroSub is sending the agent is still to be checked, which this check then is. */
  private takeFollowUp(agentId: string): boolean {
    const left = this.followingUp.get(agentId) ?? 0;
    if (left > 1) this.followingUp.set(agentId, left - 1);
    else this.followingUp.delete(agentId);
    return left > 0;
  }

  private async promptRefusal(request: { agentId: string; provider: string; model: string | null }, paseo: PaseoApi): Promise<string | null> {
    const state = await this.store.read();
    // Without a maximum anywhere, nothing else needs reading.
    if (!state.accounts.some((account) => account.quotaCeilings && Object.keys(account.quotaCeilings).length > 0)) return null;
    const family = (await this.families.resolve(paseo))[request.provider];
    if (!family) return null;
    return this.maximumRefusal(findAccount(state, this.runningOn(state, request.agentId, family)), request.agentId, request.model);
  }

  /** Why a prompt to the agent, running `model` on `account`, is refused over a quota maximum; null when it isn't. */
  private async maximumRefusal(account: StoredAccount | undefined, agentId: string, model: string | null): Promise<string | null> {
    if (!account?.quotaCeilings) return null;
    await this.loadingReadings;
    const runs = model ?? this.agentModels.get(agentId) ?? null;
    const usage = this.usage.get(account.id);
    if (usage && Date.parse(usage.fetchedAt) < (this.lastRedeemAt.get(account.id) ?? 0)) return null;
    const ceiling = quotaCeilingHit(account, usage, Date.now(), runs);
    if (!ceiling) return null;
    return `${account.label} is at its ZeroSub maximum for ${ceiling.label} (${account.quotaCeilings[ceiling.id]}%). Wait for the window to reset, choose another account, or raise the maximum in Accounts.`;
  }

  /** A turn uses the account from its first token, so a long one keeps its usage fresh too. */
  async onTurnStarted(agent: { id: string; provider: string }, context: PluginHookContext): Promise<void> {
    this.turnStartedAt.set(agent.id, this.noteTurn(agent.id));
    this.attach(context.paseo);
    // In use again, it no longer waits for an account to have room (see `resumeWaiting`).
    await this.forgetWait(agent.id).catch((error: unknown) => log(`could not forget that ${agent.id} waited for an account`, error));
    const family = (await this.families.resolve(context.paseo))[agent.provider];
    if (!family) return;
    const state = await this.store.read();
    const accountId = state.sessions[agent.id]?.accountId ?? this.unrecordedOn(state, agent.id, agent.provider, family);
    if (accountId) this.activeAt.set(accountId, Date.now());
  }

  async onTurnEnded(event: TurnEnded, context: PluginHookContext): Promise<void> {
    const endedAt = this.noteTurn(event.agent.id);
    this.attach(context.paseo);
    const family = (await this.families.resolve(context.paseo))[event.agent.provider];
    if (!family) return;
    const adapter = this.adapters[family];
    const agentId = event.agent.id;
    // The account the turn ran on, read before anything that takes a while: the agent may be moved
    // meanwhile, and the limit is still this account's. While a reload of ours is under way, it's the
    // account of the session that reload's record replaced: Paseo asks where the new session opens
    // before it closes the old one, which can go on answering until then. With none on record, it's
    // the CLI login, or no account in a config folder of the entry's own (see `unrecordedOn`).
    const ranOn = await this.store.read();
    const { opened } = this.reloads.get(agentId) ?? {};
    const recorded = opened ? opened.replaced : ranOn.sessions[agentId];
    const accountId = recorded?.accountId ?? this.unrecordedOn(ranOn, agentId, event.agent.provider, family) ?? null;
    if (accountId) this.activeAt.set(accountId, Date.now());
    // An Azure OpenAI or AWS Bedrock account fails on the API's errors, not the subscription's
    // notices, and only a failed turn's (see `detectAzureLimit` and `detectBedrockLimit`). So does
    // an added OpenAI API-key account, refused only in OpenAI's own words (`detectOpenAiKeyRefusal`).
    const ranAccount = findAccount(ranOn, accountId);
    const azure = ranAccount !== undefined && isAzureAccount(ranAccount);
    const bedrock = ranAccount !== undefined && isBedrockAccount(ranAccount);
    const openAiKey = ranAccount !== undefined && !azure && ranAccount.family === "codex" && ranAccount.auth === "api";
    if (azure && accountId) void this.countAzureTurn(context.paseo, agentId, accountId).catch((error: unknown) => log(`could not count the tokens of ${agentId}'s turn`, error));
    if (bedrock && accountId) {
      const startedAt = this.turnStartedAt.get(agentId) ?? endedAt - 60 * 60_000;
      void this.countBedrockTurn(context.paseo, agentId, accountId, startedAt).catch((error: unknown) => log(`could not count the tokens of ${agentId}'s turn`, error));
    }
    if (event.outcome.kind === "completed") this.sameConversationBlocked.delete(agentId);
    const probe = this.sameConversationProbe.get(agentId);
    if (event.outcome.kind !== "canceled") {
      const turn = await this.turnWithTimeline(context.paseo, event);
      if (probe && encryptedResumeFailure(turnFailedText(turn))) {
        this.sameConversationProbe.delete(agentId);
        this.sameConversationBlocked.add(agentId);
        await this.revertSameConversation(context.paseo, agentId, family, probe, turn.timeline);
        if (this.deferred.has(agentId)) await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
      if (probe) this.sameConversationProbe.delete(agentId);
      // A hand-off quotes the whole conversation, not just this turn. Paseo 0.13 sends none, so the hand-off pages it.
      const conversation = event.timeline?.length ? event.timeline : undefined;
      // A model the account's region doesn't offer is that model's problem, not the account's: the
      // agent stays, and its timeline says how to fix it (see `detectBedrockModelUnavailable`).
      // Paseo refuses Claude's Auto mode on Bedrock. The account is fine: the agent's mode isn't.
      const autoRefused = bedrock ? detectBedrockAutoModeRefusal(turn) : null;
      if (autoRefused && ranAccount) {
        console.log(`[ZeroSub] ${agentId} can't run in Auto mode on ${ranAccount.label}: ${autoRefused}`);
        this.agentModes.set(agentId, CLAUDE_AUTO_MODE);
        await this.noteBedrockTurn(context.paseo, agentId, ranAccount, autoModeRefusedNote(ranAccount.label));
        if (this.deferred.has(agentId)) await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
      const unavailable = bedrock ? detectBedrockModelUnavailable(turn) : null;
      if (unavailable && ranAccount) {
        console.log(`[ZeroSub] ${agentId}'s model isn't available on ${ranAccount.label}: ${unavailable.message}`);
        await this.noteBedrockTurn(context.paseo, agentId, ranAccount, bedrockModelNote(ranAccount.label, unavailable.model));
        if (this.deferred.has(agentId)) await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
      const hit = azure || openAiKey ? detectAzureLimit(turn) : bedrock ? detectBedrockLimit(turn) : adapter.detectLimit(turn);
      if (hit && family === "antigravity") {
        const model = await this.modelOf(context.paseo, agentId);
        if (model && model.toLowerCase() !== "default") {
          hit.scope = antigravityQuotaScope(model, accountId ? this.usage.get(accountId) : null) ?? model;
        }
      }
      const bedrockRefusal = bedrock ? detectBedrockRefusal(turn) : null;
      const refusal = azure
        ? detectAzureSignOut(turn)
        : openAiKey
          ? detectOpenAiKeyRefusal(turn)
          : bedrock
            ? (bedrockRefusal?.message ?? null)
            : adapter.detectSignOut(turn);
      const problem: Problem | null = hit
        ? { kind: "limit", hit }
        : refusal && (await this.signedOutFor(agentId, accountId, refusal, bedrockRefusal?.model === true))
          ? { kind: "signed_out" }
          : null;
      if (problem) {
        await this.handleUnavailable(context.paseo, agentId, family, conversation, problem, endedAt, accountId);
        // A move asked for during the turn still happens when failover didn't move the agent
        // itself (automatic switching off, say), and goes where it was asked to.
        if (this.deferred.has(agentId)) await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
    }
    if (probe && event.outcome.kind === "canceled") this.sameConversationProbe.delete(agentId);
    if (this.deferred.has(agentId)) await this.finishDeferred(context.paseo, agentId, family);
    // The turn just used the account: read its usage again as soon as the provider allows.
    if (accountId) void this.refreshUsage(accountId).catch(() => undefined);
  }

  /**
   * Paseo 0.13 (getpaseo/paseo#7477) stopped copying the conversation into turn-ended hooks: `timeline`
   * is always `[]`. Claude reports its limits as an ordinary reply, so when the hook arrives empty the
   * tail of the agent's timeline is paged here and read as the turn. A hook that still sends the
   * conversation (Paseo 0.12 and older) is used as is. A turn that never started (`turnId === null`)
   * has nothing to read, as `notices()` in limits.ts ignores its timeline anyway, and a hook without
   * a turn id gives nothing to tell its rows by. If the page can't be read within
   * `TURN_READ_MS` the event stands: its failure is still read, and a switch waiting for the turn to
   * end isn't held up.
   *
   * The page can reach back into earlier turns, and a later turn may have started by the time it's
   * read, so only this turn's rows count (`turnRows()` in limits.ts): a turn Claude starts by itself
   * has no message to stop at, and must not find the last turn's limit again. Paseo's
   * `[System Error]` row carries no turn id, but it repeats the failure the hook still sends.
   */
  private async turnWithTimeline(paseo: PaseoApi, input: TurnEnded): Promise<TurnEnded & { timeline: readonly AgentTimelineItem[] }> {
    const event = { ...input, timeline: input.timeline ?? [] };
    const { turnId } = event;
    if (!turnId || event.timeline.length > 0) return event;
    try {
      const page = await deadline(
        paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: 40 }),
        TURN_READ_MS,
        "Paseo didn't send the agent's timeline in time",
      );
      return { ...event, timeline: turnRows(page.entries, turnId) };
    } catch (error) {
      log(`could not read the last turn of ${event.agent.id}`, error);
      return event;
    }
  }

  /**
   * A closed agent runs nowhere until a session opens again: through routing, which records it, or
   * while ZeroSub is off, on the CLI login, which no record stands for. So its record goes, unless a
   * session opened since the close.
   */
  async onAgentClosed(agentId: string): Promise<void> {
    const closedAt = Date.now();
    this.deferred.delete(agentId);
    this.alignedAt.delete(agentId);
    this.failedMoves.delete(agentId);
    this.unrouted.delete(agentId);
    this.sameConversationProbe.delete(agentId);
    this.sameConversationBlocked.delete(agentId);
    const ended = (session: LiveSession | undefined) => session !== undefined && Date.parse(session.openedAt) < closedAt;
    if (!ended((await this.store.read()).sessions[agentId])) return;
    await this.store.update((draft) => {
      if (ended(draft.sessions[agentId])) delete draft.sessions[agentId];
    });
  }

  /**
   * Paseo has listed a new agent. A list read between its session opening and now doesn't have it,
   * and would keep its composer without an account until the app next asks.
   */
  onAgentCreated(context?: PluginHookContext): void {
    this.agentCache = null;
    if (context) {
      this.attach(context.paseo);
      this.checkCodexSpeed(true);
    }
  }

  async onAgentArchived(agentId: string): Promise<void> {
    this.agentMains.delete(agentId);
    this.agentNativeIds.delete(agentId);
    this.deferred.delete(agentId);
    this.alignedAt.delete(agentId);
    this.failedMoves.delete(agentId);
    this.unrouted.delete(agentId);
    this.turnAt.delete(agentId);
    this.turnStartedAt.delete(agentId);
    this.promptRefusals.delete(agentId);
    this.sameConversationProbe.delete(agentId);
    this.sameConversationBlocked.delete(agentId);
    this.switchGuard.forget(agentId);
    this.guardNoticeAt.delete(agentId);
    this.guardNoticeAt.delete(`${agentId}:elsewhere`);
    const recorded = await this.store.read();
    if (!recorded.sessions[agentId] && !recorded.waits[agentId]) return;
    await this.store.update((draft) => {
      delete draft.sessions[agentId];
      // Put away, it isn't carried on once an account has room either (see `resumeWaiting`).
      delete draft.waits[agentId];
    });
  }

  /** A note in the agent's timeline about a turn its Bedrock account couldn't run, which leaves the account as it is. */
  private async noteBedrockTurn(paseo: PaseoApi, agentId: string, account: StoredAccount, detail: string): Promise<void> {
    await this.appendRow(paseo, agentId, {
      family: "claude",
      from: account.label,
      to: account.label,
      reason: "manual",
      resetsAt: null,
      continued: false,
      continuedIn: null,
      toFamily: null,
      toProvider: null,
      outcome: "stayed",
      detail,
      at: new Date().toISOString(),
    });
  }

  /**
   * `confirmSignedOut` for the account a turn of this agent ran on. In a config folder of its own,
   * a subscription account's home there signs in by itself, so that sign-in is what's read, and a dead
   * one there signs the account out for the folder's agents only (see `scopeSignedOut`).
   */
  private async signedOutFor(agentId: string, accountId: string | null, refusal?: string | boolean, checked = false): Promise<boolean> {
    const main = this.agentMains.get(agentId);
    const state = await this.store.read();
    const account = main ? findAccount(state, accountId) : undefined;
    if (!main || account?.family !== "claude" || account.auth === "api") return this.confirmSignedOut(accountId, refusal, checked);
    return (await this.checkScopeSignIns(main, state)).has(account.id);
  }

  /** Re-checks the account an agent was using; true when it really is signed out now. */
  private async confirmSignedOut(accountId: string | null, refusal?: string | boolean, checked = false): Promise<boolean> {
    if (!accountId) return false;
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (account?.auth === "api") {
      // An Azure key or AWS credentials are asked about first: the 401 or 403 (or AccessDenied) in the
      // turn may be another service's (an MCP server's, say). Only Azure or AWS refusing them now signs
      // the account out; a check that can't get an answer (the network, no aws command, another
      // status) leaves it as it is. A model Bedrock names as not enabled or invalid needs no check
      // (`checked`, see `detectBedrockRefusal`). Other keys have nothing to re-check against: the
      // refusal itself is the answer.
      if (isAzureAccount(account) && !(await this.azureRefusesKey(account))) return false;
      if (isBedrockAccount(account) && !checked) {
        const refused = await this.bedrockRefusesCredentials(account);
        if (refused === null) return false;
        refusal = refused;
      }
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (target) {
          target.signedIn = false;
          if (typeof refusal === "string" && isLastResort(target)) target.apiError = refusal.slice(0, 300);
          dropNextPick(draft, target);
        }
      });
      return true;
    }
    await this.refreshIdentity(accountId);
    return findAccount(await this.store.read(), accountId)?.signedIn === false;
  }

  /** Whether Azure refuses the account's key now (401/403), or its home no longer holds one. */
  private async azureRefusesKey(account: StoredAccount): Promise<boolean> {
    const settings = account.home ? await readAzureAccount(account.home).catch(() => null) : null;
    if (!settings) return true;
    const check = await checkAzureKey(settings.endpoint, settings.key);
    if (check.ok) return false;
    if (!check.fatal) console.log(`[ZeroSub] ${account.label}'s turn failed on what looked like a refused key, but it couldn't be checked: ${check.message} It stays signed in.`);
    return check.fatal;
  }

  /**
   * What AWS says about a Bedrock account's credentials now (see `checkBedrock`): its refusal when it
   * refuses them, or null when they work or the check couldn't get an answer (no aws command, the
   * network, a role that can't list inference profiles), which leaves the account as it is.
   */
  private async bedrockRefusesCredentials(account: StoredAccount): Promise<string | null> {
    const settings = account.home ? await readBedrockAccount(account.home).catch(() => null) : null;
    if (!settings) return "Its AWS settings (bedrock.json) are missing.";
    const check = await this.aws.check(settings).catch((error: unknown): BedrockCheck => ({ ok: false, fatal: false, message: error instanceof Error ? error.message : String(error) }));
    if (check.ok) return null;
    if (!check.fatal) {
      console.log(`[ZeroSub] ${account.label}'s turn failed on what looked like refused AWS credentials, but they couldn't be checked: ${check.message} It stays usable.`);
      return null;
    }
    return check.message;
  }

  /**
   * Carries out a switch that waited for the agent's turn to end, unless it's no longer wanted. While
   * another move has the agent, or a default change is pinning open agents, it keeps waiting, and
   * alignment picks it up once the agent is idle. `polled`: alignment found it idle, rather than its
   * turn just ending. Whoever finishes it, a move nobody asked for still waits for background work,
   * and one the user asked for doesn't (see `reopenAgent`).
   */
  private async finishDeferred(paseo: PaseoApi, agentId: string, family: Family, polled = false): Promise<void> {
    const release = this.pinning > 0 ? null : this.tryClaim(agentId);
    if (!release) return;
    try {
      const entry = this.deferred.get(agentId);
      // Dropped or done meanwhile (a turn end, a fresh session): nobody wants this move any more.
      if (!entry) return;
      const { row } = entry;
      this.deferred.delete(agentId);
      const state = await this.store.read();
      const current = this.runningOn(state, agentId, family);
      const target = this.targetFor(state, agentId, family, current);
      // Switched back meanwhile. One on its config folder's own sign-in runs on no account (see `alignSessions`).
      if (!target || target === current || (!current && !this.onFolderLogin(state, agentId))) return;
      if (entry.unattended) {
        // Left by alignment for a turn, during which the account may have come back (a limit lifted):
        // nobody asked for this move, so it only goes ahead off an account the agent can't work on.
        const info = await lookUpAgent(paseo, agentId).catch(() => null);
        if (info && !this.movesUnattended(state, info, family, current, target, Date.now())) return;
      }
      const result = await this.reopenAgent(paseo, agentId, { row, settle: !polled, background: polled, unattended: entry.unattended });
      if (row) await this.noteOutcome(paseo, agentId, row, result);
    } finally {
      release();
    }
  }

  // ------------------------------------------------------------------ limits and failover

  private lockFor(accountId: string): Mutex {
    let lock = this.failoverLocks.get(accountId);
    if (!lock) this.failoverLocks.set(accountId, (lock = new Mutex()));
    return lock;
  }

  /**
   * Deals with a turn that `ranOn` an account at its limit or signed out. When another move has the
   * agent, or it has moved since the turn ended, the limit is still recorded against `ranOn`, but
   * where the agent goes is left to that move.
   */
  private async handleUnavailable(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    timeline: readonly AgentTimelineItem[] | undefined,
    problem: Problem,
    endedAt: number,
    ranOn: string | null,
  ): Promise<void> {
    if (!ranOn) return;
    // A limit of one model's window matters to this agent by its model: learn it before deciding.
    if (problem.kind === "limit" && problem.hit.scope) await withTimeout(this.modelOf(paseo, agentId), 3_000);
    let release = this.tryClaim(agentId);
    if (!release) {
      // Another move has the agent (alignment, a switch asked for as the turn ended, a manual Codex
      // handoff). The limit is recorded now, so nothing is routed to the account meanwhile, then this
      // waits for that move: giving up would leave the agent waiting on the limit with nobody to carry
      // it on. Failover then finds the agent moved, or its task continued, and leaves it there.
      await this.noteLimit(ranOn, problem, agentId);
      release = await this.claim(agentId);
    }
    let exhausted: string | null = null;
    // A reload failover tries again, outside the account's lock but with the agent still claimed.
    let retry: (() => Promise<void>) | undefined;
    try {
      const state = await this.store.read();
      const account = findAccount(state, ranOn);
      if (!account) return;
      if (this.runningOn(state, agentId, family) !== account.id) {
        // Moved while the turn was being read (the user picked another account, say).
        await this.noteLimit(account.id, problem, agentId);
        return;
      }
      exhausted = account.id;
      retry = await this.lockFor(account.id).run(() => this.failover(paseo, agentId, family, account, timeline, problem, endedAt));
    } finally {
      if (!retry) release();
    }
    if (exhausted && this.prefs.autoSwitch && this.canMoveInPlace(family)) {
      void this.moveIdleAgentsOff(paseo, exhausted, family, agentId, problem.kind, problem.kind === "limit" ? problem.hit.scope : null).catch((error: unknown) =>
        log("moving idle agents failed", error),
      );
    }
    if (retry) await retry().finally(release);
  }

  /** Records the limit a turn hit on `accountId`, unless a reset refilled the account just now. */
  private async noteLimit(accountId: string, problem: Problem, agentId: string): Promise<void> {
    if (problem.kind !== "limit") return;
    const { hit } = problem;
    if (hit.kind === "window" && hit.scope) {
      this.rememberScope(agentId, hit.scope);
      await this.markModelLimited(accountId, hit.scope, hit.resetsAt ?? new Date(Date.now() + WINDOW_LIMIT_MS).toISOString(), "turn");
      return;
    }
    if (hit.kind === "window" && this.recentlyRedeemed(accountId)) return;
    await this.markLimited(accountId, hit.resetsAt ?? new Date(Date.now() + (hit.kind === "budget" ? BUDGET_LIMIT_MS : WINDOW_LIMIT_MS)).toISOString(), hit.kind, "turn");
  }

  /** Returns what's left to do outside the account's lock: trying a reload that didn't land again (see `moveOff`). */
  private async failover(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    account: StoredAccount,
    timeline: readonly AgentTimelineItem[] | undefined,
    problem: Problem,
    endedAt: number,
  ): Promise<(() => Promise<void>) | undefined> {
    const adapter = this.adapters[family];
    const now = Date.now();
    // A parked Codex tab stays stopped: its task carries on in another tab. A failed lookup must not
    // stop the limit from being recorded below.
    const elsewhere = adapter.portable
      ? null
      : await this.continuations.continuesElsewhere(paseo, agentId).catch((error: unknown) => {
          log(`could not find where ${agentId}'s task continues`, error);
          return null;
        });
    if (problem.kind === "limit" && problem.hit.kind === "window" && !problem.hit.scope && this.recentlyRedeemed(account.id)) {
      // This turn hit the limit just before a reset refilled it (another agent's failover or the
      // user spent one moments ago). The account has room again: carry on instead of switching.
      if (elsewhere) {
        await this.noteElsewhere(paseo, agentId, account, "limit", null, elsewhere, "resume");
        return;
      }
      console.log(`[ZeroSub] ${account.label} was just reset; ${agentId} carries on where it is`);
      if (this.prefs.autoContinue && this.switchGuard.allows(agentId, now)) {
        this.switchGuard.note(agentId, now);
        await this.carryOn(paseo, agentId, endedAt);
      }
      return;
    }
    let resetsAt: string | null = null;
    if (problem.kind === "limit") {
      const { hit } = problem;
      resetsAt = hit.resetsAt ?? new Date(now + (hit.kind === "budget" ? BUDGET_LIMIT_MS : WINDOW_LIMIT_MS)).toISOString();
      if (hit.kind === "window" && hit.scope) {
        // One model's own window: only agents on that model are kept off the account, and the
        // account keeps its place for every other model.
        this.rememberScope(agentId, hit.scope);
        await this.markModelLimited(account.id, hit.scope, resetsAt, "turn");
        await withTimeout(this.refreshUsage(account.id, true), 12_000);
        const exact = this.resetFromUsage(account.id, hit.scope);
        if (exact && Date.parse(exact) > now) {
          resetsAt = exact;
          await this.markModelLimited(account.id, hit.scope, exact, "turn");
        }
        console.log(`[ZeroSub] ${account.label} hit its ${hit.scope} limit (agent ${agentId}): ${hit.message}`);
      } else {
        await this.markLimited(account.id, resetsAt, hit.kind, "turn");
        if (hit.kind === "window") {
          // The notice is the freshest word on usage: show that window full until a new reading lands.
          const shown = this.usage.get(account.id);
          if (shown) this.setUsage(account.id, showLimit(shown, hit.resetsAt));
          // The account was just used, so its token is fresh: ask for the exact reset time.
          await withTimeout(this.refreshUsage(account.id, true), 12_000);
          const exact = this.resetFromUsage(account.id);
          if (exact && Date.parse(exact) > now) {
            resetsAt = exact;
            await this.markLimited(account.id, exact, "window", "turn");
          }
        }
        console.log(`[ZeroSub] ${account.label} hit a ${hit.kind} limit (agent ${agentId}): ${hit.message}`);
      }
    } else {
      console.log(`[ZeroSub] ${account.label} is signed out (agent ${agentId})`);
    }

    if (!this.prefs.autoSwitch) return;
    if (problem.kind === "limit" && this.keptAtLimit(await this.store.read(), agentId, account.id)) {
      // Pinned there with `allowLimited`: its work belongs on this account, so it stops where it is.
      // The row says so, so a caller sees the stop was intended (`allowLimited`), not a lack of room.
      console.log(`[ZeroSub] ${agentId} is kept on ${account.label} past its limit; not moving it`);
      await this.appendRow(paseo, agentId, {
        family,
        from: account.label,
        to: account.label,
        reason: "limit",
        resetsAt,
        continued: false,
        continuedIn: null,
        toFamily: null,
        toProvider: null,
        outcome: "stayed",
        allowLimited: true,
        detail: `It's pinned to ${account.label} past its limit, so ZeroSub left it there. Pick another account from the account button to carry on elsewhere.`,
        at: new Date(now).toISOString(),
      });
      return;
    }
    if (elsewhere) {
      await this.noteElsewhere(paseo, agentId, account, problem.kind, resetsAt, elsewhere, "switch");
      return;
    }
    const latest = await this.store.read();
    if (this.runningOn(latest, agentId, family) !== account.id) return; // Already moved.
    const base = {
      family,
      from: account.label,
      resetsAt,
      continued: false,
      continuedIn: null,
      toFamily: null,
      toProvider: null,
      detail: null,
      at: new Date(now).toISOString(),
    };
    const reason = problem.kind;
    if (!this.switchGuard.allows(agentId, now)) {
      console.warn(`[ZeroSub] not switching ${agentId} again: it changed accounts ${this.switchGuard.limit} times in 10 minutes`);
      // Say so once, so the user knows to pick an account rather than wait.
      if (this.noticeDue(agentId, now)) {
        await this.appendRow(paseo, agentId, {
          ...base,
          to: account.label,
          reason,
          outcome: "stayed",
          detail: `It changed accounts ${this.switchGuard.limit} times in 10 minutes, so ZeroSub stopped switching it for now. Pick an account from the account button to carry on.`,
        });
      }
      return;
    }
    // Its config folder's sign-ins as they are now: an account added since they were last read would
    // count as signed in there (see `scopeSignedOut`).
    const main = this.agentMains.get(agentId);
    if (main) await this.checkScopeSignIns(main, latest);
    // Another subscription account comes first, then a banked reset (free), and a paid Azure or
    // Bedrock account (with `paidApiFallback` on) only once neither is to be had.
    let move = this.canMoveInPlace(family) ? this.nextAccount(latest, agentId, family, account.id, false) : null;
    let autoModeSkip: string | null = null;
    let next = this.canMoveInPlace(family) ? move?.account : mostAvailable(this.agentState(latest, agentId), family, (id) => this.usage.get(id), now, new Set([account.id]), false, this.pacing(now), this.agentModels.get(agentId));
    if (!next) {
      if (problem.kind === "limit" && problem.hit.kind === "window" && !problem.hit.scope && this.prefs.autoRedeem && !account.disabled && account.auth !== "api") {
        // Opt-in: every subscription account is out, so spend a banked reset rather than stop (or pay).
        const reply = await this.redeemOn(account, true);
        if (reply.outcome === "reset") {
          this.switchGuard.note(agentId, now);
          const continued = this.prefs.autoContinue && (await this.untouchedSince(paseo, agentId, endedAt));
          await this.appendRow(paseo, agentId, {
            ...base,
            to: account.label,
            reason: "limit",
            continued,
            outcome: "reset",
            detail: reply.message,
          });
          if (continued) await this.carryOn(paseo, agentId, endedAt);
          return;
        }
        if (reply.outcome === "not_limited") {
          // Refilled since this turn stopped (another host sharing the account, or the user, spent
          // a reset), so carry on here without spending a second one.
          console.log(`[ZeroSub] ${account.label} has room again; ${agentId} carries on where it is`);
          this.switchGuard.note(agentId, now);
          await this.afterReset(account.id, reply.left);
          if (this.prefs.autoContinue) await this.carryOn(paseo, agentId, endedAt);
          return;
        }
        console.log(`[ZeroSub] no automatic reset for ${account.label}: ${reply.message}`);
      }
      if (this.canMoveInPlace(family) && this.prefs.paidApiFallback) {
        move = this.nextAccount(await this.store.read(), agentId, family, account.id, true);
        next = move?.account;
        // Bedrock can't run Claude's Auto mode: an agent in it would fail every turn there.
        if (next && isBedrockAccount(next) && runsAutoMode(await this.modeOf(paseo, agentId))) {
          console.log(`[ZeroSub] not moving ${agentId} onto ${next.label}: it's in Claude's Auto mode, which Bedrock can't run`);
          autoModeSkip = autoModeSkipNote(next.label);
          move = undefined;
          next = undefined;
        }
      } else if (this.prefs.paidApiFallback) {
        next = mostAvailable(this.agentState(await this.store.read(), agentId), family, (id) => this.usage.get(id), Date.now(), new Set([account.id]), true, undefined, this.agentModels.get(agentId));
      }
    }
    if (!next) {
      if (reason !== "limit") return;
      let detail: string | null = null;
      const otherFamily = OTHER_FAMILY[family];
      // Opt-in: every account of this provider is out, so carry on with the other provider, or on
      // the host's OpenCode when a stopped Claude chat was pointed there in the settings.
      const toOpenCode = family === "claude" && this.prefs.claudeForkDestination === "opencode";
      if (this.prefs.forkOtherProvider && (toOpenCode || otherFamily)) {
        const result = await (toOpenCode
          ? this.forkToOpenCode(paseo, agentId, "auto")
          : this.forkToOtherProvider(paseo, agentId, family, timeline, "auto")
        ).catch((error: unknown) => ({
          skipped: `Couldn't continue on ${toOpenCode ? OPENCODE_LABEL : FAMILY_LABEL[otherFamily!]}: ${describe(error)}`,
        }));
        if ("fork" in result) {
          this.switchGuard.note(agentId, now);
          await this.appendRow(paseo, agentId, {
            ...base,
            to: result.to,
            toFamily: result.toFamily,
            toProvider: result.toProvider,
            reason: "exhausted",
            continued: result.delivery === "sent",
            continuedIn: result.fork,
            outcome: result.delivery === "sent" ? "continued" : "stayed",
            delivery: result.delivery,
            detail: joinDetails(autoModeSkip, result.detail ?? null),
          });
          return;
        }
        console.log(`[ZeroSub] not continuing ${agentId}: ${result.skipped}`);
        detail = result.skipped;
      } else if (otherFamily && mostAvailable(latest, otherFamily, (id) => this.usage.get(id), now, new Set(), this.prefs.paidApiFallback)) {
        detail = `Or continue on ${FAMILY_LABEL[otherFamily]} in a new agent from the account button.`;
      }
      // Opt-in: nothing else takes the work, so the agent waits for an account to have room and gets
      // the follow-up then (see `resumeWaiting`). The row only says so once the wait is saved.
      const continuesLater = this.waitsForRoom(family, account, problem, (await this.store.read()).bindings[agentId]) &&
        (await this.noteWait(agentId, family, account, problem.kind === "limit" ? problem.hit.scope : null, endedAt));
      await this.appendRow(paseo, agentId, {
        ...base,
        to: account.label,
        reason: "exhausted",
        outcome: "stayed",
        detail: joinDetails(autoModeSkip, detail),
        ...(continuesLater ? { continuesLater: true as const } : {}),
      });
      return;
    }

    if (!adapter.portable && (await this.keptSameConversation(paseo, agentId, account, next, problem, base, reason, endedAt))) return;

    if (adapter.portable) {
      // Never pinned to a paid stand-in (Bedrock): it's only there until a subscription account has
      // room, and routing and alignment take the agent back then.
      if (move?.pin && !isPaidStandIn(next, this.prefs.paidApiFallback)) await this.pin(agentId, next.id, latest.bindings[agentId]);
      // Only a Claude agent moves here. A ChatGPT hand-off's new agent counts itself as it opens.
      this.notePlacement(next.id, now);
      this.switchGuard.note(agentId, now);
      const row: SwitchRow = { ...base, to: next.label, reason, outcome: "switched", detail: this.paidNote(latest, agentId, family, next) };
      return this.moveOff(paseo, agentId, family, account.id, row, endedAt);
    }

    try {
      if (family === "antigravity" && await this.untouchedSince(paseo, agentId, endedAt) &&
          await this.switchAntigravityInPlace(paseo, agentId, account, next, "auto", false, move?.pin ?? true)) {
        this.notePlacement(next.id, now);
        this.switchGuard.note(agentId, now);
        const continued = this.prefs.autoContinue && await this.untouchedSince(paseo, agentId, endedAt);
        await this.appendRow(paseo, agentId, { ...base, to: next.label, reason, outcome: "switched", sameConversation: true, continued });
        if (continued) await this.carryOn(paseo, agentId, endedAt);
        return;
      }
    } catch (error) {
      log(`could not switch ${agentId} on ${next.label}`, error);
      await this.appendRow(paseo, agentId, {
        ...base, to: next.label, reason, outcome: "stayed", detail: describe(error),
      });
      return;
    }

    // If the native session cannot move, carry the work on in a new agent.
    if (!this.prefs.autoContinue || !HAND_OFF[family]) {
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: `New ${FAMILY_LABEL[family]} agents will use ${next.label}.`,
      });
      return;
    }
    const paid = isPaidStandIn(next, this.prefs.paidApiFallback);
    const why = handOffReason(family, account.label, reason, next, paid);
    try {
      const continuation = await this.continueElsewhere(paseo, agentId, next, why, timeline, "auto", endedAt);
      this.switchGuard.note(agentId, now);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        continued: true,
        continuedIn: continuation,
        outcome: "continued",
        detail: paid ? paidFallbackNote(next) : null,
      });
    } catch (error) {
      log(`could not continue ${agentId} on ${next.label}`, error);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: `Couldn't continue on ${next.label}: ${describe(error)}`,
      });
    }
  }

  /**
   * Failover's move of a Claude agent off `from`: reloads it, notes how that went, and carries it on
   * once it has landed. A reload that doesn't land is tried again by the function this returns, which
   * runs outside the exhausted account's lock, so the account's other agents don't wait for it.
   */
  private async moveOff(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    from: string,
    row: SwitchRow,
    endedAt: number,
  ): Promise<(() => Promise<void>) | undefined> {
    const result = await this.reopenAgent(paseo, agentId, { settle: true, retried: true });
    if (result.outcome === "failed") return () => this.retryFailover(paseo, agentId, family, from, row, endedAt, result);
    await this.noteFailover(paseo, agentId, family, row, result, endedAt);
    return undefined;
  }

  /**
   * Tries failover's reload again until one lands, each try a while after the last. Nothing else would
   * move the agent soon or carry it on (alignment leaves one with background work alone, and sends no
   * follow-up), and a later reload often lands: Paseo goes on closing the old session after a reload
   * fails or runs out of time, and the next reload waits for that close. Only a reload that lands says
   * where the session runs, so one that doesn't takes back the session it recorded, even one Paseo may
   * still finish: the next one records where the session opens. An agent that looks closed or busy may
   * be one Paseo is reopening just then, or whose old session is answering (a reload never cuts a turn
   * short), so it's tried again too. It stops early once the account the agent is leaving can take it
   * again (a reset refilled it, say), or routing would keep the agent there.
   */
  private async retryFailover(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    from: string,
    row: SwitchRow,
    endedAt: number,
    failed: Extract<ReopenResult, { outcome: "failed" }>,
  ): Promise<void> {
    let result: ReopenResult = failed;
    let failure = failed;
    for (let tries = 1; tries < FAILOVER_RELOADS && result.outcome !== "reopened"; tries += 1) {
      await delay(this.failoverReloadWaitMs * 2 ** (tries - 1));
      const state = await this.store.read();
      const leaving = findAccount(state, from);
      const stays = (leaving && isUsable(leaving, Date.now(), this.agentModels.get(agentId), this.usage.get(from))) || this.targetFor(state, agentId, family, from) === from;
      if (this.stopped || stays) break;
      result = await this.reopenAgent(paseo, agentId, { settle: true, retried: tries + 1 < FAILOVER_RELOADS });
      if (result.outcome === "failed") failure = result;
    }
    await this.noteFailover(paseo, agentId, family, row, result.outcome === "reopened" ? result : failure, endedAt);
  }

  /** Notes where failover's reload left the agent, and once it has landed, carries the agent on. */
  private async noteFailover(paseo: PaseoApi, agentId: string, family: Family, row: SwitchRow, result: ReopenResult, endedAt: number): Promise<void> {
    const moved = result.outcome === "reopened";
    const since = moved && !result.speedError && this.prefs.autoContinue ? await this.stoppedSince(paseo, agentId, family, endedAt) : null;
    const continued = since !== null && (await this.untouchedSince(paseo, agentId, since));
    const detail = result.outcome === "failed" ? failureDetail(result) : result.outcome === "reopened" && result.speedError
      ? joinDetails(row.detail, `Couldn't check Codex speed, so nothing was sent: ${result.speedError}`)
      : row.detail;
    await this.appendRow(paseo, agentId, await this.landed({ ...row, continued, outcome: moved ? "switched" : "pending", detail }, agentId));
    if (since !== null && continued) await this.carryOn(paseo, agentId, since);
  }

  /**
   * The end of the turn failover's follow-up carries the agent on from: the one that stopped at the
   * limit, when nothing has happened to the agent since, or a later one that stopped at a limit too,
   * as one the old session answered while the agent was moving does. Null while a turn runs, or after
   * one that ended otherwise: the agent is in use.
   */
  private async stoppedSince(paseo: PaseoApi, agentId: string, family: Family, endedAt: number): Promise<number | null> {
    const latest = this.turnAt.get(agentId);
    if (latest === endedAt) return endedAt;
    if (latest === undefined || latest === this.turnStartedAt.get(agentId)) return null;
    return (await this.lastTurnHitLimit(paseo, agentId, family)) === true ? latest : null;
  }

  /** True once per guard window for each agent and notice, so repeated skips don't flood its timeline. */
  private noticeDue(key: string, now: number): boolean {
    if (now - (this.guardNoticeAt.get(key) ?? 0) <= this.switchGuard.windowMs) return false;
    this.guardNoticeAt.set(key, now);
    return true;
  }

  /** Says why ZeroSub left a parked Codex tab alone, instead of silently doing nothing. */
  private async noteElsewhere(
    paseo: PaseoApi,
    agentId: string,
    account: StoredAccount,
    reason: "limit" | "signed_out",
    resetsAt: string | null,
    elsewhere: Continuation,
    skipped: "switch" | "resume",
  ): Promise<void> {
    console.log(`[ZeroSub] not ${skipped === "switch" ? "switching" : "resuming"} ${agentId} automatically: its task continues in ${elsewhere.agentId}`);
    const now = Date.now();
    if (!this.noticeDue(`${agentId}:elsewhere`, now)) return;
    await this.appendRow(paseo, agentId, {
      family: account.family,
      from: account.label,
      to: account.label,
      reason,
      resetsAt,
      continued: false,
      continuedIn: null,
      toFamily: null,
      toProvider: null,
      outcome: "stayed",
      detail: `This task continues in “${elsewhere.title}”, so ZeroSub didn't ${skipped} this tab automatically. Carry on there, or pick an account from the account button to continue from here.`,
      at: new Date(now).toISOString(),
    });
  }

  private async markLimited(accountId: string, until: string, kind: LimitKind, source: "turn" | "reading"): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      const limit: Limit = { limitedUntil: until, limitKind: kind, limitedAt: new Date().toISOString(), limitSource: source };
      // A quota belongs to the subscription, so every slot signed into it is out of room.
      for (const slot of [account, ...sameSubscription(draft, account)]) Object.assign(slot, limit);
    });
  }

  /** Records the limit of one model's own window; every slot signed into the subscription shares it. */
  private async markModelLimited(accountId: string, scope: string, until: string, source: "turn" | "reading"): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      const limit = { until, at: new Date().toISOString(), source };
      for (const slot of [account, ...sameSubscription(draft, account)]) slot.modelLimits[scope] = limit;
    });
  }

  // ------------------------------------------------------------------ banked resets

  private recentlyRedeemed(accountId: string): boolean {
    return Date.now() - (this.lastRedeemAt.get(accountId) ?? 0) < RESET_GRACE_MS;
  }

  /**
   * Spends one banked reset on `account`, one attempt at a time per account. A reset this host just
   * spent is shared: concurrent failovers carry on with it, and asking again by hand (a retry after
   * Paseo stopped waiting, say) doesn't spend a second one. `automatic` use spends one only while
   * the provider still sees the limit, so hosts sharing the account can't spend two on the same limit.
   */
  private redeemOn(account: StoredAccount, automatic: boolean): Promise<RedeemReply> {
    let lock = this.redeemLocks.get(account.id);
    if (!lock) this.redeemLocks.set(account.id, (lock = new Mutex()));
    return lock.run(async () => {
      // Recheck after taking the lock: a cap can be set while a failover waits to redeem.
      if (automatic && this.atQuotaCeiling(await this.store.read(), account.id, Date.now(), null)) {
        return { outcome: "unavailable", message: "The account has reached its configured quota maximum.", left: null };
      }
      if (this.recentlyRedeemed(account.id)) {
        if (automatic) return { outcome: "reset", message: "A reset was just used on this account.", left: null };
        const minutes = Math.floor((Date.now() - (this.lastRedeemAt.get(account.id) ?? 0)) / 60_000);
        return {
          outcome: "already_used",
          message: `A reset was used on ${account.label} ${minutes < 1 ? "moments" : `${minutes} min`} ago, so another one wasn't spent. Refresh usage to see its limits.`,
          left: null,
        };
      }
      this.redeeming.add(account.id);
      try {
        const reply = await this.adapters[account.family]
          .redeemReset(account.home, { onlyAtLimit: automatic })
          .catch((error: unknown): RedeemReply => ({ outcome: "error", message: describe(error), left: null }));
        console.log(`[ZeroSub] banked reset on ${account.label}: ${reply.outcome}`);
        if (reply.outcome === "reset") {
          const at = Date.now();
          this.lastRedeemAt.set(account.id, at);
          // The reset refilled the subscription, so stale notices from its other slots are past too.
          for (const twin of sameSubscription(await this.store.read(), account)) this.lastRedeemAt.set(twin.id, at);
          await this.afterReset(account.id, reply.left);
        } else if (reply.left !== null) {
          this.updateResetCount(account.id, reply.left);
        }
        return reply;
      } finally {
        this.redeeming.delete(account.id);
      }
    });
  }

  private async afterReset(accountId: string, left: number | null): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      for (const slot of [account, ...sameSubscription(draft, account)]) {
        slot.limitedUntil = null;
        slot.limitKind = null;
      }
    });
    if (left !== null) this.updateResetCount(accountId, left);
    // Give the provider a moment to settle before reading the refilled usage.
    setTimeout(() => {
      this.usageAttemptAt.delete(accountId);
      void this.refreshUsage(accountId, true).catch(() => undefined);
    }, 5_000).unref?.();
  }

  private updateResetCount(accountId: string, left: number): void {
    const usage = this.usage.get(accountId);
    if (!usage?.resets) return;
    this.setUsage(accountId, { ...usage, resets: left > 0 ? { ...usage.resets, available: left } : null });
  }

  /**
   * A user-requested reset, optionally resuming the agent that was stopped by the limit. Renewing the
   * sign-in and the provider's answer can take longer than Paseo waits for an RPC, so after a while
   * this answers `pending` and the reset goes on: the account's usage, and the agent's timeline if it
   * carries on, show the result. A second request meanwhile is answered `pending` too, and one just
   * after a reset `already_used`; neither spends another.
   */
  async redeem(paseo: PaseoApi, accountId: string, agentId?: string, permissions?: readonly string[]): Promise<RedeemResult> {
    const replyBy = Date.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const account = findAccount(await this.store.read(), accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.auth === "api") throw new Error(`${account.label} uses an API key, which has no banked resets.`);
    if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    const pending = (message: string): RedeemResult => ({ outcome: "pending", message, left: null, continued: false });
    if (this.redeeming.has(account.id)) {
      return pending(`A reset is already being used on ${account.label}. Its limits show here once it's done; don't use another.`);
    }
    // Checked before the reset, which can outlast the answer.
    const on = agentId ? await this.reach(paseo, permissions)(agentId) : null;
    const task = (async (): Promise<RedeemResult> => {
      const reply = await this.redeemOn(account, false);
      let continued = false;
      if (reply.outcome === "reset" && agentId && on) {
        continued = await this.continueAfterReset(on, agentId, account, reply.message).catch(() => false);
      }
      return { ...reply, continued };
    })();
    task.catch((error: unknown) => log(`using a reset on ${account.label} failed`, error));
    if (await settles(task, replyBy - Date.now())) return task;
    return pending(
      `Still using the reset on ${account.label}. Its limits show here once it's done${on && this.prefs.autoContinue ? ", and the agent carries on" : ""}; don't use another.`,
    );
  }

  private async continueAfterReset(paseo: PaseoApi, agentId: string, account: StoredAccount, detail: string): Promise<boolean> {
    if (!this.prefs.autoContinue) return false;
    // While it waits for an account to have room, a pass carrying it on may have it just now (see
    // `resumeWaiting`), its wait already taken: only one of them sends the follow-up.
    const contested = (await this.store.read()).waits[agentId] !== undefined || this.carrying.has(agentId);
    const release = contested ? this.tryClaim(agentId) : () => undefined;
    if (!release) return false;
    try {
      return await this.carryOnAfterReset(paseo, agentId, account, detail);
    } finally {
      release();
    }
  }

  private async carryOnAfterReset(paseo: PaseoApi, agentId: string, account: StoredAccount, detail: string): Promise<boolean> {
    const info = await agentInfo(paseo, agentId);
    if (!info || info.archived || !settled(info.status)) return false;
    if (this.runningOn(await this.store.read(), agentId, account.family) !== account.id) return false;
    // Only resume an agent that this limit is known to have stopped.
    if ((await this.lastTurnHitLimit(paseo, agentId, account.family)) !== true) return false;
    const elsewhere = this.adapters[account.family].portable ? null : await this.continuations.continuesElsewhere(paseo, agentId);
    if (elsewhere) {
      await this.noteElsewhere(paseo, agentId, account, "limit", null, elsewhere, "resume");
      return false;
    }
    // A reading since the reset that still shows a quota maximum it didn't lift (a weekly one, with
    // the 5-hour window refilled, say) would refuse the follow-up: the agent waits on as it was. One
    // from before the reset doesn't count (see `maximumRefusal`).
    if (await this.refusesFollowUp(info, account)) return false;
    // The reset carries it on now, so it no longer waits for an account to have room.
    await this.forgetWait(agentId);
    const at = new Date().toISOString();
    await this.appendRow(paseo, agentId, {
      family: account.family,
      from: account.label,
      to: account.label,
      reason: "limit",
      resetsAt: null,
      continued: true,
      continuedIn: null,
      toFamily: null,
      toProvider: null,
      outcome: "reset",
      detail,
      at,
    });
    await this.sendFollowUp(paseo, agentId);
    return true;
  }

  /**
   * Whether Paseo would refuse ZeroSub's follow-up to the agent, its next turn running on `account`,
   * over a quota maximum of the model Paseo names (see `checkPromptQuota`): asked before ZeroSub says
   * it carries the agent on. Never on a Paseo that doesn't check prompts, nor when that can't be told.
   */
  private async refusesFollowUp(info: AgentInfo, account: StoredAccount): Promise<boolean> {
    if (!this.promptHook) return false;
    return (await this.maximumRefusal(account, info.id, info.promptModel).catch(() => null)) !== null;
  }

  /** Sends the agent ZeroSub's follow-up, which `checkPromptQuota` then knows for ZeroSub's own. */
  private async sendFollowUp(paseo: PaseoApi, agentId: string): Promise<void> {
    const before = this.followingUp.get(agentId) ?? 0;
    this.followingUp.set(agentId, before + 1);
    try {
      await paseo.agents.ref(agentId).send(this.prefs.continuePrompt);
    } finally {
      // Never checked (on a Paseo without the hook, or a send that failed before that): no prompt to tell apart.
      if ((this.followingUp.get(agentId) ?? 0) > before) this.takeFollowUp(agentId);
    }
  }

  /**
   * The account an agent's live session really runs on. ZeroSub records every session it routes; one
   * it never routed (opened before ZeroSub was installed, or while it was stopped) has no account
   * override, so it runs on the CLI login. One on its config folder's own sign-in runs on none (see
   * `onFolderLogin`).
   */
  private runningOn(state: StoredState, agentId: string, family: Family): string | undefined {
    if (this.onFolderLogin(state, agentId)) return undefined;
    return state.sessions[agentId]?.accountId ?? mainAccount(state, family)?.id;
  }

  /**
   * The account a turn of an agent with no session on record runs on: the CLI login (see
   * `runningOn`), but none for an agent of an entry with a config folder of its own (as its session
   * last opened, or as the entry is now: one opened before the preference was on), which then runs
   * on whatever that folder is signed in to. Its limits and sign-outs are no account's.
   */
  private unrecordedOn(state: StoredState, agentId: string, provider: string, family: Family): string | undefined {
    return this.agentMains.has(agentId) || claudeMainOf(provider) ? undefined : mainAccount(state, family)?.id;
  }

  /**
   * The account a session opening now may stay on as a stand-in (see `RouteInput.current`): where a
   * live agent runs. A closed one runs on none, so only an account its last session is still recorded
   * on counts, never the CLI login it would fall back to.
   */
  private standingIn(state: StoredState, agentId: string, family: Family, live: boolean): string | undefined {
    return live ? this.runningOn(state, agentId, family) : state.sessions[agentId]?.accountId;
  }

  /** The reset time of the window that is full, from the freshest live usage reading. */
  private resetFromUsage(accountId: string, scope?: string): string | null {
    const usage = this.usage.get(accountId);
    if (!usage || usage.cached) return null;
    const full = usage.windows.filter((window) => window.usedPercent >= 99 && window.resetsAt);
    // A limit of one model's own window is lifted by that window alone.
    if (scope) {
      const own = full.filter((window) => !capsAccount(window) && (scopeCoversModel(scope, windowScope(window)) || scopeCoversModel(windowScope(window), scope)));
      return own.sort((a, b) => Date.parse(b.resetsAt ?? "") - Date.parse(a.resetsAt ?? ""))[0]?.resetsAt ?? null;
    }
    // A full window of one model's only is what the turn hit when none of the account's own is full,
    // so a later-resetting model window doesn't stretch a 5-hour limit to days.
    const hit = full.some(capsAccount) ? full.filter(capsAccount) : full;
    hit.sort((a, b) => Date.parse(b.resetsAt ?? "") - Date.parse(a.resetsAt ?? ""));
    return hit[0]?.resetsAt ?? null;
  }

  /**
   * Did this agent's own last turn end on a limit? Then its own failover (with a follow-up) handles
   * it. Null when its timeline can't be read.
   */
  private async lastTurnHitLimit(paseo: PaseoApi, agentId: string, family: Family): Promise<boolean | null> {
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
      const timeline = withoutRefusedFollowUps(page.entries.map((entry) => entry.item), this.prefs.continuePrompt);
      return this.adapters[family].detectLimit({ outcome: { kind: "completed" }, timeline }) !== null;
    } catch {
      return null;
    }
  }

  /**
   * Sends the continue prompt to an agent whose turn ended at `endedAt` on a limit. Paseo's send
   * cancels a turn that's running and unarchives an archived agent, so an agent someone has written
   * to since, or put away, is left as it is.
   */
  private async carryOn(paseo: PaseoApi, agentId: string, endedAt: number): Promise<void> {
    if (!(await this.untouchedSince(paseo, agentId, endedAt))) {
      console.log(`[ZeroSub] not continuing ${agentId}: it was used or put away since its limit`);
      return;
    }
    await this.sendFollowUp(paseo, agentId).catch((error: unknown) => log(`could not continue ${agentId}`, error));
  }

  /** No turn has started or ended on the agent since `endedAt`, and it's still open. */
  private async untouchedSince(paseo: PaseoApi, agentId: string, endedAt: number): Promise<boolean> {
    if (this.turnAt.get(agentId) !== endedAt) return false;
    const info = await agentInfo(paseo, agentId);
    return info !== null && !info.archived && info.status !== "closed";
  }

  // ------------------------------------------------------------------ waiting for an account with room

  /**
   * Whether agents a limit stopped with every account of their provider out wait to be carried on
   * (`continueAfterReset`), which needs automatic switching and its follow-up on too.
   */
  private resumes(): boolean {
    return this.prefs.continueAfterReset && this.prefs.autoSwitch && this.prefs.autoContinue;
  }

  /**
   * Whether an agent a limit stopped on `account`, with nothing else to take its work, waits for an
   * account to have room: a Claude or ChatGPT agent stopped by a 5-hour, weekly or one model's window
   * of a subscription. A spend limit has no reset to wait for, and a paid API account no window. One
   * pinned with `allowLimited` never waits, even once a quota maximum moves it off: its work is
   * someone else's to place.
   */
  private waitsForRoom(family: Family, account: StoredAccount, problem: Problem, binding: Binding | undefined): boolean {
    return this.resumes() && (family === "claude" || family === "codex" || family === "antigravity") && account.auth !== "api" && !onCodexApiKey(account) &&
      problem.kind === "limit" && problem.hit.kind === "window" && binding?.allowLimited !== true;
  }

  /** Saves that the agent waits for an account to have room; false when that couldn't be saved. */
  private async noteWait(agentId: string, family: Family, account: StoredAccount, scope: string | null | undefined, endedAt: number): Promise<boolean> {
    const wait: Wait = { family, accountId: account.id, stoppedAt: new Date(endedAt).toISOString(), ...(scope ? { scope } : {}) };
    try {
      await this.store.update((draft) => {
        draft.waits[agentId] = wait;
      });
      return true;
    } catch (error) {
      log(`could not save that ${agentId} waits for an account to have room`, error);
      return false;
    }
  }

  /** The agent no longer waits for an account to have room: someone took it over, or put it away. */
  private async forgetWait(agentId: string): Promise<void> {
    if (!(await this.store.read()).waits[agentId]) return;
    await this.store.update((draft) => {
      delete draft.waits[agentId];
    });
  }

  private async forgetWaits(): Promise<void> {
    // Not read first: a wait being saved just now isn't in a read yet, and this update goes after it.
    await this.store.update((draft) => {
      draft.waits = {};
    });
  }

  /** Takes the agent's wait off the record, unless it's no longer `wait` (a later stop replaced it, say): true once it's gone. */
  private async takeWait(agentId: string, wait: Wait): Promise<boolean> {
    if (!isDeepStrictEqual((await this.store.read()).waits[agentId], wait)) return false;
    let taken = false;
    await this.store.update((draft) => {
      if (!isDeepStrictEqual(draft.waits[agentId], wait)) return;
      delete draft.waits[agentId];
      taken = true;
    });
    return taken;
  }

  /**
   * Someone used the agent after the turn its limit stopped ended (`stoppedAt`): this run saw a turn of
   * it start or end since, or Paseo has a newer message for it, one sent while ZeroSub was off included.
   * ZeroSub's own follow-up refused since then over a quota maximum doesn't count: it never reached
   * the agent. Anyone else's prompt refused that Paseo keeps as the user's message does: someone
   * wrote to the agent, though it never reached it.
   */
  private usedSince(agentId: string, info: AgentInfo, wait: Wait): boolean {
    const stoppedAt = Date.parse(wait.stoppedAt);
    const noted = this.turnAt.get(agentId);
    if (noted !== undefined && noted !== stoppedAt) return true;
    if (info.lastMessageAt <= stoppedAt) return false;
    // The message is ZeroSub's own follow-up refused since the stop (this run's, or, after a restart,
    // the one its wait kept: see `restoreWait`), unless someone else's refused since (in the same
    // millisecond, say) is newer.
    const refusals = this.promptRefusals.get(agentId);
    const own = refusals?.own ?? (Date.parse(wait.refusedAt ?? "") || 0);
    const other = refusals?.other ?? 0;
    const followUp = own >= stoppedAt && info.lastMessageAt <= own + REFUSED_PROMPT_MS;
    return !followUp || (other >= own && info.lastMessageAt >= other);
  }

  /** The account the agent's next turn would run on: where its session is open, or, closed, wherever routing opens it. */
  private nextTurnOn(state: StoredState, agentId: string, family: Family, info: AgentInfo): string | undefined {
    if (isLive(info.status)) return this.runningOn(state, agentId, family);
    return this.targetFor(state, agentId, family, this.standingIn(state, agentId, family, false));
  }

  /**
   * Carries on agents waiting for an account to have room (see `WaitSchema`), oldest stop first and at
   * most RESUMES_PER_PASS an upkeep. While every account an agent could use is still out, nothing is
   * looked up. One whose next turn would run on an account with room gets the follow-up there: where
   * its session is open, or, closed (after a restart, say), wherever routing opens it, since the send
   * reopens it. A Claude agent still open on an account at its limit is moved by alignment
   * (`alignSessions`), which waits for its background work as it always does, and gets the follow-up
   * on a later pass. A ChatGPT thread can't move, so its task carries on in its tab for an account with
   * room, as failover's would, always a tab: a same-conversation reload belongs to a limit as it ends.
   * A parent waiting on a sub-agent that waits too goes after it, and once the sub-agent carries on
   * where it is, the parent waits for its result instead, which wakes it.
   */
  private async resumeWaiting(paseo: PaseoApi): Promise<void> {
    if (!this.resumes() || this.resuming || this.stopped) return;
    const waits = Object.entries((await this.store.read()).waits);
    if (waits.length === 0) return;
    this.resuming = true;
    try {
      const families = await this.families.resolve(paseo);
      const seen = new Map<string, AgentInfo | null | undefined>();
      const lookUp = async (agentId: string): Promise<AgentInfo | null | undefined> => {
        if (!seen.has(agentId)) seen.set(agentId, await findAgent(paseo, agentId));
        return seen.get(agentId);
      };
      // Which agents waited as the pass began: a sub-agent carried on during it still holds its parent back.
      const waiting = new Set(waits.map(([agentId]) => agentId));
      waits.sort(([, left], [, right]) => Date.parse(left.stoppedAt) - Date.parse(right.stoppedAt));
      let resumed = 0;
      for (const [agentId, wait] of waits) {
        if (resumed >= RESUMES_PER_PASS || !this.resumes() || this.stopped) return;
        if (await this.resumeOne(paseo, agentId, wait, families, lookUp, waiting)) resumed += 1;
      }
    } finally {
      this.resuming = false;
    }
  }

  /** One waiting agent's turn in `resumeWaiting`: true once it was carried on. */
  private async resumeOne(
    paseo: PaseoApi,
    agentId: string,
    wait: Wait,
    families: Record<string, Family>,
    lookUp: (agentId: string) => Promise<AgentInfo | null | undefined>,
    waiting: ReadonlySet<string>,
  ): Promise<boolean> {
    const { family } = wait;
    const stoppedAt = Date.parse(wait.stoppedAt);
    const drop = async (why: string): Promise<false> => {
      console.log(`[ZeroSub] ${agentId} no longer waits for an account to have room: ${why}`);
      this.resumeFailures.delete(agentId);
      await this.takeWait(agentId, wait);
      return false;
    };
    const state = await this.store.read();
    // Ended or replaced earlier in this pass (its sub-agent carried on, say).
    if (!isDeepStrictEqual(state.waits[agentId], wait)) return false;
    if (!(Date.now() - stoppedAt < WAIT_MAX_MS)) return drop("it has waited 8 days");
    const now = Date.now();
    // Nothing to look up while every account it could be carried on on is still out, or while its
    // provider's CLI isn't there to run the follow-up.
    const waitModel = wait.scope ?? this.agentModels.get(agentId) ?? null;
    const open = (account: StoredAccount) =>
      canStandIn(account, now, waitModel, this.usage.get(account.id)) ||
      (this.prefs.paidApiFallback && isPaidStandIn(account, true) && isUsable(account, now, waitModel, this.usage.get(account.id)));
    if (this.availability.get(family)?.ok === false || !accountsOf(state, family).some(open)) return false;
    const info = await lookUp(agentId);
    // Paseo couldn't say: it's asked again at the next upkeep.
    if (info === undefined) return false;
    if (info === null || info.archived) return drop("it was archived or deleted");
    if (families[info.provider] !== family) return drop("it no longer runs on this provider");
    if (this.usedSince(agentId, info, wait)) return drop("it was used since its limit");
    // In a turn, or asking for permission: looked at again once it stops.
    if (busy(info) || info.asking) return false;
    if (state.bindings[agentId]?.allowLimited) return drop("it's pinned to its account past the limit");
    const elsewhere = this.adapters[family].portable ? null : await this.continuations.continuesElsewhere(paseo, agentId).catch(() => undefined);
    if (elsewhere === undefined) return false;
    if (elsewhere) return drop(`its task continues in ${elsewhere.agentId}`);
    this.noteModel(info);
    if (wait.scope) this.rememberScope(agentId, wait.scope);
    this.agentModes.set(agentId, info.modeId);
    const model = this.agentModels.get(agentId);
    // Paseo checks the follow-up against the maximums of the model it names (see `checkPromptQuota`),
    // which can be another than the one ZeroSub has for the agent.
    const named = this.promptHook ? info.promptModel : null;
    const roomy = (account: StoredAccount | undefined): account is StoredAccount =>
      account?.family === family && isUsable(account, Date.now(), model, this.usage.get(account.id)) &&
      !(named && quotaCeilingHit(account, this.usage.get(account.id), Date.now(), named));
    const on = this.nextTurnOn(state, agentId, family, info);
    let target = findAccount(state, on);
    let handOff = false;
    if (!roomy(target)) {
      // A portable or transferable agent is moved first by alignment (or on open when closed). A ChatGPT task carries on in its tab for an account with room.
      if (this.canMoveInPlace(family) || !HAND_OFF[family]) return false;
      const scoped = this.agentState(state, agentId);
      const out = new Set([on ?? wait.accountId]);
      target =
        mostAvailable(scoped, family, (id) => this.usage.get(id), now, out, false, this.pacing(now), model) ??
        (this.prefs.paidApiFallback ? mostAvailable(scoped, family, (id) => this.usage.get(id), now, out, true, undefined, model) : undefined);
      if (!target) return false;
      handOff = true;
    }
    // A sub-agent that waits too goes first: once it's done, its result wakes this one.
    if (info.waitingOn > 0) {
      for (const otherId of waiting) {
        if (otherId !== agentId && (await lookUp(otherId))?.parentId === agentId) return false;
      }
    }
    // This run saw no turn of it (it waited across a restart): its timeline has to show that its last
    // turn still ended on the limit, which no message shows when something else started a turn.
    if (!this.turnAt.has(agentId)) {
      const hit = await this.lastTurnHitLimit(paseo, agentId, family);
      if (hit === null) return false;
      if (!hit) return drop("a later turn of it ended otherwise");
    }
    if (!this.switchGuard.allows(agentId, Date.now())) return false;
    const release = this.tryClaim(agentId);
    if (!release) return false;
    this.carrying.add(agentId);
    try {
      // Its room may rest on a guessed reset time: a fresh reading says for sure, and marks a full window again.
      await withTimeout(this.refreshUsage(target.id, true), 12_000);
      if (!roomy(findAccount(await this.store.read(), target.id))) return false;
      const marker = this.turnAt.get(agentId);
      if (!(await this.takeWait(agentId, wait))) return false;
      // Looked at once more right before the follow-up, which would cut short a turn that has just
      // started, or unarchive the agent: the reading and saving took a while.
      const fresh = await this.store.read();
      const latest = await findAgent(paseo, agentId);
      if (latest === undefined || (latest && this.nextTurnOn(fresh, agentId, family, latest) !== on)) {
        // Paseo couldn't say, or it would run elsewhere now: a later pass looks again.
        await this.restoreWait(agentId, wait);
        return false;
      }
      if (latest === null || latest.archived || busy(latest) || latest.asking || this.usedSince(agentId, latest, wait) ||
          this.turnAt.get(agentId) !== marker || !this.resumes()) {
        console.log(`[ZeroSub] not carrying ${agentId} on: it was used or put away meanwhile`);
        return false;
      }
      const at = new Date().toISOString();
      const base = { family, toFamily: null, toProvider: null, at };
      if (!handOff) {
        const failure = await this.sendFollowUp(paseo, agentId).then(() => null, (error: unknown) => ({ error }));
        if (failure) {
          return this.resumeFailed(paseo, agentId, wait, failure.error, { ...base, from: target.label, to: target.label }, (message) =>
            `ZeroSub couldn't send it the follow-up: ${message}. Write to it to carry on.`);
        }
        console.log(`[ZeroSub] ${target.label} has room; carried ${agentId} on`);
        this.resumeFailures.delete(agentId);
        this.switchGuard.note(agentId, Date.now());
        this.notePlacement(target.id, Date.now());
        await this.appendRow(paseo, agentId, {
          ...base, from: target.label, to: target.label, reason: "limit", resetsAt: null,
          continued: true, continuedIn: null, outcome: "stayed", resumed: true, detail: null,
        });
        await this.parentWaitsOn(latest, lookUp);
        return true;
      }
      const from = findAccount(fresh, on) ?? findAccount(fresh, wait.accountId);
      const paid = isPaidStandIn(target, this.prefs.paidApiFallback);
      const destination = target;
      try {
        // A hand-off's new tab counts itself as it opens.
        const continuation = await this.continueElsewhere(paseo, agentId, destination, handOffReason(family, from?.label ?? destination.label, "limit", destination, paid), undefined, "auto");
        console.log(`[ZeroSub] ${destination.label} has room; ${agentId}'s task carries on in ${continuation.agentId}`);
        this.resumeFailures.delete(agentId);
        this.switchGuard.note(agentId, Date.now());
        await this.appendRow(paseo, agentId, {
          ...base, from: from?.label ?? null, to: destination.label, reason: "limit", resetsAt: null,
          continued: true, continuedIn: continuation, outcome: "continued", resumed: true, detail: paid ? paidFallbackNote(destination) : null,
        });
        return true;
      } catch (error) {
        return this.resumeFailed(paseo, agentId, wait, error, { ...base, from: from?.label ?? null, to: destination.label }, (message) =>
          `Couldn't continue on ${destination.label}: ${message}`);
      }
    } finally {
      this.carrying.delete(agentId);
      release();
    }
  }

  /**
   * A follow-up that couldn't be sent, or a hand-off that failed. A hand-off sends its prompt at most
   * once, and a follow-up that did arrive starts a turn, which ends the wait, so the wait goes back for
   * a later pass, unless a later stop replaced it, up to RESUME_TRIES times a run. Then the agent's
   * timeline says why it didn't carry on.
   */
  private async resumeFailed(
    paseo: PaseoApi,
    agentId: string,
    wait: Wait,
    error: unknown,
    row: Pick<SwitchRow, "family" | "from" | "to" | "toFamily" | "toProvider" | "at">,
    detail: (message: string) => string,
  ): Promise<false> {
    log(`could not carry ${agentId} on`, error);
    const tries = (this.resumeFailures.get(agentId) ?? 0) + 1;
    if (tries < RESUME_TRIES && this.resumes()) {
      this.resumeFailures.set(agentId, tries);
      await this.restoreWait(agentId, wait);
      return false;
    }
    this.resumeFailures.delete(agentId);
    await this.appendRow(paseo, agentId, {
      ...row, reason: "limit", resetsAt: null, continued: false, continuedIn: null, outcome: "stayed", detail: detail(describe(error).replace(/\.$/, "")),
    });
    return false;
  }

  /**
   * Puts a wait taken for a follow-up that didn't go out back, unless a later stop has replaced it
   * meanwhile. One refused over a quota maximum goes back with that refusal, as never sent after a
   * restart too (see `usedSince`).
   */
  private async restoreWait(agentId: string, wait: Wait): Promise<void> {
    if (!this.resumes()) return;
    const own = this.promptRefusals.get(agentId)?.own ?? 0;
    const kept = own >= Date.parse(wait.stoppedAt) ? { ...wait, refusedAt: new Date(own).toISOString() } : wait;
    await this.store.update((draft) => {
      draft.waits[agentId] ??= kept;
    });
  }

  /**
   * Once a sub-agent is carried on where it is, a parent waiting on it waits for its result instead,
   * which wakes it: a follow-up would prod it in the middle of that wait. A sub-agent's task carried on
   * in a new tab is another matter: Paseo doesn't tell the parent when that tab finishes.
   */
  private async parentWaitsOn(child: AgentInfo, lookUp: (agentId: string) => Promise<AgentInfo | null | undefined>): Promise<void> {
    const parentId = child.parentId;
    const wait = parentId ? (await this.store.read()).waits[parentId] : undefined;
    if (!parentId || !wait || !((await lookUp(parentId))?.waitingOn ?? 0)) return;
    if (await this.takeWait(parentId, wait)) {
      console.log(`[ZeroSub] ${parentId} no longer waits for an account to have room: its sub-agent ${child.id} carries on, and its result wakes it`);
    }
  }

  /**
   * The timeline's word on an agent that moved onto a paid stand-in (`paidFallbackNote`), unless that's
   * where it routes anyway: the account it's bound to, or the default it follows. Then it isn't there
   * because every subscription account is out.
   */
  private paidNote(state: StoredState, agentId: string, family: Family, next: StoredAccount): string | null {
    return this.fellBackTo(state, agentId, family, next) ? paidFallbackNote(next) : null;
  }

  /**
   * Whether a paid stand-in may take this agent by itself (`paidApiFallback`). Bedrock can't run
   * Claude's Auto mode (Paseo refuses to start the turn: "Claude Auto mode requires the Anthropic
   * API"), so a Claude agent in Auto mode never goes there by itself, nor one whose mode isn't known
   * yet: Auto is Paseo's default Claude mode. Picking Bedrock by hand, or as the default, still works.
   */
  private paidFor(family: Family, agentId: string): boolean {
    return this.prefs.paidApiFallback && !(family === "claude" && runsAutoMode(this.agentModes.get(agentId)));
  }

  /**
   * The mode of an agent whose session is opening. Paseo can't say a brand-new agent's (it doesn't
   * exist yet), so that comes from what its create request stashed, when there is one.
   */
  private async modeAtOpen(paseo: PaseoApi, request: PluginSessionOpenRequest): Promise<string | null> {
    const stashed = request.reason === "create" ? createdMode(request) : undefined;
    if (stashed === undefined) return this.modeOf(paseo, request.agentId);
    this.agentModes.set(request.agentId, stashed);
    return stashed;
  }

  /** The agent's permission mode now (null when it can't be told), noted for `paidFor`. */
  private async modeOf(paseo: PaseoApi, agentId: string): Promise<string | null> {
    const info = await deadline(agentInfo(paseo, agentId), MODE_READ_MS, "Paseo didn't say the agent's mode in time").catch(() => null);
    const modeId = info?.modeId ?? null;
    this.agentModes.set(agentId, modeId);
    return modeId;
  }

  /**
   * Where an agent moves off an `exhausted` account: where it's routed now when that's another
   * account as chosen (one picked for it, perhaps while its turn ran, or the default it follows),
   * else the roomiest other one, which it's then pinned to. Undefined when there's none. `paid`: a
   * paid stand-in (Bedrock) may be chosen by itself, as `paidApiFallback` allows; failover asks
   * without it first, so a banked reset comes before one (see `failover`). Where it's routed only
   * counts when that account can take it now: with every subscription out, a throttled stand-in's
   * route is the limited subscription it stood in for, and its agents stay put rather than go back.
   * Moving idle agents off an account (`moveIdleAgentsOff`) asks here too.
   */
  private nextAccount(
    state: StoredState,
    agentId: string,
    family: Family,
    exhausted: string,
    paid = this.paidFor(family, agentId),
  ): { account: StoredAccount; pin: boolean } | undefined {
    const now = Date.now();
    const model = this.agentModels.get(agentId);
    state = this.agentState(state, agentId);
    if (this.noneSignedIn(state, this.agentMains.get(agentId))) paid = false;
    const routed = this.routeFor(state, agentId, family, exhausted, paid);
    if (routed && routed.account.id !== exhausted && !routed.skipped) {
      const usage = this.usage.get(routed.account.id);
      // A pin with `allowLimited` holds at a limit too: pinning the agent elsewhere would undo it.
      if (isUsable(routed.account, now, model, usage) || keepsPastLimit(routed.account, state.bindings[agentId], now, model, usage)) return { account: routed.account, pin: false };
    }
    const roomiest = mostAvailable(state, family, (id) => this.usage.get(id), now, new Set([exhausted]), paid, this.pacing(now), model);
    return roomiest && { account: roomiest, pin: true };
  }

  /** Pins an agent to the account an automatic switch moved it to, unless the user picked one since `seen`. */
  private async pin(agentId: string, accountId: string, seen: Binding | undefined): Promise<void> {
    await this.store.update((draft) => {
      if (sameBinding(draft.bindings[agentId], seen)) draft.bindings[agentId] = { accountId, source: "auto", at: new Date().toISOString() };
    });
  }

  /**
   * Idle agents still on an exhausted account would fail on their next turn; move them now.
   * With `pacing`, the account still works but is projected past the 5-hour gate. Only agents whose
   * prompt cache is cold move (not those idle over a day), at most `PACING_MOVES_PER_PASS` of them, and
   * only to an account that stays under the gate and under `WEEK_NEARLY_USED_PERCENT` of its week with them.
   */
  private async moveIdleAgentsOff(
    paseo: PaseoApi,
    accountId: string,
    family: Family,
    except: string,
    reason: "limit" | "signed_out" | "pacing",
    scope?: string | null,
  ): Promise<void> {
    const state = await this.store.read();
    const from = findAccount(state, accountId);
    if (!from) return;
    // One a reset refilled just before this turn's limit came in still has room (see `failover`).
    // A limit of one model's window leaves the account usable: only agents on that model move.
    if (reason === "pacing" ? !this.paced(from, Date.now()) : scope ? !isLimitedFor(from, Date.now(), scope) : isUsable(from, Date.now())) return;
    const families = await this.families.resolve(paseo);
    const candidates = (await this.cachedAgents(paseo))
      .filter(
        (agent) =>
          agent.id !== except &&
          !agent.archived &&
          families[agent.provider] === family &&
          this.runningOn(state, agent.id, family) === accountId &&
          !(reason === "pacing" && state.bindings[agent.id]?.source === "user") &&
          !(reason === "limit" && this.keptAtLimit(state, agent.id, accountId)) &&
          (!scope || scopeCoversModel(scope, this.agentModels.get(agent.id))),
      )
      .map((agent) => agent.id);
    let moved = 0;
    for (const agentId of candidates) {
      if (reason === "pacing" && moved >= PACING_MOVES_PER_PASS) return;
      if (!this.switchGuard.allows(agentId, Date.now())) continue;
      const info = await agentInfo(paseo, agentId);
      // One the user is using right now is left for alignment to move once it's quiet.
      if (
        !info ||
        info.archived ||
        !settled(info.status) ||
        busy(info) ||
        hasBackgroundWork(info) ||
        (reason === "pacing" ? !this.cacheCold(info, Date.now()) || this.idleFor(info, Date.now()) > PACING_MOVE_MAX_IDLE_MS : this.recentlyActive(info, Date.now()))
      ) continue;
      this.agentModes.set(agentId, info.modeId);
      // Left for its own failover, or alone when that can't be told.
      if ((await this.lastTurnHitLimit(paseo, agentId, family)) !== false) continue;
      const release = this.tryClaim(agentId);
      if (!release) continue;
      try {
        const now = Date.now();
        const latest = await this.store.read();
        if (this.runningOn(latest, agentId, family) !== accountId) continue;
        // The user may have picked its account since the pass listed it.
        if (reason === "pacing" && latest.bindings[agentId]?.source === "user") continue;
        // Or pinned it there with `allowLimited` since.
        if (reason === "limit" && this.keptAtLimit(latest, agentId, accountId)) continue;
        // As in `failover`: its config folder's sign-ins as they are now.
        const main = this.agentMains.get(agentId);
        if (main) await this.checkScopeSignIns(main, latest);
        let move: { account: StoredAccount; pin: boolean } | undefined;
        if (reason === "pacing") {
          // Turning either preference off stops a pass that's already running.
          if (!this.prefs.balanceNewAgents || !this.prefs.autoSwitch || !this.paced(findAccount(latest, accountId), now)) return;
          if (!this.paced(findAccount(latest, accountId), now, this.agentModels.get(agentId) ?? null)) continue;
          // Only to an account with room in both windows that stays under the gate with this agent.
          const fits = (other: StoredAccount) => {
            const usage = this.usage.get(other.id);
            const model = this.agentModels.get(agentId);
            if (headroomScore(usage, now, model) >= 100) return false;
            const pace = paceScore(usage, this.pendingOn(other.id, now) + 1, now, model);
            return !pace.gated && !pace.weekHeld;
          };
          // The user's order ranks ahead of the gate (see `mostAvailable`): a numbered account that
          // can't take the agent mustn't keep it from the next number.
          const unfit = accountsOf(latest, family).filter((other) => other.priority && !fits(other)).map((other) => other.id);
          const next = mostAvailable(this.agentState(latest, agentId), family, (id) => this.usage.get(id), now, new Set([accountId, ...unfit]), false, this.pacing(now), this.agentModels.get(agentId));
          if (!next || !fits(next)) continue;
          move = { account: next, pin: true };
          this.logPlacement(latest, family, agentId, next, now, "pacing move", this.agentModels.get(agentId));
        } else {
          move = this.nextAccount(latest, agentId, family, accountId);
        }
        // The target depends on the agent's model (a model's own limit can rule an account out), so
        // an agent with nowhere to go doesn't stop the pass: a later one on another model may still move.
        if (!move) continue;
        const next = move.account;
        this.notePlacement(next.id, now);
        moved += 1;
        if (move.pin && !isPaidStandIn(next, this.prefs.paidApiFallback)) await this.pin(agentId, next.id, latest.bindings[agentId]);
        this.switchGuard.note(agentId, now);
        const row: SwitchRow = {
          family,
          from: from?.label ?? null,
          to: next.label,
          reason,
          resetsAt: reason === "pacing" ? null : limitEnd(findAccount(latest, accountId), this.agentModels.get(agentId), now),
          continued: false,
          continuedIn: null,
          toFamily: null,
          toProvider: null,
          outcome: "switched",
          detail: this.paidNote(latest, agentId, family, next),
          at: new Date(now).toISOString(),
        };
        await this.noteOutcome(paseo, agentId, row, await this.reopenAgent(paseo, agentId, { row, background: true }));
      } finally {
        release();
      }
    }
  }

  /**
   * Carries an agent's work on in a new agent on the other provider (Claude ↔ ChatGPT), for when
   * every account of its own provider is out. The new agent gets the conversation so far and a mode
   * no more permissive than the original's; the original stays as it was.
   */
  private async forkToOtherProvider(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    timeline: readonly AgentTimelineItem[] | undefined,
    source: "auto" | "user",
  ): Promise<ForkOutcome> {
    const other = OTHER_FAMILY[family];
    if (!other) return { skipped: `${FAMILY_LABEL[family]} agents don't carry on with another provider.` };
    const name = FAMILY_LABEL[other];
    const families = await this.families.resolve(paseo);
    const state = await this.store.read();
    // Prompting the original again while it's still out mustn't start a second copy of the work.
    const { agents } = await listAgents(paseo, false);
    const earlier = agents.find(
      (agent) => agent.continuedFrom === agentId && families[agent.provider] === other,
    );
    const earlierAccount = earlier && (findAccount(state, state.bindings[earlier.id]?.accountId) ?? mainAccount(state, other));
    if (earlier && earlierAccount) {
      return {
        fork: { agentId: earlier.id, title: earlier.title ?? `${name} agent` },
        to: earlierAccount.label,
        toFamily: other,
        toProvider: null,
        delivery: "sent",
        ...(isPaidStandIn(earlierAccount, this.prefs.paidApiFallback) ? { detail: paidFallbackNote(earlierAccount) } : {}),
      };
    }

    const openCodeCopy = agents.find((agent) => agent.continuedFrom === agentId && agent.provider === OPENCODE_PROVIDER);
    if (openCodeCopy) return { skipped: alreadyContinued(openCodeCopy.title ?? `${OPENCODE_LABEL} agent ${openCodeCopy.id}`) };
    if (this.openCodeForkInFlight.has(agentId)) return { skipped: OPENCODE_IN_FLIGHT };
    // An OpenCode reservation is a continuation while its fork exists. One whose create never landed,
    // or whose fork was archived, is dropped here: nothing more is ever sent to it without its record.
    const reservation = state.opencodeForks[agentId]?.pending;
    if (reservation) {
      const target = await snapshot(paseo, reservation.targetId);
      if (target && !target.archivedAt) return { skipped: alreadyContinued(forkRef(target)) };
    }

    if (this.availability.get(other)?.ok === false) return { skipped: `${PROVIDER_NAME[other]} isn't installed where the daemon runs.` };
    const provider = families[other] === other ? other : Object.keys(families).find((id) => families[id] === other);
    const available = provider
      ? (await paseo.providers.listAvailable()).providers?.some((entry) => entry.provider === provider && entry.available)
      : false;
    if (!provider || !available) return { skipped: `${name} isn't available in Paseo on this host.` };
    const now = Date.now();
    let account = mostAvailable(state, other, (id) => this.usage.get(id), now, new Set(), this.prefs.paidApiFallback, this.pacing(now));
    // A fork is a new agent that can't change accounts later, so a free banked reset goes before a paid stand-in here too.
    if (account && isPaidStandIn(account, this.prefs.paidApiFallback) && this.prefs.autoRedeem) {
      account = withBankedReset(state, other, (id) => this.usage.get(id), now) ?? account;
    }
    if (!account) {
      // API accounts (and a ChatGPT login on an API key) are billed per use, so they take work over
      // by themselves only with `paidApiFallback`; say so rather than "at its limit".
      // The setting is suggested only where it would help: off, and an account it would let stand in
      // has room. A key on another endpoint, or a ChatGPT key that isn't Azure's, never stands in.
      const api = accountsOf(state, other).filter((entry) => (entry.auth === "api" || onCodexApiKey(entry)) && isUsable(entry, now));
      const setting = !this.prefs.paidApiFallback && api.some((entry) => isPaidStandIn(entry, true));
      return {
        skipped: api.length > 0
          ? `The only ${name} accounts with room use an API key, which ZeroSub doesn't move work onto by itself. To use one, start a ${name} agent and pick it from the agent's account button${setting ? ', or turn on "Use paid API accounts when every subscription is out"' : ""}.`
          : `Every ${name} account is at its limit too.`,
      };
    }

    const original = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!original) throw new Error("That agent is no longer available.");
    const [sourceModes, targetModes] = await Promise.all([
      paseo.providers.listModes(original.provider).then((result) => result.modes ?? []),
      paseo.providers.listModes(provider).then((result) => result.modes ?? []),
    ]);
    const modeId = equivalentMode(sourceModes, original.currentModeId, targetModes);
    if (!modeId) {
      const current = sourceModes.find((mode) => mode.id === original.currentModeId)?.label;
      return {
        skipped: `${name} has no mode as careful as this agent's${current ? ` (“${current}”)` : ""}, so ZeroSub didn't continue it there.`,
      };
    }
    // A fork in Claude's Auto mode can't run on Bedrock (see `paidFor`): a subscription account, or none.
    if (other === "claude" && isBedrockAccount(account) && runsAutoMode(modeId)) {
      const subscription = mostAvailable(state, other, (id) => this.usage.get(id), now, new Set(), false, this.pacing(now));
      if (!subscription) return { skipped: autoModeSkipNote(account.label) };
      account = subscription;
    }
    // Paseo ranks Claude's Accept File Edits and Auto mode alike and lists Accept File Edits first,
    // but it asks before running a command, so an automatic fork of a ChatGPT agent nobody was
    // approving for (see `CODEX_UNATTENDED_MODES`) would stop at the first one. Such a fork takes
    // Auto mode, at that same tier and never a looser one; not on Bedrock, which can't run it. A fork
    // asked for by hand keeps the first listed.
    const forkModeId =
      source === "auto" && other === "claude" && !isBedrockAccount(account) && CODEX_UNATTENDED_MODES.has(original.currentModeId ?? "")
        ? (equivalentMode(sourceModes, original.currentModeId, targetModes, CLAUDE_AUTO_MODE) ?? modeId)
        : modeId;

    // Every check that can refuse has passed, so the stale reservation goes now.
    if (reservation) {
      await this.store.update((draft) => {
        if (draft.opencodeForks[agentId]?.pending?.messageId === reservation.messageId) delete draft.opencodeForks[agentId];
      });
    }
    const fork = await continueInNewAgent({
      paseo,
      sourceAgentId: agentId,
      timeline,
      why: source === "auto" ? `every ${FAMILY_LABEL[family]} account reached its usage limit` : `the work was moved to ${name}`,
      previous: PROVIDER_NAME[family],
      target: { provider, label: name, modeId: forkModeId },
      parentId: await this.continuations.parentFor(paseo, agentId),
      accountId: account.id,
      bind: async (newAgentId) => {
        await this.store.update((draft) => {
          // A fork that lands on a paid stand-in (Bedrock) isn't the user's pick, even when they asked
          // for the fork: it's held there only until a subscription account can take it (see `chooseAccount`).
          const portable = this.adapters[other].portable;
          const standIn = portable && isPaidStandIn(account, this.prefs.paidApiFallback);
          draft.bindings[newAgentId] = {
            accountId: account.id,
            source: standIn ? "auto" : source === "user" ? "user" : portable ? "auto" : "thread",
            at: new Date().toISOString(),
            ...(standIn ? { standIn: true as const } : {}),
          };
        });
      },
    });
    console.log(`[ZeroSub] ${agentId} continues on ${name} (${account.label}) in ${fork.agentId}`);
    return {
      fork,
      to: account.label,
      toFamily: other,
      toProvider: null,
      delivery: "sent",
      ...(isPaidStandIn(account, this.prefs.paidApiFallback) ? { detail: paidFallbackNote(account) } : {}),
    };
  }

  /**
   * Carries a stopped Claude chat on in a new agent on this host's OpenCode, when that's the chosen
   * destination and every Claude account is out. OpenCode is a harness, not an account provider, so
   * the new agent gets no account binding. Its model, thinking option, and mode all come from this
   * host's catalog. The mode is Plan or Build under the host's own permission policy, which can
   * allow more than Claude does. Anything else refuses the fork.
   */
  private forkToOpenCode(paseo: PaseoApi, agentId: string, source: "auto" | "user" = "auto"): Promise<ForkOutcome> {
    // One handoff at a time per source; a concurrent duplicate gets the first call's result. There is
    // no atomic compare-and-send in the SDK: this guard plus the fresh checks below are the bounds.
    const existing = this.openCodeForkInFlight.get(agentId);
    if (existing) return existing;
    const task = this.forkToOpenCodeNow(paseo, agentId, source).finally(() => this.openCodeForkInFlight.delete(agentId));
    this.openCodeForkInFlight.set(agentId, task);
    return task;
  }

  private async forkToOpenCodeNow(paseo: PaseoApi, agentId: string, source: "auto" | "user"): Promise<ForkOutcome> {
    const available = (await paseo.providers.listAvailable()).providers?.some(
      (entry) => entry.provider === OPENCODE_PROVIDER && entry.available,
    );
    if (!available) return { skipped: `${OPENCODE_LABEL} isn't available in Paseo on this host.` };

    const first = await snapshot(paseo, agentId);
    if (!first) throw new Error("That agent is no longer available.");
    // turn_ended can arrive just before the source reports idle: an automatic fork waits a moment,
    // refusing if a newer message arrives meanwhile.
    const original = source === "auto" ? await waitForSource(paseo, first, "auto").catch(() => undefined) : first;
    if (!original || !ready(original)) return { skipped: SOURCE_BUSY_REFUSAL };

    await this.settleGlobalHold(paseo);
    const recordRead = await this.store.read();
    let record = recordRead.opencodeForks[agentId];
    // Recovery lost what was sent for this source. A missing, archived or unlisted fork proves
    // nothing, so nothing is forked or sent on its own; a person asked once may start a new one.
    if (!record && (recordRead.opencodeHolds[agentId] ?? recordRead.opencodeHolds[ALL_SOURCES])) {
      const refusal = await this.askBeforeUnproven(agentId, source);
      if (refusal) return refusal;
    }
    // Prompting the original again while it's still out must reuse its fork, not start a second one.
    const forkId =
      record?.forkAgentId ??
      (await listAgents(paseo, false)).agents.find((agent) => agent.continuedFrom === agentId && agent.provider === OPENCODE_PROVIDER)?.id;
    if (!forkId) return this.createOpenCodeFork(paseo, agentId, original, source);

    let fork = await snapshot(paseo, forkId);
    // Reconcile a reservation an earlier call left behind, before anything else happens.
    if (record?.pending) {
      const pending = record.pending;
      if (pending.stage === "creating") {
        if (fork && !fork.archivedAt && !fork.lastUserMessageAt) {
          // Created but never prompted: deliver the reserved initial handoff under its reserved ID.
          return this.deliverReservedOpenCode(paseo, agentId, fork);
        }
        if (!fork) {
          // The create never landed, so nothing was sent. A create seen to fail is built again from
          // today's settings and source; one whose outcome is unknown is sent again unchanged.
          return this.createOpenCodeFork(paseo, agentId, original, source, pending);
        }
        if (fork.archivedAt) {
          // Nothing was sent, so dropping the reservation cannot duplicate work.
          await this.store.update((draft) => { delete draft.opencodeForks[agentId]; });
          return this.createOpenCodeFork(paseo, agentId, original, source);
        }
        return {
          skipped: `The unstarted OpenCode fork “${fork.title ?? OPENCODE_LABEL}” received another message. Check it and archive it before retrying.`,
        };
      }
      if (!fork || fork.archivedAt) {
        // The fork of an unconfirmed send was archived or is gone: whatever it received stays there,
        // and nothing more can reach it, so the reservation goes and the work continues in a new fork.
        await this.store.update((draft) => {
          if (draft.opencodeForks[agentId]?.pending?.messageId === pending.messageId) delete draft.opencodeForks[agentId];
        });
        return this.createOpenCodeFork(paseo, agentId, original, source);
      }
      if (pending.sentDigest !== undefined && (await this.hasReceipt(paseo, forkId, pending.messageId, pending.sentDigest))) {
        await this.settleOpenCode(agentId, pending.messageId);
        fork = await snapshot(paseo, forkId);
        record = (await this.store.read()).opencodeForks[agentId];
      } else {
        return this.openCodeUncertain(forkId, fork.title, pending.messageId);
      }
    }

    if (!fork || fork.archivedAt) {
      // A settled fork that is gone or archived may be replaced by a new one. Without a checkpoint,
      // nothing proves what it received, so it is treated like a lost record.
      if (!record?.seen) {
        const refusal = await this.askBeforeUnproven(agentId, source);
        if (refusal) return refusal;
      }
      return this.createOpenCodeFork(paseo, agentId, original, source);
    }
    if (!record?.seen) {
      // A fork from an earlier release, or one without a checkpoint: what it has can't be proven,
      // so nothing is sent and nothing is adopted silently.
      return this.openCodeFound(fork);
    }
    // Fresh checks before sending: same place, same parent, not working, nobody waiting on it.
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id);
    if ("refused" in checked) return { skipped: checked.refused };
    return this.updateOpenCodeFork(paseo, agentId, checked.fork, record.seen, checked.original.lastUserMessageAt);
  }

  /**
   * Settles the hold recovery put on every source when it couldn't read the fork records at all.
   * Only a source with an OpenCode continuation (archived ones included) can have lost a record, so
   * each such source gets a hold of its own and the global hold goes: agents without one, and agents
   * created later, fork as before. It stays while Paseo's agent list can't be read whole.
   */
  private async settleGlobalHold(paseo: PaseoApi): Promise<void> {
    if (!(await this.store.read()).opencodeHolds[ALL_SOURCES]) return;
    const { agents, complete } = await listAgents(paseo, true);
    if (!complete) return;
    await this.store.update((draft) => {
      const hold = draft.opencodeHolds[ALL_SOURCES];
      if (!hold) return;
      for (const agent of agents) {
        const source = agent.continuedFrom;
        if (source && agent.provider === OPENCODE_PROVIDER && !draft.opencodeForks[source]) draft.opencodeHolds[source] ??= { at: hold.at };
      }
      delete draft.opencodeHolds[ALL_SOURCES];
    });
  }

  /**
   * Nothing proves what this source's OpenCode fork already received. An automatic fork never goes
   * ahead; a person is told once, and the next manual request may start a new fork. The hold is
   * cleared when that fork's reservation is written.
   */
  private async askBeforeUnproven(agentId: string, source: "auto" | "user"): Promise<ForkOutcome | undefined> {
    if (source === "user" && (await this.store.read()).opencodeHolds[agentId]?.told) return undefined;
    const at = new Date().toISOString();
    await this.store.update((draft) => {
      const hold = draft.opencodeHolds[agentId] ?? { at };
      draft.opencodeHolds[agentId] = source === "user" ? { at: hold.at, told: true } : hold;
    });
    return { skipped: HOLD_REFUSAL };
  }

  private async openCodeSource(
    paseo: PaseoApi,
    agentId: string,
    config?: OpenCodeCreateConfig,
  ): Promise<{ original: Agent; parentId: string | undefined } | undefined> {
    const original = await snapshot(paseo, agentId);
    if (!original || !ready(original)) return undefined;
    const parentId = await this.continuations.parentFor(paseo, agentId);
    if (config) {
      if (config.workspaceId === undefined || config.cwd === undefined || config.parentId === undefined || config.title === undefined) return undefined;
      if ((original.workspaceId ?? null) !== config.workspaceId || (original.cwd ?? null) !== config.cwd) return undefined;
      if ((parentId ?? null) !== config.parentId) return undefined;
      if (`${original.title?.trim() || "Task"} (continued on ${OPENCODE_LABEL})` !== config.title) return undefined;
    }
    return { original, parentId };
  }

  /**
   * The checks run before a reservation is written and again right before its send: the source has
   * nothing newer than `mark` and is ready and in place; the target is ready, in place, under the same
   * parent, and in a mode whose Paseo tier is no higher than the source's current one (tiers only, not
   * OpenCode's permission policy). A reserved creation first waits for its new target to finish
   * initializing, and the target must still be the promptless agent it reserved. The snapshots are
   * read last, after every timeline read, so the comparison sees the modes as of the send. The SDK has
   * no compare-and-send: a change after these reads and before the send is still possible.
   */
  private async freshOpenCodeTarget(
    paseo: PaseoApi,
    agentId: string,
    forkId: string,
    mark?: TimelineMark,
    config?: OpenCodeCreateConfig,
  ): Promise<{ original: Agent; fork: Agent } | { refused: string; unreadable?: true }> {
    if (config) await waitForCreated(paseo, forkId);
    if (mark) {
      const since = await this.sourceSince(paseo, agentId, mark);
      if (since === "newer") return { refused: NEWER_REFUSAL };
      // Unreadable history proves no newer message either: the caller reports it as an inspection.
      if (since !== "same") return { refused: since === "epoch" ? FOUND_DETAIL : HISTORY_GAP_DETAIL, unreadable: true };
    }
    const source = await this.openCodeSource(paseo, agentId, config);
    if (!source) return { refused: MOVED_REFUSAL };
    const [sourceModes, targetModes] = await Promise.all([
      paseo.providers.listModes(source.original.provider).then((result) => result.modes ?? []),
      paseo.providers.listModes(OPENCODE_PROVIDER).then((result) => result.modes ?? []),
    ]);
    // The parent is resolved again after the catalog reads, then the snapshots come last.
    const parentId = await this.continuations.parentFor(paseo, agentId);
    const [original, fork] = await Promise.all([
      snapshot(paseo, agentId),
      snapshot(paseo, forkId),
    ]);
    if (!original || !ready(original)) return { refused: MOVED_REFUSAL };
    if (original.lastUserMessageAt !== source.original.lastUserMessageAt) return { refused: NEWER_REFUSAL };
    const expectedParent = config ? config.parentId ?? undefined : source.parentId;
    if (parentId !== expectedParent || original.labels?.[PARENT_LABEL] !== source.original.labels?.[PARENT_LABEL]) return { refused: MOVED_REFUSAL };
    // A reserved creation's source must still be where it was reserved; the fork moving with it isn't enough.
    if (config && ((original.workspaceId ?? null) !== config.workspaceId || (original.cwd ?? null) !== config.cwd)) return { refused: MOVED_REFUSAL };
    if (!fork || !ready(fork) || fork.provider !== OPENCODE_PROVIDER || fork.labels?.[CONTINUED_FROM_LABEL] !== agentId ||
      !sameForkPlace(original, fork) || fork.labels?.[PARENT_LABEL]?.trim() !== expectedParent) return { refused: MOVED_REFUSAL };
    if (config && (fork.lastUserMessageAt || fork.title !== config.title)) return { refused: MOVED_REFUSAL };
    if (!withinMode(sourceModes, original.currentModeId, targetModes, fork.currentModeId)) return { refused: MODE_REFUSAL };
    return { original, fork };
  }

  /** What the source gained after `mark`: proven newer conversation, nothing, or unreadable history. */
  private async sourceSince(paseo: PaseoApi, agentId: string, mark: TimelineMark): Promise<"newer" | "same" | "epoch" | "gap"> {
    try {
      const { entries } = await readUpdates(paseo, agentId, mark, undefined, { onEpochReset: "unresolvable" });
      return meaningful(entries).length > 0 ? "newer" : "same";
    } catch (error) {
      return error instanceof UnresolvableEpochError ? "epoch" : "gap";
    }
  }

  /** A found fork with no provable checkpoint, or history that can't be read: link it, send nothing. */
  private openCodeFound(fork: { id: string; title?: string | null }, detail = FOUND_DETAIL): ForkOutcome {
    return {
      fork: { agentId: fork.id, title: forkRef(fork) },
      to: OPENCODE_LABEL,
      toFamily: null,
      toProvider: OPENCODE_PROVIDER,
      delivery: "found",
      detail,
    };
  }

  /** An unconfirmed handoff: the reservation stays, the row links the fork, nothing is claimed. */
  private openCodeUncertain(forkId: string, title: string | null | undefined, messageId: string): ForkOutcome {
    const ref = title?.trim() ? title : `${OPENCODE_LABEL} agent ${forkId}`;
    return {
      fork: { agentId: forkId, title: ref },
      to: OPENCODE_LABEL,
      toFamily: null,
      toProvider: OPENCODE_PROVIDER,
      delivery: "uncertain",
      detail: uncertainDetail(ref, messageId),
    };
  }

  /** Whether the fork's timeline proves this exact message arrived, by ID or by marker plus digest. */
  private async hasReceipt(paseo: PaseoApi, forkId: string, messageId: string, digest: string): Promise<boolean> {
    // An incomplete or failed scan proves nothing: the caller keeps the reservation, never resends.
    try {
      const timeline = paseo.agents.ref(forkId).timeline;
      let page = await timeline.refetch({ direction: "tail", limit: 500, projection: "canonical" });
      for (let pages = 1; ; pages += 1) {
        if (page.entries.some((entry) => matchesTransfer(entry, messageId, digest))) return true;
        if (!page.hasOlder || page.gap || page.staleCursor || pages >= RECEIPT_PAGES || !page.startCursor) return false;
        page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 500, projection: "canonical" });
        if (page.gap || page.staleCursor) return false;
      }
    } catch {
      return false;
    }
  }

  /** Records what the fork has seen once its receipt matched, clearing the reservation. */
  private async settleOpenCode(agentId: string, messageId: string): Promise<void> {
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId];
      if (record?.pending?.messageId === messageId) {
        record.seen = record.pending.seen;
        delete record.pending;
      }
    });
  }

  /** Sends the source's newest instructions to an existing OpenCode fork, once, under one message ID. */
  /** `sourceAt` is the source's last user message time as checked before its history was read. */
  private async updateOpenCodeFork(
    paseo: PaseoApi,
    agentId: string,
    fork: Agent,
    seen: TimelineMark,
    sourceAt: string | null | undefined,
  ): Promise<ForkOutcome> {
    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId, seen, undefined, { onEpochReset: "unresolvable" });
    } catch (error) {
      // A gap or new epoch means what the fork has can't be proven; refuse honestly instead of guessing.
      return this.openCodeFound(fork, error instanceof UnresolvableEpochError ? FOUND_DETAIL : HISTORY_GAP_DETAIL);
    }
    // Only meaningful conversation advances a turn. Plugin rows, including our own notes, do not.
    const items = meaningful(delta.entries).map((entry) => entry.item);
    if (!items.length) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record) record.seen = delta.mark;
      });
      // Input can land while the watermark is saved. The mark stays where it was inspected, and
      // "up to date" holds only if the source still has nothing newer and is still stopped.
      const since = await this.sourceSince(paseo, agentId, delta.mark);
      if (since === "newer") return { skipped: NEWER_REFUSAL };
      if (since !== "same") return this.openCodeFound(fork, since === "epoch" ? FOUND_DETAIL : HISTORY_GAP_DETAIL);
      const now = await snapshot(paseo, agentId);
      if (!now || !ready(now)) return { skipped: SOURCE_BUSY_REFUSAL };
      // A message that landed after the history read shows only in the source's own timestamp.
      if (now.lastUserMessageAt !== sourceAt) return { skipped: NEWER_REFUSAL };
      return {
        fork: { agentId: fork.id, title: forkRef(fork) },
        to: OPENCODE_LABEL,
        toFamily: null,
        toProvider: OPENCODE_PROVIDER,
        delivery: "up-to-date",
        detail: UP_TO_DATE_DETAIL,
      };
    }
    // Instructions are prompts from a human, another agent or a schedule, as in a Codex continuation.
    const instructions = fitInstructions(items.flatMap((item) => {
      const text = promptInstruction(item);
      return text?.trim() ? [text] : [];
    }));
    const progress = buildTranscript(items.filter((item) => promptInstruction(item) === null));
    const messageId = `${MESSAGE_PREFIX}${randomUUID()}`;
    const prompt = updatePrompt(instructions, progress, PROVIDER_NAME.claude, transferMarker(messageId));
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark);
    if ("refused" in checked) return checked.unreadable ? this.openCodeFound(fork, checked.refused) : { skipped: checked.refused };
    // Reserved before any send: an uncertain dispatch must never send a second copy.
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId] ?? { forkAgentId: fork.id };
      record.pending = { stage: "sending", targetId: fork.id, messageId, seen: delta.mark, sentDigest: sentDigestOf(prompt) };
      draft.opencodeForks[agentId] = record;
    });
    // Again after the write: input or modes can change while it commits. Nothing is sent yet, so a
    // refusal here drops the reservation instead of leaving it uncertain.
    const recheck = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark);
    if ("refused" in recheck) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record?.pending?.messageId === messageId) delete record.pending;
      });
      return recheck.unreadable ? this.openCodeFound(fork, recheck.refused) : { skipped: recheck.refused };
    }
    return this.sendReserved(paseo, agentId, recheck.fork, prompt, messageId);
  }

  /**
   * Starts a fresh OpenCode fork: reserve the target and its create request, create promptless, then
   * deliver the initial handoff under the reserved message ID. `retry` is a reservation whose create
   * never landed: its target ID, message ID and reason are kept, and the rest is read afresh.
   */
  private async createOpenCodeFork(
    paseo: PaseoApi,
    agentId: string,
    original: Agent,
    source: "auto" | "user",
    retry?: NonNullable<OpenCodeFork["pending"]>,
  ): Promise<ForkOutcome> {
    const chatGptCopy = (await listAgents(paseo, false)).agents.find((agent) => agent.continuedFrom === agentId && agent.provider !== OPENCODE_PROVIDER);
    if (chatGptCopy) return { skipped: alreadyContinued(chatGptCopy.title ?? `${PROVIDER_NAME["codex"]} agent ${chatGptCopy.id}`) };
    // A create whose outcome was never seen may be in Paseo under its key, which stays tied to its
    // first request: only that exact request may be sent again.
    if (retry && !retry.createFailed) {
      const reserved = retry.config;
      // A reservation saved before the request was frozen whole can't be repeated exactly.
      if (!reserved?.title || reserved.workspaceId === undefined || reserved.cwd === undefined || reserved.parentId === undefined) {
        return this.openCodeUncertain(retry.targetId, null, retry.messageId);
      }
      return this.sendReservedCreate(paseo, agentId, retry.targetId, retry.messageId, { ...reserved, title: reserved.title }, true);
    }
    const { models, error } = await paseo.providers.listModels(OPENCODE_PROVIDER);
    if (error) return { skipped: `Couldn't read this host's ${OPENCODE_LABEL} models: ${error}` };
    const savedModel = this.prefs.forkOpenCodeModel;
    const model = savedModel ? models?.find((entry) => entry.id === savedModel) : models?.find((entry) => entry.isDefault);
    if (savedModel && !model) {
      return { skipped: "The saved OpenCode model is no longer in this host's catalog. Pick one in ZeroSub's settings." };
    }
    if (!model) return { skipped: `No OpenCode model is marked default on this host. Pick one in ZeroSub's settings.` };
    // A "default" saved from Paseo 0.16's own Default option sends no variant, as the model default does.
    const thinking = this.prefs.forkOpenCodeThinking === "default" ? "" : this.prefs.forkOpenCodeThinking;
    if (thinking && !model.thinkingOptions?.some((option) => option.id === thinking)) {
      return { skipped: `“${model.label}” no longer offers the saved thinking option. Pick one in ZeroSub's settings.` };
    }

    const [sourceModes, targetModes] = await Promise.all([
      paseo.providers.listModes(original.provider).then((result) => result.modes ?? []),
      paseo.providers.listModes(OPENCODE_PROVIDER).then((result) => result.modes ?? []),
    ]);
    const modeId = equivalentMode(sourceModes, original.currentModeId, targetModes);
    if (!modeId) {
      const current = sourceModes.find((mode) => mode.id === original.currentModeId)?.label;
      return {
        skipped: `${OPENCODE_LABEL} has no mode as careful as this agent's${current ? ` (“${current}”)` : ""}, so ZeroSub didn't continue it there.`,
      };
    }

    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId);
    } catch {
      return { skipped: HISTORY_GAP_DETAIL };
    }

    const parentId = await this.continuations.parentFor(paseo, agentId);
    const config = {
      provider: `${OPENCODE_PROVIDER}/${model.id}`,
      modeId,
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      workspaceId: original.workspaceId ?? null,
      cwd: original.cwd ?? null,
      parentId: parentId ?? null,
      title: `${original.title?.trim() || "Task"} (continued on ${OPENCODE_LABEL})`,
    };
    // Paseo keeps a failed create's request under its key: the same request may use that key again,
    // and any other request needs new IDs. The failed one can't land later, so this can't double.
    // A key Paseo answers with outcome unknown stays failed for good, so it is never reused.
    const reuse = retry !== undefined && !retry.createOutcomeUnknown && sameCreate(retry.config, config);
    const targetId = reuse ? retry.targetId : randomUUID();
    const messageId = reuse ? retry.messageId : `${MESSAGE_PREFIX}${randomUUID()}`;
    const why = (reuse ? retry.config?.why : undefined) ?? (source === "auto" ? "every Claude account reached its usage limit" : "the work was moved to OpenCode");
    const prompt = [continuationPrompt(buildTranscript(delta.entries.map((entry) => entry.item)), why, PROVIDER_NAME.claude), transferMarker(messageId)].join("\n");
    await this.store.update((draft) => {
      // A new reservation is this source's journal again; a hold it was told about is spent.
      delete draft.opencodeHolds[agentId];
      draft.opencodeForks[agentId] = {
        forkAgentId: targetId,
        pending: { stage: "creating", targetId, messageId, seen: delta.mark, config: { ...config, why }, sentDigest: sentDigestOf(prompt) },
      };
    });
    return this.sendReservedCreate(paseo, agentId, targetId, messageId, config, false);
  }

  /**
   * Sends a reserved promptless create, then its reserved handoff once the fork exists.
   * `outcomeUnknown`: Paseo may hold this key's request with no answer seen, so a refusal keeps it.
   */
  private async sendReservedCreate(
    paseo: PaseoApi,
    agentId: string,
    targetId: string,
    messageId: string,
    config: OpenCodeCreateConfig & { title: string },
    outcomeUnknown: boolean,
  ): Promise<ForkOutcome> {
    const markFailed = (keyLost = false) =>
      this.store.update((draft) => {
        const pending = draft.opencodeForks[agentId]?.pending;
        if (pending?.messageId !== messageId) return;
        pending.createFailed = true;
        if (keyLost) pending.createOutcomeUnknown = true;
      });
    let sending = false;
    try {
      await continueInNewAgent({
        paseo,
        sourceAgentId: agentId,
        previous: PROVIDER_NAME.claude,
        agentId: targetId, // also the create's idempotency key, so a retried create can't double it
        deferPrompt: true,
        target: {
          provider: OPENCODE_PROVIDER,
          label: OPENCODE_LABEL,
          modeId: config.modeId,
          model: config.provider.slice(`${OPENCODE_PROVIDER}/`.length),
          ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
        },
        parentId: config.parentId ?? undefined,
        reserved: { title: config.title, workspaceId: config.workspaceId ?? null, cwd: config.cwd ?? null },
        // OpenCode is a harness, not an account provider: no binding to record. Binding is the
        // helper's last step before it sends the create.
        bind: async () => {
          sending = true;
        },
        onCreateRejected: markFailed,
      });
    } catch (error) {
      // Refused before the create was sent: Paseo has no record under this key, or only a failed one.
      if (!sending && !outcomeUnknown) await markFailed();
      throw error;
    }
    const fork = await waitForCreated(paseo, targetId);
    if (!fork) return this.openCodeUncertain(targetId, null, messageId);
    return this.deliverReservedOpenCode(paseo, agentId, fork);
  }

  /** Sends the reserved initial handoff to a created promptless fork, under its reserved message ID. */
  private async deliverReservedOpenCode(paseo: PaseoApi, agentId: string, fork: Agent): Promise<ForkOutcome> {
    const pending = (await this.store.read()).opencodeForks[agentId]?.pending;
    if (!pending || pending.stage !== "creating") {
      throw new Error("The OpenCode fork's reservation changed during the handoff. Check the fork's chat and retry.");
    }
    const config = pending.config;
    // The prompt is rebuilt from the reason frozen with the reservation: a retry's own trigger must
    // not change it, and a reservation old enough to lack the reason can't be reconstructed safely.
    if (!config?.why || !pending.sentDigest) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId, undefined, undefined, { onEpochReset: "unresolvable" });
    } catch {
      return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    }
    if (delta.mark.epoch !== pending.seen.epoch) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    const why = config.why;
    const compose = (entries: typeof delta.entries) =>
      [continuationPrompt(buildTranscript(entries.map((entry) => entry.item)), why, PROVIDER_NAME.claude), transferMarker(pending.messageId)].join("\n");
    // The reserved prompt must still rebuild to its digest before anything is sent or rebuilt.
    const reserved = compose(delta.entries.filter((entry) => entry.seqEnd <= pending.seen.seq));
    if (sentDigestOf(reserved) !== pending.sentDigest) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    // Nothing has been sent yet (the target is checked promptless below), so source instructions newer
    // than the reservation are folded in by rebuilding it, never left behind an older request.
    const newer = meaningful(delta.entries.filter((entry) => entry.seqEnd > pending.seen.seq)).length > 0;
    const prompt = newer ? compose(delta.entries) : reserved;
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark, config);
    if ("refused" in checked) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId];
      if (record?.pending?.messageId === pending.messageId) {
        record.pending.stage = "sending";
        record.pending.seen = newer ? delta.mark : pending.seen;
        record.pending.sentDigest = sentDigestOf(prompt);
      }
    });
    // Again after the write. Nothing is sent yet, so a refusal returns the reservation to the
    // promptless state it was frozen in, for the next call to rebuild.
    const recheck = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark, config);
    if ("refused" in recheck) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record?.pending?.messageId === pending.messageId) record.pending = pending;
      });
      return recheck.unreadable ? this.openCodeUncertain(fork.id, fork.title, pending.messageId) : { skipped: recheck.refused };
    }
    return this.sendReserved(paseo, agentId, recheck.fork, prompt, pending.messageId);
  }

  /**
   * Sends a reserved prompt. A send can fail after the daemon took it, so a throw proves nothing:
   * the receipt decides, and without one the reservation stays and the result is uncertain.
   */
  private async sendReserved(paseo: PaseoApi, agentId: string, fork: Agent, prompt: string, messageId: string): Promise<ForkOutcome> {
    try {
      await paseo.agents.ref(fork.id).send(prompt, { messageId });
    } catch {
      // Possibly delivered: the receipt check below decides.
    }
    return this.confirmOpenCode(paseo, agentId, fork, messageId);
  }

  /** Checks the fork's timeline for the reserved message; a match settles, anything else stays reserved. */
  private async confirmOpenCode(paseo: PaseoApi, agentId: string, fork: { id: string; title?: string | null }, messageId: string): Promise<ForkOutcome> {
    const pending = (await this.store.read()).opencodeForks[agentId]?.pending;
    if (pending?.stage === "sending" && pending.messageId === messageId && pending.sentDigest !== undefined &&
      (await this.hasReceipt(paseo, fork.id, messageId, pending.sentDigest))) {
      await this.settleOpenCode(agentId, messageId);
      return {
        fork: { agentId: fork.id, title: forkRef(fork) },
        to: OPENCODE_LABEL,
        toFamily: null,
        toProvider: OPENCODE_PROVIDER,
        delivery: "sent",
      };
    }
    return this.openCodeUncertain(fork.id, fork.title, messageId);
  }

  /** "Continue on …" from an agent's account button: the same fork, asked for by the user. */
  async forkAgent(paseo: PaseoApi, agentId: string, destination: "other" | "opencode" = "other"): Promise<Continuation & { delivery: ForkDelivery }> {
    return this.withSwitch(agentId, () => this.forkAgentNow(paseo, agentId, destination));
  }

  /** Manual continuations share the automatic failover guard, including cross-provider forks. */
  private async withSwitch<T>(agentId: string, action: () => Promise<T>): Promise<T> {
    const release = this.tryClaim(agentId);
    if (!release) throw new Error("This agent is already switching accounts. Wait for its handoff to finish.");
    try {
      return await action();
    } finally {
      release();
    }
  }

  /** Claims an agent for a move, or returns null while another move has it. */
  private tryClaim(agentId: string): (() => void) | null {
    if (this.switching.has(agentId)) return null;
    let done = () => {};
    this.switching.set(agentId, new Promise<void>((resolve) => (done = resolve)));
    return () => {
      this.switching.delete(agentId);
      done();
    };
  }

  /** Claims an agent for a move once any move it's in has finished. */
  private async claim(agentId: string): Promise<() => void> {
    for (;;) {
      const release = this.tryClaim(agentId);
      if (release) return release;
      await this.switching.get(agentId);
    }
  }

  private async forkAgentNow(paseo: PaseoApi, agentId: string, destination: "other" | "opencode" = "other"): Promise<Continuation & { delivery: ForkDelivery }> {
    this.attach(paseo);
    const info = await lookUpAgent(paseo, agentId);
    if (!info || info.archived) throw new Error("That agent is no longer available.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family) throw new Error(`${info.provider} agents don't use Claude, ChatGPT, Grok, Cursor or Muse subscription accounts.`);
    if (info.status === "running" || info.status === "initializing") {
      throw new Error("This agent is working right now. Wait for its turn to finish, then continue it elsewhere.");
    }
    let result: ForkOutcome;
    if (destination === "opencode") {
      if (family !== "claude") throw new Error("Only Claude agents can continue on OpenCode.");
      result = await this.forkToOpenCode(paseo, agentId, "user");
    } else {
      result = await this.forkToOtherProvider(paseo, agentId, family, undefined, "user");
    }
    if ("skipped" in result) throw new Error(result.skipped);
    // Its work goes on in the fork now: carried on here too, it would be done twice.
    await this.forgetWait(agentId);
    const state = await this.store.read();
    await this.appendRow(paseo, agentId, {
      family,
      from: findAccount(state, this.runningOn(state, agentId, family))?.label ?? null,
      to: result.to,
      reason: "manual",
      resetsAt: null,
      continued: result.delivery === "sent",
      continuedIn: result.fork,
      toFamily: result.toFamily,
      toProvider: result.toProvider,
      outcome: result.delivery === "sent" ? "continued" : "stayed",
      delivery: result.delivery,
      detail: result.detail ?? null,
      at: new Date().toISOString(),
    });
    return { ...result.fork, delivery: result.delivery };
  }

  /**
   * Reloads this Codex agent on `next` when both accounts are members of one workspace and `next`
   * really links `sessions/`. One write updates the binding and this agent's continuation record,
   * so a later handoff still sees one tab. A failed reload puts that write back and returns false,
   * and the caller opens today's new tab.
   */
  private async keptSameConversation(
    paseo: PaseoApi,
    agentId: string,
    account: StoredAccount,
    next: StoredAccount,
    problem: Problem,
    base: Omit<SwitchRow, "to" | "reason" | "outcome">,
    reason: SwitchRow["reason"],
    endedAt: number,
  ): Promise<boolean> {
    if (problem.kind !== "limit" || account.family !== "codex" || next.family !== "codex") return false;
    const eligible = codexHandoffMode({
      enabled: this.prefs.codexSameConversation && !this.sameConversationBlocked.has(agentId),
      sameWorkspace: sameWorkspace(account.identity, next.identity),
      // The link is checked below, after the other gates, so a disabled option does not touch homes.
      sessionsShared: true,
      limitMessage: problem.hit.message,
    });
    if (eligible === "new-tab") return false;
    await this.prepareSharedSessions(account);
    await this.prepareSharedSessions(next);
    if (!(await codexSessionsShared(next.home, account.home))) return false;

    const seen = await this.store.read();
    const previousBinding = seen.bindings[agentId];
    const members = this.conversationPins(seen, agentId);
    await this.store.update((draft) => {
      draft.bindings[agentId] = { accountId: next.id, source: "auto", at: new Date().toISOString() };
      for (const chain of Object.values(draft.continuations)) {
        const member = chain.members[agentId];
        if (!member) continue;
        member.accountId = next.id;
        member.identity = next.identity;
        member.email = next.email;
      }
    });
    const result = await this.reopenAgent(paseo, agentId, { settle: true, sameConversation: true });
    const landed = (await this.store.read()).sessions[agentId]?.accountId === next.id;
    if (result.outcome !== "reopened" || !landed) {
      this.deferred.delete(agentId);
      await this.restoreConversationPin(agentId, previousBinding, members);
      return false;
    }
    this.switchGuard.note(agentId, Date.now());
    this.sameConversationProbe.set(agentId, { fromAccountId: account.id, toAccountId: next.id, previousBinding, members });
    const continued = !result.speedError && this.prefs.autoContinue && (await this.untouchedSince(paseo, agentId, endedAt));
    await this.appendRow(paseo, agentId, {
      ...base,
      to: next.label,
      reason,
      continued,
      outcome: "switched",
      sameConversation: true,
      detail: result.speedError ? joinDetails(base.detail, `Couldn't check Codex speed, so nothing was sent: ${result.speedError}`) : base.detail,
    });
    if (continued) await this.carryOn(paseo, agentId, endedAt);
    return true;
  }

  /**
   * Puts the agent back on the account that can read the thread, then hands off to the other as
   * today: a new tab there, or only a note while Keep going after a switch is off.
   */
  private async revertSameConversation(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    probe: SameConversationProbe,
    timeline: readonly AgentTimelineItem[] | undefined,
  ): Promise<void> {
    const release = await this.claim(agentId);
    try {
      await this.restoreConversationPin(agentId, probe.previousBinding, probe.members);
      await this.reopenAgent(paseo, agentId, { settle: true, sameConversation: true });
      const state = await this.store.read();
      const from = findAccount(state, probe.fromAccountId);
      const to = findAccount(state, probe.toAccountId);
      if (!from || !to || family !== "codex") return;
      if (!this.prefs.autoContinue) {
        await this.appendRow(paseo, agentId, {
          family,
          from: from.label,
          to: to.label,
          reason: "limit",
          resetsAt: from.limitedUntil,
          continued: false,
          continuedIn: null,
          toFamily: null,
          toProvider: null,
          outcome: "stayed",
          detail: `New ${FAMILY_LABEL[family]} agents will use ${to.label}.`,
          at: new Date().toISOString(),
        });
        return;
      }
      const why = `its ChatGPT account (${from.label}) reached its usage limit, and ${to.label} could not resume the thread`;
      try {
        const continuation = await this.continueElsewhere(paseo, agentId, to, why, timeline, "auto");
        await this.appendRow(paseo, agentId, {
          family,
          from: from.label,
          to: to.label,
          reason: "limit",
          resetsAt: from.limitedUntil,
          continued: true,
          continuedIn: continuation,
          toFamily: null,
          toProvider: null,
          outcome: "continued",
          detail: `${to.label} could not resume this thread.`,
          at: new Date().toISOString(),
        });
      } catch (error) {
        log(`could not continue ${agentId} on ${to.label}`, error);
        await this.appendRow(paseo, agentId, {
          family,
          from: from.label,
          to: to.label,
          reason: "limit",
          resetsAt: from.limitedUntil,
          continued: false,
          continuedIn: null,
          toFamily: null,
          toProvider: null,
          outcome: "stayed",
          detail: `Couldn't continue on ${to.label}: ${describe(error)}`,
          at: new Date().toISOString(),
        });
      }
    } finally {
      release();
    }
  }

  private conversationPins(state: StoredState, agentId: string): ConversationMemberPin[] {
    const pins: ConversationMemberPin[] = [];
    for (const [chainId, chain] of Object.entries(state.continuations)) {
      const member = chain.members[agentId];
      if (!member) continue;
      pins.push({ chainId, accountId: member.accountId, identity: member.identity, email: member.email });
    }
    return pins;
  }

  private async restoreConversationPin(agentId: string, binding: Binding | undefined, members: readonly ConversationMemberPin[]): Promise<void> {
    await this.store.update((draft) => {
      if (binding) draft.bindings[agentId] = binding;
      else delete draft.bindings[agentId];
      for (const pin of members) {
        const member = draft.continuations[pin.chainId]?.members[agentId];
        if (!member) continue;
        member.accountId = pin.accountId;
        member.identity = pin.identity;
        member.email = pin.email;
      }
    });
  }

  /** Makes the shared session link before a same-conversation reload. A failed link only warns. */
  private async prepareSharedSessions(account: StoredAccount): Promise<void> {
    if (account.kind !== "managed" || !account.home || account.family !== "codex") return;
    await this.adapters.codex.prepareHome(account.home, this.stillHas(account)).catch((error: unknown) =>
      log(`could not refresh the home of ${account.label}`, error),
    );
  }

  private nonPortableOwner(state: StoredState, agentId: string, family: Family): string | undefined {
    const binding = state.bindings[agentId];
    return binding?.source === "thread"
      ? binding.accountId
      : state.sessions[agentId]?.accountId ?? binding?.accountId ?? this.runningOn(state, agentId, family);
  }

  /** Conversations of this family can move between accounts in place (shared on disk or snapshotted on switch). */
  private canMoveInPlace(family: Family): boolean {
    return this.adapters[family].portable || family === "antigravity";
  }

  /** All homes that may hold an Antigravity conversation DB (CLI home, managed homes, and pending removals). */
  private antigravityHomes(state: StoredState): (string | null)[] {
    const homes: (string | null)[] = [null];
    for (const account of accountsOf(state, "antigravity")) homes.push(this.homeNow(account));
    for (const [home, pending] of Object.entries(state.cleanup)) {
      if (pending.family === "antigravity") homes.push(home);
    }
    return homes;
  }

  /** Extracts an Antigravity native conversation UUID from a Paseo agent snapshot, rejecting mismatched or non-UUID IDs. */
  private antigravityNativeId(snap: AgentSnapshot | undefined, options: { requireLive?: boolean } = {}): string | null {
    if (!snap) return null;
    const isUuid = (value: string | null): string | null =>
      value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null;
    const runtimeRaw = snap.runtimeInfo?.sessionId?.trim() || null;
    const runtimeId = isUuid(runtimeRaw ? antigravityConversationId(runtimeRaw) : null);
    const persistence = (snap as { persistence?: { provider?: string | null; sessionId?: string | null } | null }).persistence;
    const persistedRaw = persistence?.provider === snap.provider ? (persistence.sessionId?.trim() || null) : null;
    const persistedId = isUuid(persistedRaw ? antigravityConversationId(persistedRaw) : null);
    if (runtimeRaw && persistedRaw && (!runtimeId || !persistedId || runtimeId !== persistedId)) return null;
    if (options.requireLive) return snap.status === "closed" || snap.status === "error" ? null : runtimeId;
    return snap.status === "closed"
      ? persistedId
      : snap.status === "error"
        ? (runtimeId ?? persistedId)
        : runtimeId ?? persistedId;
  }

  /** Signed-in surviving Antigravity account to receive migrated conversations (if any). */
  private antigravityMigrationTarget(state: StoredState, excludeId?: string): StoredAccount | undefined {
    const remaining = excludeId ? { ...state, accounts: state.accounts.filter((entry) => entry.id !== excludeId) } : state;
    const pref = defaultAccount(remaining, "antigravity");
    if (pref?.signedIn) return pref;
    return accountsOf(remaining, "antigravity").find((entry) => entry.signedIn);
  }

  /**
   * Ensures `decision.account`'s Antigravity home holds the freshest copy of `agentId`'s SQLite DB
   * and `brain/<id>/` before Paseo launches the resumed/refreshed session. Falls back to the account
   * already holding the DB (or unrouted CLI home if no `antigravity-main` row exists) when the
   * snapshot cannot be made, so `agy acp` never opens an empty session.
   */
  private async transferAntigravityForOpen(
    paseo: PaseoApi,
    state: StoredState,
    agentId: string,
    decision: RouteDecision,
    abandoned?: AbortSignal,
  ): Promise<RouteDecision | undefined> {
    if (abandoned?.aborted) return undefined;
    const previousId = state.sessions[agentId]?.accountId ?? state.bindings[agentId]?.accountId ?? mainAccount(state, "antigravity")?.id;
    const snap = await Promise.race([snapshot(paseo, agentId).catch(() => undefined), delay(3_000).then(() => undefined)]);
    if (abandoned?.aborted) return undefined;
    const nativeId = this.antigravityNativeId(snap) ?? this.agentNativeIds.get(agentId) ?? null;
    if (nativeId) {
      this.agentNativeIds.set(agentId, nativeId);
      const transfer = await ensureAntigravityConversation(nativeId, this.homeNow(decision.account), this.antigravityHomes(state)).catch((error: unknown) => {
        log(`could not transfer Antigravity conversation for ${agentId} on open`, error);
        return { ok: false as const, freshestHome: undefined };
      });
      if (abandoned?.aborted) return undefined;
      if (transfer.ok) return decision;
      let fallback: StoredAccount | undefined;
      if (transfer.freshestHome !== undefined) {
        for (const account of accountsOf(state, "antigravity")) {
          if (await sameAntigravityHome(this.homeNow(account), transfer.freshestHome)) {
            fallback = account;
            break;
          }
        }
        if (!fallback && transfer.freshestHome === null) {
          // The freshest DB lives in the CLI home and there is no `antigravity-main` row: leave unrouted.
          console.warn(`[ZeroSub] leaving ${agentId} on CLI home: could not transfer Antigravity conversation to ${decision.account.label}`);
          return undefined;
        }
      }
      if (!fallback && previousId && previousId !== decision.account.id) fallback = findAccount(state, previousId);
      if (fallback && fallback.family === "antigravity") {
        console.warn(`[ZeroSub] keeping ${agentId} on ${fallback.label}: could not transfer Antigravity conversation to ${decision.account.label}`);
        return { account: fallback, bind: null, skipped: null };
      }
      return decision;
    }
    if (previousId && previousId !== decision.account.id) {
      const mayHaveHistory =
        !snap ||
        Boolean(snap.lastUserMessageAt || (snap as { lastSettledTurnId?: string | null }).lastSettledTurnId || snap.activeTurn || snap.lastUsage) ||
        Boolean(state.sessions[agentId]);
      if (mayHaveHistory) {
        const previous = findAccount(state, previousId);
        if (previous?.family === "antigravity") return { account: previous, bind: null, skipped: null };
      }
    }
    return decision;
  }

  private async switchAntigravityInPlace(
    paseo: PaseoApi, agentId: string, from: StoredAccount | undefined, to: StoredAccount, source: "auto" | "user", allowLimited = false, pin = true,
  ): Promise<"reopened" | "closed" | false> {
    const initial = await snapshot(paseo, agentId);
    if (!initial || initial.archivedAt || (source === "auto" && initial.status === "closed")) return false;
    const before = await waitForSource(paseo, initial, source);
    if (source === "auto" && before.status === "closed") return false;
    const nativeIdOf = (snap: AgentSnapshot | undefined): string | null => this.antigravityNativeId(snap);
    const nativeId = nativeIdOf(before);
    if (!nativeId) return false;
    this.agentNativeIds.set(agentId, nativeId);
    const stateBefore = await this.store.read();
    const priorSession = stateBefore.sessions[agentId];
    let copied = false;
    const targetHome = this.homeNow(to);
    if (!from || before.status === "closed") {
      const homes = this.antigravityHomes(stateBefore);
      const freshest = await freshestAntigravityHome(nativeId, homes).catch(() => undefined);
      if (freshest !== undefined && (await sameAntigravityHome(freshest, targetHome))) {
        for (const home of homes) await copyAntigravityBrain(nativeId, home, targetHome);
        copied = true;
      } else {
        const sourceHome = freshest !== undefined ? freshest : (from ? this.homeNow(from) : undefined);
        if (sourceHome !== undefined) {
          copied = await copyAntigravityConversation(nativeId, sourceHome, targetHome).catch((error: unknown) => {
            log(`could not snapshot Antigravity conversation for ${agentId}`, error);
            return false;
          });
        }
      }
    } else {
      copied = await copyAntigravityConversation(nativeId, this.homeNow(from), targetHome).catch((error: unknown) => {
        log(`could not snapshot Antigravity conversation for ${agentId}`, error);
        return false;
      });
    }
    if (!copied) return false;
    const current = await snapshot(paseo, agentId);
    const settledTurn = (snap: AgentSnapshot) => (snap as { lastSettledTurnId?: string | null }).lastSettledTurnId ?? null;
    if (!current || !ready(current) || nativeIdOf(current) !== nativeId ||
        current.lastUserMessageAt !== before.lastUserMessageAt || settledTurn(current) !== settledTurn(before)) {
      throw new Error("The original chat changed during the switch. Try again when it is idle.");
    }
    const closed = current.status === "closed";
    if (source === "auto" && closed) return false;
    let previous: Binding | undefined;
    const writesPin = source === "user" || pin;
    const switched: Binding = { accountId: to.id, source, at: new Date().toISOString(), ...(allowLimited ? { allowLimited: true as const } : {}) };
    await this.store.update((draft) => {
      if (closed) {
        // Reject if Paseo started reopening this closed agent between snapshot() and store.update().
        const session = draft.sessions[agentId];
        if ([...this.routing.values()].includes(agentId) || (session && session.openedAt !== priorSession?.openedAt)) {
          throw new Error("The original chat changed during the switch. Try again when it is idle.");
        }
      }
      const target = findAccount(draft, to.id);
      const detached = closed || (current.status === "error" && !current.runtimeInfo?.sessionId);
      const owner = detached
        ? (draft.sessions[agentId]?.accountId ?? draft.bindings[agentId]?.accountId)
        : this.runningOn(draft, agentId, "antigravity");
      const ownerMismatch = from
        ? (detached ? (owner !== undefined && owner !== from.id) : owner !== from.id)
        : false;
      if (!target?.signedIn || target.disabled || target.identity !== to.identity || ownerMismatch) {
        throw new Error("The Antigravity account changed during the switch. Check Accounts and try again.");
      }
      previous = draft.bindings[agentId];
      if (writesPin) draft.bindings[agentId] = switched;
      if (closed) delete draft.sessions[agentId];
    });
    if (closed) {
      this.deferred.delete(agentId);
      return "closed";
    }
    let result: ReopenResult | undefined;
    let landed = false;
    try {
      result = await this.reopenAgent(paseo, agentId, { settle: source === "auto", sameConversation: true });
      const after = result.outcome === "reopened" ? await snapshot(paseo, agentId).catch(() => undefined) : undefined;
      landed = this.antigravityNativeId(after, { requireLive: true }) === nativeId &&
        (await this.store.read()).sessions[agentId]?.accountId === to.id;
      if (landed) return "reopened";
    } finally {
      if (!landed) {
        this.deferred.delete(agentId);
        await this.store.update((draft) => {
          if (writesPin ? !sameBinding(draft.bindings[agentId], switched) : !sameBinding(draft.bindings[agentId], previous)) return;
          if (previous) draft.bindings[agentId] = previous;
          else if (from && defaultAccount(draft, "antigravity")?.id !== from.id) {
            draft.bindings[agentId] = { accountId: from.id, source: "auto", at: new Date().toISOString() };
          } else delete draft.bindings[agentId];
        });
      }
    }
    if (result?.outcome === "failed" && result.timedOut) {
      throw new Error("Paseo did not confirm the Antigravity reload. Check the original tab before retrying.");
    }
    if (from && (result?.outcome === "reopened" || this.runningOn(await this.store.read(), agentId, "antigravity") !== from.id)) {
      const restored = await this.reopenAgent(paseo, agentId, { sameConversation: true });
      const original = restored.outcome === "reopened" ? await snapshot(paseo, agentId).catch(() => undefined) : undefined;
      if (restored.outcome === "deferred") this.deferred.delete(agentId);
      if (this.antigravityNativeId(original, { requireLive: true }) !== nativeId || this.runningOn(await this.store.read(), agentId, "antigravity") !== from.id) {
        throw new Error("Paseo could not restore the original Antigravity session. Check that tab before retrying.");
      }
    }
    return false;
  }

  private async continueElsewhere(
    paseo: PaseoApi,
    agentId: string,
    target: StoredAccount,
    why: string,
    timeline: readonly AgentTimelineItem[] | undefined,
    source: "auto" | "user",
    endedAt?: number,
  ): Promise<Continuation> {
    if (target.family === "codex") return this.continuations.continue(paseo, agentId, target, why, source);
    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt))) {
      throw new Error("The original chat was used or closed after the quota error.");
    }
    const items = timeline ?? (await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 500 })).entries.map((entry) => entry.item);
    const continuation = await continueInNewAgent({
      paseo,
      sourceAgentId: agentId,
      deferPrompt: true,
      previous: FAMILY_LABEL[target.family],
      parentId: await this.continuations.parentFor(paseo, agentId),
      accountId: target.id,
      bind: async (newAgentId) => {
        await this.store.update((draft) => {
          draft.bindings[newAgentId] = {
            accountId: target.id,
            source: source === "user" ? "user" : "thread",
            at: new Date().toISOString(),
          };
        });
      },
    });
    const created = await waitForCreated(paseo, continuation.agentId);
    const state = await this.store.read();
    const current = findAccount(state, target.id);
    if (!created || !ready(created) || created.status !== "idle" || created.lastUserMessageAt ||
        !current?.signedIn || current.disabled || current.identity !== target.identity ||
        state.sessions[continuation.agentId]?.accountId !== target.id ||
        state.bindings[continuation.agentId]?.accountId !== target.id) {
      throw new Error(`The new tab is not ready on ${target.label}. No conversation context was sent.`);
    }
    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt))) {
      throw new Error("The original chat was used or closed during the switch. No conversation context was sent.");
    }
    await paseo.agents.ref(continuation.agentId).send(continuationPrompt(buildTranscript(items), why, FAMILY_LABEL[target.family]));
    return continuation;
  }

  // ------------------------------------------------------------------ reopening sessions

  /**
   * How routing would open this agent's next session now, including skipping exhausted accounts.
   * `current` is the account its session runs on, which it keeps while that can stand in.
   */
  private routeFor(state: StoredState, agentId: string, family: Family, current?: string, paid = this.paidFor(family, agentId)): RouteDecision | null {
    const now = Date.now();
    return chooseAccount(this.agentState(state, agentId), {
      agentId,
      family,
      reason: "refresh",
      now,
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      paidFallback: paid && !this.noneSignedIn(state, this.agentMains.get(agentId)),
      paidApi: this.prefs.paidApiFallback,
      autoRedeem: this.prefs.autoRedeem,
      portable: this.adapters[family].portable,
      transferable: family === "antigravity",
      usageOf: (id) => this.usage.get(id),
      current,
      pendingOf: (id) => this.pendingOn(id, now),
      model: this.agentModels.get(agentId) ?? null,
    });
  }

  /** While spreading is on: per family, the account a new agent naming none would start on. */
  private pacedNextAccounts(state: StoredState, now: number): Record<string, string> | undefined {
    if (!this.prefs.balanceNewAgents) return undefined;
    const next: Record<string, string> = {};
    for (const family of FAMILIES) {
      if (accountsOf(state, family).length < 2) continue;
      const decision = chooseAccount(state, {
        agentId: "",
        family,
        reason: "create",
        now,
        autoSwitch: this.prefs.autoSwitch,
        balanceNewAgents: true,
        paidFallback: this.prefs.paidApiFallback,
        paidApi: this.prefs.paidApiFallback,
        autoRedeem: this.prefs.autoRedeem,
        portable: this.adapters[family].portable,
        transferable: family === "antigravity",
        usageOf: (id) => this.usage.get(id),
        pendingOf: (id) => this.pendingOn(id, now),
      });
      if (decision?.bind?.source === "balance") next[family] = decision.account.id;
    }
    return next;
  }

  /**
   * Where this agent's session belongs now. One on a usable stand-in, `current` (see `standingIn`),
   * belongs where it is.
   */
  private targetFor(state: StoredState, agentId: string, family: Family, current: string | undefined): string | undefined {
    const target = this.routeFor(state, agentId, family, current)?.account.id;
    // Not one signed out in the agent's own config folder: the agent stays where it is (its folder's own login, say).
    const main = this.agentMains.get(agentId);
    if (target && main && this.scopeSignedOut.get(main)?.has(target)) return undefined;
    return target;
  }

  /** Names the account the agent actually reopened on in its timeline note. */
  private async landed(row: SwitchRow, agentId: string): Promise<SwitchRow> {
    const state = await this.store.read();
    const label = findAccount(state, state.sessions[agentId]?.accountId)?.label;
    return label && row.outcome === "switched" ? { ...row, to: label } : row;
  }

  /** The agent is pinned to `accountId` with `allowLimited`, and the account may keep it past a limit (see `keepsPastLimit`). */
  private keptAtLimit(state: StoredState, agentId: string, accountId: string): boolean {
    const account = findAccount(state, accountId);
    return !!account && keepsPastLimit(account, state.bindings[agentId], Date.now(), this.agentModels.get(agentId), this.usage.get(account.id));
  }

  private atQuotaCeiling(state: StoredState, accountId: string | undefined, now: number, model?: string | null): boolean {
    const account = findAccount(state, accountId);
    return !!account && !!quotaCeilingHit(account, this.usage.get(account.id), now, model);
  }

  /** The user was using the agent a moment ago: a turn started or ended, or they sent a message. */
  private recentlyActive(agent: AgentInfo, now: number): boolean {
    return now - Math.max(this.turnAt.get(agent.id) ?? 0, agent.lastMessageAt) < TURN_SETTLE_MS;
  }

  /** Nothing touched the agent for `CACHE_COLD_MS`: no turn, message or other change. */
  private cacheCold(agent: AgentInfo, now: number): boolean {
    return this.idleFor(agent, now) >= CACHE_COLD_MS;
  }

  private idleFor(agent: AgentInfo, now: number): number {
    return now - Math.max(this.turnAt.get(agent.id) ?? 0, agent.lastMessageAt, agent.updatedAt);
  }

  /** The account can still take agents but is projected past the 5-hour gate (for `model`, or any pool when omitted). */
  private paced(account: StoredAccount | undefined, now: number, model?: string | null): account is StoredAccount {
    if (!account) return false;
    const usage = this.usage.get(account.id);
    const pending = this.pendingOn(account.id, now);
    if (model === undefined && account.family === "antigravity") {
      return ["gemini", "claude"].some(
        (scope) => canStandIn(account, now, scope, usage) && paceScore(usage, pending, now, scope).gated,
      );
    }
    return canStandIn(account, now, model ?? null, usage) && paceScore(usage, pending, now, model ?? null).gated;
  }

  /** Accounts a pacing pass is moving agents off now. */
  private readonly relieving = new Set<string>();

  /**
   * After a live reading: with spreading and automatic switching on, moves cold idle agents off a
   * portable account projected past the 5-hour gate (see `moveIdleAgentsOff`).
   */
  private relieveIfPaced(accountId: string): void {
    const paseo = this.paseo;
    if (!paseo || !this.prefs.balanceNewAgents || !this.prefs.autoSwitch || this.relieving.has(accountId)) return;
    this.relieving.add(accountId);
    void (async () => {
      const state = await this.store.read();
      const from = findAccount(state, accountId);
      if (!this.paced(from, Date.now()) || !this.canMoveInPlace(from.family)) return;
      await this.moveIdleAgentsOff(paseo, accountId, from.family, "", "pacing");
    })()
      .catch((error: unknown) => log("moving idle agents off a busy account failed", error))
      .finally(() => this.relieving.delete(accountId));
  }

  /**
   * Reopens an idle agent now, or defers a busy one until its turn ends. `settle` waits a moment for
   * an agent whose turn just ended to report idle, since nothing else would reopen it later. A reload
   * cancels a running turn, so the agent is looked at again right before it; a `background` move
   * (alignment's pass) then also waits for the turn of an agent that was in use a moment ago, and an
   * `unattended` one (nobody asked for it; alignment's by default) for background work to stop.
   * Alignment carries either out once it's quiet. A `retried` reload is tried again if it doesn't land
   * (see `retryFailover`).
   */
  private async reopenAgent(
    paseo: PaseoApi,
    agentId: string,
    options: { row?: SwitchRow | null; settle?: boolean; background?: boolean; unattended?: boolean; sameConversation?: boolean; retried?: boolean } = {},
  ): Promise<ReopenResult> {
    const { row = null, settle = false, background = false, unattended = background } = options;
    let info: AgentInfo | null;
    try {
      info = await lookUpAgent(paseo, agentId);
      for (let attempt = 0; settle && info && attempt < 20 && busy(info); attempt += 1) {
        await delay(300);
        info = await lookUpAgent(paseo, agentId);
      }
    } catch (error) {
      return unchecked(error);
    }
    if (!info) return { outcome: "closed" };
    if (busy(info)) return this.defer(agentId, row, unattended);
    // Reloading an archived agent would unarchive it; a closed one routes itself when it next opens.
    if (info.archived || info.status === "closed") return { outcome: "closed" };
    const families = await this.families.resolve(paseo);
    const family = families[info.provider];
    const state = await this.store.read();
    // A thread whose session opened without ZeroSub (on the CLI login) belongs to the account it's
    // pinned to, which holds its history, so it reopens there.
    // A same-conversation reload already pinned this thread to the other account. This guard would
    // pin it back to the session it is leaving, so that one reload skips it.
    if (!options.sameConversation && family && !this.canMoveInPlace(family) && info.hasHistory && (state.sessions[agentId] || !state.bindings[agentId])) {
      // The thread gained history while waiting, so it can no longer change accounts: keep it put.
      const current = this.runningOn(state, agentId, family);
      if (current && findAccount(state, current)) {
        await this.store.update((draft) => {
          draft.bindings[agentId] = { accountId: current, source: "thread", at: new Date().toISOString() };
        });
      }
      return { outcome: "closed" };
    }
    // Look once more right before reloading: a turn that started meanwhile would be cancelled.
    const lookAgain = async (): Promise<{ stop: ReopenResult } | { latest: AgentInfo }> => {
      let latest: AgentInfo | null;
      try {
        latest = await lookUpAgent(paseo, agentId);
      } catch (error) {
        return { stop: unchecked(error) };
      }
      if (!latest || latest.archived || latest.status === "closed") return { stop: { outcome: "closed" } };
      const now = Date.now();
      // Background work holds an unattended move back. Work the daemon owns outlives the reopen, so it
      // doesn't count once Paseo can list it.
      const working = unattended && (await this.workingInBackground(paseo, latest)) !== null;
      if (busy(latest) || working || (background && this.recentlyActive(latest, now))) return { stop: this.defer(agentId, row, unattended) };
      return { latest };
    };
    let looked = await lookAgain();
    if ("stop" in looked) return looked.stop;
    // Pre-snapshot Antigravity conversations outside Paseo's 30s `agent.open.before` hook timeout.
    if (family === "antigravity" && !options.sameConversation) {
      const freshState = await this.store.read();
      const current = this.runningOn(freshState, agentId, "antigravity");
      const targetId = this.targetFor(freshState, agentId, "antigravity", current);
      const targetAccount = targetId ? findAccount(freshState, targetId) : undefined;
      if (targetAccount && targetId !== current) {
        const snap = await snapshot(paseo, agentId).catch(() => undefined);
        const nativeId = this.antigravityNativeId(snap) ?? this.agentNativeIds.get(agentId) ?? null;
        if (nativeId) {
          this.agentNativeIds.set(agentId, nativeId);
          const transfer = await ensureAntigravityConversation(nativeId, this.homeNow(targetAccount), this.antigravityHomes(freshState)).catch(() => ({ ok: false as const, freshestHome: null }));
          if (!transfer.ok) {
            return { outcome: "failed", error: `Could not snapshot Antigravity conversation to ${targetAccount.label}.`, timedOut: false };
          }
          // Copying takes a while: a turn started meanwhile would be cancelled by the reload.
          looked = await lookAgain();
          if ("stop" in looked) return looked.stop;
        } else if (looked.latest.hasHistory) {
          return { outcome: "failed", error: "Could not read Antigravity conversation ID before reload.", timedOut: false };
        }
      }
    }
    const { latest } = looked;
    const reload: Reload = { opens: 0 };
    this.reloads.set(agentId, reload);
    if (family === "codex") this.codexReloads.add(agentId);
    let rescanAfterReload = false;
    try {
      let result: Awaited<ReturnType<Reopener["reopen"]>>;
      try {
        result = await this.reopener.reopen(agentId, paseo);
      } finally {
        this.reloads.delete(agentId);
      }
      if (result.ok && reload.opens === 0) {
        result = { ok: false, error: "Paseo reported a reload but did not open a new provider session", timedOut: false };
      }
      if (result.ok && this.unrouted.has(agentId)) {
        // Paseo stopped waiting for routing and reopened the session as it was (see `onSessionOpen`).
        result = { ok: false, error: "ZeroSub couldn't pick its account in time, so it reopened on your CLI login", timedOut: false };
      }
      if (!result.ok) {
        console.warn(`[ZeroSub] could not reopen ${agentId}: ${result.error}`);
        // Paseo asks for the new session's environment before it closes the old one, so a failed reload
        // has still recorded a session that never opened. One that ran out of time may yet open, unless
        // it's tried again: the next reload records where the session opens. Only this reload's own
        // record is undone: a session opened since (another reload) stands.
        const { opened } = reload;
        if ((!result.timedOut || options.retried) && opened && reload.opens === 1) {
          await this.store.update((draft) => {
            const recorded = draft.sessions[agentId];
            if (recorded?.openedAt !== opened.wrote.openedAt || recorded.accountId !== opened.wrote.accountId) return;
            if (opened.replaced) draft.sessions[agentId] = opened.replaced;
            else delete draft.sessions[agentId];
          });
        }
        if (!result.timedOut && family) {
          const latest = await this.store.read();
          const target = this.targetFor(latest, agentId, family, this.runningOn(latest, agentId, family));
          if (target) this.failedMoves.set(agentId, target);
        }
        rescanAfterReload = !result.timedOut && !this.unrouted.has(agentId) && reload.opens === 1;
        return { outcome: "failed", error: result.error, timedOut: result.timedOut };
      }
      rescanAfterReload = true;
      let speedError: string | undefined;
      if (family === "codex" && reload.opened) {
        try {
          await this.syncCodexAgent(paseo, agentId, families, reload, latest.codexSpeed.metadata?.[CODEX_FAST_METADATA_KEY] === true);
        } catch (error) {
          speedError = describe(error);
          log(`could not check Codex speed after reopening ${agentId}`, error);
        }
      }
      // A move alignment asked for has landed, so a later one to the same account isn't held back.
      if (this.alignedAt.get(agentId)?.accountId === (await this.store.read()).sessions[agentId]?.accountId) this.alignedAt.delete(agentId);
      return { outcome: "reopened", ...(speedError ? { speedError } : {}) };
    } finally {
      if (family === "codex") {
        this.codexReloads.delete(agentId);
        if (this.codexReloadRescans.delete(agentId) && rescanAfterReload) this.checkCodexSpeed();
      }
    }
  }

  /**
   * Leaves the move for the end of the agent's turn, keeping the note of a move already waiting. One
   * the user asked for stays theirs when alignment defers it again.
   */
  private defer(agentId: string, row: SwitchRow | null, unattended: boolean): ReopenResult {
    const waiting = this.deferred.get(agentId);
    this.deferred.set(agentId, { row: row ?? waiting?.row ?? null, unattended: unattended && (waiting?.unattended ?? true) });
    return { outcome: "deferred" };
  }

  /** Notes how a move came out: where the agent landed, or that it moves when its session next starts. */
  private async noteOutcome(paseo: PaseoApi, agentId: string, row: SwitchRow, result: ReopenResult): Promise<void> {
    if (result.outcome === "reopened") {
      const detail = result.speedError ? joinDetails(row.detail, `Couldn't check Codex speed: ${result.speedError}`) : row.detail;
      await this.appendRow(paseo, agentId, await this.landed({ ...row, detail }, agentId));
    } else if (result.outcome === "failed") {
      await this.appendRow(paseo, agentId, { ...row, outcome: "pending", detail: failureDetail(result), at: new Date().toISOString() });
    }
  }

  /**
   * Reopens every live agent whose session runs on a different account than it is routed to now,
   * and notes in its timeline how that went. Busy agents switch (and get their note) after their
   * turn. With no `reason`, each agent's note says why its account no longer fits.
   *
   * Each agent is claimed while it moves, so two moves never reload it twice. A move the user asked
   * for waits for one already under way, then looks again. A `background` pass (alignment) skips
   * agents another move has and leaves ones in use a moment ago for later; with `expected`, it only
   * makes the moves it decided on, since whatever changed under it is for its next pass. `summary`
   * fills in as agents move, with the ones still to go in `pending`, for an answer that can't wait.
   *
   * With `reach`, an agent moves on the connection it gives, and one it gives none for is left out:
   * asked right before each move, so what's left once the caller's connection closes is for
   * alignment, or with `ahead`, for every agent first, for moves alignment doesn't make.
   */
  private async reconcile(
    paseo: PaseoApi,
    reason: SwitchRow["reason"] | null,
    agentIds?: readonly string[],
    fromLabels: ReadonlyMap<string, string> = new Map(),
    options: { summary?: ReopenSummary; background?: boolean; expected?: ReadonlyMap<string, string>; reach?: Reach; ahead?: boolean } = {},
  ): Promise<ReopenSummary> {
    const summary = options.summary ?? emptySummary();
    const families = await this.families.resolve(paseo);
    const initial = await this.store.read();
    let due: Array<{ agentId: string; family: Family }> = [];
    for (const agent of await this.liveAgents(paseo, agentIds)) {
      const family = families[agent.provider];
      if (!family) continue;
      await this.noteAgentMain(agent, family, initial);
      const current = this.runningOn(initial, agent.id, family);
      const target = this.targetFor(initial, agent.id, family, current);
      if (target && target !== current && (current || this.onFolderLogin(initial, agent.id))) due.push({ agentId: agent.id, family });
    }
    // Looked up while the caller's connection is open: once it has closed, no agent passes any more.
    const reached = new Map<string, PaseoApi | null>();
    const { reach } = options;
    if (reach && options.ahead) {
      await Promise.all(due.map(async ({ agentId }) => reached.set(agentId, await reach(agentId))));
      due = due.filter(({ agentId }) => reached.get(agentId));
    }
    summary.pending.push(...due.map(({ agentId }) => agentId));
    for (const { agentId, family } of due) {
      const release = options.background ? this.tryClaim(agentId) : await this.claim(agentId);
      try {
        if (!release) continue;
        const state = await this.store.read();
        const current = this.runningOn(state, agentId, family);
        const target = this.targetFor(state, agentId, family, current);
        // Moved, or no longer wanted, meanwhile.
        if (!target || target === current || (!current && !this.onFolderLogin(state, agentId))) continue;
        if (options.expected && options.expected.get(agentId) !== target) continue;
        const on = reach ? (reached.get(agentId) ?? (await reach(agentId))) : paseo;
        if (!on) continue;
        const why = reason ?? this.driftReason(state, agentId, current, target, Date.now());
        const row: SwitchRow = {
          family,
          from: findAccount(state, current)?.label ?? (current ? fromLabels.get(current) : undefined) ?? null,
          to: findAccount(state, target)?.label ?? target,
          reason: why,
          resetsAt: why === "limit" ? limitEnd(findAccount(state, current), this.agentModels.get(agentId), Date.now()) : null,
          continued: false,
          continuedIn: null,
          toFamily: null,
          toProvider: null,
          outcome: "switched",
          detail: null,
          at: new Date().toISOString(),
        };
        const result = await this.reopenAgent(on, agentId, { row, background: options.background });
        if (result.outcome === "reopened") summary.reopened.push(agentId);
        else if (result.outcome === "deferred") summary.deferred.push(agentId);
        else if (result.outcome === "failed") summary.failed.push({ agentId, error: result.error });
        if (options.background && result.outcome === "failed") {
          // A reload alignment tried that didn't land is tried again after a while, and noted once. One
          // that never got as far as a reload is tried again next pass, without a note.
          if (result.unchecked) continue;
          const tried = this.alignedAt.get(agentId);
          const noted = tried?.accountId === target && tried.noted === true;
          this.alignedAt.set(agentId, { accountId: target, at: Date.now(), noted: true });
          if (noted) continue;
        }
        await this.noteOutcome(on, agentId, row, result);
      } finally {
        release?.();
        const index = summary.pending.indexOf(agentId);
        if (index >= 0) summary.pending.splice(index, 1);
      }
    }
    return summary;
  }

  /**
   * Answers an RPC that moves agents by `replyBy` with what's known: agents still moving are in
   * `pending`, and the move carries on, its outcome in each agent's timeline and the next state.
   */
  private async answerBy(replyBy: number, moves: Promise<ReopenSummary>, summary: ReopenSummary): Promise<ReopenSummary> {
    // What the moves follow from (a new default, a disabled account) is saved already, so a move that
    // throws doesn't fail the answer: the agents it didn't get to stay in `pending`, for alignment.
    const answer = moves.catch((error: unknown) => {
      log("moving agents failed", error);
      return structuredClone(summary);
    });
    if (await settles(answer, replyBy - Date.now())) return answer;
    return structuredClone(summary);
  }

  /**
   * Moves live agents off an account they can't work on (at its limit, signed out, turned off or
   * removed) to the one they're routed to, when nothing else did: a limit read from usage, say, or a
   * session that opened before routing answered. Also carries out a switch that was waiting for a
   * turn that never came. A reload cancels what the agent is doing, so one whose account still works
   * isn't moved unattended: the account button shows the move still to come, and it happens when the
   * session next opens. Idle agents move now; busy ones after their turn, ones with background work
   * still running once it stops, and ones the user was just using once they've been quiet a while. A move that
   * doesn't land isn't tried again for a while.
   */
  async alignSessions(paseo: PaseoApi): Promise<ReopenSummary> {
    if (this.aligning || this.stopped || this.pinning > 0) return emptySummary();
    this.aligning = true;
    try {
      // Without the host's own reopen or the CLI nothing can be reopened; agents move when their sessions next start.
      if (!(await this.canReopen(paseo))) return emptySummary();
      const state = await this.store.read();
      const families = await this.families.resolve(paseo);
      const routing = new Set(this.routing.values());
      const now = Date.now();
      const due = new Map<string, string>();
      const waiting: Array<{ agentId: string; family: Family }> = [];
      for (const agent of await this.liveAgents(paseo)) {
        const agentId = agent.id;
        const family = families[agent.provider];
        // A reload can't move an agent of a family that isn't available here: its session opens on
        // the CLI login again (see `route`).
        if (!family || this.availability.get(family)?.ok === false || routing.has(agentId) || this.switching.has(agentId)) continue;
        await this.noteAgentMain(agent, family, state);
        const active = this.recentlyActive(agent, now);
        if (this.deferred.has(agentId)) {
          // Its switch waited for a turn that never came (it was only starting), or ended without it.
          if (!active && settled(agent.status)) waiting.push({ agentId, family });
          continue;
        }
        const current = this.runningOn(state, agentId, family);
        if (active && !this.atQuotaCeiling(state, current, now, this.agentModels.get(agentId) ?? null)) continue;
        const target = this.targetFor(state, agentId, family, current);
        // One on its config folder's own sign-in runs on no account: any it's routed to is a move.
        if (!target || target === current || (!current && !this.onFolderLogin(state, agentId))) continue;
        // A reload cancels what the agent is doing, so nobody having asked, it only leaves an account
        // it can't work on. One whose account still works moves when its session next opens. A
        // ChatGPT thread with history can't work anywhere but the account holding it (see `reopenAgent`).
        if (!this.alignmentTries(state, agent, family, current, target, now)) continue;
        due.set(agentId, target);
      }
      for (const { agentId, family } of waiting) await this.finishDeferred(paseo, agentId, family, true);
      if (due.size === 0) return emptySummary();
      const summary = await this.reconcile(paseo, null, [...due.keys()], undefined, { background: true, expected: due });
      for (const agentId of summary.reopened) this.switchGuard.note(agentId, Date.now());
      if (summary.reopened.length + summary.deferred.length + summary.failed.length > 0) {
        console.log(
          `[ZeroSub] aligned agents with their accounts: ${summary.reopened.length} moved, ${summary.deferred.length} after their turn, ${summary.failed.length} failed`,
        );
      }
      return summary;
    } finally {
      this.aligning = false;
    }
  }

  /**
   * When an agent whose session runs on `current` moves to `target`: after its turn, once its
   * background work stops, once it's idle (alignment), or only when its session next starts.
   */
  private movesWhen(
    state: StoredState,
    agent: AgentInfo,
    family: Family,
    current: string,
    target: string,
    canReopen: boolean,
    now: number,
  ): NonNullable<AgentRoute["waiting"]> {
    if (!canReopen || this.failedMoves.get(agent.id) === target || this.availability.get(family)?.ok === false) return "restart";
    const deferred = this.deferred.get(agent.id);
    // Only a move left for its turn, or one alignment tries, happens before the session next starts.
    // One left for its turn goes ahead as `finishDeferred` checks: always when asked for, and when
    // nobody asked, only while alignment would still make it.
    const happens = deferred ? !deferred.unattended || this.movesUnattended(state, agent, family, current, target, now) : this.alignmentTries(state, agent, family, current, target, now);
    if (!happens) return "restart";
    if (busy(agent)) return "turn";
    if (hasBackgroundWork(agent) && (deferred?.unattended ?? true)) return "background";
    return "idle";
  }

  /**
   * Whether alignment's next passes try to move the agent from `current` to `target`: a move it makes
   * (see `movesUnattended`), not tried just now without landing, and not held back by the switch guard.
   */
  private alignmentTries(state: StoredState, agent: AgentInfo, family: Family, current: string | undefined, target: string, now: number): boolean {
    if (!this.movesUnattended(state, agent, family, current, target, now)) return false;
    const tried = this.alignedAt.get(agent.id);
    if (tried?.accountId === target && now - tried.at < ALIGN_RETRY_MS) return false;
    return this.switchGuard.allows(agent.id, now);
  }

  /**
   * Whether alignment moves the agent by itself: only off an account it can't work on, or a ChatGPT
   * thread with history away from the account holding it. One on its config folder's own sign-in
   * (`current` none, see `onFolderLogin`) runs on no account, so it moves onto one as soon as it can.
   */
  private movesUnattended(state: StoredState, agent: AgentInfo, family: Family, current: string | undefined, target: string, now: number): boolean {
    if (current === undefined) return true;
    state = this.agentState(state, agent.id);
    const reason = this.driftReason(state, agent.id, current, target, now);
    const stranded = !this.canMoveInPlace(family) && agent.hasHistory;
    // A throttled paid stand-in (Bedrock) is no reason to move: the target can only be an account
    // that is out too, so the agent would just be reopened where it can't work.
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    if (from && isPaidStandIn(from, this.prefs.paidApiFallback) && isLimited(from, now) && (!to || !isUsable(to, now, this.agentModels.get(agent.id), this.usage.get(to.id)))) return false;
    return stranded || (reason !== "manual" && reason !== "default");
  }

  /** Why an agent's session no longer runs on the account it's routed to, for its timeline note. */
  private driftReason(state: StoredState, agentId: string, current: string | undefined, target: string, now: number): SwitchRow["reason"] {
    state = this.agentState(state, agentId);
    // On its config folder's own sign-in (none), which still works: it goes where it's routed.
    if (current === undefined) return state.bindings[agentId]?.accountId === target ? "manual" : "default";
    const from = findAccount(state, current);
    if (!from) return "removed";
    if (!from.signedIn) return "signed_out";
    if (from.disabled) return "disabled";
    if (isLimitedFor(from, now, this.agentModels.get(agentId), this.usage.get(from.id))) return "limit";
    if (this.leavesPaid(state, agentId, current, target, now)) return "room";
    return state.bindings[agentId]?.accountId === target ? "manual" : "default";
  }

  /**
   * Whether a move takes an agent off a paid stand-in (Bedrock) onto a subscription account: routing
   * sends it back once its own account, or the default it follows, has room again, and alignment makes
   * that move by itself, so the agent doesn't stay on the bill. One the user put on the stand-in
   * (picked for it, or made the default) is routed there anyway, so it never comes to this.
   *
   * A Claude key is a stand-in only while `paidApiFallback` is on. A session paid fallback opened on
   * one (`LiveSession.standIn`), or a binding ZeroSub made to one (`Binding.standIn`), still counts
   * after the setting is turned off, so the agent is moved back all the same, once the account it goes
   * to can take it: not onto one that's out too. A stand-in that is the agent's own route is where it
   * belongs, so a move onto it (Bedrock to the key the user picked) goes ahead as on any other account.
   */
  private leavesPaid(state: StoredState, agentId: string, current: string, target: string, now: number): boolean {
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    if (!from || !to) return false;
    if (isPaidStandIn(to, this.prefs.paidApiFallback) && this.routeOf(state, agentId, to.family)?.id !== to.id) return false;
    if (isPaidStandIn(from, this.prefs.paidApiFallback)) return true;
    if (!isUsable(to, now, this.agentModels.get(agentId), this.usage.get(to.id))) return false;
    const session = state.sessions[agentId];
    const binding = state.bindings[agentId];
    return (session?.standIn === true && session.accountId === current) || (binding?.standIn === true && binding.accountId === current);
  }

  /**
   * Whether a session opening on `account` is there only by paid fallback: a paid stand-in, or an
   * account ZeroSub bound the agent to as one (`Binding.standIn`), that isn't where the agent routes
   * (see `routeOf`).
   */
  private fellBackTo(state: StoredState, agentId: string, family: Family, account: StoredAccount): boolean {
    const binding = state.bindings[agentId];
    const bound = binding?.standIn === true && binding.accountId === account.id;
    return (bound || isPaidStandIn(account, this.prefs.paidApiFallback)) && this.routeOf(state, agentId, family)?.id !== account.id;
  }

  /**
   * Where an agent routes by its own choice: the account it's bound to, or else the default it
   * follows. A binding ZeroSub made to a paid stand-in (`Binding.standIn`) isn't its choice.
   */
  private routeOf(state: StoredState, agentId: string, family: Family): StoredAccount | undefined {
    const binding = state.bindings[agentId];
    const bound = binding?.standIn ? undefined : findAccount(state, binding?.accountId);
    return bound?.family === family ? bound : defaultAccount(state, family);
  }

  private async appendRow(paseo: PaseoApi, agentId: string, row: SwitchRow): Promise<void> {
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id: `switch-${Date.parse(row.at) || Date.now()}`,
        kind: SWITCH_ROW_KIND,
        version: SWITCH_ROW_VERSION,
        data: row,
      });
    } catch (error) {
      log(`could not add a timeline note to ${agentId}`, error);
    }
  }

  // ------------------------------------------------------------------ usage

  /**
   * `renewLogin` lets the CLI refresh an expired sign-in first (explicit refreshes: it's slow). Other
   * reads may renew it too, at most every RENEW_LOGIN_MS (see `renewsInBackground`).
   */
  refreshUsage(accountId: string, force = false, renewLogin = false): Promise<void> {
    const pending = this.usageInFlight.get(accountId);
    if (pending) return pending;
    const now = Date.now();
    // The provider asked us to wait; asking sooner would only be refused again.
    if (now < (this.usageRetryAt.get(accountId) ?? 0)) return Promise.resolve();
    const since = now - (this.usageAttemptAt.get(accountId) ?? 0);
    const task = (async () => {
      const account = findAccount(await this.store.read(), accountId);
      // An API account (an added Pi account) has no subscription windows to read.
      if (!account || account.auth === "api") return;
      const spacing = this.adapters[account.family].usageSpacingMs;
      if (since < (force ? spacing : Math.max(spacing, 60_000))) return;
      this.usageAttemptAt.set(accountId, Date.now());
      const renew = renewLogin || this.renewsInBackground(account, Date.now());
      if (renew) this.renewAttemptAt.set(accountId, Date.now());
      const { retryAt, ...read } = await this.adapters[account.family]
        .usage(account.home, { renewLogin: renew })
        .catch(
          (error: unknown): UsageRead => ({ fetchedAt: new Date().toISOString(), windows: [], error: describe(error), cached: false, resets: null }),
        );
      if (retryAt) this.usageRetryAt.set(accountId, retryAt);
      else this.usageRetryAt.delete(accountId);
      const usage: Usage = { ...read, credits: read.credits ?? null };
      this.setUsage(accountId, mergeUsage(this.usage.get(accountId), usage));
      if (account.codexFastUntil) this.checkCodexSpeed(true);
      // Only a live reading may change an account's limit state.
      if (usage.windows.length === 0 || usage.error || usage.cached) {
        this.usageLive.delete(accountId);
        return;
      }
      this.usageLive.add(accountId);
      this.noteHistory(accountId, usage);
      const now = Date.now();
      if (this.prefs.autoSwitch && this.paseo && quotaCeilingHit(account, usage, now)) {
        void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
      }
      // With "Use ChatGPT credits when a limit is reached" on, credits keep an account going past a
      // full window, so a full window alone isn't a limit then.
      const creditsCover = this.prefs.useCredits && usage.credits != null;
      const full = creditsCover ? undefined : usage.windows.find((window) => window.usedPercent >= 100 && window.resetsAt);
      // One model's own full window (Claude's "Weekly · Opus") leaves the account usable for the rest:
      // it limits only that model (see `noteModelWindows`), never the account.
      const cutOff = full && usage.windows.find((window) => window.usedPercent >= 100 && window.resetsAt && capsAccount(window));
      await this.noteModelWindows(accountId, usage.windows, now);
      if (cutOff && !isLimited(account, now)) {
        await this.markLimited(accountId, cutOff.resetsAt ?? new Date(now + WINDOW_LIMIT_MS).toISOString(), "window", "reading");
        return;
      }
      // A window limit clears once usage shows room again, or once credits cover it if a reading set
      // it: a limit a turn ran into stands, credits or not. Budget limits never appear in usage
      // windows, and a fresh limit is trusted for a while (it may be on a window we can't see).
      // Only the account's own windows set or hold its limit, whoever reported it: a model's full
      // window (Claude's "Weekly · Fable") is its own limit, and doesn't hold one a turn set, nor one
      // saved by a version that took any full window for the account's.
      const settled = account.limitedAt ? now - Date.parse(account.limitedAt) > LIMIT_TRUST_MS : true;
      const fromReading = account.limitSource === "reading";
      const isRoomy = (window: UsageWindow) => window.usedPercent < 90 || (!!window.resetsAt && Date.parse(window.resetsAt) <= now);
      const watched = usage.windows.some(capsAccount)
        ? usage.windows.filter(capsAccount)
        : usage.windows.filter((window) => window.id.startsWith("agy-"));
      // A reading with none of the account's own windows (a Claude one of one model's only) holds nothing back.
      const roomy = (creditsCover && fromReading) || watched.every(isRoomy);
      if (!cutOff && account.limitedUntil && account.limitKind === "window" && settled && roomy) {
        await this.store.update((draft) => {
          const target = findAccount(draft, accountId);
          if (!target) return;
          for (const slot of [target, ...sameSubscription(draft, target)]) {
            slot.limitedUntil = null;
            slot.limitKind = null;
          }
        });
      }
      this.relieveIfPaced(accountId);
    })().finally(() => this.usageInFlight.delete(accountId));
    this.usageInFlight.set(accountId, task);
    return task;
  }

  /**
   * Keeps an account's model limits (see `modelLimits`) in step with a live reading: a model or
   * quota pool's own window at 100% limits that scope until its latest full window resets, unless a
   * limit still stands; once every window covering a scope has room again (under 90% or past reset),
   * a reading-set limit lifts immediately and a turn-set limit lifts once settled. Past ones are dropped.
   */
  private async noteModelWindows(accountId: string, windows: readonly UsageWindow[], now: number): Promise<void> {
    const own = windows.filter((window) => !capsAccount(window));
    const isRoomy = (window: UsageWindow) => window.usedPercent < 90 || (!!window.resetsAt && Date.parse(window.resetsAt) <= now);
    const byScope = new Map<string, UsageWindow[]>();
    for (const window of own) {
      const scope = windowScope(window);
      const group = byScope.get(scope) ?? [];
      group.push(window);
      byScope.set(scope, group);
    }
    const apply = (limits: StoredAccount["modelLimits"]): boolean => {
      let changed = false;
      for (const [scope, limit] of Object.entries(limits)) {
        if (Date.parse(limit.until) > now) continue;
        delete limits[scope];
        changed = true;
      }
      for (const [scope, group] of byScope) {
        const fullUntil = group
          .filter((window) => window.usedPercent >= 100 && window.resetsAt && Date.parse(window.resetsAt) > now)
          .sort((a, b) => Date.parse(b.resetsAt!) - Date.parse(a.resetsAt!))[0]?.resetsAt;
        if (!fullUntil) continue;
        const held = limits[scope];
        if (!held) {
          limits[scope] = { until: fullUntil, at: new Date(now).toISOString(), source: "reading" };
          changed = true;
        } else if (Date.parse(fullUntil) > Date.parse(held.until)) {
          held.until = fullUntil;
          changed = true;
        } else if (
          held.source === "reading" &&
          Date.parse(fullUntil) < Date.parse(held.until) &&
          group.every((window) => isRoomy(window) || !window.resetsAt || Date.parse(window.resetsAt) <= Date.parse(fullUntil))
        ) {
          held.until = fullUntil;
          changed = true;
        }
      }
      for (const [entryScope, held] of Object.entries(limits)) {
        const covering = own.filter((window) => {
          const scope = windowScope(window);
          return scope === entryScope || scopeCoversModel(scope, entryScope);
        });
        if (covering.length === 0) continue;
        if (covering.every(isRoomy) && (held.source === "reading" || now - Date.parse(held.at) > LIMIT_TRUST_MS)) {
          delete limits[entryScope];
          changed = true;
        }
      }
      return changed;
    };
    // Most readings change nothing, so the registry is only written when one does.
    const current = await this.store.read();
    const seen = findAccount(current, accountId);
    const slots = seen ? [seen, ...sameSubscription(current, seen)] : [];
    if (!slots.some((slot) => apply(structuredClone(slot.modelLimits)))) return;
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      for (const slot of [account, ...sameSubscription(draft, account)]) apply(slot.modelLimits);
    });
  }

  /**
   * A read nobody asked to renew the sign-in for still renews it when the reading is past a reset
   * (its old numbers would stay up until the account is next used), or when a window limit has no
   * live reading (a reset used on another machine, or an early one, wouldn't lift it). At most
   * every RENEW_LOGIN_MS, and not for a disabled account.
   */
  private renewsInBackground(account: StoredAccount, now: number): boolean {
    if (account.disabled || now - (this.renewAttemptAt.get(account.id) ?? 0) < RENEW_LOGIN_MS) return false;
    const windowLimited = account.limitKind === "window" && isLimited(account, now);
    return pastReset(this.usage.get(account.id), now) || (windowLimited && !this.usageLive.has(account.id));
  }

  /** Records a reading and saves the readings shortly after, so a restart shows them straight away. */
  private setUsage(accountId: string, usage: Usage | null): void {
    if (usage) this.usage.set(accountId, usage);
    else this.usage.delete(accountId);
    if (this.usageSave) return;
    this.usageSave = setTimeout(() => {
      this.usageSave = null;
      void saveReadings(this.usage).catch((error: unknown) => log("could not save usage", error));
    }, 3_000);
    this.usageSave.unref?.();
  }

  // ------------------------------------------------------------------ RPC: state

  /** With `refreshUsage`, reads usage now first: `accountId`'s only, or every account's. */
  async view(paseo: PaseoApi, refreshUsage = false, accountId?: string): Promise<StateView> {
    this.attach(paseo);
    if (refreshUsage) {
      const state = await this.store.read();
      const accounts = accountId ? state.accounts.filter((account) => account.id === accountId) : state.accounts;
      // Renewing a sign-in can take longer than Paseo waits for an answer; later readings show at the next poll.
      await settles(Promise.allSettled(accounts.map(async (account) => {
        await this.refreshUsage(account.id, true, true);
        if (account.family === "claude" || account.family === "antigravity") await this.refreshIdentity(account.id, true);
      })), USAGE_REPLY_MS);
      if (!accountId && !mainAccount(state, "antigravity") && this.availability.get("antigravity")?.ok) {
        void this.ensureFamily("antigravity").catch(() => undefined);
      }
    }
    // Not on the caller's connection, which may close before it's done.
    void this.prune(this.paseo ?? paseo).catch(() => undefined);
    const state = await this.store.read();
    const families = await this.families.resolve(paseo);
    const agents = await this.cachedAgents(paseo);
    const canReopen = await this.canReopen(paseo);
    const now = Date.now();

    const routes: AgentRoute[] = [];
    const counts = new Map<string, number>();
    for (const agent of agents) {
      const family = families[agent.provider];
      if (!family || agent.archived) continue;
      await this.noteAgentMain(agent, family, state);
      const live = isLive(agent.status);
      const accountId = this.targetFor(state, agent.id, family, this.standingIn(state, agent.id, family, live));
      if (!accountId) continue;
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      const current = live ? this.runningOn(state, agent.id, family) : undefined;
      const binding = state.bindings[agent.id];
      const wait = state.waits[agent.id];
      const pending = current && current !== accountId ? current : null;
      routes.push({
        agentId: agent.id,
        family,
        accountId,
        pinned: Boolean(binding && binding.source !== "thread"),
        // Only while the agent is still on the account that was picked for it.
        selectionReason:
          binding?.source === "balance" && binding.accountId === accountId &&
          (binding.selectionReason === "weekly_reset" || binding.selectionReason === "weekly_room")
            ? binding.selectionReason
            : undefined,
        pendingAccountId: pending,
        waiting: !pending ? null : this.movesWhen(state, agent, family, pending, accountId, canReopen, now),
        movable: this.canMoveInPlace(family) || !agent.hasHistory,
        allowLimited: binding?.allowLimited === true && binding.accountId === accountId,
        // Rows in its timeline stay as written: this says whether the wait still stands, one whose
        // agent was written to since included, before an upkeep finds that out.
        ...(wait && this.resumes() && !this.usedSince(agent.id, agent, wait) ? { continuesLater: true } : {}),
        // Named, or being named as its session opened: the list read here may be from before that.
        inComposer: agent.named === true || (agent.named === false && this.naming.has(agent.id) && !this.unnamed.has(agent.id)),
        ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
        ...(agent.provider === family ? {} : { provider: agent.provider }),
      });
    }

    const claudeScripts = this.launcherAccounts(state);
    const piScripts = this.launcherAccounts(state, "pi");
    const launcherOf = this.launcherFiles ?? new Map([...launcherNames(claudeScripts), ...launcherNames(piScripts, new Map(), "pi")]);
    const proxies = new Map<string, ProxyState>();
    const apis = new Map<string, ApiSummary | null>();
    const azures = new Map<string, AzureSummary>();
    const bedrocks = new Map<string, BedrockSummary>();
    const apiMonths: ApiUsageFile = await this.apiUsage.read().catch(() => ({ accounts: {}, threads: {} }));
    const external = new Set<string>();
    const sessions = new Map<string, boolean>();
    await Promise.all(
      state.accounts.map(async (account) => {
        const adapter = this.adapters[account.family];
        // A home of null is the CLI's own login; its files are only read here.
        if (adapter.proxyState && (account.kind === "main" || account.home) &&
            (account.family !== "antigravity" || account.auth === "api")) {
          const unknown = (error: unknown): ProxyState => ({ own: null, file: null, inherited: null, blocked: describe(error) });
          proxies.set(account.id, await adapter.proxyState(account.home).catch(unknown));
        }
        if (account.kind === "main" && adapter.mainApi && adapter.api) apis.set(account.id, await adapter.api(null).catch(() => null));
        if (account.kind !== "managed" || !account.home) return;
        if (adapter.homesInUse && !(await isOwnHome(account.home))) external.add(account.id);
        if (adapter.sessionsShared) sessions.set(account.id, await adapter.sessionsShared(account.home).catch(() => false));
        if (account.auth === "api" && adapter.api) apis.set(account.id, await adapter.api(account.home).catch(() => null));
        if (isAzureAccount(account)) {
          // Only the key's hint goes to the app (see azureSummary).
          const settings = await readAzureAccount(account.home).catch(() => null);
          if (settings) azures.set(account.id, azureSummary(settings, currentMonth(apiMonths.accounts[account.id], now)));
        }
        if (isBedrockAccount(account)) {
          // Never the secret or session token, only the key ID's hint (see bedrockSummary).
          const settings = await readBedrockAccount(account.home).catch(() => null);
          if (settings) bedrocks.set(account.id, bedrockSummary(settings, currentMonth(apiMonths.accounts[account.id], now)));
        }
      }),
    );
    // A proxy kept in the user's file (Pi's own login's in its settings) is also the one every added
    // account without its own goes through.
    const followers = (family: Family) =>
      state.accounts.filter((other) => other.family === family && other.kind === "managed" && proxies.get(other.id)?.own === null).map((other) => other.label);
    const homesNow = (family: PlacedFamily) => homesDirFor(family, state[HOMES_KEY[family]]);
    const due = new Set((await this.dueMoves(state)).map((account) => account.id));
    // Each Claude account's homes in the config folders of entries ZeroSub routes (see `claudeMainOf`).
    const scopeHomes = new Map<string, NonNullable<AccountView["scopeHomes"]>>();
    for (const main of this.prefs.routeClaudeConfigDirs ? (claudeMainDirs() ?? []) : []) {
      const out = await this.checkScopeSignIns(main, state);
      for (const account of state.accounts) {
        if (account.family !== "claude" || account.auth === "api") continue;
        scopeHomes.set(account.id, [...(scopeHomes.get(account.id) ?? []), { folder: main, signedIn: !out.has(account.id) }]);
      }
    }
    const moving = (account: StoredAccount): AccountView["moving"] => {
      const move = state.moves[account.id];
      if (!move && !due.has(account.id)) return null;
      const note = this.moveNotes.get(account.id);
      const stays = this.staying.get(account.id);
      return {
        to: shownPath(move?.to ?? homesNow(account.family === "pi" ? "pi" : "claude")),
        waiting: note?.waiting ?? null,
        error: note?.error ?? null,
        stays: !move && stays?.home === account.home ? stays.why : null,
      };
    };
    // Pacing only chooses between two or more accounts that can take agents by themselves.
    const pacedFamilies = new Set(
      FAMILIES.filter((family) => state.accounts.filter((other) => other.family === family && canStandIn(other, now, null, this.usage.get(other.id))).length > 1),
    );
    const visibleAccounts = state.accounts.filter((account) =>
      account.family !== "antigravity" || account.kind !== "main" || account.signedIn || account.priority !== undefined || (counts.get(account.id) ?? 0) > 0,
    );
    const accounts: AccountView[] = visibleAccounts.map((account) => {
      const usage = this.usage.get(account.id);
      const ceiling = accountQuotaCeilingHit(account, usage, now);
      const limited = isLimited(account, now) || !!ceiling;
      const activeModelLimits = Object.fromEntries(
        Object.entries(account.modelLimits ?? {})
          .filter(([, limit]) => Date.parse(limit.until) > now)
          .map(([scope, limit]) => [scope, limit.until]),
      );
      const activeScopes = Object.keys(activeModelLimits);
      const modelLimitsBlockedByCeiling =
        !isLimited(account, now) &&
        activeScopes.length > 0 &&
        activeScopes.every((scope) => !!quotaCeilingHit(account, usage, now, scope));
      const proxy = proxies.get(account.id);
      return {
        id: account.id,
        family: account.family,
        label: account.label,
        kind: account.kind,
        email: account.email,
        plan: account.plan,
        organization: account.organization,
        status: !account.signedIn ? "signed_out" : account.disabled ? "disabled" : limited ? "limited" : "ready",
        disabled: account.disabled,
        isDefault: defaultAccount(state, account.family)?.id === account.id,
        nextAgentUntil: nextPickUntil(state, account.id, account.family, now),
        limitedUntil: isLimited(account, now) ? account.limitedUntil : ceiling?.resetsAt ?? null,
        ...(activeScopes.length > 0 ? { modelLimits: activeModelLimits } : {}),
        quotaCeilings: account.quotaCeilings,
        ...(account.priority ? { priority: account.priority } : {}),
        codexFastUntil: account.codexFastUntil,
        ceilingHit: !!ceiling || modelLimitsBlockedByCeiling,
        usage: this.usage.get(account.id) ?? null,
        agentCount: counts.get(account.id) ?? 0,
        home: account.home,
        ...(scopeHomes.has(account.id) ? { scopeHomes: scopeHomes.get(account.id) } : {}),
        auth: account.auth,
        api: apiView(apis.get(account.id)),
        // Azure and Bedrock accounts have forms of their own (see `azure`, `bedrock`).
        apiEditable: (account.auth === "api" && !isLastResort(account)) || (account.kind === "main" && this.adapters[account.family].mainApi === true),
        proxy: proxy?.own ? maskProxy(proxy.own) : null,
        proxyEditable: proxy !== undefined,
        proxyBlocked: proxy?.blocked ?? null,
        inheritedProxy: proxy?.inherited ? { ...proxy.inherited, proxy: maskProxy(proxy.inherited.proxy) } : null,
        proxyFile: proxy?.file ?? null,
        proxyFollowers: proxy?.file ? followers(account.family) : [],
        launcher: launcherOf.get(account.id) ?? null,
        egress: this.egress.get(account.id) ?? null,
        externalHome: external.has(account.id),
        sessionsShared: sessions.get(account.id) ?? null,
        moving: moving(account),
        pace: this.prefs.balanceNewAgents && pacedFamilies.has(account.family) && canStandIn(account, now, null, this.usage.get(account.id))
          ? paceView(this.usage.get(account.id), this.pendingOn(account.id, now), now)
          : null,
        azure: azures.get(account.id) ?? null,
        bedrock: bedrocks.get(account.id) ?? null,
        apiError: !account.signedIn && isLastResort(account) ? (account.apiError ?? null) : null,
      };
    });

    return {
      version: 1 as const,
      accounts,
      agents: routes,
      logins: [...this.logins.values()].map((login) => login.view),
      providers: families,
      antigravityAvailable: this.availability.get("antigravity")?.ok === true && Object.values(families).includes("antigravity"),
      canReopen,
      browserSignIn: this.browserSignIn,
      claudeConfigDirs: claudeMainsSupported(),
      showComposerPill: this.prefs.showComposerPill,
      keepComposerPill: this.prefs.keepComposerPill,
      openCodeAvailable: await this.openCodeAvailable(paseo),
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      pacedNext: this.pacedNextAccounts(state, now),
      agentMetadata: takesAgentMetadata(paseo),
      paidApiFallback: this.prefs.paidApiFallback,
      autoContinue: this.prefs.autoContinue,
      warnings: await this.warnings(),
      launchers: claudeScripts.length > 0 ? launcherDir() : null,
      piLaunchers: piScripts.length > 0 ? piLauncherDir() : null,
      claudeHomes: this.adapters.claude.homesInUse ? { dir: shownPath(homesNow("claude")), isDefault: state.claudeHomes.dir === null } : null,
      piHomes: this.adapters.pi.homesInUse ? { dir: shownPath(homesNow("pi")), isDefault: state.piHomes.dir === null } : null,
    };
  }

  /**
   * Whether Paseo lists OpenCode as available, read at most once a minute. A failed read keeps the last good
   * answer and must not break the whole state view. Only the menu entry uses this; the fork checks again itself.
   */
  private async openCodeAvailable(paseo: PaseoApi): Promise<boolean> {
    if (this.openCodeCache && Date.now() - this.openCodeCache.at < OPENCODE_AVAILABLE_MS) return this.openCodeCache.available;
    try {
      const result = await paseo.providers.listAvailable();
      if (result.error) throw new Error(result.error);
      const available = Boolean(result.providers?.some((entry) => entry.provider === OPENCODE_PROVIDER && entry.available));
      this.openCodeCache = { at: Date.now(), available };
      return available;
    } catch {
      return this.openCodeCache?.available ?? false;
    }
  }

  /** Whether running agents can change accounts right away: through the host's own reopen, or the CLI. */
  private async canReopen(paseo: PaseoApi | null): Promise<boolean> {
    return hostCanReload(paseo) || (await this.reopener.locate()) !== null;
  }

  /** Agents with a live session: the given ones (looked up fresh), or every one. */
  private async liveAgents(paseo: PaseoApi, agentIds?: readonly string[]): Promise<AgentInfo[]> {
    const agents = agentIds
      ? (await Promise.all(agentIds.map((agentId) => agentInfo(paseo, agentId)))).filter((agent): agent is AgentInfo => agent !== null)
      : await this.cachedAgents(paseo);
    return agents.filter((agent) => !agent.archived && isLive(agent.status));
  }

  /**
   * Writes an agent's ID into its own metadata (see `AGENT_METADATA_KEY`), once. The Account
   * control in the agent's composer reads it from there, having no other way to tell which agent
   * it belongs to. Until an agent from before this has opened a session, its account button stays.
   */
  private nameAgent(paseo: PaseoApi, agentId: string): void {
    if (this.naming.has(agentId)) return;
    this.naming.add(agentId);
    const agent = paseo.agents.ref(agentId) as unknown as { setMetadata?(patch: Record<string, string>): Promise<unknown> };
    const failed = (error: unknown) => {
      this.unnamed.add(agentId);
      log(`could not write ${agentId}'s ID to its metadata; its account button stays above the message box`, error);
    };
    if (typeof agent.setMetadata !== "function") return failed(new Error("this Paseo SDK has no setMetadata"));
    void agent.setMetadata({ [AGENT_METADATA_KEY]: agentId }).catch(failed);
  }

  /** Remembers the model Paseo reports; one it doesn't report leaves what's known (see `rememberScope`). */
  private noteModel(agent: AgentInfo): void {
    if (agent.model) this.agentModels.set(agent.id, agent.model);
    else if (!this.agentModels.has(agent.id)) this.agentModels.set(agent.id, null);
  }

  /** The agent's model: known, else looked up once. A lookup that fails says null and isn't remembered. */
  private async modelOf(paseo: PaseoApi, agentId: string): Promise<string | null> {
    if (this.agentModels.has(agentId)) return this.agentModels.get(agentId) ?? null;
    const info = await agentInfo(paseo, agentId);
    if (!info) return null;
    this.noteModel(info);
    return this.agentModels.get(agentId) ?? null;
  }

  /** An agent whose model Paseo doesn't report is taken to run the model whose limit it just hit. */
  private rememberScope(agentId: string, scope: string): void {
    const known = this.agentModels.get(agentId);
    if (!known || known.toLowerCase() === "default") this.agentModels.set(agentId, scope);
  }

  /**
   * The open agents, read again after `AGENT_LIST_MS`. Paseo 0.23 and later list a caller only the
   * agents in its scope, so the list kept is the plugin's own, and a caller's is read each time. On an
   * older Paseo every connection is the plugin's.
   */
  private cachedAgents(paseo: PaseoApi): Promise<AgentInfo[]> {
    const kept = !this.own || paseo === this.own;
    if (kept && this.agentCache && Date.now() - this.agentCache.at < AGENT_LIST_MS) return this.agentCache.agents;
    const agents = listAgents(paseo, false).then((result) => {
      for (const agent of result.agents) {
        this.agentModes.set(agent.id, agent.modeId);
        this.noteModel(agent);
      }
      return result.agents;
    });
    if (!kept) return agents;
    this.agentCache = { at: Date.now(), agents };
    agents.catch(() => {
      this.agentCache = null;
    });
    return agents;
  }

  private async warnings(): Promise<string[]> {
    const warnings: string[] = [];
    const state = await this.store.read();
    for (const family of FAMILIES) {
      const availability = this.availability.get(family);
      // An optional provider (Pi, Grok, Cursor, Muse) is only missed once an account of it was added.
      if (OPTIONAL[family] && !state.accounts.some((account) => account.family === family && account.kind === "managed")) continue;
      if (availability && !availability.ok) {
        warnings.push(
          `${PROVIDER_NAME[family]} isn't installed where the daemon can run it${availability.detail ? ` (${availability.detail})` : ""}. Install it to add ${FAMILY_LABEL[family]} accounts.`,
        );
      }
    }
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY) {
      warnings.push(
        "The daemon's environment sets a Claude API key or token. Agents on your CLI login use it; agents on added accounts use their own sign-in.",
      );
    }
    if (process.env.CODEX_ACCESS_TOKEN) {
      warnings.push("The daemon's environment sets CODEX_ACCESS_TOKEN. Codex agents on your CLI login use it instead of a ChatGPT sign-in.");
    }
    // Only once Grok is on the Accounts screen (its CLI login registered or an account of it added), like `shownFamilies`.
    const grokSignIn = process.env.GROK_AUTH_PROVIDER_COMMAND || (process.env.GROK_OIDC_ISSUER && process.env.GROK_OIDC_CLIENT_ID);
    if (grokSignIn && state.accounts.some((account) => account.family === "grok")) {
      warnings.push(
        "The daemon's environment sets a Grok sign-in (GROK_AUTH_PROVIDER_COMMAND, or GROK_OIDC_ISSUER and GROK_OIDC_CLIENT_ID). Grok agents on your CLI login use it; added Grok accounts don't, so one that can only sign in that way may fail to sign in or stay signed in.",
      );
    }
    // Only once Cursor is on the Accounts screen (its CLI login registered or an account of it added), like `shownFamilies`.
    const cursorLogin = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"].filter((key) => process.env[key]);
    if (cursorLogin.length > 0 && state.accounts.some((account) => account.family === "cursor")) {
      const it = cursorLogin.length > 1 ? "them" : "it";
      warnings.push(
        `The daemon's environment sets ${cursorLogin.join(" and ")}. Cursor agents on your CLI login use ${it}, and cursor-agent saves ${it} as that login; added Cursor accounts don't.`,
      );
    }
    // Only once Muse is on the Accounts screen (its CLI login registered or an account of it added), like `shownFamilies`.
    if (process.env.META_API_KEY && state.accounts.some((account) => account.family === "muse")) {
      warnings.push("The daemon's environment sets META_API_KEY. Muse agents on your CLI login use it instead of a Meta sign-in; added Muse accounts don't.");
    }
    if (!(await this.canReopen(this.paseo))) {
      warnings.push(
        "Paseo's command-line tool wasn't found, so running agents change accounts the next time their session starts instead of right away.",
      );
    }
    return warnings;
  }

  // ------------------------------------------------------------------ RPC: accounts

  /** Picks (or clears) the account the next new agent of its family starts on, for NEXT_PICK_MS. */
  async setNextAgent(accountId: string, enabled: boolean): Promise<{ until: string | null }> {
    const account = findAccount(await this.store.read(), accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (enabled && !account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    if (enabled && account.disabled) throw new Error(`${account.label} is disabled. Enable it first.`);
    const until = enabled ? new Date(Date.now() + NEXT_PICK_MS).toISOString() : null;
    await this.store.update((draft) => {
      draft.nextAgent ??= { claude: null, codex: null, pi: null };
      if (enabled) draft.nextAgent[account.family] = { accountId: account.id, until: until! };
      else if (draft.nextAgent[account.family]?.accountId === account.id) draft.nextAgent[account.family] = null;
    });
    console.log(`[ZeroSub] next new ${account.family} agent: ${enabled ? account.label : "back to the default"}`);
    return { until };
  }

  /** Makes an account the default. Moving agents can outlast the RPC: see `answerBy`. */
  async setDefault(paseo: PaseoApi, accountId: string, permissions?: readonly string[]): Promise<ReopenSummary> {
    const replyBy = Date.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const account = findAccount(await this.store.read(), accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    if (account.disabled) throw new Error(`${account.label} is disabled. Enable it before making it the default.`);
    const movable = this.canMoveInPlace(account.family);
    if (!movable) await this.pinThreads(paseo, account.family);
    // Conversations that can't move (Codex threads) are pinned, so this only moves portable/transferable ones.
    let agentIds: string[] | undefined;
    let previous: string | null = null;
    this.pinning += 1;
    try {
      await this.store.update((draft) => {
        previous = draft.defaults[account.family] ?? null;
        draft.defaults[account.family] = account.id;
        // Release legacy `"thread"` auto-pins on Antigravity so existing agents follow the new default.
        // A gateway's chats stay on their gateway (see `chooseAccount`): only sign-ins' pins go.
        if (account.family === "antigravity" && this.prefs.moveAgentsOnDefaultChange) {
          for (const [id, binding] of Object.entries(draft.bindings)) {
            const pinned = findAccount(draft, binding.accountId);
            if (binding.source === "thread" && pinned?.family === "antigravity" && pinned.auth !== "api") {
              delete draft.bindings[id];
            }
          }
        }
        // Explicitly choosing an Antigravity default can pair entries added before identity was available.
        const target = account.family === "antigravity" ? findAccount(draft, account.id) : undefined;
        const peer = target && subscriptionLoginPeer(draft, target);
        if (target?.signedIn && !target.disabled && peer?.signedIn) preferSubscriptionLogin(draft, target, peer, this.adapters[account.family].portable);
      });
      if (movable && !this.prefs.moveAgentsOnDefaultChange) {
        // The new default is for what comes next: open agents stay on the account they run on. If they
        // can't be kept, the old default comes back, or alignment would move them all to the new one.
        const { kept, moving } = await this.keepOpenAgents(paseo, account.family, account.id, previous).catch(async (error: unknown) => {
          await this.store.update((draft) => {
            if (draft.defaults[account.family] === account.id) draft.defaults[account.family] = previous;
          });
          throw error;
        });
        console.log(`[ZeroSub] ${account.label} is the default now; ${kept} open agent(s) stay on their account`);
        // Agents that can't stay where they are move as they would with the switch on; nothing else does.
        agentIds = moving;
      }
    } finally {
      this.pinning -= 1;
    }
    if (agentIds?.length === 0) return emptySummary();
    const summary = emptySummary();
    // Nothing else finishes these moves: alignment leaves agents on an account that still works.
    const options = { summary, reach: this.reach(paseo, permissions), ahead: true };
    return this.answerBy(replyBy, this.reconcile(paseo, "default", agentIds, undefined, options), summary);
  }

  /**
   * Sets an account aside for a while, or brings it back. A disabled account stays signed in, but
   * nothing is routed to it: its agents move to the next account now (busy ones after their turn)
   * and return when it's enabled again. ChatGPT conversations can't change accounts, so the ones
   * already on it stay there; `stayed` counts them.
   */
  async setAccountEnabled(paseo: PaseoApi, accountId: string, enabled: boolean, permissions?: readonly string[]): Promise<ReopenSummary & { stayed: number }> {
    const replyBy = Date.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.disabled === !enabled) return { ...emptySummary(), stayed: 0 };
    if (!enabled && account.family === "pi") {
      // No Pi account stands in for another (each may be billed), so a disabled one would still be used.
      throw new Error("Pi accounts can't be disabled. Make another one the default, or pick another for its agents, or remove it.");
    }
    if (!enabled && !mostAvailable(state, account.family, (id) => this.usage.get(id), Date.now(), new Set([account.id]), this.prefs.paidApiFallback)) {
      // Routing only stands in a usable account for a disabled one. Without one, its
      // agents and new ones would stay on it, or quietly fall back to the CLI login.
      const others = accountsOf(state, account.family).some((other) => other.id !== account.id && other.signedIn && !other.disabled);
      throw new Error(
        others
          ? `${account.label}'s agents would have nowhere to go: your other ${FAMILY_LABEL[account.family]} accounts are at their limit. Wait for one to reset, or add or enable another account first.`
          : `${account.label} is the only ${FAMILY_LABEL[account.family]} account in use. Add or enable another one first.`,
      );
    }
    await this.store.update((draft) => {
      const target = findAccount(draft, accountId);
      if (!target) return;
      const peer = subscriptionLoginPeer(draft, target);
      if (enabled && peer && !peer.disabled && !target.signedIn) {
        throw new Error(`Sign in to ${target.label} before switching away from ${peer.label}.`);
      }
      target.disabled = !enabled;
      delete target.pausedFor;
      if (enabled && target.signedIn && peer) preferSubscriptionLogin(draft, target, peer, this.adapters[target.family].portable);
      if (!enabled) dropNextPick(draft, target);
    });
    console.log(`[ZeroSub] ${account.label} is ${enabled ? "enabled" : "disabled"}`);
    let stayed = 0;
    if (!enabled && !this.canMoveInPlace(account.family)) {
      // Threads with history can't move, so they stay whatever reconciling does.
      const families = await this.families.resolve(paseo);
      const latest = await this.store.read();
      const agents = await listAgents(paseo, false).then(
        (result) => result.agents,
        (error: unknown) => {
          log(`could not count the ChatGPT conversations that stay on ${account.label}`, error);
          return [];
        },
      );
      stayed = agents.filter(
        (agent) =>
          families[agent.provider] === account.family &&
          agent.hasHistory &&
          this.targetFor(latest, agent.id, account.family, this.runningOn(latest, agent.id, account.family)) === accountId,
      ).length;
    }
    const summary = emptySummary();
    // Alignment moves agents off a disabled account by itself, but none back to an enabled one.
    const options = { summary, reach: this.reach(paseo, permissions), ahead: enabled };
    const moved = await this.answerBy(replyBy, this.reconcile(paseo, enabled ? "enabled" : "disabled", undefined, undefined, options), summary);
    return { ...moved, stayed };
  }

  /**
   * Pins every existing agent of a non-portable provider to the account it runs on now, before the
   * default changes. Agents that haven't opened a session since ZeroSub was installed have no pin yet.
   */
  private async pinThreads(paseo: PaseoApi, family: Family): Promise<void> {
    const families = await this.families.resolve(paseo);
    const { agents } = await listAgents(paseo, true);
    const state = await this.store.read();
    const current = defaultAccount(state, family);
    const unpinned = agents.filter((agent) => families[agent.provider] === family && !state.bindings[agent.id]);
    if (!current || unpinned.length === 0) return;
    const at = new Date().toISOString();
    await this.store.update((draft) => {
      for (const agent of unpinned) {
        if (draft.bindings[agent.id]) continue;
        // A thread lives where its session ran: the CLI login when ZeroSub never routed it.
        const accountId = this.runningOn(draft, agent.id, family) ?? (family === "antigravity" ? undefined : current.id);
        if (accountId) draft.bindings[agent.id] = { accountId, source: "thread", at };
      }
    });
  }

  /**
   * Pins each open agent that follows the default to the account it runs on, so the new default
   * doesn't move it, now or when it next opens. Runs once the new default is in place, so an agent
   * that opened under the old one just before is kept too, even if its session was still being
   * routed. Agents already on the new default keep following it. An account that's gone, signed
   * out, disabled or at its limit is no place to keep work, so those agents come back in `moving`.
   * One on a paid stand-in (Bedrock) is kept there as the user's pick when that was the old default
   * (`previous`), which they chose; otherwise it was only standing in, and an "auto" binding there
   * lets it go once a subscription account can take it (see `chooseAccount`).
   */
  private async keepOpenAgents(
    paseo: PaseoApi,
    family: Family,
    newDefault: string,
    previous: string | null = null,
  ): Promise<{ kept: number; moving: string[] }> {
    // A session being routed may have gone by the old default: let it record where it opens first.
    if (this.routing.size > 0) await withTimeout(Promise.allSettled(this.routing.keys()), ROUTING_WAIT_MS);
    const families = await this.families.resolve(paseo);
    const open = (await listAgents(paseo, false)).agents.filter(
      (agent) => families[agent.provider] === family && !agent.archived && isLive(agent.status),
    );
    let kept = 0;
    const moving: string[] = [];
    if (open.length === 0) return { kept, moving };
    // This listing is fresh, so it is also where the agents' models are read from.
    for (const agent of open) this.noteModel(agent);
    const now = Date.now();
    const at = new Date(now).toISOString();
    await this.store.update((draft) => {
      // Where these open isn't recorded yet, and a session routed now goes by the new default.
      const routing = new Set(this.routing.values());
      for (const agent of open) {
        if (routing.has(agent.id)) continue;
        // An agent with an account of its own never followed the default.
        if (findAccount(draft, draft.bindings[agent.id]?.accountId)?.family === family) continue;
        // Still starting, and not routed yet: it will be, by the new default.
        if (agent.status === "initializing" && !draft.sessions[agent.id]) continue;
        const current = findAccount(draft, this.runningOn(draft, agent.id, family));
        if (!current || current.family !== family || !isUsable(current, now, this.agentModels.get(agent.id), this.usage.get(current.id))) moving.push(agent.id);
        else if (current.id !== newDefault) {
          // "auto", like a limit switch, so the account button still offers "Follow default". On a paid
          // stand-in it wasn't on by the old default, it's there only because every subscription was out:
          // also when paid fallback opened its session there and the setting has been turned off since.
          const session = draft.sessions[agent.id];
          const standIn = isPaidStandIn(current, this.prefs.paidApiFallback) || (session?.standIn === true && session.accountId === current.id);
          draft.bindings[agent.id] =
            standIn && current.id === previous
              ? { accountId: current.id, source: "user", at }
              : { accountId: current.id, source: "auto", at, ...(standIn ? { standIn: true as const } : {}) };
          kept += 1;
        }
      }
    });
    return { kept, moving };
  }

  async clearLimit(accountId: string): Promise<void> {
    const state = await this.store.update((draft) => {
      const now = Date.now();
      const account = findAccount(draft, accountId);
      if (!account) return;
      const usage = this.usage.get(accountId);
      if (accountQuotaCeilingHit(account, usage, now)) throw new Error("Raise the quota maximum before marking this account available.");
      const activeScopes = Object.keys(account.modelLimits ?? {}).filter((scope) => Date.parse(account.modelLimits[scope]!.until) > now);
      if (!isLimited(account, now) && activeScopes.length > 0 && activeScopes.every((scope) => !!quotaCeilingHit(account, usage, now, scope))) {
        throw new Error("Raise the quota maximum before marking this account available.");
      }
      for (const slot of [account, ...sameSubscription(draft, account)]) {
        slot.limitedUntil = null;
        slot.limitKind = null;
        slot.modelLimits = {};
      }
    });
    if (!findAccount(state, accountId)) throw new Error("That account no longer exists.");
    void this.refreshUsage(accountId, true).catch(() => undefined);
  }

  /**
   * Moves one agent to an account, or back to following the default. With automatic switching on,
   * an account at its limit is refused, since the agent would be moved straight off it. A failover
   * under way finishes first; the agent then moves to the account picked here. With `allowLimited`,
   * an account at a provider limit is taken too, and the agent stays on it while it's limited (see
   * `Binding`); a quota maximum still refuses it. Only agents that move in place take the flag.
   */
  async setAgentAccount(
    paseo: PaseoApi,
    agentId: string,
    accountId: string | null,
    options: { allowLimited?: boolean; permissions?: readonly string[] } = {},
  ): Promise<ReopenSummary> {
    const replyBy = Date.now() + REPLY_WAIT_MS;
    const allowLimited = options.allowLimited === true;
    if (allowLimited && !accountId) throw new Error("Name the account to keep the agent on.");
    this.attach(paseo);
    const info = await lookUpAgent(paseo, agentId);
    if (!info) throw new Error("That agent is no longer available.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family) throw new Error(`${info.provider} agents don't use Claude, ChatGPT, Grok, Cursor or Muse subscription accounts.`);
    const adapter = this.adapters[family];
    const state = await this.store.read();
    const target = accountId ? findAccount(state, accountId) : defaultAccount(state, family);
    if (!target || target.family !== family) throw new Error("That account can't be used with this agent.");
    if (!target.signedIn) throw new Error(`${target.label} is signed out. Sign it in first.`);
    // An agent of an entry with a config folder of its own runs only on an account signed in there (see `scopedState`).
    const main = family === "claude" ? (this.agentMains.get(agentId) ?? claudeMainOf(info.provider)) : null;
    if (main && accountId && (await this.checkScopeSignIns(main, state)).has(target.id)) {
      throw new Error(
        target.auth === "api"
          ? `${target.label} sends its key over plain http://, and in ${shownPath(main)} it would go through a proxy that could read it.`
          : `${target.label} isn't signed in for ${shownPath(main)} yet. Sign it in for that folder from its card first.`,
      );
    }
    if (accountId && target.disabled) throw new Error(`${target.label} is disabled. Enable it in Accounts first.`);
    // A thread that can't move in place is handed off to a new agent instead, which a pin past the
    // limit couldn't follow: refused rather than ignored.
    if (allowLimited && !this.canMoveInPlace(family)) throw new Error(`${FAMILY_LABEL[family]} agents can't be kept on an account past its limit.`);
    if (accountId && this.prefs.autoSwitch) {
      const now = Date.now();
      if (!allowLimited && isLimited(target, now)) throw new Error(limitedPick(target.label));
      // Only a limit of this agent's own model refuses it; another model's leaves the account open.
      const model = await this.modelOf(paseo, agentId);
      // A quota maximum is the user's own ceiling, so `allowLimited` doesn't lift it.
      if (this.atQuotaCeiling(state, target.id, now, model)) throw new Error(`${target.label} reached its quota maximum. Raise it in Accounts or pick another account.`);
      const scope = Object.entries(target.modelLimits).find(([name, limit]) => Date.parse(limit.until) > now && scopeCoversModel(name, model))?.[0];
      if (scope && !allowLimited) throw new Error(limitedModelPick(target.label, scope));
    } else if (accountId && this.promptHook && this.atQuotaCeiling(state, target.id, Date.now(), await this.modelOf(paseo, agentId))) {
      // With switching off, a maximum refuses prompts instead (see `checkPromptQuota`): every one
      // there would be refused, a ChatGPT hand-off's to its new tab too.
      throw new Error(`${target.label} reached its quota maximum. Raise it in Accounts or pick another account.`);
    }
    const on = await this.reach(paseo, options.permissions)(agentId);
    if (!on) throw new Error("Your Paseo account isn't allowed to change this agent.");
    // Someone picked its account (or pinned it past the limit): it's theirs to carry on now, not
    // ZeroSub's once an account has room (see `resumeWaiting`).
    await this.forgetWait(agentId);

    if (!adapter.portable && !(family === "antigravity" && !accountId)) {
      if (info.status === "running" || info.status === "initializing") {
        throw new Error("This agent is working right now. Wait for its turn to finish, then switch.");
      }
      if (info.hasHistory) {
        const current = family === "antigravity"
          ? (isLive(info.status)
              ? this.runningOn(state, agentId, family)
              : (state.sessions[agentId]?.accountId ?? state.bindings[agentId]?.accountId ?? this.targetFor(state, agentId, family, undefined)))
          : this.nonPortableOwner(state, agentId, family);
        if (current === target.id) {
          if (family === "antigravity") {
            await this.store.update((draft) => {
              draft.bindings[agentId] = {
                accountId: target.id,
                source: "user",
                at: new Date().toISOString(),
                ...(allowLimited ? { allowLimited: true as const } : {}),
              };
            });
          }
          return emptySummary();
        }
        if (!HAND_OFF[family]) throw new Error(stays(family, findAccount(state, current)?.label ?? null));
        const from = findAccount(state, current)?.label ?? null;
        const handoff = this.withSwitch(agentId, async (): Promise<ReopenSummary> => {
          const original = findAccount(state, current);
          const switched = family === "antigravity" && (original || info.status === "closed")
            ? await this.switchAntigravityInPlace(on, agentId, original, target, "user", allowLimited)
            : false;
          if (switched) {
            await this.appendRow(on, agentId, {
              family, from, to: target.label, reason: "manual", resetsAt: null,
              continued: false, continuedIn: null, toFamily: null, toProvider: null,
              outcome: "switched", sameConversation: true, detail: null, at: new Date().toISOString(),
            });
            return switched === "reopened" ? { ...emptySummary(), reopened: [agentId] } : emptySummary();
          }
          const continuation = await this.continueElsewhere(
            on,
            agentId,
            target,
            `you moved the work to your ${FAMILY_LABEL[family]} account "${target.label}"`,
            undefined,
            "user",
          );
          await this.appendRow(on, agentId, {
            family,
            from,
            to: target.label,
            reason: "manual",
            resetsAt: null,
            continued: true,
            continuedIn: continuation,
            toFamily: null,
            toProvider: null,
            outcome: "continued",
            detail: null,
            at: new Date().toISOString(),
          });
          return { ...emptySummary(), continuedIn: continuation };
        });
        if (await settles(handoff, replyBy - Date.now())) return handoff;
        // Creating the other tab outlasts the RPC: it finishes in the background, and says if it can't.
        handoff.catch(async (error: unknown) => {
          log(`could not continue ${agentId} on ${target.label}`, error);
          await this.appendRow(on, agentId, {
            family,
            from,
            to: target.label,
            reason: "manual",
            resetsAt: null,
            continued: false,
            continuedIn: null,
            toFamily: null,
            toProvider: null,
            outcome: "stayed",
            detail: `Couldn't continue on ${target.label}: ${describe(error)}`,
            at: new Date().toISOString(),
          });
        });
        return { ...emptySummary(), pending: [agentId] };
      }
    }

    await this.store.update((draft) => {
      if (accountId) {
        draft.bindings[agentId] = {
          accountId,
          source: this.canMoveInPlace(family) ? "user" : "thread",
          at: new Date().toISOString(),
          ...(allowLimited ? { allowLimited: true as const } : {}),
        };
      } else delete draft.bindings[agentId];
    });
    const summary = emptySummary();
    return this.answerBy(replyBy, this.reconcile(on, "manual", [agentId], undefined, { summary }), summary);
  }

  async setQuotaCeiling(accountId: string, windowId: string, percent: number): Promise<void> {
    if (!this.usage.get(accountId)?.windows.some((window) => window.id === windowId)) {
      throw new Error("That usage window is no longer available.");
    }
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      const ceilings = { ...account.quotaCeilings };
      if (percent === 100) delete ceilings[windowId];
      else ceilings[windowId] = percent;
      account.quotaCeilings = ceilings;
    });
    if (this.paseo) void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
  }

  /** Compare and write under the store lock so a stale drag or Undo cannot erase a newer edit. */
  async reorderAccounts(family: Family, expected: OrderEntry[], orderedIds: string[]): Promise<void> {
    await this.store.update((draft) => {
      // The view can omit an unused, signed-out CLI login. Never omit a numbered account.
      const accounts = inOrder(accountsOf(draft, family).filter((entry) => {
        if (entry.auth === "api") return false;
        if (hiddenLogin(entry)) return expected.some((item) => item.id === entry.id);
        return true;
      }));
      if (!isDeepStrictEqual(orderSnapshot(accounts), expected)) {
        throw new Error("The accounts changed. Check their order and try again.");
      }
      if (family === "pi" || orderedIds.length > 9 || new Set(orderedIds).size !== orderedIds.length ||
          orderedIds.some((id) => !accounts.some((entry) => entry.id === id))) {
        throw new Error("Invalid account order.");
      }
      for (const account of accounts) {
        const index = orderedIds.indexOf(account.id);
        if (index < 0) delete account.priority;
        else account.priority = index + 1;
      }
    });
  }

  async setPriority(accountId: string, priority: number | null): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      if (account.family === "pi" || account.auth === "api") {
        if (priority !== null) throw new Error("This account cannot be ordered.");
        delete account.priority;
        return;
      }
      moveAccount(accountsOf(draft, account.family), account, priority);
    });
  }

  async setCodexFastUntil(paseo: PaseoApi, accountId: string, until: string): Promise<void> {
    if (until && (!takesAgentMetadata(paseo) || !(paseo.providers as CodexSpeedCatalog | undefined)?.listControls)) {
      throw new Error("Temporary Fast mode needs Paseo 0.16 or later.");
    }
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      if (account.family !== "codex" || account.auth !== "subscription" || account.plan === "API key") {
        throw new Error("Fast mode needs a ChatGPT subscription.");
      }
      if (until) account.codexFastUntil = until;
      else delete account.codexFastUntil;
    });
    this.attach(paseo);
    this.checkCodexSpeed(true);
    if (until) void this.refreshUsage(accountId, true).catch((error: unknown) => log("could not refresh ChatGPT usage for Fast mode", error));
  }

  /** The background work a reopen would end, or null when there's none (work the daemon owns doesn't count). */
  private async workingInBackground(paseo: PaseoApi, info: AgentInfo): Promise<{ listed: ListedWork[] | null; jobs: BackgroundJob[] } | null> {
    if (!hasBackgroundWork(info)) return null;
    const listed = await workAReopenEnds(paseo, info.id);
    if (listed !== null && listed.length === 0) return null;
    return { listed, jobs: describeWork(listed, info.backgroundWork) };
  }

  /**
   * Moves one agent, between turns, to `accountId` before its own account is at its limit (see the
   * RPC). It's an automatic move, as after a limit: the binding is `auto`, the timeline says why, and
   * the guards are the same. Automatic switching on, a subscription account of the agent's provider
   * that routing could put it on by itself, a live agent whose conversation can move, not one the
   * user pinned, and the switch guard.
   *
   * Nothing is written until the agent can move now: a running turn or background work answers
   * `waiting` (retry later), and a reload that doesn't land puts the binding back. The answer comes
   * within `REPLY_WAIT_MS`; a reload that outlasts it answers `pending` and finishes on its own.
   */
  async moveBeforeLimit(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    options: { stopBackgroundWork?: boolean; permissions?: readonly string[] } = {},
  ): Promise<MoveBeforeLimitReply> {
    const replyBy = Date.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const stopWork = options.stopBackgroundWork === true;
    let liveOn: string | null = null;
    const reply = (outcome: MoveBeforeLimitReply["outcome"], reason: MoveBeforeLimitReason | null, detail: string | null, more: Partial<MoveBeforeLimitReply> = {}): MoveBeforeLimitReply =>
      ({ outcome, reason, retryable: RETRYABLE_MOVE_REASONS.has(reason), accountId: liveOn, detail, waitingFor: null, backgroundWork: [], stopped: [], ...more });
    const waitTurn = (stopped: BackgroundJob[] = []) =>
      reply("waiting", "busy_turn", "It's in a turn. Ask again once it ends.", { waitingFor: "turn", stopped });
    const waitWork = (jobs: BackgroundJob[], stopped: BackgroundJob[] = []) =>
      reply("waiting", "background_work", "It has background work running. Ask again once it ends, or with stopBackgroundWork.", { waitingFor: "background", backgroundWork: jobs, stopped });

    if (!this.prefs.autoSwitch) return reply("refused", "auto_switch_off", "Automatic switching is off.");
    const info = await agentInfo(paseo, agentId);
    if (!info || info.archived || info.status === "closed") return reply("refused", "not_open", "The agent isn't open.");
    const on = await this.reach(paseo, options.permissions)(agentId);
    if (!on) return reply("refused", "not_allowed", "The caller isn't allowed to change this agent.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family || !this.canMoveInPlace(family)) return reply("refused", "unsupported_provider", "This agent's conversation can't change accounts in place.");
    const state = await this.store.read();
    const current = this.runningOn(state, agentId, family);
    liveOn = current ?? null;
    const target = findAccount(state, accountId);
    const now = Date.now();
    // A limit of one model's window rules an account out only for agents on that model.
    await withTimeout(this.modelOf(paseo, agentId), 3_000);
    // Only where routing could move the agent by itself: no API key or paid stand-in, under every quota maximum.
    if (!target || target.family !== family || !canStandIn(target, now, this.agentModels.get(agentId), this.usage.get(target.id)) || isPaidStandIn(target, this.prefs.paidApiFallback)) {
      return reply("refused", "ineligible_target", "That account can't take it now.");
    }
    if (current === target.id) return reply("already", null, null);
    // As in `setAgentAccount`: routing would pass over one its config folder of its own takes as signed
    // out, so it's refused before any work is stopped or the agent reloaded for it.
    const main = family === "claude" ? (this.agentMains.get(agentId) ?? claudeMainOf(info.provider)) : null;
    if (main && (await this.checkScopeSignIns(main, state)).has(target.id)) {
      return reply("refused", "ineligible_target", `${target.label} isn't signed in for ${shownPath(main)}.`);
    }
    if (state.bindings[agentId]?.source === "user") return reply("refused", "user_pinned", "It stays on the account picked for it.");
    if (busy(info)) return waitTurn();
    let work = await this.workingInBackground(paseo, info);
    if (work && !stopWork) return waitWork(work.jobs);
    if (!this.switchGuard.allows(agentId, now)) return reply("refused", "switch_guard", "It changed accounts too often just now.");
    const release = this.tryClaim(agentId);
    if (!release) return reply("refused", "in_progress", "It's changing accounts already.");
    let handedOff = false;
    try {
      // Stop what Paseo can stop, within the time left to answer; the reload ends the rest.
      const stopped: BackgroundJob[] = [];
      const handle = work ? backgroundWorkOf(paseo, agentId) : null;
      for (const item of work?.listed ?? []) {
        if (!item.canStop || !handle) continue;
        const left = replyBy - Date.now() - RELOAD_RESERVE_MS;
        if (left <= 0) break;
        const done = await handle.stop(item, { timeout: Math.min(STOP_WORK_MS, left) }).then(() => true, (error: unknown) => {
          log(`stopping background work of ${agentId} failed`, error);
          return false;
        });
        if (done) stopped.push(describeJob(item));
      }
      // Stopping takes a while: a turn may have started, or new work, which the reload would cut short.
      const fresh = await agentInfo(paseo, agentId);
      if (!fresh || fresh.archived || fresh.status === "closed") return reply("refused", "not_open", "The agent isn't open.", { stopped });
      if (busy(fresh)) return waitTurn(stopped);
      work = await this.workingInBackground(paseo, fresh);
      const unstoppable = (work?.listed ?? []).filter((item) => !item.canStop);
      // Left running: work it couldn't stop in time, or new work. Work Paseo can't stop is ended by the reload.
      if (work && (!stopWork || (work.listed !== null && work.listed.length > unstoppable.length))) {
        return waitWork(work.jobs, stopped);
      }
      const ended = [...stopped, ...(work ? (work.listed === null ? work.jobs : unstoppable.map(describeJob)) : [])];

      const seen = state.bindings[agentId];
      let wrote: Binding | undefined;
      await this.store.update((draft) => {
        if (!sameBinding(draft.bindings[agentId], seen)) return;
        wrote = { accountId: target.id, source: "auto", at: new Date().toISOString() };
        draft.bindings[agentId] = wrote;
      });
      if (!wrote) {
        const picked = (await this.store.read()).bindings[agentId]?.source === "user";
        return picked
          ? reply("refused", "user_pinned", "It stays on the account picked for it.", { stopped })
          : reply("refused", "in_progress", "It's changing accounts already.", { stopped });
      }
      const pinned = wrote;
      /** Puts the binding back as it was, unless something else changed it since. */
      const restore = async () => {
        await this.store.update((draft) => {
          if (!sameBinding(draft.bindings[agentId], pinned)) return;
          if (seen) draft.bindings[agentId] = seen;
          else delete draft.bindings[agentId];
        });
      };
      const row: SwitchRow = {
        family,
        from: findAccount(state, current)?.label ?? null,
        to: target.label,
        reason: "near_limit",
        resetsAt: null,
        continued: false,
        continuedIn: null,
        toFamily: null,
        toProvider: null,
        outcome: "switched",
        detail: ended.length > 0 ? `${ended.length === 1 ? "Its background job was" : `Its ${ended.length} background jobs were`} stopped to move it.` : null,
        at: new Date(now).toISOString(),
      };
      const hadDeferred = this.deferred.has(agentId);
      const move = (async (): Promise<MoveBeforeLimitReply> => {
        try {
          // Background work was dealt with above; a turn that starts now still holds the reload back.
          const result = await this.reopenAgent(on, agentId, { unattended: !stopWork });
          const after = await this.store.read();
          liveOn = this.runningOn(after, agentId, family) ?? liveOn;
          if (result.outcome === "deferred") {
            // Nothing is left waiting: the caller asks again.
            if (!hadDeferred) this.deferred.delete(agentId);
            await restore();
            const latest = await agentInfo(on, agentId);
            const left = latest && !busy(latest) ? await this.workingInBackground(on, latest) : null;
            return left ? waitWork(left.jobs, stopped) : waitTurn(stopped);
          }
          if (result.outcome === "reopened" && liveOn === current) {
            // Routing kept it where it was: the account couldn't take it by the time it reopened.
            await restore();
            return reply("refused", "ineligible_target", `${target.label} couldn't take it by then, so it stayed where it was.`, { stopped: ended });
          }
          if (result.outcome === "reopened") {
            // Counted once it has changed accounts, wherever it landed.
            this.switchGuard.note(agentId, Date.now());
            this.notePlacement(liveOn ?? target.id, Date.now());
            // The plugin that moved it carries it on, so ZeroSub doesn't as well (see `resumeWaiting`).
            await this.forgetWait(agentId);
            await this.appendRow(on, agentId, await this.landed(row, agentId));
            if (liveOn === target.id) return reply("moved", null, null, { stopped: ended });
            const there = findAccount(after, liveOn)?.label ?? liveOn;
            return reply("refused", "landed_elsewhere", `It reopened on ${there ?? "another account"} instead: ${target.label} couldn't take it by then.`, { stopped: ended });
          }
          if (result.outcome === "failed" && result.timedOut) {
            // The reload may yet open: the binding stays, and the row says the move is still to come.
            // The plugin that moved it carries it on then, as one that landed (see above).
            await this.forgetWait(agentId);
            await this.noteOutcome(on, agentId, row, result);
            return reply("pending", null, "The reload is taking a while. The agent's timeline and zerosub.state say where it lands.", { stopped: ended });
          }
          await restore();
          if (result.outcome === "failed") return reply("refused", "reload_failed", `It couldn't be reopened on that account: ${result.error}`, { stopped });
          return reply("refused", "not_open", "The agent isn't open.", { stopped });
        } finally {
          release();
        }
      })();
      handedOff = true;
      if (await settles(move, replyBy - Date.now())) return move;
      move.catch((error: unknown) => log(`moving ${agentId} before the limit failed`, error));
      return reply("pending", null, "It's still moving. The agent's timeline and zerosub.state say where it lands.", { stopped: ended });
    } finally {
      if (!handedOff) release();
    }
  }

  async rename(accountId: string, label: string): Promise<void> {
    const state = await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      account.label = label;
      account.autoLabel = false;
    });
    if (!findAccount(state, accountId)) throw new Error("That account no longer exists.");
    // A Pi account's script is named after it.
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
  }

  /**
   * The conversations that keep `account` from being removed: started ones (a ChatGPT thread then
   * holds the account's encrypted reasoning) of a provider whose conversations can't move to another
   * account, running on it. Removing it would strand them. None for Claude and Pi: theirs move with their agents.
   */
  private async heldOn(paseo: PaseoApi, state: StoredState, account: StoredAccount, listed?: readonly AgentInfo[]): Promise<AgentInfo[]> {
    if (this.adapters[account.family].portable) return [];
    if (account.family === "antigravity" && this.antigravityMigrationTarget(state, account.id)) return [];
    const families = await this.families.resolve(paseo);
    const agents = listed ?? (await listAgents(paseo, false)).agents;
    return agents.filter((agent) => {
      if (agent.archived || families[agent.provider] !== account.family || !agent.hasHistory) return false;
      const owner = state.bindings[agent.id]?.accountId ?? state.sessions[agent.id]?.accountId;
      // When removing the last signed-in Antigravity account, closed default-following agents have no
      // binding or live session on record, yet their conversation DBs live in this account's home.
      return owner ? owner === account.id : account.family === "antigravity";
    });
  }

  /** The conversations that keep an account from being removed (see `heldOn`), for the Remove dialog to offer archiving them. */
  async heldConversations(paseo: PaseoApi, accountId: string): Promise<Array<{ agentId: string; title: string | null }>> {
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    return (await this.heldOn(paseo, state, account)).map((agent) => ({ agentId: agent.id, title: agent.title }));
  }

  /**
   * Archives the conversations among `wanted` that keep `account` from being removed, and returns the
   * ones it archived; `leftAlone` gets why it left any of the others. Their work stays in the user's files
   * and their history in Paseo. Archiving stops what an agent is doing, so one at work (see `atWork`)
   * is left alone, looked at once more right before. So is one with a sub-agent still open that isn't
   * being archived too, since Paseo archives sub-agents with it; sub-agents go first. It stops
   * starting more after `ARCHIVE_WAIT_MS`: the ones left still keep the account, for another try.
   */
  private async archiveHeld(paseo: PaseoApi, account: StoredAccount, wanted: ReadonlySet<string>, leftAlone: Map<string, string>): Promise<string[]> {
    const until = Date.now() + ARCHIVE_WAIT_MS;
    // Background ones too, which Paseo lists only when asked: it archives a background sub-agent with its parent all the same.
    const { agents } = await listAgents(paseo, false, true);
    const remaining = new Map((await this.heldOn(paseo, await this.store.read(), account, agents)).filter((agent) => wanted.has(agent.id)).map((agent) => [agent.id, agent]));
    const children = new Map<string, string[]>();
    for (const agent of agents) {
      if (agent.parentId && agent.parentId !== agent.id) children.set(agent.parentId, [...(children.get(agent.parentId) ?? []), agent.id]);
    }
    const archived: string[] = [];
    const gone = new Set<string>();
    const open = (agentId: string) => (children.get(agentId) ?? []).filter((child) => !gone.has(child));
    const archive = async (agentId: string): Promise<void> => {
      remaining.delete(agentId);
      try {
        const latest = await findAgent(paseo, agentId);
        if (latest === undefined) {
          leftAlone.set(agentId, "Paseo couldn't say what it's doing just now");
          return;
        }
        // Archived or gone meanwhile, it no longer keeps the account.
        if (latest === null || latest.archived) {
          gone.add(agentId);
          return;
        }
        const why = atWork(latest);
        if (why) {
          leftAlone.set(agentId, why);
          return;
        }
        await paseo.agents.ref(agentId).archive();
        archived.push(agentId);
        gone.add(agentId);
      } catch (error) {
        leftAlone.set(agentId, `it couldn't be archived (${describe(error).replace(/\.$/, "")})`);
      }
    };
    for (const agent of remaining.values()) {
      const why = atWork(agent);
      if (why) {
        leftAlone.set(agent.id, why);
        remaining.delete(agent.id);
      }
    }
    let late = false;
    while (remaining.size > 0 && !late) {
      // A sub-agent that stays open (not being archived, or left alone) keeps its parent too.
      const blocked = [...remaining.keys()].filter((agentId) => open(agentId).some((child) => !remaining.has(child)));
      for (const agentId of blocked) {
        leftAlone.set(agentId, SUBAGENTS_OPEN);
        remaining.delete(agentId);
      }
      if (blocked.length > 0) continue;
      const ready = [...remaining.keys()].filter((agentId) => open(agentId).length === 0);
      if (ready.length === 0) {
        // Parents of each other, which Paseo shouldn't allow: neither can go first.
        for (const agentId of remaining.keys()) leftAlone.set(agentId, SUBAGENTS_OPEN);
        break;
      }
      for (let start = 0; start < ready.length && !late; start += ARCHIVE_BATCH) {
        late = Date.now() >= until;
        if (!late) await Promise.all(ready.slice(start, start + ARCHIVE_BATCH).map(archive));
      }
    }
    if (archived.length > 0) console.log(`[ZeroSub] archived ${archived.length} conversation(s) that kept ${account.label} from being removed`);
    return archived;
  }

  /**
   * Removes an account. Moving its agents can outlast the RPC: see `answerBy`. `archive`: conversations
   * that keep it from being removed (see `heldConversations`) to archive first (see `archiveHeld`); one
   * not named there is never archived, and it still keeps the account.
   */
  async remove(
    paseo: PaseoApi,
    accountId: string,
    signOut = false,
    archive: readonly string[] = [],
    permissions?: readonly string[],
  ): Promise<{ affected: number; moves: ReopenSummary; archived: number }> {
    const replyBy = Date.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    let state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.kind === "main") {
      throw new Error("Your CLI login can't be removed here. Sign out with `claude auth logout`, `codex logout`, `grok logout`, `cursor-agent logout`, `muse logout`, Antigravity's /logout, or Pi's /logout instead.");
    }
    let archived: string[] = [];
    if (account.family === "antigravity" && account.home) {
      const dest = this.antigravityMigrationTarget(state, accountId);
      if (dest) {
        const migrated = await migrateAllAntigravityConversations(account.home, this.homeNow(dest));
        if (migrated.failed.length > 0) {
          throw new Error(`Could not move ${migrated.failed.length} Antigravity conversation(s) off ${account.label}. Wait for any active turn to finish and try again.`);
        }
      } else {
        const leftAlone = new Map<string, string>();
        if (archive.length > 0) {
          archived = await this.archiveHeld(paseo, account, new Set(archive), leftAlone);
          state = await this.store.read();
        }
        const held = await this.heldOn(paseo, state, account);
        if (held.length > 0) throw new Error(heldRefusal(account, held, archived.length, leftAlone));
      }
    } else if (!this.adapters[account.family].portable) {
      // These conversations can't move to another account, so removing theirs would strand them.
      const leftAlone = new Map<string, string>();
      if (archive.length > 0) {
        archived = await this.archiveHeld(paseo, account, new Set(archive), leftAlone);
        state = await this.store.read();
      }
      const held = await this.heldOn(paseo, state, account);
      if (held.length > 0) throw new Error(heldRefusal(account, held, archived.length, leftAlone));
    }
    const affected = Object.entries(state.sessions)
      .filter(([agentId, session]) => session.accountId === accountId && !archived.includes(agentId))
      .map(([agentId]) => agentId);
    // A home kept outside ZeroSub's own `homes/` (where added Claude and Pi accounts are kept) is the
    // user's: removing its account only takes it out of ZeroSub, and its folder, sign-in or key and
    // script stay. Asked to, it's signed out too, once nothing runs on it. A Pi or Claude API account's
    // sign-in is the key in its folder, which stays, so there's nothing to sign out.
    const kept = account.home !== null && !(await isOwnHome(account.home));
    const signsOut = kept && signOut && account.family !== "pi" && account.auth !== "api" && !(await reachesCliHome(account.home!));
    await this.store.update((draft) => {
      const removed = findAccount(draft, accountId);
      const peer = removed && subscriptionLoginPeer(draft, removed);
      if (removed && peer?.kind === "main" && peer.signedIn && peer.disabled && peer.pausedFor === removed.id) {
        peer.disabled = false;
        preferSubscriptionLogin(draft, peer, removed, this.adapters[peer.family].portable);
      }
      if (removed?.priority) moveAccount(accountsOf(draft, removed.family), removed, null);
      draft.accounts = draft.accounts.filter((entry) => entry.id !== accountId);
      for (const entry of draft.accounts) {
        if (entry.pausedFor === accountId) delete entry.pausedFor;
      }
      if (account.home && (!kept || signsOut)) {
        draft.cleanup[account.home] = { family: account.family, accountId, why: "removed", at: new Date().toISOString(), ...(signsOut ? { signOutOnly: true } : {}) };
      }
      for (const [agentId, binding] of Object.entries(draft.bindings)) {
        if (binding.accountId === accountId) delete draft.bindings[agentId];
      }
      if (draft.defaults[account.family] === accountId) draft.defaults[account.family] = null;
      dropNextPick(draft, account);
    });
    // A sign-in into it that's still going would otherwise add it back when it finishes.
    for (const login of this.logins.values()) {
      if (login.accountId === accountId && !login.finishedAt) await this.cancelLogin(login.id);
    }
    this.setUsage(accountId, null);
    this.egress.delete(accountId);
    if (isLastResort(account)) await this.apiUsage.forget(accountId).catch((error: unknown) => log(`could not forget ${account.label}'s token counts`, error));
    if (account.home && kept) {
      const what = signsOut ? "it's signed out once nothing runs on it, and its files and script stay" : "its files and script stay";
      console.log(`[ZeroSub] removed ${account.label} from ZeroSub only: ${account.home} isn't a folder ZeroSub made in ${homesDir()}; ${what}`);
    }
    // Its script is released rather than deleted when its home stays (see writeLaunchers).
    await this.refreshLaunchers(account.home && !kept ? [account.home] : []).catch((error: unknown) => log("could not write the shell launchers", error));
    // Idle agents move now and busy ones after their turn. The home is signed out and deleted by the
    // cleanup pass only once nothing runs on it any more.
    const summary = emptySummary();
    const options = { summary, reach: this.reach(paseo, permissions) };
    const moves = await this.answerBy(replyBy, this.reconcile(paseo, "removed", affected, new Map([[account.id, account.label]]), options), summary);
    // Not on the caller's connection, which may close before it's done.
    void this.cleanUpHomes(this.paseo ?? paseo).catch((error: unknown) => log("cleanup failed", error));
    return { affected: affected.length, moves, archived: archived.length };
  }

  // ------------------------------------------------------------------ Azure OpenAI accounts

  /**
   * Adds an Azure OpenAI account under ChatGPT (Codex): an endpoint and an API key, checked against
   * the endpoint first. A refused key (401/403) isn't saved; when the endpoint can't be reached the
   * account is saved anyway and `warning` says so. The key goes only to the home's `azure.json`, and
   * the account is marked `provider: "azure"`.
   */
  async addAzureAccount(input: { label: string; endpoint: string; key: string }): Promise<{ accountId: string; warning: string | null }> {
    const endpoint = normalizeAzureEndpoint(input.endpoint);
    const key = input.key.trim();
    if (!key) throw new Error("Enter the API key.");
    const identity = azureIdentity(endpoint, key);
    const duplicate = accountsOf(await this.store.read(), "codex").find((account) => account.identity === identity);
    if (duplicate) throw new Error(`That key and endpoint are already added as "${duplicate.label}".`);
    const check = await checkAzureKey(endpoint, key);
    if (!check.ok && check.fatal) throw new Error(check.message);

    const id = `codex-${randomBytes(6).toString("hex")}`;
    const home = join(homesDir(), id);
    this.creatingHomes.add(home);
    try {
      await this.store.update((draft) => {
        draft.cleanup[home] = { family: "codex", accountId: id, why: "unfinished", at: new Date().toISOString() };
      });
      await writeAzureAccount(home, { endpoint, key, prices: {} });
      await this.adapters.codex.prepareHome(home);
      await this.store.update((draft) => {
        const twin = accountsOf(draft, "codex").find((entry) => entry.identity === identity);
        if (twin) throw new Error(`That key and endpoint are already added as "${twin.label}".`);
        const account = newAccount({ id, family: "codex", kind: "managed", home, auth: "api", provider: "azure" });
        account.label = input.label.trim();
        account.autoLabel = false;
        account.identity = identity;
        account.plan = "Azure OpenAI";
        draft.accounts.push(account);
        delete draft.cleanup[home];
      });
    } catch (error) {
      const removed = await removeHome(home).then(
        () => true,
        (failure: unknown) => (log(`could not delete the half-made home ${home}; the cleanup pass tries again`, failure), false),
      );
      if (removed) await this.store.update((draft) => void delete draft.cleanup[home]).catch(() => undefined);
      throw error;
    } finally {
      this.creatingHomes.delete(home);
    }
    console.log(`[ZeroSub] added Azure OpenAI account ${input.label.trim()} (${new URL(endpoint).host})${check.ok ? "" : "; its key couldn't be checked"}`);
    return { accountId: id, warning: check.ok ? null : `Saved, but the key couldn't be checked: ${check.message}` };
  }

  /**
   * Changes an Azure account's endpoint, key (empty keeps it) or price table. A new key or endpoint is
   * checked as when adding one; a kept key only goes to a new endpoint when it's typed again.
   */
  async updateAzureAccount(accountId: string, input: { endpoint?: string; key?: string; prices?: Record<string, ApiPrice> }): Promise<{ warning: string | null }> {
    return this.onAccount(accountId, async (account) => {
      if (!account || !account.home) throw new Error("That account no longer exists.");
      if (!isAzureAccount(account)) throw new Error(`${account.label} isn't an Azure OpenAI account.`);
      const home = account.home;
      const current = await readAzureAccount(home);
      const endpoint = input.endpoint?.trim() ? normalizeAzureEndpoint(input.endpoint) : current.endpoint;
      const typed = input.key?.trim() || null;
      if (!typed && endpoint !== current.endpoint) throw new Error("Enter the key again to use it with a different endpoint.");
      const key = typed ?? current.key;
      const changed = typed !== null || endpoint !== current.endpoint;
      let warning: string | null = null;
      if (changed) {
        const identity = azureIdentity(endpoint, key);
        const duplicate = accountsOf(await this.store.read(), "codex").find((entry) => entry.id !== accountId && entry.identity === identity);
        if (duplicate) throw new Error(`That key and endpoint are already added as "${duplicate.label}".`);
        const check = await checkAzureKey(endpoint, key);
        if (!check.ok && check.fatal) throw new Error(check.message);
        if (!check.ok) warning = `Saved, but the key couldn't be checked: ${check.message}`;
      }
      const prices = input.prices
        ? Object.fromEntries(Object.entries(input.prices).map(([model, price]) => [model.trim(), price] as const).filter(([model]) => model !== ""))
        : current.prices;
      if (!(await this.stillHas(account)())) throw new Error("That account no longer exists.");
      await writeAzureAccount(home, { endpoint, key, prices });
      await this.adapters.codex.prepareHome(home).catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (!target) return;
        target.identity = azureIdentity(endpoint, key);
        // A new key or endpoint is worth trying again even if the old one was refused.
        if (changed) {
          target.signedIn = true;
          target.apiError = null;
        }
      });
      return { warning };
    });
  }

  /**
   * Counts the tokens an agent's turn on an Azure account used, from its Codex thread's rollout file
   * (the last `token_count` event's running total, minus what was counted before). Codex writes it
   * as the turn goes, so this waits a moment after the turn ends. A turn whose file can't be found is
   * noted as uncounted, so the card says its totals are short.
   */
  private async countAzureTurn(paseo: PaseoApi, agentId: string, accountId: string): Promise<void> {
    await delay(1_500);
    const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent as
      | { persistence?: { sessionId?: string; nativeHandle?: string } | null; model?: string | null }
      | undefined;
    const ids = [agent?.persistence?.nativeHandle, agent?.persistence?.sessionId].filter((id): id is string => typeof id === "string" && id !== "");
    for (const threadId of new Set(ids)) {
      const path = await findRollout(threadId);
      if (!path) continue;
      const reading = parseRollout(await readFile(path, "utf8"));
      if (!reading) continue;
      await this.apiUsage.countThread(accountId, threadId, reading, agent?.model ?? "unknown");
      return;
    }
    await this.apiUsage.noteUncounted(accountId);
    console.log(`[ZeroSub] couldn't find the Codex session file of ${agentId}, so its last turn's tokens aren't counted`);
  }

  // ------------------------------------------------------------------ AWS Bedrock accounts

  /**
   * The region the host's own AWS setup names, to fill in the Bedrock form. Only the form asks, when it
   * opens: on a host that isn't an EC2 instance the metadata service never answers, so this is never
   * looked up at startup or for the state view (see `detectHostRegion`).
   */
  async detectBedrockRegion(): Promise<{ region: string | null; source: RegionSource | null }> {
    return this.aws.detectRegion().catch(() => ({ region: null, source: null }));
  }

  /**
   * Adds an AWS Bedrock account under Claude: a region, where its AWS credentials come from (the host's
   * own default chain, a named profile, or an access key kept in its home), and optional model
   * overrides. The credentials are checked first (see `checkBedrock`): refused ones aren't saved, and
   * `warning` says when they couldn't be checked. Secrets go only to the home's `bedrock.json`, and
   * the account is marked `provider: "bedrock"`.
   */
  async addBedrockAccount(input: BedrockInput & { label: string; shareSessions?: boolean }): Promise<{ accountId: string; warning: string | null }> {
    const account = bedrockFromInput(input, null);
    const identity = bedrockIdentity(account);
    const duplicate = accountsOf(await this.store.read(), "claude").find((entry) => entry.identity === identity);
    if (duplicate) throw new Error(`Those AWS credentials in ${account.region} are already added as "${duplicate.label}".`);
    const check = await this.aws.check(account);
    if (!check.ok && check.fatal) throw new Error(check.message);

    const id = `claude-${randomBytes(6).toString("hex")}`;
    const home = join(homesDir(), id);
    this.creatingHomes.add(home);
    try {
      await this.store.update((draft) => {
        draft.cleanup[home] = { family: "claude", accountId: id, why: "unfinished", at: new Date().toISOString() };
      });
      await writeBedrockAccount(home, account);
      await this.adapters.claude.prepareHome(home);
      if (input.shareSessions) await this.adapters.claude.shareSessions?.(home, true);
      await this.store.update((draft) => {
        const twin = accountsOf(draft, "claude").find((entry) => entry.identity === identity);
        if (twin) throw new Error(`Those AWS credentials in ${account.region} are already added as "${twin.label}".`);
        const stored = newAccount({ id, family: "claude", kind: "managed", home, auth: "api", provider: "bedrock" });
        stored.label = input.label.trim();
        stored.autoLabel = false;
        stored.identity = identity;
        stored.plan = "AWS Bedrock";
        draft.accounts.push(stored);
        delete draft.cleanup[home];
      });
    } catch (error) {
      const removed = await removeHome(home).then(
        () => true,
        (failure: unknown) => (log(`could not delete the half-made home ${home}; the cleanup pass tries again`, failure), false),
      );
      if (removed) await this.store.update((draft) => void delete draft.cleanup[home]).catch(() => undefined);
      throw error;
    } finally {
      this.creatingHomes.delete(home);
    }
    console.log(`[ZeroSub] added AWS Bedrock account ${input.label.trim()} (${account.region}, ${account.source} credentials)${check.ok ? "" : "; its credentials couldn't be checked"}`);
    return { accountId: id, warning: check.ok ? null : `Saved, but ${lowerFirst(check.message)}` };
  }

  /**
   * Changes a Bedrock account's region, credentials (an access key's secret left empty keeps it, for
   * the same key ID), model overrides or price table. Changed credentials or region are checked as when
   * adding, and its `settings.json` is remade at once.
   */
  async updateBedrockAccount(accountId: string, input: Partial<BedrockInput> & { prices?: Record<string, ApiPrice> }): Promise<{ warning: string | null }> {
    return this.onAccount(accountId, async (stored) => {
      if (!stored || !stored.home) throw new Error("That account no longer exists.");
      if (!isBedrockAccount(stored)) throw new Error(`${stored.label} isn't an AWS Bedrock account.`);
      const home = stored.home;
      const current = await readBedrockAccount(home);
      const source = input.source ?? current.source;
      const account = bedrockFromInput(
        {
          region: input.region ?? current.region,
          source,
          profile: input.profile ?? current.profile ?? undefined,
          // The stored key ID is only shown by its hint, so an empty one keeps it.
          accessKeyId: input.accessKeyId?.trim() || (current.source === "keys" ? (current.accessKeyId ?? undefined) : undefined),
          secretAccessKey: input.secretAccessKey,
          sessionToken: input.sessionToken,
          models: input.models ?? current.models,
        },
        current,
      );
      if (input.prices) {
        account.prices = Object.fromEntries(Object.entries(input.prices).map(([model, price]) => [model.trim(), price] as const).filter(([model]) => model !== ""));
      }
      const identity = bedrockIdentity(account);
      const credentialsChanged =
        identity !== bedrockIdentity(current) || account.secretAccessKey !== current.secretAccessKey || account.sessionToken !== current.sessionToken;
      let warning: string | null = null;
      if (credentialsChanged) {
        const duplicate = accountsOf(await this.store.read(), "claude").find((entry) => entry.id !== accountId && entry.identity === identity);
        if (duplicate) throw new Error(`Those AWS credentials in ${account.region} are already added as "${duplicate.label}".`);
        const check = await this.aws.check(account);
        if (!check.ok && check.fatal) throw new Error(check.message);
        if (!check.ok) warning = `Saved, but ${lowerFirst(check.message)}`;
      }
      if (!(await this.stillHas(stored)())) throw new Error("That account no longer exists.");
      await writeBedrockAccount(home, account);
      // Its homes in other config folders are made from bedrock.json too (see `prepareClaudeMainHome`): have their next sync remake them.
      forgetSyncs();
      // Its settings.json follows bedrock.json (see bedrockSettings): remade now, not at the next sync.
      await prepareClaudeHome(home, true, this.stillHas(stored)).catch((error: unknown) => log(`could not refresh the home of ${stored.label}`, error));
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (!target) return;
        target.identity = identity;
        // New credentials, a region or models are worth trying again even if the last ones were refused.
        target.signedIn = true;
        target.apiError = null;
      });
      return { warning };
    });
  }

  /**
   * Counts the tokens an agent's turn on a Bedrock account used, from its Claude Code session file
   * (shared by every Claude home): the assistant messages written since the turn started, each counted
   * once, since a Claude conversation can move between accounts and its earlier messages may have run
   * elsewhere. Claude Code writes the file as the turn goes, so this waits a moment after the turn
   * ends. A turn whose file can't be found is noted as uncounted, so the card says its totals are short.
   */
  private async countBedrockTurn(paseo: PaseoApi, agentId: string, accountId: string, startedAt: number): Promise<void> {
    await delay(1_500);
    if (this.stopped) return;
    const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent as
      | { persistence?: { sessionId?: string; nativeHandle?: string } | null }
      | undefined;
    const ids = [agent?.persistence?.sessionId, agent?.persistence?.nativeHandle].filter((id): id is string => typeof id === "string" && id !== "");
    for (const sessionId of new Set(ids)) {
      const path = await findClaudeSession(sessionId);
      if (!path) continue;
      // A little slack for the clocks of the hook and of Claude Code's own timestamps.
      await this.apiUsage.countMessages(accountId, sessionId, parseClaudeSession(await readFile(path, "utf8"), startedAt - 5_000));
      return;
    }
    await this.apiUsage.noteUncounted(accountId);
    console.log(`[ZeroSub] couldn't find the Claude Code session file of ${agentId}, so its last turn's tokens aren't counted`);
  }

  // ------------------------------------------------------------------ Pi accounts

  /**
   * Whether `account` still has the home it had, asked with its home's lock held before anything is
   * written to it: a home whose account was removed or moved meanwhile, or that a move on record is
   * taking it away from, is never written to (or made again, empty, beside the folder that moved).
   */
  private stillHas(account: StoredAccount): () => Promise<boolean> {
    return async () => {
      const state = await this.store.read();
      if (state.moves[account.id]?.from === account.home) return false;
      const current = findAccount(state, account.id);
      return current !== undefined && current.home === account.home;
    };
  }

  /**
   * Where an account's home is right now. A move of it that's saved is followed (the registry read
   * may be from before it); one that isn't yet is left to give way to whatever asked.
   */
  private homeNow(account: StoredAccount): string | null {
    const run = this.moving.get(account.id);
    if (run?.committed && account.home === run.from) return run.to;
    const done = this.moved.get(account.id);
    if (done && account.home === done.from) return done.to;
    return account.home;
  }

  /**
   * Runs `work` on an account as it is now (see `homeNow`), counting it as a call on that home so
   * no move of it is saved under it (see `moveAccountHome`). Never waits for a move.
   */
  private async onAccount<T>(accountId: string, work: (account: StoredAccount | undefined) => Promise<T>): Promise<T> {
    const stored = findAccount(await this.store.read(), accountId);
    const home = stored ? this.homeNow(stored) : null;
    const account = stored && home !== stored.home ? { ...stored, home } : stored;
    if (home) this.homeCalls.set(home, (this.homeCalls.get(home) ?? 0) + 1);
    try {
      return await work(account);
    } finally {
      if (home) {
        const left = (this.homeCalls.get(home) ?? 1) - 1;
        if (left > 0) this.homeCalls.set(home, left);
        else this.homeCalls.delete(home);
      }
    }
  }

  /**
   * Added accounts of `kind`, which each get a `<kind>-<account>.sh` script. An AWS Bedrock account
   * gets none: its credentials (an access key's secret) reach its sessions in their environment, which
   * a script would have to read from bedrock.json, so a terminal would run on whatever AWS credentials
   * the shell has instead.
   */
  private launcherAccounts(state: StoredState, kind: LauncherKind = "claude"): LauncherAccount[] {
    return state.accounts.flatMap((account) =>
      account.family === kind && account.kind === "managed" && account.home && !isBedrockAccount(account)
        ? [{ id: account.id, label: account.label, home: account.home }]
        : [],
    );
  }

  /**
   * Rewrites the account scripts when the accounts or their names changed. A removed account's
   * script goes when its home does (`leaving`, or gone); one whose home stays is released to the user.
   * Each kind only touches its own scripts; Pi's are written only where Pi accounts are kept
   * outside `homes/` (the real adapter, not test doubles).
   */
  private async refreshLaunchers(leaving: readonly string[] = []): Promise<void> {
    const state = await this.store.read();
    // A home that's moving keeps its account's script, rewritten for where it's gone.
    const moved = new Map(Object.values(state.moves).map((move) => [resolve(move.from), move.to]));
    const files = new Map<string, string>();
    const kinds: [LauncherKind, string][] = [["claude", launcherDir()]];
    if (this.adapters.pi.homesInUse) kinds.push(["pi", piLauncherDir()]);
    for (const [kind, directory] of kinds) {
      const accounts = this.launcherAccounts(state, kind);
      try {
        const written = await writeLaunchers(accounts, directory, leaving, moved, kind);
        for (const [accountId, name] of written) files.set(accountId, name);
      } catch (error) {
        // One kind's folder failing (say, ~/.claude-config can't be made) never stops the other's
        // scripts; its accounts keep the names they had until it works again.
        log(`could not write the ${kind === "claude" ? "Claude" : "Pi"} account scripts in ${directory}`, error);
        for (const account of accounts) {
          const name = this.launcherFiles?.get(account.id);
          if (name !== undefined) files.set(account.id, name);
        }
      }
    }
    this.launcherFiles = files;
  }

  /**
   * Sets an account's proxy; an empty value clears it. Processes started afterwards use it. The CLI
   * login's is kept in the user's own settings when they set one (Pi's in Pi's settings, Claude's
   * in `~/.claude/settings.json`), changed there only when asked to here.
   */
  async setProxy(accountId: string, input: string): Promise<string | null> {
    const { account, proxy, kept } = await this.onAccount(accountId, async (account) => {
      if (!account) throw new Error("That account no longer exists.");
      const adapter = this.adapters[account.family];
      const main = account.kind === "main";
      if (!adapter.setProxy || !(main || (account.kind === "managed" && account.home))) throw new Error("A proxy cannot be set for this account.");
      const proxy = input.trim() ? normalizeProxy(input) : null;
      const kept = main ? await adapter.proxyState?.(null).catch(() => null) : null;
      if (main && account.family === "pi" && proxy && proxy !== kept?.own) await this.refuseClearTextFollowers(account.family);
      if (main && adapter.clearTextProxy && proxy && proxy !== kept?.own) await this.refuseClaudeFollowers(account.family, proxy);
      const keyed = !main && account.auth === "api" && adapter.clearTextProxy ? await adapter.api?.(account.home).catch(() => null) : null;
      const before = keyed ? (await adapter.proxyState?.(account.home))?.own ?? null : null;
      // As with a new base URL, a key is never sent somewhere new: over plain http:// a proxy reads it.
      if (keyed && proxy && proxy !== before && sentInTheClear(keyed.baseUrl)) {
        throw new Error(
          "This account sends its key over plain http://, which a proxy can read. To use a new proxy, remove the account and add it again with its key and the proxy, or switch to an https:// base URL.",
        );
      }
      await adapter.setProxy(main ? null : account.home, proxy, this.stillHas(account));
      // Without its own, it goes through the one it inherits: put its own back if that would read the key.
      if (keyed && !proxy && before && account.home) {
        const through = await adapter.clearTextProxy!(account.home, keyed.baseUrl);
        if (through) {
          await adapter.setProxy(account.home, before, this.stillHas(account));
          throw new Error(
            `This account sends its key over plain http://, and without its own proxy it would go through ${maskProxy(through)}, which could read it. Switch to an https:// base URL first, or keep this proxy.`,
          );
        }
      }
      return { account, proxy, kept };
    });
    if (account.kind === "main" && account.family === "pi") {
      void this.checkEgress(account);
      await this.followMainSettings(account.family);
    } else {
      void this.checkEgress(account);
      // The CLI login's proxy kept in main's settings is every added account's without one of its own.
      if (account.kind === "main" && kept?.file) void this.followMainSettings(account.family);
    }
    return proxy ? maskProxy(proxy) : null;
  }

  /** Refuses sharing a new account's sessions folder where the family has no such choice. */
  private canShareSessions(family: Family, share: boolean): void {
    if (share && !this.adapters[family].shareSessions) throw new Error("Sessions can only be shared for Claude accounts.");
  }

  /**
   * Shares an added Claude account's sessions folder with the CLI's own, or gives it its own again
   * (see `shareClaudeSessions`). Says whether it's shared now.
   */
  async setSessionsShared(accountId: string, shared: boolean): Promise<boolean> {
    return this.onAccount(accountId, async (account) => {
      if (!account) throw new Error("That account no longer exists.");
      const adapter = this.adapters[account.family];
      if (!adapter.shareSessions || !adapter.sessionsShared || account.kind !== "managed" || !account.home) {
        throw new Error("Sessions can only be shared for added Claude accounts.");
      }
      await adapter.shareSessions(account.home, shared, this.stillHas(account));
      return adapter.sessionsShared(account.home);
    });
  }

  /**
   * A new proxy on the CLI login is also every added account's without one of its own, so it's
   * refused while one of those sends its key over plain http:// through it: to this machine too,
   * unless the no-proxy list keeps it direct. ZeroSub gives Paseo's agents this machine's addresses
   * as direct, but the proxy also reaches the account as `httpProxy` in its settings, which Pi
   * applies without that list wherever the variables are missing (see `crossesInheritedProxy`).
   */
  private async refuseClearTextFollowers(family: Family): Promise<void> {
    const adapter = this.adapters[family];
    for (const account of accountsOf(await this.store.read(), family)) {
      const home = this.homeNow(account);
      if (account.kind !== "managed" || !home) continue;
      // Read as for an agent: while its folder is being moved its settings can't be read, and an
      // account read as having no key or proxy would pass unchecked.
      const settings = await readPiAccountForAgents(home).catch(() => null);
      if (!settings) throw new Error(`${account.label}'s folder is being moved just now. Try again in a moment.`);
      const { key, baseUrl, proxy } = settings;
      if (proxy) continue;
      if (key && crossesInheritedProxy(baseUrl)) {
        throw new Error(
          `${account.label} has no proxy of its own and sends its key over plain http:// to ${baseUrl}, so this proxy could read it. Give ${account.label} its key again with an https:// base URL, or a proxy of its own, first.`,
        );
      }
    }
  }

  /**
   * Refuses an API account whose key would cross a proxy it only inherits (the daemon's, or the CLI
   * login's) as plain http:// (see `FamilyAdapter.clearTextProxy`).
   */
  private async refuseClearText(adapter: FamilyAdapter, home: string, baseUrl: string | null): Promise<void> {
    const through = await adapter.clearTextProxy?.(home, baseUrl);
    if (!through) return;
    throw new Error(
      `${baseUrl} is plain http://, and the account would go through ${maskProxy(through)}, which could read its key. Use an https:// base URL, keep the gateway direct with NO_PROXY, or add it with a proxy of its own you trust.`,
    );
  }

  /**
   * As `refuseClearTextFollowers`, for Claude: a new proxy on the CLI login is every added account's
   * without one of its own, so it's refused while one of those API accounts would send its key
   * through it over plain http://, unless its no-proxy list keeps the gateway direct.
   */
  private async refuseClaudeFollowers(family: Family, proxy: string): Promise<void> {
    const adapter = this.adapters[family];
    for (const account of accountsOf(await this.store.read(), family)) {
      const home = this.homeNow(account);
      if (account.kind !== "managed" || account.auth !== "api" || !home) continue;
      if ((await adapter.proxyState?.(home).catch(() => null))?.own) continue;
      const api = await adapter.api?.(home).catch(() => null);
      if (api && (await adapter.clearTextProxy!(home, api.baseUrl, proxy))) {
        throw new Error(
          `${account.label} has no proxy of its own and sends its key over plain http:// to ${api.baseUrl}, so this proxy could read it. Give ${account.label} an https:// base URL, or a proxy of its own, first.`,
        );
      }
    }
  }

  /**
   * Remakes the added homes' files from the CLI login's, which just changed (its proxy goes to every
   * added account without one of its own), and checks where those accounts' requests come from now.
   */
  private async followMainSettings(family: Family): Promise<void> {
    const adapter = this.adapters[family];
    for (const account of accountsOf(await this.store.read(), family)) {
      if (account.kind !== "managed" || !account.home || this.moving.has(account.id)) continue;
      await adapter.prepareHome(account.home, this.stillHas(account)).catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      const proxy = await adapter.proxyState?.(account.home).catch(() => null);
      if (proxy?.own === null) void this.checkEgress(account);
    }
  }

  /**
   * Checks where an account's requests come from; a failed check keeps the last address it saw.
   * The CLI logins are checked too, as their proxies can be set here; Pi's only while a proxy is set
   * on it, and not while its `models.json` sends Anthropic's requests somewhere else (see
   * `PiAdapter.egress`).
   */
  private async checkEgress(account: StoredAccount): Promise<void> {
    const adapter = this.adapters[account.family];
    if (!adapter.egress || !account.signedIn) return;
    // ZeroSub checks Pi's CLI login too: its proxy reaches its agents (see `PiAdapter.env`).
    if (account.kind === "main" ? account.family !== "claude" && account.family !== "pi" : !account.home) return;
    this.egressCheckedAt.set(account.id, Date.now());
    const checkedAt = new Date().toISOString();
    try {
      const seen = await this.onAccount(account.id, async (current) => (current?.home || current?.kind === "main" ? adapter.egress!(current.home) : null));
      if (seen) this.egress.set(account.id, { ...seen, checkedAt, error: null });
      else this.egress.delete(account.id);
    } catch (error) {
      const last = this.egress.get(account.id);
      this.egress.set(account.id, {
        ip: last?.ip ?? null,
        country: last?.country ?? null,
        checkedAt: last?.checkedAt ?? null,
        error: describe(error),
      });
    }
  }

  /**
   * Adds an API-key account: a Claude or Pi one (an Anthropic API key, optionally sent to another
   * base URL, with an optional proxy), an Antigravity one (a key for a Gemini-compatible gateway at a
   * required base URL, with an optional proxy), or a ChatGPT one (an OpenAI API key, always to
   * OpenAI's API). Set up in `homes/`, then moved to where the family's accounts are kept (see `placeHomes`).
   */
  async addApiAccount(
    input: ApiAccountInput & { label: string; key: string; proxy?: string; family?: "claude" | "codex" | "pi" | "antigravity"; shareSessions?: boolean },
  ): Promise<string> {
    // Pi's are an Anthropic API key and nothing else, so its form sends no kind; Claude's always says which.
    const family = input.family ?? (input.keyKind ? "claude" : "pi");
    const keyKind = input.keyKind ?? "api_key";
    const adapter = this.adapters[family];
    if (!adapter.setApi) throw new Error("API accounts aren't supported here.");
    if (family !== "claude" && keyKind !== "api_key") throw new Error(`${FAMILY_LABEL[family]} accounts use an API key, not an auth token.`);
    this.canShareSessions(family, input.shareSessions === true);
    const baseUrl = apiBaseUrl(family, input.baseUrl);
    const proxy = input.proxy?.trim() ? normalizeProxy(input.proxy) : null;
    if (proxy && !adapter.setProxy) throw new Error(`${FAMILY_LABEL[family]} accounts can't have a proxy of their own.`);
    const key = input.key.trim();
    if (!key) throw new Error(family === "pi" ? "Enter the API key." : "Enter the API key or token.");
    const identity = apiIdentity(family, baseUrl, keyDigest(key));
    const duplicate = accountsOf(await this.store.read(), family).find((account) => sameApiIdentity(account.identity, identity));
    if (duplicate) throw new Error(`That key is already added as "${duplicate.label}".`);

    // A managed account's ID matches its home's folder name, as its cleanup entry does.
    const id = `${family}-${randomBytes(6).toString("hex")}`;
    const home = join(homesDir(), id);
    this.creatingHomes.add(home);
    try {
      // On the cleanup list until the account is saved, so a home left half made is cleaned up even
      // after a restart. While it's being made, cleanup leaves it alone.
      await this.store.update((draft) => {
        draft.cleanup[home] = { family, accountId: id, why: "unfinished", at: new Date().toISOString() };
      });
      if (proxy && family !== "antigravity") await adapter.setProxy?.(home, proxy);
      await adapter.setApi(home, { ...trafficSwitches(input), keyKind, key, baseUrl });
      if (proxy && family === "antigravity") await adapter.setProxy?.(home, proxy);
      await adapter.prepareHome(home);
      if (input.shareSessions) await adapter.shareSessions?.(home, true);
      // A proxy typed in along with the key is the user's to trust; one the account would only inherit isn't.
      if (!proxy) await this.refuseClearText(adapter, home, baseUrl);
      await this.store.update((draft) => {
        // Checked again here too: another add of the same key may have finished meanwhile.
        const twin = accountsOf(draft, family).find((entry) => sameApiIdentity(entry.identity, identity));
        if (twin) throw new Error(`That key is already added as "${twin.label}".`);
        const account = newAccount({ id, family, kind: "managed", home, auth: "api" });
        account.label = input.label.trim();
        account.autoLabel = false;
        account.identity = identity;
        draft.accounts.push(account);
        delete draft.cleanup[home];
      });
    } catch (error) {
      // Gone now, or left on the cleanup list for a later pass.
      const removed = await removeHome(home).then(
        () => true,
        (failure: unknown) => (log(`could not delete the half-made home ${home}; the cleanup pass tries again`, failure), false),
      );
      if (removed) await this.store.update((draft) => void delete draft.cleanup[home]).catch(() => undefined);
      throw error;
    } finally {
      this.creatingHomes.delete(home);
    }
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    const added = findAccount(await this.store.read(), id);
    if (added) void this.checkEgress(added);
    return id;
  }

  /** Changes an API account's key (empty keeps it), base URL or traffic switches; Pi's own login's too, when asked to here. */
  async updateApiAccount(accountId: string, input: ApiAccountInput & { key?: string }): Promise<void> {
    await this.onAccount(accountId, async (account) => {
      if (!account) throw new Error("That account no longer exists.");
      const adapter = this.adapters[account.family];
      const key = input.key?.trim() || null;
      const baseUrl = apiBaseUrl(account.family, input.baseUrl);
      // Pi's own login keeps its key in Pi's own files, which the adapter changes in place.
      if (account.kind === "main" && adapter.mainApi && adapter.setApi) {
        await adapter.setApi(null, { ...trafficSwitches(input), keyKind: "api_key", key, baseUrl });
        await this.followMainSettings(account.family);
        return;
      }
      if (isAzureAccount(account)) throw new Error(`${account.label} is an Azure OpenAI account: change its key from its own settings.`);
      if (isBedrockAccount(account)) throw new Error(`${account.label} is an AWS Bedrock account: change its credentials from its own settings.`);
      if (account.auth !== "api" || !account.home || !adapter.setApi) throw new Error(`${account.label} signs in with a subscription, not an API key.`);
      // A kept key stays on its base URL (the adapter refuses to move it), so its identity holds.
      const identity = key ? apiIdentity(account.family, baseUrl, keyDigest(key)) : null;
      if (identity) {
        const duplicate = accountsOf(await this.store.read(), account.family).find((entry) => entry.id !== account.id && sameApiIdentity(entry.identity, identity));
        if (duplicate) throw new Error(`That key is already added as "${duplicate.label}".`);
      }
      if (!(await adapter.proxyState?.(account.home).catch(() => null))?.own) await this.refuseClearText(adapter, account.home, baseUrl);
      await adapter.setApi(account.home, { ...trafficSwitches(input), keyKind: input.keyKind ?? "api_key", key, baseUrl }, this.stillHas(account));
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (!target) return;
        if (identity) target.identity = identity;
        // A new key is worth trying again even if the old one had been refused. A Pi account's key is
        // only marked refused by Anthropic, so a new base URL alone doesn't clear that; a Claude one's
        // refusal may be the endpoint's, so saving its settings again tries it again.
        if (key || account.family !== "pi") target.signedIn = true;
      });
    });
    const account = findAccount(await this.store.read(), accountId);
    if (account) void this.checkEgress(account);
  }

  /**
   * Adds a folder Claude Code is signed in with already (with a subscription) as an account: one the
   * user set up, or one ZeroSub kept when its account was removed. The folder stays where it is,
   * unless it's in ZeroSub's `homes/` or a folder picked before, which it moves out of like any
   * account's (see `placeHomes`); removing the account later only takes it out of ZeroSub, as for
   * any folder outside `homes/`. Refused, saying why, for a folder `chooseImportedHome` turns down,
   * one not signed in with a Claude subscription, or one signed in as an account here already.
   * Returns the new account's ID.
   */
  async importAccount(input: string): Promise<string> {
    const home = await chooseImportedHome(input, (await this.store.read()).accounts);
    const shown = shownPath(home);
    if ([...this.logins.values()].some((login) => login.home === home && !login.finishedAt)) throw new Error(`${shown} is being signed in right now.`);
    // A removed AWS Bedrock account's home, waiting in `homes/` to be deleted: it isn't signed in to a
    // subscription, and its sessions would run on Bedrock under a subscription account's name.
    if (isBedrockHome(home)) throw new Error(`${shown} is an AWS Bedrock account's folder, not one signed in with a Claude subscription. Add it again with "AWS Bedrock" instead.`);
    const identity = await this.adapters.claude.identity(home).catch((error: unknown) => {
      throw new Error(`ZeroSub couldn't tell whether ${shown} is signed in: ${describe(error)}`);
    });
    if (!identity.signedIn) {
      throw new Error(
        `Claude Code isn't signed in with ${shown}. Sign in there first (CLAUDE_CONFIG_DIR=${shown} claude, then /login), using the same path, or add the account with a Claude subscription sign-in instead.`,
      );
    }
    if (!identity.identity) throw new Error(`${shown} uses an API key or token, not a Claude subscription. Add it with "API key or token" instead.`);
    const conflict = await claudeCliCredentialConflict(home);
    let account: StoredAccount | undefined;
    await this.store.update((draft) => {
      if (draft.accounts.some((entry) => entry.home && resolve(entry.home) === home)) throw new Error(`${shown} is already added.`);
      const cli = mainAccount(draft, "claude");
      if (conflict === "shared" || (conflict === "indirect" && cli?.auth === "subscription" && sameAccountIdentity("claude", cli, identity))) {
        throw new Error(`${shown} shares the Claude CLI login's credentials. Use Add account → Claude sign-in for a separate sign-in.`);
      }
      const duplicate = managedLoginDuplicate(draft, "claude", identity);
      if (duplicate) throw new Error(`${identity.email ?? shown} is already added as "${duplicate.label}".`);
      // A folder of ZeroSub's own gets its ID back: a managed account's ID matches its folder's name there.
      const name = basename(home);
      const id = inHomesDir(home) && /^claude-[0-9a-f]{12}$/.test(name) && !findAccount(draft, name) ? name : `claude-${randomBytes(6).toString("hex")}`;
      account = newAccount({ id, family: "claude", kind: "managed", home });
      draft.accounts.push(account);
      applyIdentity(account, identity, draft);
      enforceSubscriptionLoginPair(draft, account, this.adapters.claude.portable);
      // A removed account's folder that's back isn't cleaned up after all.
      for (const folder of Object.keys(draft.cleanup)) if (resolve(folder) === home) delete draft.cleanup[folder];
    });
    const added = account!;
    this.identityCheckedAt.set(added.id, Date.now());
    console.log(`[ZeroSub] added ${home}, signed in already, as ${added.label}`);
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    void this.refreshUsage(added.id, true).catch(() => undefined);
    return added.id;
  }

  /**
   * Adds back a Pi account from its folder, which ZeroSub set up and kept when the account was
   * removed (outside `homes/`, removing one only unregisters it): its key, base URL and proxy are
   * still in its `zerosub.json`. The folder stays where it is, unless it's in `homes/` or a folder
   * picked before, which it moves out of like any account's. Its name is the folder's.
   */
  async importPiAccount(input: string): Promise<string> {
    const home = await chooseImportedPiHome(input, (await this.store.read()).accounts);
    const shown = shownPath(home);
    const { key, baseUrl, proxy } = await readPiAccount(home);
    if (!key) throw new Error(`${shown} has no API key in its zerosub.json. Add a new account with its API key instead.`);
    // As for a new proxy on the CLI login (see `refuseClearTextFollowers`): without a proxy of its own it
    // would go through the one it inherits, which could read a key sent over plain http://, to this
    // machine too (`inherited` is null where the no-proxy list keeps the base URL direct).
    if (!proxy && plainHttp(baseUrl)) {
      const inherited = (await this.adapters.pi.proxyState?.(home))?.inherited;
      if (inherited) {
        throw new Error(
          `${shown} sends its key over plain http:// to ${baseUrl} and has no proxy of its own, so it would go through ${maskProxy(inherited.proxy)} (${inherited.from}), which could read it. Add it as a new account with its key instead.`,
        );
      }
    }
    const identity = apiIdentity("pi", baseUrl, keyDigest(key));
    let account: StoredAccount | undefined;
    await this.store.update((draft) => {
      if (draft.accounts.some((entry) => entry.home && resolve(entry.home) === home)) throw new Error(`${shown} is already added.`);
      const duplicate = accountsOf(draft, "pi").find((entry) => sameApiIdentity(entry.identity, identity));
      if (duplicate) throw new Error(`That key is already added as "${duplicate.label}".`);
      const name = basename(home);
      const id = inHomesDir(home) && /^pi-[0-9a-f]{12}$/.test(name) && !findAccount(draft, name) ? name : `pi-${randomBytes(6).toString("hex")}`;
      account = newAccount({ id, family: "pi", kind: "managed", home, auth: "api" });
      account.label = name.slice(0, 40);
      account.autoLabel = false;
      account.identity = identity;
      draft.accounts.push(account);
      // A folder in `homes/` waiting to be cleaned up is an account's again.
      delete draft.cleanup[home];
    });
    const added = account!;
    await this.adapters.pi.prepareHome(home, this.stillHas(added)).catch((error: unknown) => log(`could not refresh the home of ${added.label}`, error));
    console.log(`[ZeroSub] added the Pi account in ${home} back as ${added.label}`);
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    void this.checkEgress(added);
    return added.id;
  }

  /**
   * Changes the folder `family`'s added accounts' homes are kept in (empty: the default,
   * `~/.claude-config` or `~/.pi-config`). New accounts go there, and the accounts in the folder it
   * replaces, or still in ZeroSub's `homes/`, move there one at a time as nothing runs on them (see
   * `placeHomes`). Returns the folder as shown, and how many accounts are due to move.
   */
  async setHomesDir(input: string, family: PlacedFamily): Promise<{ dir: string; moving: number }> {
    const state = await this.store.read();
    const key = HOMES_KEY[family];
    const chosen = await chooseHomesDir(input, state.accounts, family);
    const previous = resolve(homesDirFor(family, state[key]));
    const updated = await this.store.update((draft) => {
      const from = new Set(draft[key].from.map((folder) => resolve(folder)));
      from.add(previous);
      from.delete(resolve(homesDirFor(family, { dir: chosen, from: [] })));
      draft[key] = { dir: chosen, from: [...from] };
    });
    this.moveNotes.clear();
    const dir = homesDirFor(family, updated[key]);
    console.log(`[ZeroSub] added ${FAMILY_LABEL[family]} accounts' homes are kept in ${dir} now`);
    void this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    const moving = (await this.dueMoves(updated)).filter((account) => account.family === family && this.staying.get(account.id)?.home !== account.home);
    return { dir: shownPath(dir), moving: moving.length };
  }

  setClaudeHomesDir(input: string): Promise<{ dir: string; moving: number }> {
    return this.setHomesDir(input, "claude");
  }

  setPiHomesDir(input: string): Promise<{ dir: string; moving: number }> {
    return this.setHomesDir(input, "pi");
  }

  /**
   * Moves added Claude and Pi accounts' homes to the folder they're kept in (see `homesDirFor`): a
   * new account's from ZeroSub's own `homes/`, where it was set up, and every account's from a
   * folder picked before. Moves cut short (the plugin stopped halfway) are finished first. Each home
   * moves only while nothing runs on it (see `moveAccountHome`); one in use waits for a later pass,
   * and the app says why. Only families whose adapter can tell what runs on a home take part. One
   * pass at a time; a call during one gets that one.
   */
  placeHomes(): Promise<void> {
    this.placing ??= this.placePass().finally(() => {
      this.placing = null;
    });
    return this.placing;
  }

  /**
   * Finishes the moves on record that aren't under way in this process (ones a stop cut short).
   * Runs before homes are synced or a session is routed: either would otherwise make the old folder
   * again for a home whose registry entry still names it, or open an agent there without its sign-in.
   */
  private async finishRecordedMoves(): Promise<void> {
    for (const [accountId, move] of Object.entries((await this.store.read()).moves)) {
      if (this.moving.has(accountId)) continue;
      await this.finishOne(accountId, move).catch((error: unknown) => {
        this.moveNotes.set(accountId, { waiting: null, error: describe(error) });
        log(`could not finish moving ${move.from} to ${move.to}`, error);
      });
    }
  }

  /** Whether a move of an account's home is on record and not under way here: one a stop cut short. */
  private hasRecordedMoves(state: StoredState): boolean {
    return Object.keys(state.moves).some((accountId) => !this.moving.has(accountId));
  }

  /** `finishMove`, once at a time per account: the pass, routing and the move itself may all ask. */
  private finishOne(accountId: string, move: Move): Promise<void> {
    let finishing = this.finishing.get(accountId);
    if (!finishing) {
      finishing = this.finishMove(accountId, move).finally(() => this.finishing.delete(accountId));
      this.finishing.set(accountId, finishing);
    }
    return finishing;
  }

  private async placePass(): Promise<void> {
    await this.finishRecordedMoves();
    const state = await this.store.read();
    const due = await this.dueMoves(state);
    for (const accountId of this.moveNotes.keys()) {
      if (!due.some((account) => account.id === accountId) && !state.moves[accountId]) this.moveNotes.delete(accountId);
    }
    for (const accountId of this.staying.keys()) {
      if (!due.some((account) => account.id === accountId)) this.staying.delete(accountId);
    }
    if (due.length === 0) return this.forgetEmptiedFolders(state);
    // A home known to stay where it is is left alone, not even scanned, until it's asked about again (see `whyStays`).
    const movable: typeof due = [];
    for (const account of due) {
      if (this.staying.get(account.id)?.home !== account.home || !(await this.whyStays(account))) movable.push(account);
    }
    const inUse = new Set<string>();
    const unknown = new Set<string>();
    for (const family of PLACED) {
      const homes = movable.filter((account) => account.family === family).map((account) => account.home);
      if (homes.length === 0) continue;
      try {
        for (const home of await this.adapters[family].homesInUse!(homes)) inUse.add(home);
      } catch (error) {
        for (const account of movable.filter((entry) => entry.family === family)) {
          unknown.add(account.id);
          this.moveNotes.set(account.id, { waiting: null, error: `ZeroSub couldn't tell whether anything runs on it: ${describe(error)}` });
        }
      }
    }
    const taken = new Set(state.accounts.flatMap((account) => (account.home ? [resolve(account.home)] : [])));
    let moved = false;
    for (const account of movable) {
      if (unknown.has(account.id)) continue;
      const family = account.family as PlacedFamily;
      const waiting = this.moveBlocker(account, inUse);
      if (waiting) {
        this.moveNotes.set(account.id, { waiting, error: null });
        continue;
      }
      // Asked once nothing else holds it back: a home that has to stay where it is would only fail again.
      if (await this.whyStays(account)) {
        this.moveNotes.delete(account.id);
        continue;
      }
      const to = await placeFor(account, homesDirFor(family, state[HOMES_KEY[family]]), taken);
      taken.add(resolve(to));
      try {
        if (await this.moveAccountHome(account, to)) moved = true;
      } catch (error) {
        this.moveNotes.set(account.id, { waiting: null, error: describe(error) });
        log(`could not move the home of ${account.label} to ${to}`, error);
      }
    }
    if (moved) await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
  }

  /**
   * Added Claude and Pi accounts whose homes are due to move: a folder of their own (a link stays
   * where it points) in ZeroSub's `homes/` or a folder picked before, and no move of theirs under way.
   * Only families whose adapter can tell what runs on a home (the real ones; not test doubles).
   */
  private async dueMoves(state: StoredState): Promise<Array<StoredAccount & { home: string }>> {
    const due: Array<StoredAccount & { home: string }> = [];
    for (const family of PLACED) {
      if (!this.adapters[family].homesInUse) continue;
      const homes = state[HOMES_KEY[family]];
      const dir = resolve(homesDirFor(family, homes));
      const sources = new Set([homesDir(), ...homes.from].map((folder) => resolve(folder)));
      for (const account of accountsOf(state, family)) {
        const home = account.home;
        if (account.kind !== "managed" || !home || state.moves[account.id]) continue;
        // An AWS Bedrock account's home stays in `homes/`: removing it then deletes its bedrock.json
        // (an access key's secret) with it, rather than leaving it in a folder of the user's.
        if (isBedrockAccount(account)) continue;
        const folder = dirname(resolve(home));
        if (folder === dir || !sources.has(folder)) continue;
        if ((await lstat(home).catch(() => null))?.isDirectory()) due.push({ ...account, home });
      }
    }
    return due;
  }

  /** Why an account's home can't move just now, or null when it can. */
  private moveBlocker(account: StoredAccount & { home: string }, inUse: ReadonlySet<string>): string | null {
    const { home } = account;
    if ([...this.logins.values()].some((login) => login.home === home && (!login.finishedAt || login.saving))) return "it's being signed in";
    if (this.creatingHomes.has(home)) return "it's being set up";
    if (inUse.has(home)) return `${PROVIDER_NAME[account.family]} runs on it (an agent or a terminal); it moves once that stops`;
    if ((this.homeCalls.get(home) ?? 0) > 0) return "ZeroSub is working on it";
    if (Date.now() - (this.routedAt.get(account.id) ?? 0) < ROUTED_SETTLE_MS) return "an agent has just started on it";
    return null;
  }

  /**
   * Why an account's home has to stay where it is (see `FamilyAdapter.homeStays`), or null when it
   * can move. Once it stays, it's asked again only after `HOME_STAYS_MS`, and moves once the answer
   * changes. When asking fails, the move is tried, and says what went wrong.
   */
  private async whyStays(account: StoredAccount & { home: string }): Promise<string | null> {
    const known = this.staying.get(account.id);
    if (known?.home === account.home && Date.now() - known.at < HOME_STAYS_MS) return known.why;
    const why = (await this.adapters[account.family].homeStays?.(account.home).catch(() => null)) ?? null;
    if (!why) {
      this.staying.delete(account.id);
      return null;
    }
    if (known?.home !== account.home || known.why !== why) console.log(`[ZeroSub] the home of ${account.label} stays in ${account.home}: ${why}`);
    this.staying.set(account.id, { home: account.home, why, at: Date.now() });
    return why;
  }

  /**
   * Moves an account's home to `to`, once nothing runs on it. Nothing waits for the move: a session
   * routed to the home, or a call of ZeroSub's on it, while the folder is being moved makes the move
   * give way (the folder goes back, and it's tried at a later pass), and once the move is saved
   * they're given the new folder (see `homeNow`). The move is written down first (`moves`), so one
   * cut short is finished or undone at the next pass (see `finishMove`). What the CLI keeps for the
   * home outside its folder (Claude's Keychain entry) is copied before the folder moves, and the
   * copy goes again when the move gives way. False when it had to wait after all.
   */
  private async moveAccountHome(account: StoredAccount & { home: string }, to: string): Promise<boolean> {
    const adapter = this.adapters[account.family];
    const from = account.home;
    const homesInUse = (homes: readonly string[]) => adapter.homesInUse!(homes);
    const waiting = this.moveBlocker(account, await homesInUse([from]));
    if (waiting) {
      this.moveNotes.set(account.id, { waiting, error: null });
      return false;
    }
    const startedAt = Date.now();
    const move: Move = { from, to, at: new Date(startedAt).toISOString(), family: account.family };
    const run: HomeMove = { from, to, committed: false };
    this.moving.set(account.id, run);
    try {
      await this.store.update((draft) => void (draft.moves[account.id] = move));
      let copied = false;
      try {
        await adapter.copyCredentials?.(from, to);
        copied = true;
        await moveHome(from, to, async () => {
          // Checked again once the folder is there: anything that started on it meanwhile keeps it.
          const started = (await homesInUse([from])).has(from)
            ? `${PROVIDER_NAME[account.family]} started on it (an agent or a terminal); it moves once that stops`
            : [...this.logins.values()].some((login) => login.home === from && !login.finishedAt)
              ? "it's being signed in"
              : (this.homeCalls.get(from) ?? 0) > 0
              ? "ZeroSub is working on it"
              : (this.routedAt.get(account.id) ?? 0) >= startedAt
                ? "an agent has just started on it"
                : null;
          if (started) throw new MoveGaveWay(started);
          run.committed = true;
          try {
            await this.store.update((draft) => {
              const target = findAccount(draft, account.id);
              if (target?.home !== from) throw new Error(`${account.label} was removed or changed while its home was moving`);
              target.home = to;
            });
          } catch (error) {
            run.committed = false;
            throw error;
          }
        });
      } catch (error) {
        // Still where it was: the copy of its sign-in goes, and so does the record. Otherwise the
        // record stays, for `finishMove` to sort out.
        const back = (await lstat(from).catch(() => null))?.isDirectory() && !(await lstat(to).catch(() => null));
        if (back) {
          if (copied) await adapter.dropCopiedCredentials?.(from, to).catch((failure: unknown) => log(`could not remove the copy of ${account.label}'s sign-in for ${to}`, failure));
          await this.store.update((draft) => void delete draft.moves[account.id]).catch(() => undefined);
        }
        if (!(error instanceof MoveGaveWay)) throw error;
        this.moveNotes.set(account.id, { waiting: error.message, error: null });
        return false;
      }
      this.moved.set(account.id, { from, to });
    } finally {
      this.moving.delete(account.id);
    }
    await this.finishOne(account.id, move);
    return true;
  }

  /**
   * Finishes a recorded move of an account's home. Cut short before the folder moved: the copy of
   * its sign-in goes, and the move is tried again. After the folder moved but before the account's
   * new home was saved: the sign-in is copied (again) and the new home saved. Both folders there
   * before it's saved: the account goes with the one that holds its sign-in or key (see
   * `FamilyAdapter.holdsAccount`). Only the new one does when the old folder was made again after
   * the folder moved (by the CLI on the old script, say): the move is finished, and the old folder
   * left alone. Otherwise, and when neither folder is there, it's left as it is for the user, and
   * the app says so, never asking to delete the folder that holds the account. Once it's saved, the
   * old Keychain entry goes, provided the new one holds the sign-in. The old folder still there
   * after (a copy onto another disk not cleaned up) is left alone, and logged. The account's script
   * is rewritten for the new home before the record goes.
   */
  private async finishMove(accountId: string, move: Move): Promise<void> {
    const forget = () => this.store.update((draft) => void delete draft.moves[accountId]);
    let account = findAccount(await this.store.read(), accountId);
    // Records of earlier versions have no family: the account says whose home it is.
    const family = move.family ?? account?.family;
    const adapter = family ? this.adapters[family] : undefined;
    const folder = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() === true;
    const [atFrom, atTo] = [await folder(move.from), await folder(move.to)];
    if (account?.home === move.from) {
      if (atFrom && !atTo) {
        await adapter?.dropCopiedCredentials?.(move.from, move.to);
        await forget();
        return;
      }
      const holds = async (path: string) => (adapter?.holdsAccount ? adapter.holdsAccount(path) : false);
      const [holdsFrom, holdsTo] = atFrom && atTo ? [await holds(move.from), await holds(move.to)] : [false, false];
      if (atFrom && atTo && holdsTo && !holdsFrom) {
        console.log(`[ZeroSub] ${move.from} was made again while ${account.label} moved to ${move.to}, which holds its sign-in or key; finishing the move and leaving ${move.from} alone (delete it yourself)`);
      } else if (atFrom || !atTo) {
        throw new Error(
          !atFrom
            ? `ZeroSub stopped while moving ${shownPath(move.from)} to ${shownPath(move.to)}, and neither is there now.`
            : holdsFrom
              ? `ZeroSub stopped while copying ${shownPath(move.from)} to ${shownPath(move.to)} on another disk, and both are there now. The account still uses ${shownPath(move.from)}: delete ${shownPath(move.to)}, and the move starts again at ZeroSub's next check.`
              : `Both ${shownPath(move.from)} and ${shownPath(move.to)} are there, and neither holds ${account.label}'s sign-in or key. Sign it in again, or give it its key again, from its card.`,
        );
      }
      await adapter?.copyCredentials?.(move.from, move.to);
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (target?.home === move.from) target.home = move.to;
      });
      account = findAccount(await this.store.read(), accountId);
    }
    if (account?.home === move.to && adapter?.dropOldCredentials && !(await adapter.dropOldCredentials(move.from, move.to))) {
      console.log(`[ZeroSub] kept the sign-in saved for ${move.from}: ${move.to} has none of its own`);
    }
    // While the move is still on record, so the account's script is rewritten, not released.
    if (account?.home === move.to) await this.refreshLaunchers();
    await forget();
    this.moveNotes.delete(accountId);
    if (account?.home === move.to && atFrom) {
      console.log(`[ZeroSub] ${move.from} is still there after ${account.label} moved to ${move.to}; it's an old copy, left alone (delete it yourself)`);
    }
    if (account?.home === move.to) console.log(`[ZeroSub] moved the home of ${account.label} from ${move.from} to ${move.to}`);
  }

  /** Stops moving accounts out of folders picked before once none of theirs is left there. */
  private async forgetEmptiedFolders(state: StoredState): Promise<void> {
    const used = (folder: string) =>
      state.accounts.some((account) => account.home && dirname(resolve(account.home)) === resolve(folder)) ||
      Object.values(state.moves).some((move) => dirname(resolve(move.from)) === resolve(folder));
    if (PLACED.every((family) => state[HOMES_KEY[family]].from.every(used))) return;
    await this.store.update((draft) => {
      for (const family of PLACED) draft[HOMES_KEY[family]].from = draft[HOMES_KEY[family]].from.filter(used);
    });
  }

  // ------------------------------------------------------------------ RPC: sign-in

  /**
   * Starts a sign-in: a new account's, or an existing one's again. With `scope`, a config folder a
   * provider entry runs Claude in (see `claudeMainOf`), it signs the existing Claude account in in its
   * home there instead, a sign-in of that home's own that has to be the same account (see
   * `prepareClaudeMainHome`).
   */
  startLogin(family: Family, method: LoginMethod, accountId?: string, proxy?: string, shareSessions?: boolean, scope?: string): Promise<LoginView> {
    return this.loginLocks[family].run(() => this.beginLogin(family, method, accountId, proxy, shareSessions, scope));
  }

  private async beginLogin(family: Family, method: LoginMethod, accountId?: string, proxyInput?: string, shareSessions?: boolean, scope?: string): Promise<LoginView> {
    // Pi's added accounts are API keys, and its own login signs in inside Pi.
    if (family === "pi") throw new Error("Pi accounts use an Anthropic API key: add one with Add account, or change its key from its card. Sign Pi's own login in with /login inside Pi.");
    let availability = this.availability.get(family);
    if (!availability?.ok) {
      await this.ensureFamily(family);
      availability = this.availability.get(family);
    }
    if (!availability?.ok) throw new Error(`${PROVIDER_NAME[family]} isn't installed on the daemon machine.`);
    // One flow per provider at a time (Codex's browser sign-in uses a fixed local port).
    for (const login of this.logins.values()) {
      if (login.family === family && !login.finishedAt) await this.cancelLogin(login.id);
    }
    const state = await this.store.read();
    const existing = accountId ? findAccount(state, accountId) : undefined;
    if (accountId && (!existing || existing.family !== family)) throw new Error("That account no longer exists.");
    if (existing && isBedrockAccount(existing)) throw new Error(`${existing.label} uses AWS credentials. Change them from its card instead.`);
    if (existing?.auth === "api") throw new Error(`${existing.label} uses an API key. Change the key from its card instead.`);
    const main = scope === undefined ? null : resolve(scope);
    if (main !== null) {
      if (family !== "claude" || !existing) throw new Error("Only an existing Claude account signs in for a provider's own config folder.");
      if (!existing.identity) throw new Error(`ZeroSub doesn't know who ${existing.label} is signed in as yet. Refresh it, then try again.`);
      if (!(claudeMainDirs() ?? []).includes(main)) throw new Error(`No Claude provider routed by ZeroSub uses ${shownPath(main)} as its config folder.`);
    }
    // The CLI would sign in into the folder the account is leaving, and the sign-in go with it.
    if (existing && (this.moving.has(existing.id) || state.moves[existing.id])) {
      throw new Error(`${existing.label}'s folder is being moved. Sign it in again once that's done (its card says when).`);
    }
    // A new account's proxy is in place before the CLI starts, so the sign-in itself goes through it.
    const proxy = !existing && proxyInput?.trim() ? normalizeProxy(proxyInput) : null;
    if (proxy && !this.adapters[family].setProxy) throw new Error(`A proxy can't be set for ${FAMILY_LABEL[family]} accounts yet.`);
    // Only a new account's sessions folder is chosen here; an existing one keeps what it has.
    const share = !existing && shareSessions === true;
    this.canShareSessions(family, share);

    const id = randomBytes(6).toString("hex");
    const home =
      main !== null && existing
        ? await this.prepareMainHome(main, existing, this.homeNow(existing))
        : existing
          ? existing.home
          : join(homesDir(), `${family}-${id}`);
    const session: LoginSession = {
      id,
      family,
      accountId: existing?.id ?? null,
      home,
      handle: null,
      finishedAt: null,
      saving: false,
      ...(main !== null ? { scope: main } : {}),
      view: {
        id,
        family,
        method,
        accountId: existing?.id ?? null,
        ...(main !== null ? { scope: main } : {}),
        step: "starting",
        url: null,
        codeUrl: null,
        userCode: null,
        message: null,
        startedAt: new Date().toISOString(),
      },
    };
    this.logins.set(id, session);
    try {
      if (!existing && home) {
        // On the cleanup list until the account is saved, so an abandoned sign-in is cleaned up even
        // after a restart. While this run tracks the sign-in, cleanup leaves it alone.
        await this.store.update((draft) => {
          draft.cleanup[home] = { family, accountId: `${family}-${id}`, why: "unfinished", at: new Date().toISOString() };
        });
      }
      if (home && proxy) await this.adapters[family].setProxy?.(home, proxy);
      if (home && main === null) await this.adapters[family].prepareHome(home, existing ? this.stillHas(existing) : undefined);
      // Shared before the CLI starts, as the proxy is; an abandoned sign-in's home goes with its link.
      if (home && share) await this.adapters[family].shareSessions?.(home, true);
      const handle = await this.adapters[family].login(home, method);
      if (session.finishedAt) {
        handle.cancel();
        return session.view;
      }
      session.handle = handle;
      const sync = () => {
        if (!session.finishedAt) session.view = { ...session.view, ...handle.progress };
      };
      handle.onProgress(sync);
      sync();
      void handle.finished
        .then((result) => this.finishLogin(session, result))
        .catch((error: unknown) => this.failLogin(session, describe(error)));
    } catch (error) {
      this.failLogin(session, describe(error));
    }
    return session.view;
  }

  async submitCode(loginId: string, code: string): Promise<LoginView> {
    const session = this.logins.get(loginId);
    if (!session?.handle) throw new Error("This sign-in has expired. Start again.");
    if (!session.finishedAt) await session.handle.submitCode(code);
    return session.view;
  }

  async cancelLogin(loginId: string): Promise<LoginView | null> {
    const session = this.logins.get(loginId);
    if (!session) return null;
    if (!session.finishedAt) {
      session.finishedAt = Date.now();
      session.handle?.cancel();
      session.view = { ...session.view, step: "canceled", message: "Sign-in was canceled." };
      this.scheduleCleanup();
    }
    return session.view;
  }

  private async finishLogin(session: LoginSession, result: { ok: boolean; message: string | null }): Promise<void> {
    if (session.finishedAt) return;
    if (!result.ok) return this.failLogin(session, result.message ?? "Sign-in did not finish.");
    session.view = { ...session.view, step: "verifying", message: null };
    const adapter = this.adapters[session.family];
    const identity = await adapter.identity(session.home).catch(() => null);
    if (session.finishedAt) return; // Canceled while verifying.
    if (!identity?.signedIn) {
      // A folder's home keeps no sign-in that couldn't be checked: it may be another account's (see `finishScopeLogin`).
      if (session.scope && session.home) await adapter.logout(session.home).catch(() => undefined);
      return this.failLogin(session, "Sign-in finished, but the account isn't signed in. Try again.");
    }

    const state = await this.store.read();
    const existing = findAccount(state, session.accountId);
    if (session.accountId && !existing) return this.failLogin(session, REMOVED_WHILE_SIGNING_IN);
    if (session.scope && existing) return this.finishScopeLogin(session, existing, identity);
    if (existing?.kind === "managed" && existing.identity && identity.identity && !sameAccountIdentity(session.family, existing, identity)) {
      // Signing an account back in must not quietly turn it into a different login.
      if (session.home) await adapter.logout(session.home).catch(() => undefined);
      const expected = existing.email ?? existing.label;
      return this.failLogin(
        session,
        identity.email
          ? `You signed in as ${identity.email}, but this is ${expected}. Sign in as ${expected}, or use Add account for the other one.`
          : session.family === "codex"
            ? `Couldn't tell which workspace member signed in, because Codex didn't return an email. Sign in again as ${expected}.`
            : `Couldn't verify that this sign-in belongs to ${expected}. Sign in using the original ${FAMILY_LABEL[session.family]} account, or use Add account for a different login.`,
      );
    }
    const refreshCli = session.family === "antigravity" && existing?.kind !== "main";
    if (refreshCli) await this.refreshIdentity(MAIN_ACCOUNT_ID.antigravity);
    const duplicate = existing?.kind === "main" ? undefined :
      managedLoginDuplicate(refreshCli ? await this.store.read() : state, session.family, identity, session.accountId);
    if (duplicate) {
      if (!existing && session.home) await adapter.logout(session.home).catch(() => undefined);
      return this.failLogin(
        session,
        `${identity.email ?? "That account"} is already added as "${duplicate.label}". Sign in with a different account.`,
      );
    }
    if (session.finishedAt) return;
    session.finishedAt = Date.now(); // Claim completion before writing, so a late cancel can't race it.

    let accountId = session.accountId;
    let removed = false;
    let handedOver = false;
    session.saving = true;
    try {
      await this.store.update((draft) => {
        let account = findAccount(draft, accountId);
        if (!account && accountId) {
          // Removed while signing back in: it stays removed (see `remove`).
          removed = true;
          return;
        }
        if (account?.kind !== "main" && managedLoginDuplicate(draft, session.family, identity, accountId)) {
          throw new Error(`${identity.email ?? "That account"} was already added while you were signing in.`);
        }
        if (!account) {
          // A managed account's ID matches its home's folder name, as its cleanup entry does.
          accountId = `${session.family}-${session.id}`;
          account = newAccount({ id: accountId, family: session.family, kind: "managed", home: session.home });
          draft.accounts.push(account);
          if (session.home) delete draft.cleanup[session.home];
        }
        // Cleared first, so a limit the account brings from another slot (see applyIdentity) stands.
        account.limitedUntil = null;
        account.limitKind = null;
        account.modelLimits = {};
        handedOver = applyIdentity(account, identity, draft);
        enforceSubscriptionLoginPair(draft, account, this.adapters[account.family].portable);
      });
    } catch (error) {
      // A new account's home is then cleaned up as an unfinished sign-in, like any that failed.
      log("could not save the account just signed in", error);
      session.view = { ...session.view, step: "failed", message: `Signed in, but ZeroSub couldn't save the account: ${describe(error)}` };
      this.scheduleCleanup();
      return;
    } finally {
      session.saving = false;
    }
    if (removed) {
      session.view = { ...session.view, step: "failed", message: REMOVED_WHILE_SIGNING_IN };
      this.scheduleCleanup();
      return;
    }
    if (accountId) this.identityCheckedAt.set(accountId, Date.now());
    if (accountId && handedOver) this.forgetReading(accountId);
    session.accountId = accountId;
    // A new account's script is there by the time the app says it's added; its home then moves out
    // of `homes/` to where accounts are kept.
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    session.view = { ...session.view, step: "done", accountId, message: null };
    void this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    if (accountId) void this.refreshUsage(accountId, true).catch(() => undefined);
  }

  /**
   * Ends a sign-in of an account in its home in a config folder of an entry's own: kept only when it
   * is the same account, as `sameAccountIdentity` tells, and signed out there again otherwise. Nothing
   * about the account itself changes.
   */
  private async finishScopeLogin(session: LoginSession, account: StoredAccount, identity: Identity): Promise<void> {
    if (session.finishedAt) return; // Canceled meanwhile: a sign-in started since may be using the home.
    const adapter = this.adapters.claude;
    if (!identity.identity || !sameAccountIdentity("claude", account, identity)) {
      if (session.home) await adapter.logout(session.home).catch(() => undefined);
      const expected = account.email ?? account.label;
      return this.failLogin(session, `You signed in as ${identity.email ?? "another account"}, but this is ${expected}. Sign in as ${expected}.`);
    }
    if (session.finishedAt) return;
    session.finishedAt = Date.now();
    if (session.scope) await this.checkScopeSignIns(session.scope, await this.store.read());
    session.view = { ...session.view, step: "done", message: null };
    console.log(`[ZeroSub] ${account.label} signed in for ${session.scope}`);
  }

  private failLogin(session: LoginSession, message: string): void {
    if (session.finishedAt) return;
    session.finishedAt = Date.now();
    session.handle?.cancel();
    session.view = { ...session.view, step: "failed", message };
    this.scheduleCleanup();
  }
}

// -------------------------------------------------------------------- helpers

/** What the add and edit forms send for a Bedrock account. */
interface BedrockInput {
  region: string;
  source: BedrockSource;
  profile?: string;
  accessKeyId?: string;
  /** Empty keeps the stored one, for the same access key ID. */
  secretAccessKey?: string;
  /** Empty keeps the stored one along with a kept secret; a new secret drops it unless one is typed with it. */
  sessionToken?: string;
  models?: Partial<BedrockModels>;
}

/** A Bedrock account's settings from a form, checked; `current` supplies a kept secret (same key ID only) and the prices. */
function bedrockFromInput(input: BedrockInput, current: BedrockAccount | null): BedrockAccount {
  const region = normalizeRegion(input.region);
  const trim = (value: string | undefined) => value?.trim() || null;
  const models: BedrockModels = { model: "", opus: "", sonnet: "", haiku: "" };
  for (const field of Object.keys(models) as Array<keyof BedrockModels>) {
    const model = input.models?.[field]?.trim() ?? "";
    if (model && !/^[\w.:/-]{3,200}$/.test(model)) throw new Error(`"${model}" doesn't look like a Bedrock model or inference-profile ID`);
    models[field] = model;
  }
  const account: BedrockAccount = {
    region,
    source: input.source,
    profile: null,
    accessKeyId: null,
    secretAccessKey: null,
    sessionToken: null,
    models,
    prices: current?.prices ?? {},
  };
  if (input.source === "profile") {
    const profile = trim(input.profile);
    if (!profile || !/^[\w.+@=,-]{1,128}$/.test(profile)) throw new Error("Enter the name of an AWS profile in the host's ~/.aws config");
    account.profile = profile;
  } else if (input.source === "keys") {
    const keyId = trim(input.accessKeyId);
    if (!keyId || !/^[A-Z0-9]{16,128}$/.test(keyId)) throw new Error("Enter the access key ID (like AKIA… or ASIA…)");
    const typed = trim(input.secretAccessKey);
    const kept = current?.source === "keys" && current.accessKeyId === keyId;
    const secret = typed ?? (kept ? current.secretAccessKey : null);
    if (!secret) throw new Error(kept ? "Enter the secret access key" : "Enter the secret access key for this access key ID");
    account.accessKeyId = keyId;
    account.secretAccessKey = secret;
    // A session token belongs to its secret: kept only with a kept secret.
    account.sessionToken = trim(input.sessionToken) ?? (typed ? null : (current?.sessionToken ?? null));
  }
  return account;
}

function lowerFirst(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/** An adapter's API summary as the app shows it, the key kind and switches filled in. */
function apiView(api: ApiSummary | null | undefined): AccountView["api"] {
  return api ? ApiSummarySchema.parse(api) : null;
}

/** An API account's fields as the app sends them. */
type ApiAccountInput = Partial<TrafficSwitches> & { keyKind?: ApiKeyKind; baseUrl?: string };

function apiBaseUrl(family: Family, input: string | undefined): string | null {
  if (family === "antigravity") return normalizeAntigravityGatewayUrl(input?.trim() || null);
  return input?.trim() ? normalizeBaseUrl(input) : null;
}

/** The traffic switches in `input`, each off unless it's on. */
function trafficSwitches(input: Partial<TrafficSwitches>): TrafficSwitches {
  return {
    disableTelemetry: input.disableTelemetry === true,
    disableErrorReporting: input.disableErrorReporting === true,
    disableNonessentialTraffic: input.disableNonessentialTraffic === true,
  };
}

/** Claude's Auto mode, as Paseo names it: Paseo's default Claude mode, which Bedrock can't run. */
const CLAUDE_AUTO_MODE = "auto";

/**
 * ChatGPT (Codex) modes that never wait for a person to approve anything, as Paseo names them:
 * Auto-review (Paseo's default Codex mode) has Codex's auto-reviewer answer approval requests, and
 * Full Access makes none. Default Permissions (`auto`) asks the user, so it isn't one.
 */
const CODEX_UNATTENDED_MODES: ReadonlySet<string> = new Set(["auto-review", "full-access"]);

/** Whether a Claude agent runs in Auto mode. One whose mode isn't known counts too: Auto is Paseo's default. */
function runsAutoMode(modeId: string | null | undefined): boolean {
  return modeId === undefined || modeId === null || modeId === CLAUDE_AUTO_MODE;
}

/** The timeline's word when paid fallback left Bedrock out for an agent in Auto mode. */
function autoModeSkipNote(label: string): string {
  return `${label} (AWS Bedrock) wasn't used: Bedrock can't run Claude's Auto mode, which needs the Anthropic API. Switch this agent to another mode (Accept File Edits, say) to let it move there.`;
}

/** The timeline's word when Paseo refused Auto mode on a Bedrock account the agent was put on by hand or as the default. */
function autoModeRefusedNote(label: string): string {
  return `Claude's Auto mode can't run on ${label}: on AWS Bedrock it needs the Anthropic API, so Paseo didn't start the turn. Pick another mode for this agent (Accept File Edits, say), or move it to a Claude subscription account. ${label} stays usable.`;
}

function joinDetails(...details: Array<string | null>): string | null {
  const text = details.filter((detail): detail is string => !!detail).join(" ");
  return text || null;
}

/** Why a task carries on in a new agent on `next`, as the hand-off tells that agent. */
function handOffReason(family: Family, from: string, reason: "limit" | "signed_out", next: StoredAccount, paid: boolean): string {
  return (
    (reason === "limit"
      ? `its ${FAMILY_LABEL[family]} account (${from}) reached its usage limit`
      : `its ${FAMILY_LABEL[family]} account (${from}) was signed out`) +
    (paid
      ? ` and every other ChatGPT account is out too, so it moved to ${
          isAzureAccount(next) ? `Azure OpenAI (${next.label}, a paid API billed per token)` : `an OpenAI API key (${next.label}, billed per use)`
        }`
      : "")
  );
}

/** What to do when Claude Code finds the agent's model missing in a Bedrock account's region. */
function bedrockModelNote(label: string, model: string): string {
  return `Bedrock in ${label}'s region doesn't offer ${model}, which Claude Code picked for this agent's model. Claude Code's built-in Bedrock defaults for the opus, sonnet and haiku aliases can be older than a region offers: set the Opus, Sonnet and Haiku models in ${label}'s Bedrock settings (an inference profile your AWS account has, such as global.anthropic.claude-sonnet-5-5), or pick another model for this agent. ${label} stays usable for other models.`;
}

/** The timeline's word on work that moved onto a paid API account by itself (with `paidApiFallback` on; see `isPaidStandIn`). */
function paidFallbackNote(account: StoredAccount): string {
  if (isBedrockAccount(account)) {
    return `Every Claude subscription account is out, so this runs on ${account.label}: AWS Bedrock, a paid API billed per token. It moves back to a Claude account once one has room.`;
  }
  if (isAzureAccount(account)) {
    return `Every ChatGPT subscription account is out, so this runs on ${account.label}: Azure OpenAI, a paid API billed per token. New agents go back to a ChatGPT account once one has room.`;
  }
  if (account.family === "codex") {
    return `Every ChatGPT subscription account is out, so this runs on ${account.label}: an OpenAI API key, billed per use. New agents go back to a ChatGPT account once one has room.`;
  }
  return `Every Claude subscription account is out, so this runs on ${account.label}: an API key, billed per use. It moves back to a Claude account once one has room.`;
}

/**
 * What tells an API key's account from another: where the key goes, and a short hash of the key.
 * A Claude or Pi key with a blank base URL, or Anthropic's, goes to `anthropic`; a ChatGPT one
 * always goes to OpenAI's API (`OPENAI_API_IDENTITY`).
 */
function apiIdentity(family: Family, baseUrl: string | null, digest: string): string {
  if (family === "codex") return `${OPENAI_API_IDENTITY}|${digest}`;
  return `api|${baseUrl === null || baseUrl === ANTHROPIC_API ? "anthropic" : baseUrl}|${digest}`;
}

/** Whether `identity`, as an account was saved with, is `wanted`: one saved with Anthropic's API typed out is the same as one without. */
function sameApiIdentity(identity: string | null, wanted: string): boolean {
  return identity !== null && identity.replace(`api|${ANTHROPIC_API}|`, "api|anthropic|") === wanted;
}

function keyDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function newAccount(fields: Pick<StoredAccount, "id" | "family" | "kind" | "home"> & Partial<Pick<StoredAccount, "auth" | "provider">>): StoredAccount {
  return {
    auth: "subscription",
    ...fields,
    label: "",
    autoLabel: true,
    email: null,
    plan: null,
    organization: null,
    identity: null,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    modelLimits: {},
    createdAt: new Date().toISOString(),
  };
}

/** When the account's limit that keeps an agent on `model` off it lifts: its own, else that of the model's window. */
function limitEnd(account: StoredAccount | undefined, model: string | null | undefined, now: number): string | null {
  if (!account) return null;
  if (account.limitedUntil && isLimited(account, now)) return account.limitedUntil;
  const scoped = Object.entries(account.modelLimits).filter(([scope, limit]) => Date.parse(limit.until) > now && scopeCoversModel(scope, model));
  return scoped.sort((a, b) => Date.parse(b[1].until) - Date.parse(a[1].until))[0]?.[1].until ?? account.limitedUntil;
}

type Limit = Pick<StoredAccount, "limitedUntil" | "limitKind" | "limitedAt" | "limitSource">;

/** The other accounts signed into the same subscription (and so sharing its quota). */
function sameSubscription(state: StoredState, account: StoredAccount): StoredAccount[] {
  return accountsOf(state, account.family).filter((other) => other.id !== account.id && sameAccountIdentity(account.family, other, account));
}

/** Pair Codex logins only when both the workspace and its member are known. */
function canPairSubscription(family: Family, account: StoredAccount, login: Pick<Identity, "identity" | "email">): boolean {
  if (family === "pi" || account.auth !== "subscription") return false;
  if (family === "codex" && (!account.email || !login.email || withoutWorkspace(account.identity) || withoutWorkspace(login.identity))) return false;
  return sameAccountIdentity(family, account, login);
}

/** Allow one subscription login beside the CLI login while still rejecting managed duplicates. */
function managedLoginDuplicate(state: StoredState, family: Family, identity: Identity, except?: string | null): StoredAccount | undefined {
  return accountsOf(state, family).find((other) =>
    other.id !== except && (other.kind !== "main" || !canPairSubscription(family, other, identity)) &&
    sameAccountIdentity(family, other, identity, true),
  );
}

function subscriptionLoginPeer(state: StoredState, account: StoredAccount): StoredAccount | undefined {
  if (account.auth !== "subscription") return undefined;
  return accountsOf(state, account.family).find((other) =>
    other.kind !== account.kind && other.auth === "subscription" && canPairSubscription(account.family, other, account),
  );
}

/** The two logins share a subscription. Transfer routing and known limits without changing either sign-in. */
function preferSubscriptionLogin(state: StoredState, account: StoredAccount, peer: StoredAccount, portable: boolean): void {
  const { family } = account;
  const peerWasDefault = defaultAccount(state, family)?.id === peer.id;
  delete account.pausedFor;
  if (!peer.disabled) peer.pausedFor = account.id;
  peer.disabled = true;
  if (peerWasDefault) state.defaults[family] = account.id;
  const next = state.nextAgent[family];
  if (next?.accountId === peer.id) next.accountId = account.id;
  if (portable) {
    for (const binding of Object.values(state.bindings)) {
      if (binding.accountId === peer.id) binding.accountId = account.id;
    }
  } else {
    // Older sessions may have a home on record without a binding.
    for (const [agentId, session] of Object.entries(state.sessions)) {
      if (session.family === family && !state.bindings[agentId]) {
        state.bindings[agentId] = { accountId: session.accountId, source: "thread", at: session.openedAt };
      }
    }
  }
  const now = Date.now();
  if (isLimited(peer, now) && !isLimited(account, now)) {
    const { limitedUntil, limitKind, limitedAt, limitSource } = peer;
    Object.assign(account, { limitedUntil, limitKind, limitedAt, limitSource });
  }
  for (const [scope, limit] of Object.entries(peer.modelLimits)) {
    if (Date.parse(limit.until) > now && !(Date.parse(account.modelLimits[scope]?.until ?? "") >= Date.parse(limit.until))) {
      account.modelLimits[scope] = limit;
    }
  }
}

/** Returns true when the CLI login's account was replaced by a different one, which drops what the slot knew of the old one's limit. */
function applyIdentity(account: StoredAccount, identity: Identity, state: StoredState): boolean {
  const handedOver = account.kind === "main" && identity.signedIn && !!account.identity && !!identity.identity && !sameAccountIdentity(account.family, account, identity);
  applyIdentityFields(account, identity, state);
  if (!handedOver) return false;
  delete account.codexFastUntil;
  account.limitedUntil = null;
  account.limitKind = null;
  account.limitedAt = null;
  account.limitSource = undefined;
  account.modelLimits = {};
  const now = Date.now();
  const twins = sameSubscription(state, account);
  const limited = twins.find((other) => isLimited(other, now));
  if (limited) {
    const { limitedUntil, limitKind, limitedAt, limitSource } = limited;
    Object.assign(account, { limitedUntil, limitKind, limitedAt, limitSource });
  }
  // The new subscription's model limits are the ones its other slots know of.
  for (const twin of twins) {
    for (const [scope, limit] of Object.entries(twin.modelLimits)) {
      if (Date.parse(limit.until) > now) account.modelLimits[scope] = limit;
    }
  }
  return true;
}

function enforceSubscriptionLoginPair(state: StoredState, account: StoredAccount, portable: boolean): void {
  if (!account.signedIn || !account.identity || account.disabled) return;
  const peer = subscriptionLoginPeer(state, account);
  if (peer && account.kind === "managed") preferSubscriptionLogin(state, account, peer, portable);
  else if (peer?.signedIn && !peer.disabled) preferSubscriptionLogin(state, peer, account, portable);
}

function applyIdentityFields(account: StoredAccount, identity: Identity, state: StoredState): void {
  account.signedIn = identity.signedIn;
  if (!identity.signedIn) {
    dropNextPick(state, account);
    return;
  }
  // A key read without its workspace says less than the one stored for the same person, which stays.
  const vaguer = withoutWorkspace(identity.identity) && !withoutWorkspace(account.identity) && sameAccountIdentity(account.family, account, identity);
  account.email = account.family === "antigravity" ? identity.email : identity.email ?? account.email;
  account.plan = identity.plan ?? account.plan;
  account.organization = identity.organization ?? account.organization;
  if (!vaguer) account.identity = account.family === "antigravity" ? identity.identity : identity.identity ?? account.identity;
  // An identity without an email (Pi's) has nothing better to call an account that has a name.
  if ((account.autoLabel && (identity.email || !account.label)) || !account.label) {
    account.label = suggestLabel(account, state);
    account.autoLabel = true;
  }
}

/** "work" for work@acme.com, or the full address when another account would read the same. */
export function suggestLabel(account: StoredAccount, state: StoredState): string {
  const others = accountsOf(state, account.family).filter((entry) => entry.id !== account.id);
  if (account.email) {
    const local = account.email.split("@")[0] ?? account.email;
    const clash = others.some(
      (entry) => entry.label.toLowerCase() === local.toLowerCase() || entry.email?.split("@")[0]?.toLowerCase() === local.toLowerCase(),
    );
    return clash ? account.email : local;
  }
  const base = FAMILY_LABEL[account.family];
  let index = others.length + 1;
  while (others.some((entry) => entry.label === `${base} ${index}`)) index += 1;
  return `${base} ${index}`;
}

type AgentSnapshot = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function toAgentInfo(agent: AgentSnapshot): AgentInfo {
  const { metadata, controls, options } = agent as CodexSpeedState;
  // Agent-spawned workers (messaged by another agent rather than a human) keep
  // `lastUserMessageAt: null` even while running or after completing turns. Checking `status ===
  // "running"` (covers the pre-turn_started window after `send_agent_prompt`), `activeTurn.turnId`,
  // token usage, and `lastSettledTurnId` (the only persisted turn marker on stored snapshots when
  // `lastUserMessageAt` is null — trading off the rare synthetic ID set on an error outside a turn
  // against stranding active subagents on the wrong account) recognizes those threads as started.
  const turnState = agent as {
    activeTurn?: { turnId?: unknown } | null;
    lastSettledTurnId?: unknown;
    lastUsage?: {
      contextWindowUsedTokens?: number | null;
      inputTokens?: number | null;
      outputTokens?: number | null;
    } | null;
  };
  const usedTokens =
    (turnState.lastUsage?.contextWindowUsedTokens ?? 0) > 0 ||
    (turnState.lastUsage?.inputTokens ?? 0) > 0 ||
    (turnState.lastUsage?.outputTokens ?? 0) > 0;
  return {
    id: agent.id,
    provider: agent.provider,
    workspaceId: agent.workspaceId ?? null,
    status: agent.status,
    archived: Boolean(agent.archivedAt),
    hasHistory: Boolean(
      agent.lastUserMessageAt ||
      agent.status === "running" ||
      hasNonEmptyString(turnState.activeTurn?.turnId) ||
      hasNonEmptyString(turnState.lastSettledTurnId) ||
      usedTokens,
    ),
    title: agent.title ?? null,
    continuedFrom: agent.labels?.[CONTINUED_FROM_LABEL] ?? null,
    parentId: agent.labels?.[PARENT_LABEL]?.trim() || null,
    asking: (agent.pendingPermissions?.length ?? 0) > 0,
    lastMessageAt: Date.parse(agent.lastUserMessageAt ?? "") || 0,
    updatedAt: Date.parse(agent.updatedAt) || 0,
    backgroundWork: (agent as { backgroundWork?: { count?: number } }).backgroundWork?.count ?? 0,
    waitingOn: (agent as { waitingOn?: number | null }).waitingOn ?? 0,
    modeId: agent.currentModeId ?? null,
    named: metadata ? metadata[AGENT_METADATA_KEY] === agent.id : null,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    promptModel: agent.runtimeInfo?.model ?? agent.model ?? null,
    codexSpeed: { metadata, controls, options },
  };
}

/** The agent, or null once Paseo says it doesn't know it. A lookup that fails throws. */
async function lookUpAgent(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  return agent ? toAgentInfo(agent) : null;
}

/** The agent, or null when it's gone or can't be looked up: for callers that then leave it alone. */
async function agentInfo(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  return lookUpAgent(paseo, agentId).catch(() => null);
}

/**
 * The agent; null once Paseo says it has no such agent, or the ID is one of its hidden helpers';
 * undefined while Paseo can't say.
 */
async function findAgent(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null | undefined> {
  const agent = await paseo.agents
    .ref(agentId)
    .refresh()
    .then((result) => result?.agent ?? null)
    // Paseo 0.9 and 0.10 answer an ID they don't know (their own helpers' included) with an error
    // rather than no agent. Any other error means no answer yet.
    .catch((error: unknown) => (/Agent not found/.test(describe(error)) ? null : undefined));
  if (agent === undefined) return undefined;
  return agent && !(agent as { internal?: boolean }).internal ? toAgentInfo(agent) : null;
}

function unchecked(error: unknown): ReopenResult {
  return { outcome: "failed", error: `Paseo couldn't say what the agent is doing (${describe(error)})`, timedOut: false, unchecked: true };
}

const MAX_PAGES = 100;

async function listAgents(paseo: PaseoApi, includeArchived: boolean, includeBackground = false): Promise<{ agents: AgentInfo[]; complete: boolean }> {
  const agents: AgentInfo[] = [];
  const filter = { ...(includeArchived ? { includeArchived: true } : {}), ...(includeBackground ? { includeBackground: true } : {}) };
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({
      ...(includeArchived || includeBackground ? { filter } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of result.entries) agents.push(toAgentInfo(agent));
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) return { agents, complete: true };
    cursor = result.pageInfo.nextCursor;
  }
  return { agents, complete: false };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([task.catch(() => undefined), delay(ms)]);
}

/** Whether `task` settles within `ms`. A rejection then is the caller's to read from `task`. */
async function settles(task: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  try {
    return await Promise.race([task.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a reload that didn't work means for the agent, for its timeline note. */
function failureDetail(result: { error: string; timedOut: boolean; unchecked?: boolean }): string {
  if (result.unchecked) return `It wasn't reloaded, since ${result.error.replace(/\.$/, "")}. It moves on a later try.`;
  return result.timedOut
    ? "Paseo didn't confirm the reload in time, so it may have moved already."
    : `Reloading it didn't work: ${result.error.replace(/\.$/, "")}.`;
}

/** `task`, or a rejection with `message` once `ms` pass without it settling. */
function deadline<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([task, expired]).finally(() => clearTimeout(timer));
}

function log(message: string, error: unknown): void {
  console.error(`[ZeroSub] ${message}`, describe(error));
}

/**
 * A page of an agent's timeline without ZeroSub's refusals over a quota maximum, nor the follow-ups
 * of its own they refused. Paseo keeps a refused prompt as the user's message, followed by the
 * refusal as an error, though it never reached the agent: after ZeroSub's own follow-up, the agent's
 * last turn is still the one before it. Anyone else's refused prompt stays: someone wrote to the
 * agent since. Paseo reads two errors in a row as one row, so only the refusal's part of one goes.
 */
function withoutRefusedFollowUps(items: readonly AgentTimelineItem[], followUp: string): AgentTimelineItem[] {
  const kept: AgentTimelineItem[] = [];
  for (const item of items) {
    const parts = item.type === "assistant_message" && item.text.startsWith("[System Error]") ? item.text.split(/(?=\[System Error\])/) : [];
    const rest = parts.filter((part) => !REFUSED_OVER_MAXIMUM.test(part));
    if (item.type !== "assistant_message" || rest.length === parts.length) {
      kept.push(item);
      continue;
    }
    if (REFUSED_OVER_MAXIMUM.test(parts[0]!)) {
      // The prompt it refused is the row before it, unless a plugin's note came in between.
      const prompt = kept.findLastIndex((row) => row.type !== "plugin");
      const row = kept[prompt];
      if (row?.type === "user_message" && row.text.trim() === followUp.trim()) kept.splice(prompt, 1);
    }
    if (rest.length > 0) kept.push({ ...item, text: rest.join("") });
  }
  return kept;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The signed-out Antigravity CLI login, which Accounts leaves out until it has a number or agents. */
function hiddenLogin(entry: StoredAccount): boolean {
  return entry.family === "antigravity" && entry.kind === "main" && !entry.signedIn && entry.priority === undefined;
}

/** Insert in the same order the cards show. Only the numbered prefix participates in routing. */
function moveAccount(family: StoredAccount[], account: StoredAccount, position: number | null): void {
  // Skip the hidden login: numbering it would take the place of a card shown ahead of the chosen one.
  const others = inOrder(family.filter((entry) => entry !== account && entry.auth !== "api" && !hiddenLogin(entry)));
  const numbered = others.filter((entry) => entry.priority !== undefined).length;
  if (position !== null) {
    if (position > others.length + 1) throw new Error("That position no longer exists. Refresh Accounts and try again.");
    if (numbered >= 9 && account.priority === undefined) throw new Error("Clear a position before adding another account to the order.");
    others.splice(position - 1, 0, account);
  } else {
    delete account.priority;
  }
  // Fill gaps before the chosen position and repair old ties, without numbering the rest.
  const count = position === null ? numbered : Math.max(numbered + 1, position);
  others.forEach((entry, index) => {
    if (index < Math.min(count, 9)) entry.priority = index + 1;
    else delete entry.priority;
  });
}
