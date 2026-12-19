import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shownFamilies } from "../shared/model";
import { preferences } from "../shared/preferences";
import { missingAdapter, type Identity } from "./adapter";
import { AntigravityAdapter, AntigravityLogin, antigravityEmail, parseAntigravityUsage, signedInAntigravityEmail } from "./antigravity";
import { antigravityBinary } from "./binaries";
import { acpCommand, familiesFromConfig } from "./families";
import { forgetSyncs } from "./homes";
import { homesDir, shownPath } from "./paths";
import { run } from "./process";
import { openTunnel } from "./proxy";
import { Service } from "./service";
import { findAccount, StateStore, StoredAccountSchema } from "./state";

vi.mock("./binaries", () => ({ antigravityBinary: vi.fn() }));
vi.mock("./process", async (importOriginal) => ({
  ...await importOriginal<typeof import("./process")>(),
  run: vi.fn(),
}));
// Nothing real is connected to: not Google's token service, nor a proxy the daemon's environment names.
vi.mock("node:tls", async (importOriginal) => ({ ...await importOriginal<typeof import("node:tls")>(), connect: vi.fn() }));
vi.mock("./proxy", async (importOriginal) => ({ ...await importOriginal<typeof import("./proxy")>(), openTunnel: vi.fn() }));

/** Whether Google's token service completes the handshake, or the network is down. */
function googleAnswers(answers: boolean): void {
  vi.mocked(tlsConnect).mockImplementation(() => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    setImmediate(() => (answers ? socket.emit("secureConnect") : socket.emit("error", new Error("getaddrinfo EAI_AGAIN"))));
    return socket as unknown as TLSSocket;
  });
}

describe.skipIf(process.platform !== "linux")("Antigravity identity checks", () => {
  const prompt = "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const failure = { code: 1, stdout: "", stderr: prompt, timedOut: false };

  beforeEach(() => googleAnswers(false));

  it("only takes the sign-in prompt as signed out when the SSH token file is absent or Google answers", async () => {
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue(failure);
    const adapter = new AntigravityAdapter();
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    try {
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "antigravity-oauth-token"), JSON.stringify({
        auth_method: "consumer",
        token: { refresh_token: "fixture", expiry: "2000-01-01T00:00:00Z" },
      }));
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
      // Online, the same prompt means Google refused the stored sign-in (revoked, say).
      googleAnswers(true);
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      vi.mocked(run).mockResolvedValue({ ...failure, stderr: 'oauth2: "invalid_grant" "Bad Request"' });
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      vi.mocked(run).mockResolvedValue({ ...failure, timedOut: true });
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.each([
    ["empty", { code: 0, stdout: "(@ao [], @ao [])\n", stderr: "", timedOut: false }, false],
    ["unlocked entry", { code: 0, stdout: "([objectpath '/item'], @ao [])", stderr: "", timedOut: false }, true],
    ["locked entry", { code: 0, stdout: "(@ao [], [objectpath '/item'])", stderr: "", timedOut: false }, true],
    ["unavailable", { code: 1, stdout: "", stderr: "Service unavailable", timedOut: false }, true],
    ["not running", {
      code: 1, stdout: "", timedOut: false,
      stderr: "Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.secrets was not provided by any .service files\n",
    }, false],
    ["without a session bus", { code: 1, stdout: "", stderr: "Error connecting: Cannot autolaunch D-Bus without X11 $DISPLAY\n", timedOut: false }, false],
  ] as const)("checks the desktop keyring when it is %s", async (_label, keyring, indeterminate) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-desktop-"));
    vi.stubEnv("HOME", home);
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({
      HOME: home, SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture",
    });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : keyring);
    try {
      if (indeterminate) await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      else {
        await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
        const directory = join(home, ".gemini", "antigravity-cli");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
        await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      }
      // gdbus's messages are matched in English, whatever the daemon's locale.
      expect(run).toHaveBeenCalledWith("gdbus", expect.any(Array), expect.objectContaining({ env: expect.objectContaining({ LC_ALL: "C" }) }));
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true });
    }
  });

  it.each([
    ["explicitly selects file storage", { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }],
    ["runs in an SSH session", { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "", DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture" }],
    ["runs on an SSH terminal", { SSH_TTY: "/dev/pts/0", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "", DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture" }],
    // Not "could not check": that would list a CLI login that was never signed in ahead of a gateway.
    ["has no D-Bus session bus", { DBUS_SESSION_BUS_ADDRESS: "", SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" }],
  ])("uses only the token file when the CLI login %s", async (_label, storage) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-file-only-"));
    vi.stubEnv("HOME", home);
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, ...storage });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : {
      code: 0, stdout: "(@ao [], [objectpath '/item'])", stderr: "", timedOut: false,
    });
    try {
      await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true });
    }
  });

  it("asks Google's token service through the proxy agy would use", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-proxy-"));
    const adapter = new AntigravityAdapter();
    const proxy = { https_proxy: "", HTTPS_PROXY: "http://127.0.0.1:7890", no_proxy: "", NO_PROXY: "" };
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, SSH_CONNECTION: "paseo", ...proxy });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue(failure);
    const tunnel = { destroy: vi.fn() };
    vi.mocked(openTunnel).mockClear().mockResolvedValue(tunnel as never);
    googleAnswers(true);
    try {
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      expect(openTunnel).toHaveBeenCalledWith("http://127.0.0.1:7890", "oauth2.googleapis.com", 443, expect.any(AbortSignal));
      expect(tlsConnect).toHaveBeenLastCalledWith(expect.objectContaining({ servername: "oauth2.googleapis.com", socket: tunnel }));
      vi.mocked(openTunnel).mockRejectedValue(new Error("Proxy connection failed"));
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
    } finally {
      await rm(home, { recursive: true });
    }
  });
});

