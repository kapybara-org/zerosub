import { openExternalUrl, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Modal, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { formatPlan } from "../shared/format";
import { FAMILY_LABEL, onAnthropicApi, type AccountView, type Family, type LoginMethod, type LoginView } from "../shared/model";
import { cancelLogin, importAccount, importAntigravityAccount, startLogin, submitLoginCode } from "../shared/rpc";
import { ApiAccountForm } from "./api-account";
import { AzureAccountForm } from "./azure-account";
import { BedrockAccountForm } from "./bedrock-account";
import { useInputStyle } from "./pi-accounts";
import { SessionsSwitch } from "./sessions-switch";
import { describe, useStore, type ZeroSubStore } from "./store";
import { Button, useText } from "./ui";

type Theme = PluginSurfaceProps["theme"];

export function AddAccountModal({
  theme,
  layout,
  host,
  multiHost,
  store,
  family,
  accountId,
  scope,
  onClose,
}: {
  theme: Theme;
  layout: PluginSurfaceProps["layout"];
  host: PluginSurfaceProps["host"];
  /** The app knows several hosts, so say which one gets the account. */
  multiHost: boolean;
  store: ZeroSubStore;
  family: Family;
  accountId?: string;
  /** With `accountId`: sign that Claude account in in its home in this provider's own config folder. */
  scope?: string;
  onClose(): void;
}) {
  const text = useText(theme);
  const { state } = useStore(store);
  // A browser sign-in finishes by redirecting to `localhost` on the host's computer, so it only
  // works from a browser there, and never on hosts without a desktop (servers, containers).
  // Phones start with a code; the browser stays on offer for someone at the host's computer.
  const mobile = layout.platform === "ios" || layout.platform === "android";
  const hostBrowser = state?.browserSignIn !== false;
  const [method, setMethod] = useState<LoginMethod>(family !== "antigravity" && hostBrowser && !mobile ? "browser" : "code");
  const [loginId, setLoginId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  // A new Claude account can get a proxy of its own first, so the sign-in itself goes through it.
  const askProxy = family === "claude" && !accountId;
  const [proxy, setProxy] = useState("");
  // And it can start on the default sessions folder (see `SessionsSwitch`).
  const [shareSessions, setShareSessions] = useState(false);
  const [proxyDone, setProxyDone] = useState(!askProxy);
  // A new Claude account is a subscription to sign in, an API key or token, a folder that's signed
  // in already, or AWS Bedrock; a new ChatGPT one, a subscription or an Azure OpenAI key. Asked first.
  const askMode = !accountId && (askProxy || family === "codex" || family === "antigravity");
  const [mode, setMode] = useState<"ask" | "subscription" | "api" | "import" | "bedrock">(askMode ? "ask" : "subscription");
  const [apiAdded, setApiAdded] = useState<string | null>(null);
  const [apiWarning, setApiWarning] = useState<string | null>(null);
  const [imported, setImported] = useState<string | null>(null);
  // Each start gets a number; only the newest one's answer counts.
  const attempt = useRef(0);
  /** A sign-in was started for the proxy step as it was last left. */
  const started = useRef(false);
  const closed = useRef(false);

  const begin = useCallback(
    async (next: LoginMethod) => {
      const mine = ++attempt.current;
      setStartError(null);
      setLoginId(null);
      try {
        const login = await store.rpc(startLogin, {
          family,
          accountId,
          method: next,
          proxy: askProxy && proxy.trim() ? proxy.trim() : undefined,
          shareSessions: askProxy && shareSessions ? true : undefined,
          scope: accountId ? scope : undefined,
        });
        // The modal closed (or a newer start replaced this one) before the daemon answered.
        if (closed.current || mine !== attempt.current) {
          void store.rpc(cancelLogin, { loginId: login.id }).catch(() => undefined);
          return;
        }
        setLoginId(login.id);
      } catch (error) {
        if (!closed.current && mine === attempt.current) setStartError(describe(error));
      }
    },
    [store, family, accountId, askProxy, proxy, shareSessions, scope],
  );

  useEffect(() => {
    if (!proxyDone || mode !== "subscription" || started.current) return;
    started.current = true;
    void begin(method);
  }, [proxyDone, mode, begin, method]);

  useEffect(() => store.watchClosely(), [store]);

  const login = state?.logins.find((entry) => entry.id === loginId) ?? null;
  const account = login?.accountId ? state?.accounts.find((entry) => entry.id === login.accountId) : undefined;
  const finished = login ? login.step === "done" || login.step === "failed" || login.step === "canceled" : false;

  const close = useCallback(() => {
    closed.current = true;
    if (loginId && !finished) void store.rpc(cancelLogin, { loginId }).catch(() => undefined);
    onClose();
  }, [loginId, finished, store, onClose]);

  // Claude's flow serves both links at once; ChatGPT and Grok need a fresh flow to switch (Cursor has one link).
  const switchMethod = useCallback(
    (next: LoginMethod) => {
      setMethod(next);
      if (family !== "claude") void begin(next);
    },
    [family, begin],
  );

  // Back to the proxy step: the sign-in started with the old one stops, and starts again after.
  const changeProxy = useCallback(() => {
    // A start still under way is answered for an older attempt, so it's canceled when it comes back.
    attempt.current += 1;
    started.current = false;
    if (loginId && !finished) void store.rpc(cancelLogin, { loginId }).catch(() => undefined);
    setLoginId(null);
    setStartError(null);
    setProxyDone(false);
  }, [loginId, finished, store]);

  const azure = family === "codex";
  const antigravity = family === "antigravity";
  const title = accountId
    ? scope
      ? `Sign in for ${scope}`
      : "Sign in again"
    : mode === "bedrock"
      ? "Add AWS Bedrock account"
      : mode === "api"
      ? azure
        ? "Add Azure OpenAI account"
        : `Add ${antigravity ? "Antigravity" : "Claude"} API account`
      : mode === "import"
        ? "Add a signed-in folder"
        : `Add ${FAMILY_LABEL[family]} account`;
  let body: ReactNode;
  if (mode === "ask") {
    body = (
      <ModeStep
        theme={theme}
        family={azure ? "codex" : antigravity ? "antigravity" : "claude"}
        autoSwitch={state?.autoSwitch ?? true}
        paidFallback={state?.paidApiFallback ?? false}
        onSubscription={() => setMode("subscription")}
        onApi={() => setMode("api")}
        onImport={() => setMode("import")}
        onBedrock={() => setMode("bedrock")}
        onCancel={close}
      />
    );
  } else if (mode === "import") {
    const added = imported ? state?.accounts.find((entry) => entry.id === imported) : undefined;
    body = imported ? (
      <>
        <Text style={text.heading}>Account added</Text>
        <Text style={text.body}>
          {added ? describeAccount(added) : "The account"} is ready, signed in as it was. New {FAMILY_LABEL[family]} agents
          {multiHost ? ` on ${host.label}` : ""} can use it, and you can move an agent to it from the account button in the
          message box.
        </Text>
        <Row>
          <Button theme={theme} tone="primary" label="Done" tooltip="Close this window" tooltipAlign="end" onPress={onClose} />
        </Row>
      </>
    ) : (
      <ImportStep theme={theme} store={store} family={antigravity ? "antigravity" : "claude"} onDone={setImported} onCancel={close} />
    );
  } else if (mode === "api" || mode === "bedrock") {
    const added = apiAdded ? state?.accounts.find((entry) => entry.id === apiAdded) : undefined;
    body = apiAdded ? (
      <>
        <Text style={text.heading}>Account added</Text>
        <Text style={text.body}>
          {added?.label ?? "The account"} is ready. Make it the default, or pick it for an agent from the account button in
          the message box;{" "}
          {(azure || mode === "bedrock" || (added?.family === "claude" && onAnthropicApi(added.api?.baseUrl))) && state?.paidApiFallback
            ? `ZeroSub moves agents onto it by itself only when every ${azure ? "ChatGPT" : "Claude"} subscription account is out.`
            : "ZeroSub never moves agents onto it by itself."}
        </Text>
        {apiWarning ? <Text style={text.warning}>{apiWarning}</Text> : null}
        <Row>
          <Button theme={theme} tone="primary" label="Done" tooltip="Close this window" tooltipAlign="end" onPress={onClose} />
        </Row>
      </>
    ) : mode === "bedrock" ? (
      <BedrockAccountForm
        theme={theme}
        store={store}
        paidFallback={state?.paidApiFallback ?? false}
        onDone={(id, warning) => {
          setApiWarning(warning);
          setApiAdded(id);
        }}
        onCancel={close}
      />
    ) : azure ? (
      <AzureAccountForm
        theme={theme}
        store={store}
        paidFallback={state?.paidApiFallback ?? false}
        onDone={(id, warning) => {
          setApiWarning(warning);
          setApiAdded(id);
        }}
        onCancel={close}
      />
    ) : (
      <ApiAccountForm theme={theme} store={store} family={antigravity ? "antigravity" : "claude"} onDone={setApiAdded} onCancel={close} />
    );
  } else if (!proxyDone) {
    body = (
      <ProxyStep
        theme={theme}
        proxy={proxy}
        onChange={setProxy}
        shareSessions={shareSessions}
        onShareSessions={setShareSessions}
        onCancel={close}
        onContinue={() => setProxyDone(true)}
      />
    );
  } else if (startError) {
    body = (
      <>
        <Text style={text.danger}>{startError}</Text>
        <Row>
          <Button theme={theme} label="Close" tooltip="Close without adding an account" tooltipAlign="end" onPress={close} />
          {askProxy ? (
            <Button theme={theme} label="Change proxy" tooltip="Go back and change the proxy for this account" tooltipAlign="end" onPress={changeProxy} />
          ) : null}
          <Button
            theme={theme}
            tone="primary"
            icon="RefreshCw"
            label="Try again"
            tooltip="Start the sign-in again"
            tooltipAlign="end"
            onPress={() => void begin(method)}
          />
        </Row>
      </>
    );
  } else if (!login || login.step === "starting") {
    body = <Waiting theme={theme} label="Preparing sign-in…" />;
  } else if (login.step === "waiting") {
    body = (
      <SignInSteps
        theme={theme}
        store={store}
        login={login}
        family={family}
        method={method}
        browserUsable={hostBrowser}
        onSwitch={switchMethod}
      />
    );
  } else if (login.step === "verifying") {
    body = <Waiting theme={theme} label="Checking your account…" />;
  } else if (login.step === "done") {
    const who = account ? describeAccount(account) : "The account";
    body = (
      <>
        <Text style={text.heading}>You're signed in</Text>
        <Text style={text.body}>
          {who} is ready. New {FAMILY_LABEL[family]} agents{multiHost ? ` on ${host.label}` : ""} can use it, and you can
          move an agent to it from the account button in the message box.
        </Text>
        <Row>
          <Button theme={theme} tone="primary" label="Done" tooltip="Close this window" tooltipAlign="end" onPress={onClose} />
        </Row>
      </>
    );
  } else {
    body = (
      <>
        <Text style={login.step === "failed" ? text.danger : text.muted}>
          {login.message ?? (login.step === "canceled" ? "Sign-in was canceled." : "Sign-in failed.")}
        </Text>
        <Row>
          <Button theme={theme} label="Close" tooltip="Close without adding an account" tooltipAlign="end" onPress={close} />
          <Button
            theme={theme}
            tone="primary"
            icon="RefreshCw"
            label="Try again"
            tooltip="Start the sign-in again"
            tooltipAlign="end"
            onPress={() => void begin(method)}
          />
        </Row>
      </>
    );
  }

  return (
    <Modal title={title} open onOpenChange={(open) => (open ? undefined : close())}>
      <Modal.Content>
        {multiHost && !accountId && login?.step !== "done" ? (
          <Text style={text.small}>Adds the account on {host.label} only. Other hosts sign in separately.</Text>
        ) : null}
        {body}
      </Modal.Content>
    </Modal>
  );
}

export function SignInSteps({
  theme,
  store,
  login,
  family,
  method,
  browserUsable,
  onSwitch,
}: {
  theme: Theme;
  store: ZeroSubStore;
  login: LoginView;
  family: Family;
  method: LoginMethod;
  /** A browser on the host's computer can finish the sign-in, so offer that route too. */
  browserUsable: boolean;
  onSwitch(method: LoginMethod): void;
}) {
  const text = useText(theme);
  const toast = useToast();
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);

  // Claude: the browser link completes by itself; the code link works from any device. Cursor's one
  // link works from any device too: cursor-agent asks Cursor whether it was used.
  const anywhere = family === "cursor";
  const pasteFlow = (family === "claude" || family === "antigravity") && (method === "code" || !login.url) && Boolean(login.codeUrl);
  const link = pasteFlow ? login.codeUrl : login.url ?? login.codeUrl;
  // Signing in on claude.ai or chatgpt.com leaves that browser signed in as the added account, so
  // the person's own links (chats, artifacts) would then open on it. A private window keeps the
  // sign-in apart; copying the link is the step that leads there, so it comes first.
  const privateWindow = family === "claude" || family === "codex";

  const open = useCallback(() => {
    if (link) void openExternalUrl(link).catch((error: unknown) => toast.error(describe(error)));
  }, [link, toast]);
  const copy = useCallback(
    async (value: string, what: string) => {
      try {
        await copyText(value);
        toast.show(`${what} copied`, { variant: "success" });
      } catch {
        toast.error("Couldn't copy. Select the text and copy it yourself.");
      }
    },
    [toast],
  );
  const submit = useCallback(async () => {
    const value = code.trim();
    if (!value) return;
    setSubmitting(true);
    setCodeError(null);
    try {
      await store.rpc(submitLoginCode, { loginId: login.id, code: value });
    } catch (error) {
      setCodeError(describe(error));
    } finally {
      setSubmitting(false);
    }
  }, [code, login.id, store]);

  const inputStyle = useMemo(
    () => ({
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
    }),
    [theme],
  );

  const service = family === "codex" ? "ChatGPT" : FAMILY_LABEL[family];
  const canSwitch = family !== "antigravity" && browserUsable && !anywhere && (family !== "claude" || (Boolean(login.url) && Boolean(login.codeUrl)));
  return (
    <View style={{ gap: 16 }}>
      <Step theme={theme} number={1} title={`Open the ${service} sign-in page`}>
        <Text style={text.muted}>
          {pasteFlow || login.userCode || anywhere
            ? "Sign in with the account you want to add. This works on any device, including your phone."
            : "Sign in with the account you want to add, using a browser on the host's own computer. It finishes by itself."}
        </Text>
        {privateWindow && link ? (
          <>
            <Text selectable numberOfLines={2} style={text.small}>
              {link}
            </Text>
            <Text style={text.muted}>Open it in a private window so your browser stays signed in as you.</Text>
          </>
        ) : null}
        <Row start>
          {privateWindow ? (
            <>
              <Button
                theme={theme}
                tone="primary"
                icon="Copy"
                label="Copy link"
                tooltip="Copy the sign-in link to open in a private window"
                tooltipAlign="start"
                disabled={!link}
                onPress={() => (link ? void copy(link, "Link") : undefined)}
              />
              <Button
                theme={theme}
                icon="ExternalLink"
                label="Open in browser"
                tooltip={`Open the sign-in page in your browser. It stays signed in to ${service} as the account you add.`}
                tooltipAlign="start"
                disabled={!link}
                onPress={open}
              />
            </>
          ) : (
            <>
              <Button
                theme={theme}
                tone="primary"
                icon="ExternalLink"
                label="Open sign-in page"
                tooltip={`Open the ${service} sign-in page in your browser`}
                tooltipAlign="start"
                disabled={!link}
                onPress={open}
              />
              {link ? (
                <Button
                  theme={theme}
                  icon="Copy"
                  label="Copy link"
                  tooltip="Copy the sign-in link, for example to open it on another device"
                  tooltipAlign="start"
                  onPress={() => void copy(link, "Link")}
                />
              ) : null}
            </>
          )}
        </Row>
      </Step>

      {login.userCode ? (
        <Step theme={theme} number={2} title="Enter this code on that page">
          <Text selectable style={text.mono}>
            {login.userCode}
          </Text>
          <Row start>
            <Button
              theme={theme}
              icon="Copy"
              label="Copy code"
              tooltip="Copy the code to enter on the sign-in page"
              tooltipAlign="start"
              onPress={() => void copy(login.userCode ?? "", "Code")}
            />
          </Row>
          {family === "codex" ? (
            <Text style={text.small}>
              If the page says code sign-in is off, turn on device code sign-in in ChatGPT → Settings → Security (or ask
              your workspace admin), then try again.
            </Text>
          ) : null}
        </Step>
      ) : null}

      {pasteFlow ? (
        <Step theme={theme} number={2} title="Paste the code shown after you sign in">
          <TextInput
            value={code}
            onChangeText={setCode}
            placeholder="Paste code"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={() => void submit()}
            style={inputStyle}
            accessibilityLabel="Sign-in code"
          />
          {codeError ? <Text style={text.danger}>{codeError}</Text> : null}
          <Row start>
            <Button
              theme={theme}
              tone="primary"
              label="Continue"
              tooltip="Finish signing in with the pasted code"
              tooltipAlign="start"
              busy={submitting}
              disabled={!code.trim()}
              onPress={() => void submit()}
            />
          </Row>
        </Step>
      ) : (
        <Waiting theme={theme} label="Waiting for you to finish signing in…" />
      )}

      {login.message ? <Text style={text.small}>{login.message}</Text> : null}

      {canSwitch ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => onSwitch(method === "code" ? "browser" : "code")}
          style={{ alignSelf: "flex-start", paddingVertical: 4 }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
            {method === "code" ? "At the host's computer? Use its browser instead" : "On a different device? Use a code instead"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Step({ theme, number, title, children }: { theme: Theme; number: number; title: string; children: ReactNode }) {
  const text = useText(theme);
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <View
        style={{
          width: 24,
          height: 24,
          borderRadius: 12,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>{number}</Text>
      </View>
      <View style={{ flex: 1, gap: 8 }}>
        <Text style={text.strong}>{title}</Text>
        {children}
      </View>
    </View>
  );
}

/** "work (work@acme.com) · Max": an account as the finished steps name it. */
function describeAccount(account: AccountView): string {
  return `${account.label}${account.email && account.email !== account.label ? ` (${account.email})` : ""}${
    account.plan ? ` · ${formatPlan(account.plan)}` : ""
  }`;
}

/**
 * How a new account connects: a Claude one, a subscription to sign in, an API key or token, a
 * folder that's signed in already, or AWS Bedrock; a ChatGPT one, a subscription to sign in or an
 * Azure OpenAI key.
 */
function ModeStep({
  theme,
  family,
  autoSwitch,
  paidFallback,
  onSubscription,
  onApi,
  onImport,
  onBedrock,
  onCancel,
}: {
  theme: Theme;
  family: "claude" | "codex" | "antigravity";
  /** Agents move off an account at its limit by themselves only with automatic switching on. */
  autoSwitch: boolean;
  /** Paid API accounts may take work over by themselves once every subscription is out. */
  paidFallback: boolean;
  onSubscription(): void;
  onApi(): void;
  onImport(): void;
  /** Offered for Claude only. */
  onBedrock(): void;
  onCancel(): void;
}) {
  const text = useText(theme);
  const claude = family === "claude";
  const antigravity = family === "antigravity";
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.strong}>How does this account connect?</Text>
      <Choice
        theme={theme}
        title={antigravity ? "Google sign-in" : claude ? "Claude subscription" : "ChatGPT subscription"}
        detail={antigravity ? "Sign in with a Google account and paste the authorization code." : `Sign in with a ${claude ? "Claude Pro or Max" : "ChatGPT Plus, Pro, Team or Business"} account. Usage limits are tracked${
          autoSwitch
            ? " and agents move between accounts automatically."
            : "; turn on automatic switching to have agents move between accounts by themselves."
        }`}
        onPress={onSubscription}
      />
      {claude ? (
        <>
          <Choice
            theme={theme}
            title="API key or token"
            detail={`An Anthropic API key, or a key for another endpoint via its base URL. Billed per use; ${
              paidFallback
                ? "one on Anthropic's own API is used by itself only when every Claude subscription account is out, or when you choose it; one for another endpoint only when you choose it."
                : "used only when you choose it."
            }`}
            onPress={onApi}
          />
          <Choice
            theme={theme}
            title="A folder that's signed in already"
            detail="A Claude Code folder (its CLAUDE_CONFIG_DIR) signed in with a subscription: one you set up yourself, or one kept when you removed its account here. No sign-in; it stays where it is."
            onPress={onImport}
          />
          <Choice
            theme={theme}
            title="AWS Bedrock"
            detail={`Claude Code on Amazon Bedrock in your AWS account, with the host's own AWS credentials, a profile or an access key. Billed per token; ${
              paidFallback ? "used by itself only when every Claude subscription account is out, or when you choose it." : "used only when you choose it."
            }`}
            onPress={onBedrock}
          />
        </>
      ) : antigravity ? (
        <>
          <Choice
            theme={theme}
            title="Gateway API key"
            detail="Connect Antigravity to a Gemini-compatible gateway using its base URL and API key."
            onPress={onApi}
          />
          <Choice
            theme={theme}
            title="A folder that's signed in already"
            detail="An agy folder (its --gemini_dir) signed in with Google: one you set up yourself, or one kept when you removed its account here. No sign-in; it stays where it is."
            onPress={onImport}
          />
        </>
      ) : (
        <Choice
          theme={theme}
          title="Azure OpenAI (API key)"
          detail={`Codex on your Azure OpenAI resource, with its endpoint and key. Billed per token; ${
            paidFallback ? "used by itself only when every ChatGPT subscription account is out, or when you choose it." : "used only when you choose it."
          }`}
          onPress={onApi}
        />
      )}
      <Row>
        <Button theme={theme} label="Cancel" tooltip="Close without adding an account" tooltipAlign="end" onPress={onCancel} />
      </Row>
    </View>
  );
}

function Choice({ theme, title, detail, onPress }: { theme: Theme; title: string; detail: string; onPress(): void }) {
  const text = useText(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={{ gap: 4, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}
    >
      <Text style={text.strong}>{title}</Text>
      <Text style={text.small}>{detail}</Text>
    </Pressable>
  );
}

/** Adds a folder Claude Code or agy is signed in with already, where it is. */
function ImportStep({
  theme,
  store,
  family,
  onDone,
  onCancel,
}: {
  theme: Theme;
  store: ZeroSubStore;
  family: "claude" | "antigravity";
  onDone(accountId: string): void;
  onCancel(): void;
}) {
  const text = useText(theme);
  const inputStyle = useInputStyle(theme);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = useCallback(async () => {
    if (!path.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await store.rpc(family === "antigravity" ? importAntigravityAccount : importAccount, { path: path.trim() });
      await store.refresh();
      onDone(result.accountId);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(false);
    }
  }, [path, store, family, onDone]);
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.strong}>Folder on this host</Text>
      <Text style={text.muted}>
        {family === "antigravity"
          ? "The folder agy was started with as --gemini_dir, the one holding antigravity-cli. ZeroSub checks who it's signed in as, and adds it unless that account is here already."
          : "The folder Claude Code was started with as CLAUDE_CONFIG_DIR, written the same way: its sign-in is saved under that exact path. ZeroSub checks who it's signed in as, and adds it unless that account is here already."}
      </Text>
      <TextInput
        value={path}
        onChangeText={setPath}
        maxLength={1024}
        placeholder={family === "antigravity" ? "~/.gemini.work" : "~/.claude-config/claude-work"}
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        onSubmitEditing={() => void add()}
        style={inputStyle}
        accessibilityLabel="Folder to add"
      />
      <Text style={text.small}>
        {family === "antigravity"
          ? "A full path; ~ is your home folder. Its files are kept as they are. Removing the account here later only takes it out of ZeroSub again."
          : "A full path; ~ is your home folder. Its files are kept as they are; ZeroSub only adds what it shares with your other accounts. Removing the account here later only takes it out of ZeroSub again."}
      </Text>
      {error ? <Text style={text.danger}>{error}</Text> : null}
      <Row>
        <Button theme={theme} label="Cancel" tooltip="Close without adding an account" tooltipAlign="end" onPress={onCancel} />
        <Button
          theme={theme}
          tone="primary"
          label="Add account"
          tooltip="Check the folder's sign-in and add it"
          tooltipAlign="end"
          busy={busy}
          disabled={!path.trim()}
          onPress={() => void add()}
        />
      </Row>
    </View>
  );
}

/** A new Claude account's optional proxy, and whether it uses the default sessions folder, asked before its sign-in starts. */
function ProxyStep({
  theme,
  proxy,
  onChange,
  shareSessions,
  onShareSessions,
  onCancel,
  onContinue,
}: {
  theme: Theme;
  proxy: string;
  onChange(proxy: string): void;
  shareSessions: boolean;
  onShareSessions(share: boolean): void;
  onCancel(): void;
  onContinue(): void;
}) {
  const text = useText(theme);
  const inputStyle = useInputStyle(theme);
  return (
    <>
      <Text style={text.strong}>Proxy for this account (optional)</Text>
      <TextInput
        value={proxy}
        onChangeText={onChange}
        autoFocus
        maxLength={2048}
        placeholder="http://host:port"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={onContinue}
        style={inputStyle}
        accessibilityLabel="Proxy URL"
      />
      <Text style={text.small}>
        http:// or https://, with user:password@ if the proxy needs it. The CLI signs in through it, and the account's agents use it too.
        Leave it empty to use the network the daemon has; you can set one later from the account's card.
      </Text>
      <SessionsSwitch value={shareSessions} onValueChange={onShareSessions} />
      <Row>
        <Button theme={theme} label="Cancel" tooltip="Close without adding an account" tooltipAlign="end" onPress={onCancel} />
        <Button
          theme={theme}
          tone="primary"
          label={proxy.trim() ? "Continue" : "Continue without a proxy"}
          tooltip="Start signing in"
          tooltipAlign="end"
          onPress={onContinue}
        />
      </Row>
    </>
  );
}

function Waiting({ theme, label }: { theme: Theme; label: string }) {
  const text = useText(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 }}>
      <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
      <Text style={text.muted}>{label}</Text>
    </View>
  );
}

function Row({ children, start }: { children: ReactNode; start?: boolean }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: start ? "flex-start" : "flex-end" }}>
      {children}
    </View>
  );
}
