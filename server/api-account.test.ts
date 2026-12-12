import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import type { FamilyResolver } from "./families";
import type { ApiConfig } from "./homes";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore } from "./state";
import { absentPi } from "./fakes.test-support";

const OFF = { disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false };

let root: string;
let previousHome: string | undefined;
let previousLaunchers: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-api-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retried: a write the test set off in the background can still be landing in it.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/**
 * A Claude adapter that records what the service asks of it; `failApi` makes storing the key fail,
 * after `before` (given the home) when it's set.
 */
function recordingAdapter(calls: string[], failApi: { now: boolean; before?: (home: string) => Promise<void> }): FamilyAdapter {
  return {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async (home: string) => void calls.push(`prepare ${home}`),
    env: async () => ({}),
    identity: async (home: string | null) => {
      calls.push(`identity ${home}`);
      return { signedIn: true, email: null, plan: null, organization: null, identity: null };
    },
    usage: async (home: string | null) => {
      calls.push(`usage ${home}`);
      return { fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null };
    },
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async (home: string | null) => {
      calls.push(`login ${home}`);
      throw new Error("not in tests");
    },
    logout: async () => undefined,
    detectLimit: () => null,
    detectSignOut: () => null,
    proxy: async () => null,
    setProxy: async (home: string, proxy: string | null) => void calls.push(`proxy ${home} ${proxy}`),
    api: async () => null,
    setApi: async (home: string, config: ApiConfig) => {
      // The real one creates the home's overrides before it can fail.
      await mkdir(home, { recursive: true });
      if (failApi.now) await failApi.before?.(home);
      if (failApi.now) throw new Error("Claude Code is writing this account's settings right now. Try again in a moment.");
      calls.push(`api ${home} ${JSON.stringify(config)}`);
    },
  } as unknown as FamilyAdapter;
}