describe.skipIf(process.platform !== "win32")("Antigravity on Windows", () => {
  it("starts an added account's agy through a cmd.exe launcher that passes its folder first", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-cmd-"));
    vi.stubEnv("PASEO_HOME", root);
    try {
      const agy = join(root, "agy.cmd");
      await writeFile(agy, "@echo %*\r\n@exit /b 3\r\n");
      const account = join(root, "my account");
      const wrap = await new AntigravityAdapter().launchWrap(account);
      expect(wrap).toEqual([expect.stringMatching(/agy-gemini-dir-[0-9a-f]{12}\.cmd$/), join(account, ".gemini")]);
      expect(dirname(wrap[0])).toBe(join(root, "zerosub"));
      // As Paseo starts a `.cmd` executable: cmd.exe runs one quoted line.
      const start = (...args: string[]) => {
        const line = [...wrap, ...args].map((arg) => (/[\s&]/.test(arg) ? `"${arg}"` : arg)).join(" ");
        return spawnSync("cmd.exe", ["/d", "/s", "/c", `"${line}"`], { windowsVerbatimArguments: true, encoding: "utf8" });
      };
      const echoed = start(agy, "acp", "--agent", "two words");
      expect(echoed.stdout.trim()).toBe(`--gemini_dir="${join(account, ".gemini")}" acp --agent "two words"`);
      expect(echoed.status).toBe(3);
      // A program's exit code comes through too: Node refuses the unknown option with 9.
      expect(start(process.execPath, "acp").status).toBe(9);
      // A launcher damaged on disk is written again.
      await writeFile(wrap[0], "@echo old\r\n");
      await new AntigravityAdapter().launchWrap(account);
      expect(await readFile(wrap[0], "utf8")).toContain("--gemini_dir=");
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes the launcher once for sessions opening together", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-cmd-"));
    vi.stubEnv("PASEO_HOME", root);
    try {
      const adapter = new AntigravityAdapter();
      const wraps = await Promise.all(Array.from({ length: 8 }, (_, index) => adapter.launchWrap(join(root, `account-${index}`))));
      expect(new Set(wraps.map((wrap) => wrap[0])).size).toBe(1);
      expect(await readdir(join(root, "zerosub"))).toEqual([basename(wraps[0]![0])]);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads the CLI login's email from its token file and never takes a missing file as signed out", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-win-cli-"));
    vi.stubEnv("USERPROFILE", home);
    const adapter = new AntigravityAdapter();
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockResolvedValue({ code: 1, stdout: "", stderr: "Error: Please sign in to view available models.", timedOut: false });
    googleAnswers(false);
    try {
      // The Credential Manager may hold the sign-in, so offline this can't be told.
      await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      expect(run).toHaveBeenCalledTimes(1);
      const gemini = join(home, ".gemini");
      await mkdir(join(gemini, "antigravity-cli"), { recursive: true });
      await writeFile(join(gemini, "antigravity-cli", "antigravity-oauth-token"), '{"auth_method":"consumer","id_token_email":"file@example.test"}');
      await expect(signedInAntigravityEmail({}, gemini)).resolves.toBe("file@example.test");
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true });
    }
  });
});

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

  it("recognises custom ACP Antigravity profiles and leaves independently configured ones alone", () => {
    const base = {
      extends: "acp",
      command: ["/home/me/.local/bin/agy", "acp", "--disable-telemetry", "--include-default-customizations=false", "--agent", "custom-agent"],
      env: { SSH_CONNECTION: "paseo" },
    };
    const families = familiesFromConfig({
      custom: base,
      versioned: { extends: "acp", command: ["/opt/bin/agy-1.6.0", "acp", "--agent", "worker"] },
      blankHome: { ...base, env: { HOME: "", SSH_CONNECTION: "paseo" } },
      disabled: { ...base, enabled: false },
      noExtends: { command: ["agy", "acp"] },
      noAcp: { extends: "acp", command: ["agy", "--agent", "custom-agent"] },
      otherBinary: { extends: "acp", command: ["my-agy", "acp"] },
      geminiDir: { extends: "acp", command: ["agy", "acp", "--gemini-dir", "/other"] },
      geminiDirEq: { extends: "acp", command: ["agy", "acp", "--gemini_dir=/other"] },
      appDataDir: { extends: "acp", command: ["agy", "acp", "--app-data-dir", "/other"] },
      appDataDirEq: { extends: "acp", command: ["agy", "acp", "--app_data_dir=/other"] },
      cliDirName: { extends: "acp", command: ["agy", "acp", "--cli_dir_name", "custom"] },
      endpoint: { extends: "acp", command: ["agy", "acp", "--cloud_code_endpoint=https://example.test"] },
      stubby: { extends: "acp", command: ["agy", "acp", "--use_stubby_auth"] },
      ownHome: { ...base, env: { HOME: "/other", SSH_CONNECTION: "paseo" } },
      ownProfile: { ...base, env: { USERPROFILE: "C:\\Users\\other" } },
      apiKey: { ...base, env: { GEMINI_API_KEY: "fixture" } },
      googleKey: { ...base, env: { GOOGLE_API_KEY: "fixture" } },
      adcCreds: { ...base, env: { GOOGLE_APPLICATION_CREDENTIALS: "/creds.json" } },
      adcAuth: { ...base, env: { AGY_ADC_AUTH: "1" } },
      gcpProject: { ...base, env: { GOOGLE_CLOUD_PROJECT: "proj" } },
      gcpLocation: { ...base, env: { GOOGLE_CLOUD_LOCATION: "us-central1" } },
    });
    expect(families).toMatchObject({
      antigravity: "antigravity",
      custom: "antigravity",
      versioned: "antigravity",
      blankHome: "antigravity",
    });
    const ignored = [
      "disabled", "noExtends", "noAcp", "otherBinary",
      "geminiDir", "geminiDirEq", "appDataDir", "appDataDirEq", "cliDirName", "endpoint", "stubby",
      "ownHome", "ownProfile", "apiKey", "googleKey", "adcCreds", "adcAuth", "gcpProject", "gcpLocation",
    ];
    for (const id of ignored) expect(families[id], id).toBeUndefined();

    // Custom ACP profiles stay routed even when the built-in antigravity entry is disabled.
    const builtInOff = familiesFromConfig({ antigravity: { enabled: false }, custom: base });
    expect(builtInOff.antigravity).toBeUndefined();
    expect(builtInOff.custom).toBe("antigravity");

    expect(acpCommand("antigravity", base)).toBe("/home/me/.local/bin/agy");
    expect(acpCommand("antigravity", { extends: "acp", command: ["cursor-agent", "acp"] })).toBeNull();
    expect(acpCommand("cursor", base)).toBeNull();
    expect(acpCommand("grok", base)).toBeNull();
  });

  it("resolves the agy binary from the built-in provider, falling back to custom ACP profiles and PATH", async () => {
    const { antigravityBinary } = await vi.importActual<typeof import("./binaries")>("./binaries");
    const dir = await mkdtemp(join(tmpdir(), "zerosub-agy-bin-"));
    const prev = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    try {
      expect(await antigravityBinary()).toBe("agy");

      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "config.json"), JSON.stringify({
        agents: {
          providers: {
            "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
          },
        },
      }));
      expect(await antigravityBinary()).toBe("/opt/local/bin/agy");

      await writeFile(join(dir, "config.json"), JSON.stringify({
        agents: {
          providers: {
            antigravity: { command: ["/usr/local/bin/agy", "acp"] },
            "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
          },
        },
      }));
      expect(await antigravityBinary()).toBe("/usr/local/bin/agy");

      await writeFile(join(dir, "config.json"), JSON.stringify({
        agents: {
          providers: {
            antigravity: { enabled: false, command: ["/disabled/agy", "acp"] },
            "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
          },
        },
      }));
      expect(await antigravityBinary()).toBe("/opt/local/bin/agy");
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("starts an added account's agy on its own folder and leaves HOME to the tools it runs", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    const env = await adapter.env("/isolated");
    expect(env).toMatchObject({
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
      AGY_LLM_GATEWAY_API_KEY: "", AGY_LLM_GATEWAY_URL: "",
    });
    expect(env).not.toHaveProperty("HOME");
    expect(env).not.toHaveProperty("SSH_CONNECTION");
    const { run: realRun } = await vi.importActual<typeof import("./process")>("./process");
    const dir = await mkdtemp(join(tmpdir(), "zerosub-agy-wrap-"));
    try {
      const agy = join(dir, "agy");
      await writeFile(agy, '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 3\n', { mode: 0o700 });
      // Paseo starts a wrapped session as [...wrap, command, ...args].
      const [executable, ...wrapArgs] = await adapter.launchWrap(join(dir, "account"));
      await expect(realRun(executable, [...wrapArgs, agy, "acp", "two words"])).resolves.toMatchObject({
        code: 3, stdout: `--gemini_dir=${join(dir, "account", ".gemini")}\nacp\ntwo words\n`,
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("keeps the models an account's plan offers, by the ID Paseo picks them by", async () => {
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    const listed = (stdout: string) => vi.mocked(run).mockResolvedValue({ code: 0, stdout, stderr: "", timedOut: false });
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-models-"));
    const adapter = new AntigravityAdapter();
    try {
      listed([
        "Fetching available models...",
        "gemini-4-neon-high\tGemini Neon (High)",
        "gemini-4-neon-low\tGemini Neon (Low)",
        "gemini-pro-orchestrator-neon\tGemini Pro Orchestrator Neon",
        "claude-opus-5-5-xhigh\tClaude Opus 5.5 (XHigh)",
        "",
      ].join("\n"));
      expect((await adapter.identity(home)).models).toEqual(["gemini-4-neon", "gemini-pro-orchestrator-neon", "claude-opus-5-5"]);
      listed("gemini-helium-low\tGemini Helium (Low)\n");
      expect((await adapter.identity(home)).models).toEqual(["gemini-helium"]);
      // A list in a form ZeroSub doesn't know limits nothing.
      listed("No models available.\n");
      expect((await adapter.identity(home)).models).toBeUndefined();
      // A gateway serves models of its own, named as it likes.
      await adapter.setApi(home, {
        keyKind: "api_key", key: "gateway-test-key", baseUrl: "https://gateway.example.test",
        disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false,
      });
      listed("gateway-model-high\tGateway model\n");
      expect((await adapter.identity(home)).models).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("keeps an agent off an account whose plan lacks its model, in its menu and when picked there", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-plan-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const plan = (id: string) => StoredAccountSchema.parse({
      id, family: "antigravity", kind: "managed", auth: "subscription", label: id, home: join(homesDir(), id),
      signedIn: true, createdAt: new Date().toISOString(),
    });
    await store.update((draft) => {
      draft.accounts.push(plan("antigravity-pro"), plan("antigravity-free"));
      draft.defaults.antigravity = "antigravity-pro";
    });
    // Each plan's models, as its sign-in check (`agy models`) lists them.
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockImplementation(async (_command, args) => ({
      code: 0, stderr: "", timedOut: false,
      stdout: args.some((arg) => arg.includes("antigravity-free"))
        ? "gemini-helium-high\tGemini Helium (High)\n"
        : "gemini-4-neon-high\tGemini Neon (High)\ngemini-helium-high\tGemini Helium (High)\n",
    }));
    const service = new Service({
      claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: new AntigravityAdapter(),
    }, store);
    const at = new Date().toISOString();
    const agent = { id: "agent-1", provider: "antigravity", status: "idle", model: "gemini-4-neon", lastUserMessageAt: at, updatedAt: at, labels: {} };
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => agent, refresh: async () => ({ agent }) }),
      },
      providers: { snapshot: async () => ({ entries: [{ provider: "antigravity", status: "ready", launchWrap: true }] }) },
    } as never;
    try {
      // Before any check, every account is offered.
      const routeIn = async (refresh: boolean) => (await service.view(paseo, refresh)).agents.find((entry) => entry.agentId === agent.id);
      expect(await routeIn(false)).toMatchObject({ accountId: "antigravity-pro", movable: true, withoutModel: [] });
      expect(await routeIn(true)).toMatchObject({ accountId: "antigravity-pro", movable: true, withoutModel: ["antigravity-free"] });
      await expect(service.setAgentAccount(paseo, agent.id, "antigravity-free")).rejects.toThrow("antigravity-free's plan doesn't offer this agent's model");
      await store.update((draft) => {
        draft.defaults.antigravity = "antigravity-free";
      });
      await expect(service.setAgentAccount(paseo, agent.id, null)).rejects.toThrow("antigravity-free's plan doesn't offer this agent's model");
      expect((await store.read()).bindings[agent.id]).toBeUndefined();
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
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
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_LLM_GATEWAY_URL: baseUrl, AGY_LLM_GATEWAY_API_KEY: key,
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

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("lets a conversation reopen on another account, earlier ones included", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-share-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    const adapter = new AntigravityAdapter();
    const cli = (home: string) => join(home, ".gemini", "antigravity-cli");
    const first = join(homesDir(), "antigravity-000000000001");
    const second = join(homesDir(), "antigravity-000000000002");
    const removed = join(homesDir(), "antigravity-000000000003");
    const warn = vi.spyOn(console, "warn");
    try {
      await mkdir(join(cli(root), "conversations"), { recursive: true });
      await writeFile(join(cli(root), "conversations", "cli-login.db"), "the CLI login's");
      await writeFile(join(cli(root), "conversations", "both.db"), "the CLI login's");
      // Added before conversations were shared: its own folder holds some already, the second's none.
      await mkdir(join(cli(first), "conversations"), { recursive: true });
      await writeFile(join(cli(first), "conversations", "earlier.db"), "earlier");
      await writeFile(join(cli(first), "conversations", "both.db"), "first's");
      const written = new Date("2026-01-02T03:04:05Z");
      await utimes(join(cli(first), "conversations", "earlier.db"), written, written);
      await writeFile(join(cli(first), "antigravity-oauth-token"), "first's sign-in");
      await mkdir(join(cli(second), "conversations"), { recursive: true });

      await adapter.prepareHome(first);
      await adapter.prepareHome(second);
      await adapter.prepareHome(removed, async () => false);
      await writeFile(join(cli(first), "conversations", "later.db"), "later");
      await mkdir(join(cli(first), "brain", "later"), { recursive: true });
      await writeFile(join(cli(first), "annotations", "later.pbtxt"), "note");

      expect(adapter.portable).toBe(true);
      for (const home of [root, first, second]) {
        expect((await readdir(join(cli(home), "conversations"))).sort()).toEqual(["both.db", "cli-login.db", "earlier.db", "later.db"]);
        expect(await readFile(join(cli(home), "conversations", "both.db"), "utf8")).toBe("the CLI login's");
        expect((await stat(join(cli(home), "conversations", "earlier.db"))).mtime).toEqual(written);
        expect(await readdir(join(cli(home), "brain"))).toEqual(["later"]);
        expect(await readFile(join(cli(home), "annotations", "later.pbtxt"), "utf8")).toBe("note");
      }
      expect(await readdir(cli(second))).not.toContain("antigravity-oauth-token");
      expect(await readFile(join(cli(first), "antigravity-oauth-token"), "utf8")).toBe("first's sign-in");
      const kept = (await readdir(cli(first))).filter((name) => name.startsWith("conversations.bak-"));
      expect(await Promise.all(kept.map(async (name) => (await readdir(join(cli(first), name))).sort()))).toEqual([["both.db", "earlier.db"]]);
      expect((await readdir(cli(second))).filter((name) => name.includes(".bak-"))).toEqual([]);
      await expect(stat(removed)).rejects.toThrow();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("shares an account's own conversations once they can be moved, never losing one meanwhile", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-busy-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("HOME", root);
    const adapter = new AntigravityAdapter();
    const home = join(homesDir(), "antigravity-000000000001");
    const cli = join(home, ".gemini", "antigravity-cli");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await mkdir(join(cli, "conversations"), { recursive: true });
      await writeFile(join(cli, "conversations", "earlier.db"), "earlier");
      // Stands in for Windows refusing to move a folder agy has a file in open.
      await chmod(cli, 0o555);
      await adapter.prepareHome(home);
      expect(warn).toHaveBeenCalled();
      expect(await readdir(join(cli, "conversations"))).toEqual(["earlier.db"]);
      expect(await readdir(join(root, ".gemini", "antigravity-cli", "conversations")).catch(() => [])).toEqual([]);

      await chmod(cli, 0o755);
      forgetSyncs();
      await adapter.prepareHome(home);
      expect(await readdir(join(root, ".gemini", "antigravity-cli", "conversations"))).toEqual(["earlier.db"]);
      expect(await readdir(join(cli, "conversations"))).toEqual(["earlier.db"]);
      expect((await readdir(cli)).filter((name) => name.startsWith("conversations.bak-"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await chmod(cli, 0o755).catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("keeps an account's own conversations in place when copying them fails, and shares them all later", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-copy-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("HOME", root);
    const adapter = new AntigravityAdapter();
    const home = join(homesDir(), "antigravity-000000000001");
    const cli = join(home, ".gemini", "antigravity-cli");
    const shared = join(root, ".gemini", "antigravity-cli", "conversations");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await mkdir(join(cli, "conversations"), { recursive: true });
      await mkdir(shared, { recursive: true });
      await writeFile(join(shared, "main's.db"), "main's");
      // tmpfs lists the newest first, so `earlier.db` is copied before the copy fails.
      await writeFile(join(cli, "conversations", "unreadable.db"), "unreadable");
      await writeFile(join(cli, "conversations", "earlier.db"), "earlier");
      // Stands in for a copy failing partway (a full disk, say).
      await chmod(join(cli, "conversations", "unreadable.db"), 0o000);
      await adapter.prepareHome(home);
      expect(warn).toHaveBeenCalled();
      expect((await lstat(join(cli, "conversations"))).isSymbolicLink()).toBe(false);
      expect((await readdir(join(cli, "conversations"))).sort()).toEqual(["earlier.db", "unreadable.db"]);
      expect((await readdir(cli)).filter((name) => name.includes(".bak-"))).toEqual([]);
      expect(await readdir(shared)).toEqual(["main's.db"]);

      // The agent stays on the account meanwhile, and its next turns go to the folder put back.
      await writeFile(join(cli, "conversations", "earlier.db"), "earlier, and a later turn");
      await chmod(join(cli, "conversations", "unreadable.db"), 0o644);
      forgetSyncs();
      await adapter.prepareHome(home);
      expect((await lstat(join(cli, "conversations"))).isSymbolicLink()).toBe(true);
      expect((await readdir(shared)).sort()).toEqual(["earlier.db", "main's.db", "unreadable.db"]);
      expect(await readFile(join(shared, "earlier.db"), "utf8")).toBe("earlier, and a later turn");
      expect(await readFile(join(shared, "unreadable.db"), "utf8")).toBe("unreadable");
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux")("waits to share an account's own conversations while a process has one open", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-running-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("HOME", root);
    const adapter = new AntigravityAdapter();
    const home = join(homesDir(), "antigravity-000000000001");
    const cli = join(home, ".gemini", "antigravity-cli");
    const shared = join(root, ".gemini", "antigravity-cli", "conversations");
    // Stands in for agy, which keeps a conversation's database open for its whole session.
    const holding = async (file: string, cwd?: string) => {
      const agy = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); console.log('open'); setInterval(() => {}, 1000)", file], { cwd, stdio: ["ignore", "pipe", "ignore"] });
      await once(agy.stdout, "data");
      return agy;
    };
    const stop = async (agy: ReturnType<typeof spawn>) => {
      agy.kill();
      await once(agy, "exit");
    };
    try {
      await mkdir(join(cli, "conversations"), { recursive: true });
      await mkdir(join(cli, "brain", "earlier"), { recursive: true });
      await writeFile(join(cli, "conversations", "earlier.db"), "earlier");
      await writeFile(join(cli, "brain", "earlier", "plan.md"), "plan");
      // However agy was started: the file opened by its full path, by one relative to the folder, or in brain.
      const opened: [file: string, cwd?: string][] = [[join(cli, "conversations", "earlier.db")], [join("conversations", "earlier.db"), cli], [join(cli, "brain", "earlier", "plan.md")]];
      for (const [file, cwd] of opened) {
        const agy = await holding(file, cwd);
        try {
          forgetSyncs();
          await adapter.prepareHome(home);
          expect((await lstat(join(cli, "conversations"))).isSymbolicLink()).toBe(false);
          expect(await readdir(shared).catch(() => [])).toEqual([]);
        } finally {
          await stop(agy);
        }
      }
      // A file open in another account's folder doesn't hold this one up. It moves at once, though the
      // folder was just synced: an agent leaving it reopens from main's.
      const other = join(root, "other", "antigravity-cli", "conversations");
      await mkdir(other, { recursive: true });
      await writeFile(join(other, "theirs.db"), "theirs");
      const elsewhere = await holding(join(other, "theirs.db"));
      try {
        await adapter.prepareHome(home);
      } finally {
        await stop(elsewhere);
      }
      expect((await lstat(join(cli, "conversations"))).isSymbolicLink()).toBe(true);
      expect(await readdir(shared)).toEqual(["earlier.db"]);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("shares an account's own conversations when an agent leaves it, or on upkeep", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-leave-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue({ code: 1, stdout: "", stderr: "", timedOut: true });
    const cli = (id: string) => join(homesDir(), id, ".gemini", "antigravity-cli");
    const store = new StateStore();
    const at = new Date().toISOString();
    await store.update((draft) => {
      for (const id of ["antigravity-left", "antigravity-next", "antigravity-idle"]) {
        draft.accounts.push(StoredAccountSchema.parse({
          id, family: "antigravity", kind: "managed", auth: "subscription", label: id, home: join(homesDir(), id), signedIn: true, createdAt: at,
        }));
      }
      draft.sessions["agent-1"] = { accountId: "antigravity-left", family: "antigravity", openedAt: at };
      draft.bindings["agent-1"] = { accountId: "antigravity-next", source: "user", at };
    });
    for (const id of ["antigravity-left", "antigravity-idle"]) {
      await mkdir(join(cli(id), "conversations"), { recursive: true });
      await writeFile(join(cli(id), "conversations", `${id}.db`), id);
    }
    const service = new Service({
      claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: new AntigravityAdapter(),
    }, store);
    const agent = { id: "agent-1", provider: "antigravity", status: "idle", lastUserMessageAt: at, updatedAt: at, labels: {} };
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => agent, refresh: async () => ({ agent }) }),
      },
      providers: { snapshot: async () => ({ entries: [{ provider: "antigravity", status: "ready", launchWrap: true }] }) },
    } as never;
    try {
      const opened = await service.onSessionOpen({
        provider: "antigravity", agentId: agent.id, workspaceId: "test-workspace", cwd: root,
        reason: "refresh", purpose: "interactive", env: {},
      }, { paseo } as never);
      expect(opened).toMatchObject({ wrap: await new AntigravityAdapter().launchWrap(join(homesDir(), "antigravity-next")) });
      expect(await readdir(join(cli("antigravity-next"), "conversations"))).toEqual(["antigravity-left.db"]);

      await (service as unknown as { tick(): Promise<void> }).tick();
      expect((await readdir(join(cli("antigravity-next"), "conversations"))).sort()).toEqual(["antigravity-idle.db", "antigravity-left.db"]);
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("routes the next Paseo agent through the account picked in ZeroSub", async () => {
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
      providers: { snapshot: async () => ({ entries: [{ provider: "antigravity", status: "ready", launchWrap: true }] }) },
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
      const home = findAccount(await store.read(), id)!.home!;
      expect(opened).toMatchObject({ wrap: await new AntigravityAdapter().launchWrap(home) });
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

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("leaves a session to the CLI login when Paseo can't start it in an added account's folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-nowrap-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const service = new Service({
      claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: new AntigravityAdapter(),
    }, store);
    let launchWrap: boolean | undefined;
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => null }),
      },
      providers: { snapshot: async () => ({ entries: [{ provider: "antigravity", status: "ready", ...(launchWrap === undefined ? {} : { launchWrap }) }] }) },
    } as never;
    const open = (agentId: string, wrap?: readonly string[]) => service.onSessionOpen({
      provider: "antigravity", agentId, workspaceId: "test-workspace", cwd: root,
      reason: "create", purpose: "interactive", env: {}, ...(wrap ? { wrap } : {}),
    }, { paseo } as never);
    try {
      const id = await service.addApiAccount({ family: "antigravity", label: "Gateway", key: "gateway-test-key", baseUrl: "https://gateway.example.test" });
      await store.update((draft) => { draft.defaults.antigravity = id; });
      await service.setNextAgent(id, true);
      // Paseo before 0.18 drops a wrap it doesn't know, so the session opens unrouted, and the next
      // agent's pick waits for one that can take it.
      await expect(open("old-paseo")).resolves.toBeUndefined();
      expect((await store.read()).sessions["old-paseo"]).toBeUndefined();
      expect((await store.read()).nextAgent.antigravity).toMatchObject({ accountId: id });
      // Another plugin's wrap is the session's: a second one would fail the open.
      launchWrap = true;
      await expect(open("other-wrap", ["/usr/bin/sandbox"])).resolves.toBeUndefined();
      expect((await store.read()).sessions["other-wrap"]).toBeUndefined();
      expect((await store.read()).nextAgent.antigravity).toMatchObject({ accountId: id });
      await expect(open("wrapped")).resolves.toHaveProperty("wrap");
      expect((await store.read()).sessions["wrapped"]?.accountId).toBe(id);
      expect((await store.read()).nextAgent.antigravity).toBeNull();
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("adds a folder agy is signed in with where it is, and keeps it when removed", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-import-"));
    vi.stubEnv("PASEO_HOME", join(root, "paseo"));
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", root);
    const store = new StateStore();
    const adapter = new AntigravityAdapter();
    const signedOut: Identity = { signedIn: false, email: null, identity: null, organization: null, plan: null };
    const person: Identity = { ...signedOut, signedIn: true, email: "person@example.test", identity: "antigravity|person@example.test" };
    const identify = vi.spyOn(adapter, "identity").mockResolvedValue(signedOut);
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null });
    const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: adapter }, store);
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }), ref: () => ({ get: async () => null }) },
    } as never;
    const agyFolder = async (name: string) => {
      const folder = join(root, name);
      await mkdir(join(folder, "antigravity-cli"), { recursive: true });
      return folder;
    };
    try {
      await mkdir(join(root, "project"));
      await expect(service.importAntigravityAccount(join(root, "project"))).rejects.toThrow("no antigravity-cli folder");
      await mkdir(join(root, ".gemini", "antigravity-cli"), { recursive: true });
      await expect(service.importAntigravityAccount(join(root, ".gemini"))).rejects.toThrow("CLI login");

      const work = await agyFolder(".gemini.work");
      // The machine to run it on, then one command a line, with the full path: no shell expands a `~`
      // inside an argument.
      const commands = process.platform === "win32"
        ? `PowerShell:  $env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1"; agy "--gemini_dir=${work}"\nGit Bash:    AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy "--gemini_dir=${work}"`
        : `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy "--gemini_dir=${work}"`;
      await expect(service.importAntigravityAccount(work)).rejects.toThrow(
        `agy isn't signed in with ${shownPath(work)}. Sign it in first, in a terminal on ${hostname()}, where Paseo's daemon runs:\n\n${commands}\n\nOr add the account with a Google sign-in instead.`,
      );
      const legacy = join(root, "legacy");
      await mkdir(join(legacy, ".gemini", "antigravity-cli"), { recursive: true });
      // The sign-in command names the folder agy runs on, the `.gemini` in a home.
      await expect(service.importAntigravityAccount(legacy)).rejects.toThrow(`agy "--gemini_dir=${join(legacy, ".gemini")}"\n`);
      identify.mockRejectedValueOnce(new Error("agy crashed"));
      await expect(service.importAntigravityAccount(work)).rejects.toThrow(`ZeroSub couldn't tell whether ${shownPath(work)} is signed in: agy crashed`);
      // A removed gateway account's folder isn't asked who it is: agy would sign in there with its key.
      const gateway = join(homesDir(), "antigravity-cccccccccccc");
      await mkdir(join(gateway, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(join(gateway, "zerosub-gateway.json"), JSON.stringify({ baseUrl: "https://gateway.example.test", key: "secret" }));
      identify.mockClear();
      await expect(service.importAntigravityAccount(gateway)).rejects.toThrow(`${shownPath(gateway)} is an Antigravity gateway account's folder`);
      expect(identify).not.toHaveBeenCalled();
      identify.mockResolvedValueOnce({ ...signedOut, signedIn: true });
      await expect(service.importAntigravityAccount(work)).rejects.toThrow("its sign-in names no Google account");
      expect((await store.read()).accounts).toEqual([]);

      identify.mockResolvedValue(person);
      const id = await service.importAntigravityAccount(work);
      expect(findAccount(await store.read(), id)).toMatchObject({ home: work, signedIn: true, email: person.email, label: "person", kind: "managed" });
      // Its sessions start on the folder itself, not a `.gemini` inside it.
      expect((await adapter.launchWrap(work)).at(-1)).toBe(work);
      await expect(service.importAntigravityAccount(work)).rejects.toThrow("already added");
      await expect(service.importAntigravityAccount(await agyFolder(".gemini.again"))).rejects.toThrow(`${person.email} is already added`);
      // The app says removing it leaves the folder and offers to sign it out.
      expect((await service.view(paseo)).accounts.find((entry) => entry.id === id)).toMatchObject({ externalHome: true });

      await service.remove(paseo, id);
      const state = await store.read();
      expect(findAccount(state, id)).toBeUndefined();
      expect(Object.keys(state.cleanup)).toEqual([]);
      expect((await stat(work)).isDirectory()).toBe(true);

      // A folder ZeroSub is signing in right now isn't taken from under it.
      vi.spyOn(adapter, "available").mockResolvedValue({ ok: true, detail: null });
      vi.spyOn(adapter, "login").mockResolvedValue({
        progress: { step: "waiting", url: "https://accounts.google.com/o/oauth2/auth", codeUrl: null, userCode: null, message: null },
        onProgress: () => undefined,
        submitCode: async () => undefined,
        cancel: () => undefined,
        finished: new Promise(() => undefined),
      });
      const login = await service.startLogin("antigravity", "code");
      const signingIn = join(homesDir(), `antigravity-${login.id}`);
      await mkdir(join(signingIn, ".gemini", "antigravity-cli"), { recursive: true });
      await expect(service.importAntigravityAccount(signingIn)).rejects.toThrow(`${shownPath(signingIn)} is being signed in right now.`);
      // Another folder is added meanwhile, and only one in homes/ comes back under the ID its name gives.
      identify.mockResolvedValueOnce({ ...person, email: "other@example.test", identity: "antigravity|other@example.test" });
      const lookalike = await agyFolder("antigravity-bbbbbbbbbbbb");
      expect(await service.importAntigravityAccount(lookalike)).not.toBe("antigravity-bbbbbbbbbbbb");

      await service.cancelLogin(login.id);

      // A removed account's folder kept in homes/ comes back under its ID, and is no longer cleaned up.
      const kept = join(homesDir(), "antigravity-aaaaaaaaaaaa");
      await mkdir(join(kept, ".gemini", "antigravity-cli"), { recursive: true });
      await store.update((draft) => {
        draft.cleanup[kept] = { family: "antigravity", accountId: "antigravity-aaaaaaaaaaaa", why: "removed", at: "2026-12-01T00:00:00.000Z" };
      });
      expect(await service.importAntigravityAccount(kept)).toBe("antigravity-aaaaaaaaaaaa");
      // The cancelled sign-in's folder is still cleaned up.
      expect(Object.keys((await store.read()).cleanup)).toEqual([signingIn]);
      expect((await service.view(paseo)).accounts.find((entry) => entry.id === "antigravity-aaaaaaaaaaaa")).toMatchObject({ externalHome: false });
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("is available with an agy that signs in on the terminal", async () => {
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockResolvedValue({ code: 0, stdout: "Usage: agy acp [--login]", stderr: "", timedOut: false });
    await expect(new AntigravityAdapter().available()).resolves.toEqual({ ok: true, detail: null });
    vi.mocked(run).mockResolvedValue({ code: 0, stdout: "Usage: agy acp", stderr: "", timedOut: false });
    await expect(new AntigravityAdapter().available()).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("1.5 or later") });
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("names an added account by the email in its folder's sign-in once agy accepts it", async () => {
    const folder = await mkdtemp(join(tmpdir(), "zerosub-agy-email-"));
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    try {
      await mkdir(join(folder, "antigravity-cli"), { recursive: true });
      await writeFile(join(folder, "antigravity-cli", "antigravity-oauth-token"), '{"auth_method":"consumer","id_token_email":"person@example.test"}');
      vi.mocked(run).mockClear().mockResolvedValue({ code: 0, stdout: "gemini-4-neon-high", stderr: "", timedOut: false });
      await expect(new AntigravityAdapter().identity(folder)).resolves.toMatchObject({
        signedIn: true, email: "person@example.test", identity: "antigravity|person@example.test",
      });
      expect(run).toHaveBeenCalledWith("agy", [`--gemini_dir=${folder}`, "models"], expect.anything());
      // Refused by Google while online: the file is stale, and names no one.
      googleAnswers(true);
      vi.mocked(run).mockResolvedValue({ code: 1, stdout: "", stderr: 'oauth2: "invalid_grant"', timedOut: false });
      await expect(new AntigravityAdapter().identity(folder)).resolves.toMatchObject({ signedIn: false, email: null, identity: null });
    } finally {
      googleAnswers(false);
      await rm(folder, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("signs out an account's folder by removing only its token file", async () => {
    const folder = await mkdtemp(join(tmpdir(), "zerosub-agy-logout-"));
    const token = join(folder, "antigravity-cli", "antigravity-oauth-token");
    try {
      await mkdir(dirname(token), { recursive: true });
      await writeFile(token, "fixture");
      await writeFile(join(folder, "antigravity-cli", "settings.json"), "{}");
      await new AntigravityAdapter().logout(folder);
      await expect(stat(token)).rejects.toThrow();
      expect((await stat(join(folder, "antigravity-cli", "settings.json"))).isFile()).toBe(true);
      // Signed out already, it stays so.
      await expect(new AntigravityAdapter().logout(folder)).resolves.toBeUndefined();
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")("reads an added account's usage only once it's signed in, so agy never starts a Google sign-in for it", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-usage-"));
    const adapter = new AntigravityAdapter();
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    const report = JSON.stringify({ response: "Gemini Models\tWeekly Limit Remaining\t25%\t2026-11-30T19:58:00Z" });
    vi.mocked(run).mockClear().mockResolvedValue({ code: 0, stdout: report, stderr: "", timedOut: false });
    try {
      await expect(adapter.usage(home)).resolves.toMatchObject({ windows: [], cached: false, error: "Sign in to this Antigravity account to read its usage." });
      expect(run).not.toHaveBeenCalled();
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
      await expect(adapter.usage(home)).resolves.toMatchObject({ error: null, windows: [expect.objectContaining({ usedPercent: 75 })] });
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("passes the pasted code to the official login process", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-login-"));
    const command = join(home, "agy");
    await writeFile(command, [
      "#!/bin/sh",
      '[ "$*" = "--gemini_dir=/fixture acp --login --disable-telemetry" ] || exit 9',
      'printf "https://accounts.google.com/sign-in\\n"',
      "read -r code",
      '[ "$code" = "test-code" ]',
      "",
    ].join("\n"), { mode: 0o700 });
    const login = new AntigravityLogin(command, process.env, ["--gemini_dir=/fixture"]);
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
    vi.mocked(run).mockImplementation((await vi.importActual<typeof import("./process")>("./process")).run);
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    const dir = join(home, ".gemini", "antigravity-cli");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "antigravity-oauth-token"), '{"auth_method":"consumer","id_token_email":"file@example.test"}');
      const keyring = join(home, "secret-tool");
      await writeFile(keyring, '#!/bin/sh\nprintf \'%s\\n\' \'{"auth_method":"consumer","id_token_email":"desktop@example.test"}\'\n', { mode: 0o700 });
      const env = { HOME: home, PATH: home };
      const desktop = { ...env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture" };
      const gemini = join(home, ".gemini");
      await expect(signedInAntigravityEmail(env, gemini)).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail(desktop, gemini)).resolves.toBe("desktop@example.test");
      await expect(signedInAntigravityEmail({ ...desktop, SSH_CONNECTION: "fixture" }, gemini)).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail({ ...env, GEMINI_API_KEY: "fixture" }, gemini)).resolves.toBeNull();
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
