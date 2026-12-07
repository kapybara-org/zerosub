import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAdapter, AntigravityLogin, antigravityEmail, parseAntigravityUsage } from "./antigravity";
import { providerCommand } from "./binaries";
import { familiesFromConfig } from "./families";
import { run } from "./process";

vi.mock("./binaries", () => ({ providerCommand: vi.fn() }));
vi.mock("./process", async (importOriginal) => ({
  ...await importOriginal<typeof import("./process")>(),
  run: vi.fn(),
}));

describe.skipIf(process.platform !== "linux")("Antigravity identity checks", () => {
  const prompt = "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const failure = { code: 1, stdout: "", stderr: prompt, timedOut: false };

  it("only takes the sign-in prompt as signed out when the SSH token file is absent", async () => {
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
  ] as const)("checks the desktop keyring when it is %s", async (_label, keyring, indeterminate) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-desktop-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({
      HOME: home, SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "",
    });
    vi.mocked(providerCommand).mockResolvedValue({ command: "agy", prefix: [] });
    vi.mocked(run).mockImplementation(async (command) => command === "agy" ? failure : keyring);
    try {
      if (indeterminate) await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      else {
        await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
        const directory = join(home, ".gemini", "antigravity-cli");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
        await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      }
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it("uses only the token file when the CLI login explicitly selects file storage", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-file-only-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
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
