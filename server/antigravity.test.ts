import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityAdapter, AntigravityLogin, antigravityEmail, parseAntigravityUsage } from "./antigravity";
import { providerCommand } from "./binaries";
import { familiesFromConfig } from "./families";
import { run } from "./process";
import { openTunnel } from "./proxy";

vi.mock("./binaries", () => ({ providerCommand: vi.fn() }));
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
    vi.mocked(providerCommand).mockResolvedValue({ command: "agy", prefix: [] });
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
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({
      HOME: home, SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "",
    });
    vi.mocked(providerCommand).mockResolvedValue({ command: "agy", prefix: [] });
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
      await rm(home, { recursive: true });
    }
  });

  it.each([
    ["explicitly selects file storage", { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }],
    ["runs in an SSH session", { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" }],
  ])("uses only the token file when the CLI login %s", async (_label, storage) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-file-only-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, ...storage });
    vi.mocked(providerCommand).mockResolvedValue({ command: "agy", prefix: [] });
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : {
      code: 0, stdout: "(@ao [], [objectpath '/item'])", stderr: "", timedOut: false,
    });
    try {
      await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it("asks Google's token service through the proxy agy would use", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-proxy-"));
    const adapter = new AntigravityAdapter();
    const proxy = { https_proxy: "", HTTPS_PROXY: "http://127.0.0.1:7890", no_proxy: "", NO_PROXY: "" };
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, SSH_CONNECTION: "paseo", ...proxy });
    vi.mocked(providerCommand).mockResolvedValue({ command: "agy", prefix: [] });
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

describe("Antigravity accounts", () => {
  it("routes the built-in provider and leaves independently configured homes and keys alone", () => {
    expect(familiesFromConfig({}).antigravity).toBe("antigravity");
    const families = familiesFromConfig({
      work: { extends: "antigravity" },
      separate: { extends: "antigravity", command: ["agy", "acp", "--gemini-dir", "/other"] },
      key: { extends: "antigravity", env: { GEMINI_API_KEY: "fixture" } },
    });
    expect(families).toMatchObject({ antigravity: "antigravity", work: "antigravity" });
    expect(families).not.toHaveProperty("separate");
    expect(families).not.toHaveProperty("key");
    expect(familiesFromConfig({ antigravity: { env: { HOME: "/other" } } }).antigravity).toBeUndefined();
    expect(familiesFromConfig({ antigravity: { command: ["agy", "acp", "--app-data-dir=/other"] } }).antigravity).toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject({
      HOME: "/isolated", SSH_CONNECTION: "paseo", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
    });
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
