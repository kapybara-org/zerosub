import type { PluginHandlerContext, PluginHookContext, PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { ChangesByCaller } from "./server/agent-changes";
import { AntigravityAdapter } from "./server/antigravity";
import { ClaudeAdapter } from "./server/claude";
import { CodexAdapter } from "./server/codex";
import { CursorAdapter } from "./server/cursor";
import { GrokAdapter } from "./server/grok";
import { MuseAdapter } from "./server/muse";
import { PiAdapter } from "./server/pi";
import { CodexModelUnavailable } from "./server/routing";
import { Service, describe } from "./server/service";
import { preferences } from "./shared/preferences";
import {
  addApiAccount,
  addAzureAccount,
  addBedrockAccount,
  cancelLogin,
  clearAccountLimit,
  getState,
  heldConversations,
  redeemReset,
  removeAccount,
  renameAccount,
  setCodexFastUntil,
  setQuotaCeiling,
  setAccountPriority,
  reorderAccounts,
  setAgentAccount,
  moveBeforeLimit,
  setDefaultAccount,
  setNextAgentAccount,
  setAccountEnabled,
  forkAgent,
  importAccount,
  importPiAccount,
  setAccountProxy,
  setAccountSessionsShared,
  setClaudeHomesDir,
  setPiHomesDir,
  startLogin,
  submitLoginCode,
  updateApiAccount,
  updateAzureAccount,
  updateBedrockAccount,
  detectBedrockRegion,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  const service = new Service({ claude: new ClaudeAdapter(), codex: new CodexAdapter(), pi: new PiAdapter(), grok: new GrokAdapter(), cursor: new CursorAdapter(), antigravity: new AntigravityAdapter(), muse: new MuseAdapter() });
  useOwnConnection(server, service);

  const settings = server.registerSettings(preferences);
  const applySettings = (state: PluginSettingsState<typeof preferences.schema>) => {
    if (state.status === "ready") service.setPreferences(state.values);
  };
  void settings.read().then(applySettings, (error: unknown) => console.error("[ZeroSub] could not read preferences", describe(error)));
  const stopSettings = settings.subscribe(applySettings);

  void service.start().catch((error: unknown) => console.error("[ZeroSub] startup failed; trying again in 30 s", describe(error)));

  // Except for a catalog-confirmed model rejection, if routing fails or takes too long (Paseo fails
  // a hook after 30s), the session simply opens on its usual login. Routing is told it was given
  // up on, so it doesn't record an account the session never opened on.
  server.before("agent.session_open", async ({ request }, context) => {
    const late = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        console.error(`[ZeroSub] routing ${request.agentId} took too long; using the default login`);
        late.abort();
        resolve(undefined);
      }, 15_000);
    });
    try {
      return await Promise.race([service.onSessionOpen(request, context, late.signal), deadline]);
    } catch (error) {
      if (error instanceof CodexModelUnavailable) throw error;
      console.error(`[ZeroSub] could not route ${request.agentId}; using the default login`, describe(error));
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  });

  // Set the speed for an eligible new Codex agent or carry a Claude agent's mode to its first session.
  // On error the request goes on unchanged.
  server.before("agent.create", async ({ request }, context) => {
    try {
      return await service.onAgentCreate(request, context);
    } catch (error) {
      console.error("[ZeroSub] could not prepare a new agent's options", describe(error));
      return undefined;
    }
  });

  checkPrompts(server, service);

  server.on("agent.turn_started", (event, context) => {
    void service.onTurnStarted(event.agent, context).catch(() => undefined);
  });

  // Failover can take longer than a hook invocation is allowed to, so it runs in the background.
  server.on("agent.turn_ended", (event, context) => {
    void service.onTurnEnded(event, context).catch((error: unknown) => {
      console.error(`[ZeroSub] failover for ${event.agent.id} failed`, describe(error));
    });
  });
  // A new agent is in the next state the app reads, so its composer has its account at once.
  server.on("agent.created", (_event, context) => {
    service.onAgentCreated(context);
  });
  server.on("agent.archived", (event) => {
    void service.onAgentArchived(event.agent.id).catch(() => undefined);
  });
  // Paseo 0.11 and later say when an agent closes, though the plugin SDK's types don't list it yet.
  // An older Paseo refuses the event; agents then keep their record until their session next opens.
  try {
    const lifecycle = server as unknown as { on(name: "agent.closed", handler: (event: { agent: { id: string } }) => void): unknown };
    lifecycle.on("agent.closed", (event) => {
      void service.onAgentClosed(event.agent.id).catch(() => undefined);
    });
  } catch (error) {
    console.error("[ZeroSub] this Paseo doesn't report closed agents", describe(error));
  }

  const changes = new ChangesByCaller();
  server.handle(getState, async ({ refreshUsage, accountId, agentsSince }, context) =>
    changes.answer(callerOf(context), await service.view(context.paseo, refreshUsage, accountId), agentsSince));
  server.handle(startLogin, ({ family, method, accountId, proxy, shareSessions, scope }) => service.startLogin(family, method, accountId, proxy, shareSessions, scope));
  server.handle(submitLoginCode, ({ loginId, code }) => service.submitCode(loginId, code));
  server.handle(cancelLogin, ({ loginId }) => service.cancelLogin(loginId));
  server.handle(setQuotaCeiling, async ({ accountId, windowId, percent }) => {
    await service.setQuotaCeiling(accountId, windowId, percent);
    return { ok: true as const };
  });
  server.handle(reorderAccounts, async ({ family, expected, orderedIds }) => {
    await service.reorderAccounts(family, expected, orderedIds);
    return { ok: true as const };
  });
  server.handle(setAccountPriority, async ({ accountId, priority }) => {
    await service.setPriority(accountId, priority);
    return { ok: true as const };
  });
  server.handle(setCodexFastUntil, async ({ accountId, until }, { paseo }) => {
    await service.setCodexFastUntil(paseo, accountId, until);
    return { ok: true as const };
  });
  server.handle(renameAccount, async ({ accountId, label }) => {
    await service.rename(accountId, label);
    return { ok: true as const };
  });
  server.handle(removeAccount, async ({ accountId, signOut, archive }, context) => {
    const { affected, moves, archived } = await service.remove(context.paseo, accountId, signOut === true, archive ?? [], permissionsOf(context));
    return { ok: true as const, movedAgents: affected, moves, archived };
  });
  server.handle(heldConversations, async ({ accountId }, { paseo }) => ({ conversations: await service.heldConversations(paseo, accountId) }));
  server.handle(setNextAgentAccount, ({ accountId, enabled }) => service.setNextAgent(accountId, enabled));
  server.handle(setDefaultAccount, ({ accountId }, context) => service.setDefault(context.paseo, accountId, permissionsOf(context)));
  server.handle(clearAccountLimit, async ({ accountId }) => {
    await service.clearLimit(accountId);
    return { ok: true as const };
  });
  server.handle(redeemReset, ({ accountId, agentId }, context) => service.redeem(context.paseo, accountId, agentId, permissionsOf(context)));
  server.handle(setAgentAccount, ({ agentId, accountId, allowLimited }, context) =>
    service.setAgentAccount(context.paseo, agentId, accountId, { allowLimited: allowLimited === true, permissions: permissionsOf(context) }),
  );
  server.handle(moveBeforeLimit, ({ agentId, accountId, stopBackgroundWork }, context) =>
    service.moveBeforeLimit(context.paseo, agentId, accountId, { stopBackgroundWork, permissions: permissionsOf(context) }));
  server.handle(forkAgent, ({ agentId, destination }, { paseo }) => service.forkAgent(paseo, agentId, destination));
  server.handle(setAccountEnabled, ({ accountId, enabled }, context) => service.setAccountEnabled(context.paseo, accountId, enabled, permissionsOf(context)));
  server.handle(addApiAccount, async (input) => ({ accountId: await service.addApiAccount(input) }));
  server.handle(updateApiAccount, async ({ accountId, ...input }) => {
    await service.updateApiAccount(accountId, input);
    return { ok: true as const };
  });
  server.handle(addAzureAccount, (input) => service.addAzureAccount(input));
  server.handle(updateAzureAccount, async ({ accountId, ...input }) => ({ ok: true as const, ...(await service.updateAzureAccount(accountId, input)) }));
  server.handle(addBedrockAccount, (input) => service.addBedrockAccount(input));
  server.handle(updateBedrockAccount, async ({ accountId, ...input }) => ({ ok: true as const, ...(await service.updateBedrockAccount(accountId, input)) }));
  server.handle(detectBedrockRegion, () => service.detectBedrockRegion());
  server.handle(setAccountProxy, async ({ accountId, proxy }) => ({ ok: true as const, proxy: await service.setProxy(accountId, proxy) }));
  server.handle(setAccountSessionsShared, async ({ accountId, shared }) => ({ ok: true as const, shared: await service.setSessionsShared(accountId, shared) }));
  server.handle(setClaudeHomesDir, async ({ dir }) => ({ ok: true as const, ...(await service.setClaudeHomesDir(dir)) }));
  server.handle(importAccount, async ({ path }) => ({ accountId: await service.importAccount(path) }));
  server.handle(setPiHomesDir, async ({ dir }) => ({ ok: true as const, ...(await service.setPiHomesDir(dir)) }));
  server.handle(importPiAccount, async ({ path }) => ({ accountId: await service.importPiAccount(path) }));

  return async () => {
    stopSettings();
    await service.stop();
  };
}

