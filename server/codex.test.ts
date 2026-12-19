import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAdapter } from "./codex";
import { absentPi } from "./fakes.test-support";
import type { FamilyResolver } from "./families";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore } from "./state";

const responses = vi.hoisted(() => ({ email: "first@example.com", workspace: "team-workspace", plan: "team", limitsFail: false, requests: [] as { method: string; params: unknown }[] }));

vi.mock("./binaries", () => ({ providerCommand: async () => ({ command: "codex", prefix: [] }) }));
// Replace only the external CLI transport; exercise the adapter's real snapshot/identity code.
vi.mock("node:child_process", () => ({
  spawn: (_command: string, _args: string[], options: { env: Record<string, string | undefined> }) => {
    const child = new EventEmitter();
    const stdout = new PassThrough();
    return Object.assign(child, {
      stdout,
      stderr: new PassThrough(),
      stdin: new Writable({
        write(chunk, _encoding, callback) {
          const request = JSON.parse(chunk.toString());
          responses.requests.push({ method: request.method, params: request.params });
          // What Codex makes in its home as it starts: a folder for its own skills.
          if (request.method === "initialize") mkdirSync(join(options.env.CODEX_HOME!, "skills", ".system"), { recursive: true });
          // What Codex 0.175 writes for an API-key login.
          if (request.method === "account/login/start" && request.params?.type === "apiKey") {
            writeFileSync(join(options.env.CODEX_HOME!, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: request.params.apiKey }));
          }
          if (request.id !== undefined && request.method === "account/rateLimits/read" && responses.limitsFail) {
            queueMicrotask(() => stdout.write(JSON.stringify({ id: request.id, error: { message: "rate limits unavailable" } }) + "\n"));
          } else if (request.id !== undefined) {
            const result = request.method === "account/read"
              ? { account: { type: "chatgpt", email: responses.email, planType: responses.plan } }
              : request.method === "account/rateLimits/read"
                ? { accountId: responses.workspace, rateLimits: null }
                : {};
            queueMicrotask(() => stdout.write(JSON.stringify({ id: request.id, result }) + "\n"));
          }
          callback();
        },
      }),
      kill: () => child.emit("close", 0),
    });
  },
}));

beforeEach(() => Object.assign(responses, { email: "first@example.com", workspace: "team-workspace", plan: "team", limitsFail: false, requests: [] }));

describe("Codex account identity", () => {
  it("distinguishes different members of the same workspace", async () => {
    const first = await new CodexAdapter().identity(null);
    responses.email = "second@example.com";
    const second = await new CodexAdapter().identity(null);
    expect(first.identity).not.toBe(second.identity);
  });

  it("recognizes the same member despite email casing or a plan change", async () => {
    const first = await new CodexAdapter().identity(null);
    responses.email = "FIRST@EXAMPLE.COM";
    responses.plan = "business";
    expect((await new CodexAdapter().identity(null)).identity).toBe(first.identity);
  });

  it("keeps one member's personal and team workspaces distinct", async () => {
    const team = await new CodexAdapter().identity(null);
    responses.workspace = "personal-workspace";
    expect((await new CodexAdapter().identity(null)).identity).not.toBe(team.identity);
  });
});

