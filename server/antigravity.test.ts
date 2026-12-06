import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAdapter, AntigravityLogin, antigravityEmail, parseAntigravityUsage } from "./antigravity";
import { antigravityBinary } from "./binaries";
import { acpCommand, familiesFromConfig } from "./families";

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
