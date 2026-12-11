import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAdapter, AntigravityLogin, antigravityConversationId, antigravityEmail, copyAntigravityConversation, parseAntigravityUsage } from "./antigravity";
import { familiesFromConfig } from "./families";
import { detectAntigravityLimit } from "./limits";

describe("Antigravity accounts", () => {
  it("reads the native conversation ID from Paseo's versioned persistence token", () => {
    const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
    expect(antigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { conversationId: id } })}`)).toBe(id);
    expect(antigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { sessionId: id } })}`)).toBe(id);
    expect(antigravityConversationId("plugin:invalid")).toBeNull();
    expect(antigravityConversationId('plugin:{"version":2,"data":{"conversationId":"unknown"}}')).toBeNull();
  });
  it.skipIf(process.platform !== "linux" || spawnSync("sqlite3", ["-version"]).status !== 0)(
    "snapshots one conversation and refuses a newer or open destination",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "zerosub-agy-snapshot-"));
      try {
        const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
        const from = join(root, "from");
        const to = join(root, "to");
        const directory = (home: string) => join(home, ".gemini", "antigravity-cli", "conversations");
        const db = (home: string) => join(directory(home), `${id}.db`);
        await mkdir(directory(from), { recursive: true });
        execFileSync("sqlite3", [db(from), "CREATE TABLE history (message); INSERT INTO history VALUES ('first');"]);
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
        expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" })).toBe("first\n");
        // An untouched installed snapshot must not look newer than its own source.
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
        execFileSync("sqlite3", [db(from), "PRAGMA journal_mode=WAL;"]);
        const writer = spawn("sqlite3", ["-batch", db(from)]);
        const exited = once(writer, "exit");
        try {
          const written = once(writer.stdout, "data");
          writer.stdin.write("INSERT INTO history VALUES ('from WAL'); SELECT 'written';\n");
          expect(String((await written)[0])).toContain("written");
          const stale = new Date(Date.now() - 10000);
          await utimes(db(from), stale, stale);
          expect(await copyAntigravityConversation(id, from, to)).toBe(true);
          expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" })).toBe("first\nfrom WAL\n");
        } finally {
          writer.stdin.end();
          await exited;
        }
        const newer = new Date(Date.now() + 1000);
        await utimes(db(to), newer, newer);
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        const older = new Date(Date.now() - 1000);
        await utimes(db(to), older, older);
        await writeFile(db(to) + "-wal", "");
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("recognizes the CLI's individual quota reply and reads its reset countdown", () => {
    const hit = detectAntigravityLimit({
      outcome: { kind: "completed" },
      timeline: [{ type: "assistant_message", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 40h32m16s." }],
    }, new Date("2026-12-11T00:00:00Z"));
    expect(hit).toMatchObject({ kind: "window", resetsAt: "2026-12-12T16:32:16.000Z" });
    expect(detectAntigravityLimit({
      outcome: { kind: "completed" },
      timeline: [{ type: "assistant_message", text: "The quota has been exceeded." }],
    })).toBeNull();
  });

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