describe("an OpenAI API-key account", () => {
  const KEY = "sk-proj-cccccccccccccccccccc-3333";
  const config = { keyKind: "api_key" as const, key: KEY, baseUrl: null, disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false };

  it("signs its home in through Codex's own API-key login, and shows only the key's hint", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-codex-key-"));
    try {
      const adapter = new CodexAdapter();
      expect(await adapter.api(home)).toBeNull();
      await adapter.setApi(home, config);
      expect(responses.requests).toContainEqual({ method: "account/login/start", params: { type: "apiKey", apiKey: KEY } });
      expect(await adapter.api(home)).toEqual({ keyHint: "3333", baseUrl: null });
      // Kept as it is when no new key is typed.
      responses.requests = [];
      await adapter.setApi(home, { ...config, key: null });
      expect(responses.requests).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("links a new home to main's skills before Codex first starts there, and leaves the CLI login's auth.json alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-codex-key-"));
    const previous = process.env.CODEX_HOME;
    const main = join(root, "main");
    const home = join(root, "codex-aaaaaaaaaaaa");
    process.env.CODEX_HOME = main;
    try {
      await mkdir(join(main, "skills"), { recursive: true });
      const login = JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "refresh" } });
      writeFileSync(join(main, "auth.json"), login);
      const adapter = new CodexAdapter();
      await adapter.setApi(home, config);
      expect((await lstat(join(home, "skills"))).isSymbolicLink()).toBe(true);
      expect(await realpath(join(home, "skills"))).toBe(await realpath(join(main, "skills")));
      expect(readFileSync(join(main, "auth.json"), "utf8")).toBe(login);
      expect(await adapter.api(home)).toEqual({ keyHint: "3333", baseUrl: null });
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("takes a ChatGPT sign-in for no key, though its login keeps the one it exchanged its tokens for", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-codex-key-"));
    try {
      const adapter = new CodexAdapter();
      const tokens = { id_token: "id", access_token: "access", refresh_token: "refresh", account_id: "account" };
      const write = (auth: object) => writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
      // What Codex's browser ChatGPT login writes, and what it wrote before it said which login it was.
      write({ auth_mode: "chatgpt", OPENAI_API_KEY: KEY, tokens, last_refresh: "2026-12-01T00:00:00Z" });
      expect(await adapter.api(home)).toBeNull();
      write({ OPENAI_API_KEY: KEY, tokens, last_refresh: "2026-12-01T00:00:00Z" });
      expect(await adapter.api(home)).toBeNull();
      // An API-key login from then: the key alone.
      write({ OPENAI_API_KEY: KEY, tokens: null, last_refresh: null });
      expect(await adapter.api(home)).toEqual({ keyHint: "3333", baseUrl: null });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("never has cleanup delete an earlier run's unfinished ChatGPT sign-in that holds such a key", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-codex-cleanup-"));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    const home = join(root, "zerosub", "homes", "codex-aaaaaaaaaaaa");
    const store = new StateStore(join(root, "zerosub", "state.json"));
    const adapter = new CodexAdapter();
    const service = new Service(
      { claude: adapter as never, codex: adapter, pi: absentPi() },
      store,
      { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
      { locate: async () => null } as unknown as Reopener,
    );
    try {
      await mkdir(home, { recursive: true });
      writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: KEY, tokens: { refresh_token: "refresh" } }));
      await store.update((draft) => void (draft.cleanup[home] = { family: "codex", accountId: "codex-aaaaaaaaaaaa", why: "unfinished", at: "x" }));
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }), ref: () => ({ refresh: async () => null }) } };
      await service.cleanUpHomes(paseo as never);
      // Codex says it's signed in, so it may be an account the registry lost: only its entry goes.
      expect(responses.requests.map((request) => request.method)).not.toContain("account/logout");
      expect(existsSync(join(home, "auth.json"))).toBe(true);
      expect((await store.read()).cleanup).toEqual({});
    } finally {
      vi.restoreAllMocks();
      await service.stop();
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("refuses a base URL, an auth token, the CLI login, or an account removed meanwhile, without asking Codex", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-codex-key-"));
    try {
      const adapter = new CodexAdapter();
      await expect(adapter.setApi(home, { ...config, baseUrl: "https://gw.example.com" })).rejects.toThrow(/OpenAI's API/);
      await expect(adapter.setApi(home, { ...config, keyKind: "auth_token" })).rejects.toThrow(/not an auth token/);
      await expect(adapter.setApi(null, config)).rejects.toThrow(/CLI login/);
      await expect(adapter.setApi(home, config, async () => false)).rejects.toThrow(/no longer exists/);
      expect(responses.requests).toEqual([]);
      expect(await adapter.api(null)).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("an identity check while Codex can't read the rate limits", () => {
  it("still knows the CLI login's member by email, so its limit and workspace stay", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-codex-"));
    const store = new StateStore(join(root, "state.json"));
    const identity = "chatgpt|team-workspace|first@example.com";
    const limitedUntil = new Date(Date.now() + 60 * 60_000).toISOString();
    await store.update((draft) => {
      draft.accounts.push({
        id: MAIN_ACCOUNT_ID.codex, family: "codex", label: "first", autoLabel: false,
        kind: "main", auth: "subscription", home: null, email: "first@example.com", plan: "team", organization: null,
        identity, signedIn: true, disabled: false, limitedUntil, limitKind: "window",
        limitedAt: new Date().toISOString(), limitSource: "turn", modelLimits: {}, createdAt: new Date().toISOString(),
      });
    });
    responses.limitsFail = true;
    const adapter = new CodexAdapter();
    const service = new Service(
      { claude: adapter as never, codex: adapter, pi: absentPi() },
      store,
      { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
      { locate: async () => null } as unknown as Reopener,
    );
    try {
      await (service as unknown as { refreshIdentity(id: string): Promise<void> }).refreshIdentity(MAIN_ACCOUNT_ID.codex);
      // The key Codex gave then names no workspace.
      expect((await adapter.identity(null)).identity).toBe("chatgpt-email|first@example.com|team");
      expect((await store.read()).accounts[0]).toMatchObject({ identity, limitedUntil, limitKind: "window" });
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
