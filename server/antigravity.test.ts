import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { shownFamilies } from "../shared/model";
import { preferences } from "../shared/preferences";
import { missingAdapter, type Identity } from "./adapter";
import { AntigravityAdapter, AntigravityLogin, antigravityEmail, parseAntigravityUsage, signedInAntigravityEmail } from "./antigravity";
import { familiesFromConfig } from "./families";
import { Service } from "./service";
import { findAccount, StateStore, StoredAccountSchema } from "./state";

describe("Antigravity accounts", () => {
  it("routes the built-in provider and leaves independently configured homes and keys alone", () => {
    expect(familiesFromConfig({}).antigravity).toBe("antigravity");
    const families = familiesFromConfig({
      work: { extends: "antigravity" },
      separate: { extends: "antigravity", command: ["agy", "acp", "--gemini-dir", "/other"] },
      key: { extends: "antigravity", env: { GEMINI_API_KEY: "fixture" } },
      gateway: { extends: "antigravity", env: { AGY_LLM_GATEWAY_URL: "https://gateway.example.test" } },
    });
    expect(families).toMatchObject({ antigravity: "antigravity", work: "antigravity" });
    expect(families).not.toHaveProperty("separate");
    expect(families).not.toHaveProperty("key");
    expect(families).not.toHaveProperty("gateway");
    expect(familiesFromConfig({ antigravity: { env: { HOME: "/other" } } }).antigravity).toBeUndefined();
    expect(familiesFromConfig({ antigravity: { command: ["agy", "acp", "--app-data-dir=/other"] } }).antigravity).toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject({
      HOME: "/isolated", SSH_CONNECTION: "paseo", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
      AGY_LLM_GATEWAY_API_KEY: "", AGY_LLM_GATEWAY_URL: "",
    });
  });

  it.skipIf(process.platform !== "linux")("launches a gateway account with its own credentials and proxy", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-gateway-"));
    const adapter = new AntigravityAdapter();
    const baseUrl = "https://gateway.example.test";
    const proxy = "http://127.0.0.1:7890";
    const key = "gateway-test-key";
    const config = {
      keyKind: "api_key" as const, key, baseUrl: baseUrl + "/v1beta/",
      disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false,
    };
    try {
      await expect(adapter.setApi(home, { ...config, baseUrl: "http://127.evil.test" })).rejects.toThrow("https://");
      await adapter.setApi(home, config);
      await adapter.setProxy(home, proxy);
      expect((await stat(join(home, "zerosub-gateway.json"))).mode & 0o777).toBe(0o600);
      expect(await adapter.api(home)).toEqual({ baseUrl, keyHint: "-key" });
      expect(await adapter.env(home)).toMatchObject({
        HOME: home, AGY_LLM_GATEWAY_URL: baseUrl, AGY_LLM_GATEWAY_API_KEY: key,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai", GOOGLE_GEMINI_BASE_URL: "",
        HTTPS_PROXY: proxy,
      });
      await expect(adapter.setApi(home, { ...config, key: null, baseUrl: "https://elsewhere.example.test" }))
        .rejects.toThrow("Enter the key again");
      await adapter.setApi(home, { ...config, key: null, baseUrl });
      await adapter.setProxy(home, null);
      expect(await adapter.env(home)).not.toHaveProperty("HTTPS_PROXY");
      expect(await adapter.usage(home)).toMatchObject({ windows: [], error: "The Antigravity gateway manages usage." });
      await adapter.setApi(home, { ...config, baseUrl: "http://127.0.0.2:8080" });
      expect(await adapter.env(home)).toMatchObject({
        NO_PROXY: expect.stringMatching(/(?:^|,)127\.0\.0\.2(?:,|$)/),
        no_proxy: expect.stringMatching(/(?:^|,)127\.0\.0\.2(?:,|$)/),
      });
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("routes the next Paseo agent through the account picked in ZeroSub", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-route-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const service = new Service({
      claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: new AntigravityAdapter(),
    }, store);
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => null }),
      },
    } as never;
    try {
      const gateway = { family: "antigravity" as const, label: "Gateway", key: "gateway-test-key", baseUrl: "https://gateway.example.test" };
      const id = await service.addApiAccount(gateway);
      await expect(service.addApiAccount({ ...gateway, baseUrl: gateway.baseUrl + "/v1beta" })).rejects.toThrow("already added");
      await service.setNextAgent(id, true);
      const opened = await service.onSessionOpen({
        provider: "antigravity", agentId: "test-steer", workspaceId: "test-workspace", cwd: root,
        reason: "create", purpose: "interactive", env: { GEMINI_API_KEY: "other-key" },
      }, { paseo } as never);
      expect(opened?.env).toMatchObject({
        AGY_LLM_GATEWAY_API_KEY: gateway.key, AGY_LLM_GATEWAY_URL: gateway.baseUrl,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai", GEMINI_API_KEY: "",
      });
      const state = await store.read();
      expect(state.bindings["test-steer"]).toMatchObject({ accountId: id, source: "user" });
      expect(state.nextAgent.antigravity).toBeNull();
      expect(JSON.stringify(state)).not.toContain(gateway.key);
      await store.update((draft) => {
        const gatewayAccount = draft.accounts.find((account) => account.id === id)!;
        draft.accounts.push({
          ...gatewayAccount, id: "antigravity-main", label: "CLI login", kind: "main",
          auth: "subscription", home: null, identity: null,
        });
        draft.defaults.antigravity = id;
      });
      service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
      const balanced = await service.onSessionOpen({
        provider: "antigravity", agentId: "gateway-default", workspaceId: "test-workspace", cwd: root,
        reason: "create", purpose: "interactive", env: {},
      }, { paseo } as never);
      expect(balanced?.env.AGY_LLM_GATEWAY_URL).toBe(gateway.baseUrl);
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux")("passes the pasted code to the official login process", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-login-"));
    const command = join(home, "agy");
    await writeFile(command, '#!/bin/sh\nprintf "https://accounts.google.com/sign-in\\n"\nread -r code\n[ "$code" = "test-code" ]\n', { mode: 0o700 });
    const login = new AntigravityLogin(command, { ...process.env, HOME: home });
    try {
      await vi.waitFor(() => expect(login.progress).toMatchObject({ step: "waiting", codeUrl: "https://accounts.google.com/sign-in" }));
      await expect(login.submitCode("first\nsecond")).rejects.toThrow("single authorization code");
      await login.submitCode("test-code");
      await expect(login.finished).resolves.toMatchObject({ ok: true });
    } finally {
      login.cancel();
      await login.finished;
      await rm(home, { recursive: true });
    }
  });

  it("matches personal Google identities without retaining credential fields", () => {
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":" Example@Google.com ","token":{}}')).toBe("example@google.com");
    expect(antigravityEmail('{"auth_method":"enterprise","id_token_email":"example@google.com"}')).toBeNull();
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":"invalid"}')).toBeNull();
    expect(antigravityEmail("malformed JSON")).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("reads the headless CLI's token file without mistaking it for a desktop sign-in", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    const dir = join(home, ".gemini", "antigravity-cli");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "antigravity-oauth-token"), '{"auth_method":"consumer","id_token_email":"file@example.test"}');
      const keyring = join(home, "secret-tool");
      await writeFile(keyring, '#!/bin/sh\nprintf \'%s\\n\' \'{"auth_method":"consumer","id_token_email":"desktop@example.test"}\'\n', { mode: 0o700 });
      const env = { HOME: home, PATH: home };
      const desktop = { ...env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture" };
      await expect(signedInAntigravityEmail(env)).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail(desktop)).resolves.toBe("desktop@example.test");
      await expect(signedInAntigravityEmail({ ...desktop, SSH_CONNECTION: "fixture" })).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail({ ...env, GEMINI_API_KEY: "fixture" })).resolves.toBeNull();
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("discovers a real CLI sign-in and pauses it when the same account is already used", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-cli-discovery-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const adapter = new AntigravityAdapter();
    const signedOut: Identity = { signedIn: false, email: null, identity: null, organization: null, plan: null };
    const signedIn: Identity = { ...signedOut, signedIn: true, email: "person@example.test", identity: "antigravity|person@example.test" };
    vi.spyOn(adapter, "available").mockResolvedValue({ ok: true, detail: null });
    const identify = vi.spyOn(adapter, "identity").mockResolvedValue(signedOut);
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null });
    const services: Service[] = [];
    const start = async () => {
      const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: adapter }, store);
      services.push(service);
      await service.start();
      await service.stop();
    };
    try {
      await start();
      expect(findAccount(await store.read(), "antigravity-main")).toBeUndefined();
      expect(shownFamilies([], true)).toContain("antigravity");
      await store.update((draft) => {
        draft.accounts.push(StoredAccountSchema.parse({
          id: "antigravity-managed", family: "antigravity", kind: "managed", auth: "subscription",
          label: "Managed", home: join(root, "managed"), signedIn: true,
          identity: signedIn.identity, email: signedIn.email, createdAt: new Date().toISOString(),
        }));
        draft.defaults.antigravity = "antigravity-managed";
      });
      identify.mockResolvedValue(signedIn);
      await start();
      const state = await store.read();
      expect(findAccount(state, "antigravity-main")).toMatchObject({
        email: signedIn.email, signedIn: true, disabled: true, pausedFor: "antigravity-managed",
      });
      expect(state.defaults.antigravity).toBe("antigravity-managed");

      await store.update((draft) => {
        const cli = findAccount(draft, "antigravity-main")!;
        cli.disabled = false;
        delete cli.pausedFor;
        draft.nextAgent.antigravity = { accountId: cli.id, until: new Date(Date.now() + 60_000).toISOString() };
      });
      await start();
      expect(findAccount(await store.read(), "antigravity-main")?.disabled).toBe(false);
      expect((await store.read()).nextAgent.antigravity?.accountId).toBe("antigravity-main");

      await store.update((draft) => { draft.nextAgent.antigravity = null; });
      await start();
      expect(findAccount(await store.read(), "antigravity-main")?.disabled).toBe(true);

      await store.update((draft) => {
        const cli = findAccount(draft, "antigravity-main")!;
        const managed = findAccount(draft, "antigravity-managed")!;
        cli.disabled = false;
        delete cli.pausedFor;
        managed.disabled = true;
        managed.pausedFor = cli.id;
        draft.defaults.antigravity = cli.id;
      });
      identify.mockImplementation(async (home) => home ? signedIn : {
        ...signedIn, email: "different@example.test", identity: "antigravity|different@example.test",
      });
      await start();
      expect(findAccount(await store.read(), "antigravity-managed")).toMatchObject({ disabled: false });
      expect(findAccount(await store.read(), "antigravity-managed")?.pausedFor).toBeUndefined();
    } finally {
      await Promise.all(services.map((service) => service.stop()));
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux")("keeps new agents off a gateway when the CLI sign-in couldn't be checked", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-unchecked-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "available").mockResolvedValue({ ok: true, detail: null });
    // `agy models` failing for a reason other than a sign-out, such as no network yet at boot.
    vi.spyOn(adapter, "identity").mockRejectedValue(new Error("Antigravity could not check the sign-in."));
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null });
    const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: adapter }, store);
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => null }),
      },
    } as never;
    try {
      await service.addApiAccount({ family: "antigravity", label: "Gateway", key: "gateway-test-key", baseUrl: "https://gateway.example.test" });
      await service.start();
      await service.stop();
      expect(findAccount(await store.read(), "antigravity-main")).toMatchObject({ signedIn: false });
      const opened = await service.onSessionOpen({
        provider: "antigravity", agentId: "new-agent", workspaceId: "test-workspace", cwd: root,
        reason: "create", purpose: "interactive", env: {},
      }, { paseo } as never);
      expect(opened?.env).not.toHaveProperty("AGY_LLM_GATEWAY_URL");
      expect((await store.read()).sessions["new-agent"]?.accountId).toBe("antigravity-main");
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("shows quota buckets as usage and ignores disabled and malformed windows", () => {
    expect(parseAntigravityUsage(JSON.stringify({ response: [
      "Gemini Models\tWeekly Limit Remaining\t25%\t2026-11-30T19:58:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t99.5%\t",
      "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
      "invalid",
      "Other\tWeekly Limit Remaining\t101%",
    ].join("\n") }))).toEqual([
      { id: "agy-gemini-models-weekly", label: "Weekly · Gemini Models", usedPercent: 75, resetsAt: "2026-11-30T19:58:00.000Z" },
      { id: "agy-claude-and-gpt-models-5-hour", label: "5-hour · Claude and GPT models", usedPercent: 0.5, resetsAt: null },
    ]);
    expect(parseAntigravityUsage("<error>")).toEqual([]);
  });
});