/** What the caller of an RPC may do in Paseo, which 0.23 and later say; the SDK's types don't list it yet. */
export function permissionsOf(context: object): readonly string[] | undefined {
  return (context as { account?: { permissions?: readonly string[] } }).account?.permissions;
}

/**
 * Gives background work the plugin's own connection, which Paseo 0.23 and later have. The SDK's types
 * ZeroSub builds with don't list it yet; an older Paseo has none, and there every handler gets a
 * connection that lasts.
 */
export function useOwnConnection(server: PluginServerContext, service: Pick<Service, "useOwnConnection">): void {
  const { paseo } = server as PluginServerContext & { paseo?: PluginHookContext["paseo"] };
  if (paseo) service.useOwnConnection(paseo);
}

/**
 * Has Paseo check each prompt against the quota maximums before it goes out. Older daemons don't
 * expose pre-send admission (getpaseo/paseo#10747): routing stays available on those hosts, and
 * nothing a host does here keeps ZeroSub from loading.
 */
export function checkPrompts(server: PluginServerContext, service: Pick<Service, "checkPromptQuota" | "checksPrompts">): void {
  const promptHooks = server as PluginServerContext & {
    addHook?: (
      name: "agent.prompt.before",
      handler: (input: { request: Parameters<Service["checkPromptQuota"]>[0] }, context: PluginHookContext) => Promise<void>,
    ) => () => void;
  };
  try {
    if (promptHooks.addHook) {
      promptHooks.addHook("agent.prompt.before", ({ request }, context) => service.checkPromptQuota(request, context));
      service.checksPrompts();
    }
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Unknown lifecycle hook: agent.prompt.before") {
      console.error("[ZeroSub] this Paseo can't check prompts against quota maximums", describe(error));
    }
  }
}

/**
 * Who calls an RPC, down to the session, whose scope can be narrower than its account's. Paseo 0.23
 * and later say, though the SDK's types don't list it yet; an older one shows everyone the same agents.
 */
export function callerOf(context: PluginHandlerContext): string {
  const { account, origin } = context as PluginHandlerContext & { account?: { id?: string }; origin?: { sessionId?: string } };
  return JSON.stringify([account?.id ?? null, origin?.sessionId ?? null]);
}