async function setUp() {
  const store = new StateStore(join(root, "state.json"));
  const calls: string[] = [];
  const failApi: { now: boolean; before?: (home: string) => Promise<void> } = { now: false };
  const adapter = recordingAdapter(calls, failApi);
  const service = new Service(
    { claude: adapter, codex: { ...adapter, family: "codex" } as FamilyAdapter, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
    { locate: async () => null } as unknown as Reopener,
  );
  return { service, store, calls, failApi };
}

const KEY = "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa-1111";
const OPENAI_KEY = "sk-proj-bbbbbbbbbbbbbbbbbbbbbbbb-2222";

describe("adding a ChatGPT API account", () => {
  async function codexSetUp() {
    const store = new StateStore(join(root, "state.json"));
    const calls: string[] = [];
    const adapter = recordingAdapter(calls, { now: false });
    // Codex's adapter sets no proxy per account.
    const codex = { ...adapter, family: "codex", setProxy: undefined } as unknown as FamilyAdapter;
    const service = new Service(
      { claude: adapter, codex, pi: absentPi() },
      store,
      { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
      { locate: async () => null } as unknown as Reopener,
    );
    return { service, store, calls };
  }

  it("stores the key with Codex and saves an API account on OpenAI's API", async () => {
    const { service, store, calls } = await codexSetUp();
    const id = await service.addApiAccount({ family: "codex", label: "OpenAI", key: ` ${OPENAI_KEY} ` });
    expect(id).toMatch(/^codex-/);
    const home = join(root, "zerosub", "homes", id);
    expect(calls).toEqual([`api ${home} ${JSON.stringify({ ...OFF, keyKind: "api_key", key: OPENAI_KEY, baseUrl: null })}`, `prepare ${home}`]);
    const account = (await store.read()).accounts.find((entry) => entry.id === id);
    expect(account).toMatchObject({ family: "codex", auth: "api", label: "OpenAI", kind: "managed", home });
    expect(account?.identity).toMatch(/^api\|openai\|[0-9a-f]{16}$/);
    expect(JSON.stringify(await store.read())).not.toContain(OPENAI_KEY);
    await expect(service.addApiAccount({ family: "codex", label: "Again", key: OPENAI_KEY })).rejects.toThrow(/already added as "OpenAI"/);
  });

  it("refuses an auth token or a proxy before creating anything", async () => {
    const { service, store, calls } = await codexSetUp();
    await expect(service.addApiAccount({ family: "codex", label: "T", key: OPENAI_KEY, keyKind: "auth_token" })).rejects.toThrow(/use an API key, not an auth token/);
    await expect(service.addApiAccount({ family: "codex", label: "P", key: OPENAI_KEY, proxy: "http://127.0.0.1:7890" })).rejects.toThrow(/can't have a proxy/);
    expect(calls).toEqual([]);
    expect((await store.read()).accounts.filter((entry) => entry.auth === "api")).toEqual([]);
  });
});

describe("adding an API account", () => {
  it("sets the proxy, then the key, then the home, and stores a named API account", async () => {
    const { service, store, calls } = await setUp();
    const id = await service.addApiAccount({
      label: " Gateway ",
      keyKind: "auth_token",
      key: ` ${KEY} `,
      baseUrl: "https://gw.example.com/",
      proxy: "http://127.0.0.1:7890",
      disableTelemetry: true,
    });
    const home = join(root, "zerosub", "homes", id);
    expect(calls).toEqual([
      `proxy ${home} http://127.0.0.1:7890`,
      `api ${home} ${JSON.stringify({ ...OFF, disableTelemetry: true, keyKind: "auth_token", key: KEY, baseUrl: "https://gw.example.com" })}`,
      `prepare ${home}`,
    ]);
    const account = (await store.read()).accounts.find((entry) => entry.id === id);
    expect(account).toMatchObject({ auth: "api", label: "Gateway", autoLabel: false, kind: "managed", home, signedIn: true });
    // The key itself is never kept in ZeroSub's state, and the saved account is off the cleanup list.
    expect(JSON.stringify(await store.read())).not.toContain(KEY);
    expect((await store.read()).cleanup).toEqual({});
  });

  it("refuses the same key twice for the same endpoint, but not for another one", async () => {
    const { service } = await setUp();
    await service.addApiAccount({ label: "One", keyKind: "api_key", key: KEY });
    await expect(service.addApiAccount({ label: "Two", keyKind: "api_key", key: KEY })).rejects.toThrow(/already added as "One"/);
    await expect(service.addApiAccount({ label: "Two", keyKind: "api_key", key: KEY, baseUrl: "https://gw.example.com" })).resolves.toMatch(
      /^claude-/,
    );
  });

  it("takes Anthropic's API typed out for the same endpoint as none, so the same key isn't added twice", async () => {
    const { service } = await setUp();
    await service.addApiAccount({ label: "One", key: "sk-ant-test-1234567890", keyKind: "api_key" });
    await expect(service.addApiAccount({ label: "Two", key: "sk-ant-test-1234567890", keyKind: "api_key", baseUrl: "https://api.anthropic.com/" })).rejects.toThrow(
      'already added as "One"',
    );
  });

  it("checks the base URL and proxy before creating anything", async () => {
    const { service, store, calls } = await setUp();
    await expect(service.addApiAccount({ label: "x", keyKind: "api_key", key: KEY, baseUrl: "gw.example.com" })).rejects.toThrow();
    await expect(service.addApiAccount({ label: "x", keyKind: "api_key", key: KEY, proxy: "socks5://127.0.0.1:7891" })).rejects.toThrow(/socks5/);
    expect(calls).toEqual([]);
    expect((await store.read()).accounts.filter((entry) => entry.auth === "api")).toEqual([]);
  });

  it("removes the half-made home when storing the key fails", async () => {
    const { service, store, failApi } = await setUp();
    failApi.now = true;
    await expect(service.addApiAccount({ label: "x", keyKind: "api_key", key: KEY })).rejects.toThrow(/Try again/);
    expect(await readdir(join(root, "zerosub", "homes")).catch(() => [])).toEqual([]);
    expect((await store.read()).accounts.filter((entry) => entry.auth === "api")).toEqual([]);
    expect((await store.read()).cleanup).toEqual({});
  });
});

describe("an API account that can't be stored", () => {
  it("stays on the cleanup list when its half-made home can't be deleted, so the key isn't left behind for good", async () => {
    const { service, store, failApi } = await setUp();
    failApi.now = true;
    const homes = join(root, "zerosub", "homes");
    await mkdir(homes, { recursive: true });
    // The home is made with the key in it, then its folder can't be deleted (homes/ read-only), then storing fails.
    failApi.before = async (home) => {
      await writeFile(join(home, "settings.account.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: KEY } }));
      await chmod(homes, 0o555);
    };
    try {
      await expect(service.addApiAccount({ label: "x", keyKind: "api_key", key: KEY })).rejects.toThrow(/Try again/);
      const left = await readdir(homes);
      expect(left).toHaveLength(1);
      expect(Object.keys((await store.read()).cleanup)).toEqual([join(homes, left[0]!)]);
    } finally {
      await chmod(homes, 0o755);
    }
  });
});

describe("an API account", () => {
  it("has no sign-in, usage windows or banked resets", async () => {
    const { service, calls } = await setUp();
    const id = await service.addApiAccount({ label: "Gateway", keyKind: "api_key", key: KEY });
    calls.length = 0;
    await expect(service.startLogin("claude", "code", id)).rejects.toThrow(/API key/);
    await service.refreshUsage(id, true);
    await expect(service.redeem({} as never, id)).rejects.toThrow(/no banked resets/);
    expect(calls.filter((call) => /^(login|usage) /.test(call))).toEqual([]);
  });

  it("takes a new key, and spots a duplicate when it moves to another account's endpoint", async () => {
    const { service, store, calls } = await setUp();
    const first = await service.addApiAccount({ label: "One", keyKind: "api_key", key: KEY, baseUrl: "https://a.example.com" });
    const second = await service.addApiAccount({ label: "Two", keyKind: "api_key", key: KEY, baseUrl: "https://b.example.com" });
    await expect(service.updateApiAccount(second, { keyKind: "api_key", key: KEY, baseUrl: "https://a.example.com/" })).rejects.toThrow(
      /already added as "One"/,
    );

    await store.update((draft) => {
      const target = draft.accounts.find((entry) => entry.id === first);
      if (target) target.signedIn = false;
    });
    calls.length = 0;
    // Saving without a key keeps it, and tries the account again.
    await service.updateApiAccount(first, { keyKind: "api_key", baseUrl: "https://a.example.com", disableNonessentialTraffic: true });
    expect(calls).toEqual([
      `api ${join(root, "zerosub", "homes", first)} ${JSON.stringify({ ...OFF, disableNonessentialTraffic: true, keyKind: "api_key", key: null, baseUrl: "https://a.example.com" })}`,
    ]);
    expect((await store.read()).accounts.find((entry) => entry.id === first)?.signedIn).toBe(true);
    // Once the first one has a new key, the second may take its old one there.
    await service.updateApiAccount(first, { keyKind: "api_key", key: `${KEY}-new`, baseUrl: "https://a.example.com" });
    await expect(service.updateApiAccount(second, { keyKind: "api_key", key: KEY, baseUrl: "https://a.example.com" })).resolves.toBeUndefined();
  });

  it("stays marked as refused through the background check-ups, which can't tell a working key", async () => {
    const { service, store, calls } = await setUp();
    const id = await service.addApiAccount({ label: "Gateway", keyKind: "api_key", key: KEY });
    const other = await service.addApiAccount({ label: "Other", keyKind: "api_key", key: `${KEY}-2` });
    await store.update((draft) => {
      for (const entry of draft.accounts) if (entry.id === id) entry.signedIn = false;
      // A subscription account checked in the same round, to know the round has run.
      for (const entry of draft.accounts) if (entry.id === other) entry.auth = "subscription";
    });
    await service.start();
    try {
      const otherHome = join(root, "zerosub", "homes", other);
      await vi.waitFor(() => expect(calls).toContain(`identity ${otherHome}`));
      expect(calls).not.toContain(`identity ${join(root, "zerosub", "homes", id)}`);
      expect((await store.read()).accounts.find((entry) => entry.id === id)?.signedIn).toBe(false);
    } finally {
      await service.stop();
    }
  });

  it("can't be turned into one by editing a subscription account", async () => {
    const { service, store } = await setUp();
    await store.update((draft) => {
      draft.accounts.push({
        id: "claude-sub",
        family: "claude",
        label: "Work",
        autoLabel: false,
        kind: "managed",
        auth: "subscription",
        home: join(root, "zerosub", "homes", "claude-sub"),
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
      });
    });
    await expect(service.updateApiAccount("claude-sub", { keyKind: "api_key", key: KEY })).rejects.toThrow(/subscription/);
  });
});
