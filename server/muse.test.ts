import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HAND_OFF, OTHER_FAMILY, shownFamilies } from "../shared/model";
import { missingAdapter, type TurnEvent } from "./adapter";
import { familiesFromConfig } from "./families";
import { prepareMuseHome, removeHome } from "./homes";
import {
  MuseAdapter,
  MuseLogin,
  detectMuseLimit,
  detectMuseSignOut,
  musePlan,
  parseMuseAuth,
  parseMuseUsage,
  readMuseLogin,
} from "./muse";
import { Service } from "./service";
import { StateStore, findAccount } from "./state";

let root: string;
const KEYS = ["HOME", "XDG_CONFIG_HOME", "META_API_KEY", "PASEO_HOME", "PATH"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-muse-")));
  process.env.PASEO_HOME = join(root, "paseo");
  // The daemon's home folder, so ~/.config is the test's own.
  process.env.HOME = join(root, "me");
  // A stand-in `muse` comes first on PATH (see `fakeMuse`); the real one is never run.
  process.env.PATH = `${join(root, "bin")}:${saved.PATH ?? ""}`;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.META_API_KEY;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** `muse usage --json` as Muse Code 1.5.1 prints it (synthetic values). */
const USAGE = JSON.stringify({
  schemaVersion: 1,
  allowance: {
    tier: "Muse Code Max Usage",
    window: { usedPercent: 57, resetsAtMs: 1797961541000 },
    weekly: { usedPercent: 93, resetsAtMs: 1798416000000 },
    asOfMs: 1797951004673,
    source: "mint",
  },
  reason: null,
  hint: null,
});

/** What `muse login` 1.5.1 prints (the code is synthetic). */
const PRINTED = "Open this page to sign in:\n  https://auth.meta.com/oauth/device/?code=ABCD-EFGH\nconfirm this code matches:\n  ABCD-EFGH\n\nWaiting for approval…\n";

function authJson(email: string): string {
  return JSON.stringify({
    schema_version: 1,
    providers: {
      meta: {
        access_token: "synthetic-token",
        obtained_via: "device_code",
        mechanism: "oauth",
        api_key: "synthetic-key",
        api_base_url: "https://example.test",
        subs_active: true,
        user_full_name: "Synthetic User",
        user_email: email,
      },
    },
  });
}

/**
 * A stand-in `muse` on PATH: answers `--version`, `usage --json` (signed in when the config folder it
 * runs with has `muse/auth.json`), `login` (prints the device page, then signs in as `second@example.com`)
 * and `logout`, and records each call with the `XDG_CONFIG_HOME` it ran with in `calls`.
 */
async function fakeMuse(): Promise<string> {
  const calls = join(root, "calls");
  const path = join(root, "bin", "muse");
  await mkdir(join(root, "bin"), { recursive: true });
  const script = [
    "#!/bin/sh",
    `echo "\${XDG_CONFIG_HOME:-none}|\${MUSE_LOGIN:-}|$*" >> ${calls}`,
    'cfg="${XDG_CONFIG_HOME:-$HOME/.config}"',
    'case "$1" in',
    '  --version) echo "Muse Code 1.5.1 (1.5.1-R11278.1)" ;;',
    `  usage) if [ -f "$cfg/muse/auth.json" ]; then echo '${USAGE}'; else echo 'muse usage: not logged in: run \`muse login\` first' >&2; exit 1; fi ;;`,
    `  login) printf '${PRINTED.replace(/\n/g, "\\n")}'; sleep 0.2; mkdir -p "$cfg/muse"; echo '${authJson("second@example.com")}' > "$cfg/muse/auth.json" ;;`,
    '  logout) rm -f "$cfg/muse/auth.json" ;;',
    "esac",
  ].join("\n");
  await writeFile(path, `${script}\n`);
  await chmod(path, 0o755);
  return calls;
}

/** The daemon's ~/.config with a CLI login for Muse and some other tools' settings. */
async function mainFolders(): Promise<{ config: string; muse: string }> {
  const config = join(root, "me", ".config");
  const muse = join(config, "muse");
  await mkdir(muse, { recursive: true });
  await mkdir(join(config, "git"), { recursive: true });
  await writeFile(join(config, "git", "config"), "[user]\n\tname = Shared Settings\n");
  await writeFile(join(muse, "auth.json"), authJson("first@example.com"));
  await writeFile(join(muse, "settings.json"), JSON.stringify({ schema_version: 1, model_reasoning_efforts: { "muse-wonder-1.0": "high" } }));
  await writeFile(join(muse, "trust.json"), "{}");
  for (const name of [".auth.json.lock", ".settings.json.lock", ".trust.json.lock"]) await writeFile(join(muse, name), "");
  return { config, muse };
}

const linkedTo = async (path: string, target: string) => {
  const entry = await lstat(path).catch(() => null);
  return Boolean(entry?.isSymbolicLink()) && (await readlink(path)) === target;
};

const missing = async (path: string) => (await lstat(path).catch(() => null)) === null;

describe("recognising Muse providers", () => {
  it("routes Paseo's built-in muse provider and profiles that extend it", () => {
    expect(familiesFromConfig({})).toMatchObject({ muse: "muse" });
    expect(familiesFromConfig({ muse: { enabled: true } })).toMatchObject({ muse: "muse" });
    expect(familiesFromConfig({ "muse-fast": { extends: "muse", label: "Muse (fast)" } })).toMatchObject({ "muse-fast": "muse" });
  });

  it("leaves a disabled entry, and entries with a key or config folder of their own, alone", () => {
    expect(familiesFromConfig({ muse: { enabled: false } })).not.toHaveProperty("muse");
    expect(familiesFromConfig({ muse: { env: { META_API_KEY: "key" } } })).not.toHaveProperty("muse");
    expect(familiesFromConfig({ muse: { env: { XDG_CONFIG_HOME: "/srv/config" } } })).not.toHaveProperty("muse");
    expect(familiesFromConfig({ "muse-own": { extends: "muse", env: { XDG_CONFIG_HOME: "/srv/config" } } })).not.toHaveProperty("muse-own");
  });

  it("is optional, stays on its account and never forks to another provider", () => {
    expect(shownFamilies([])).toEqual(["claude", "codex"]);
    expect(shownFamilies([{ family: "muse" }])).toEqual(["claude", "codex", "muse"]);
    expect(HAND_OFF.muse).toBe(false);
    expect(OTHER_FAMILY.muse).toBeNull();
    expect(new MuseAdapter("linux").portable).toBe(false);
  });
});

describe("prepareMuseHome", () => {
  it("mirrors ~/.config except muse/, which mirrors ~/.config/muse except the account's login", async () => {
    const { config, muse } = await mainFolders();
    const home = join(root, "paseo", "zerosub", "homes", "muse-a");
    await prepareMuseHome(home, true);

    expect(await linkedTo(join(home, "git"), join(config, "git"))).toBe(true);
    const own = await lstat(join(home, "muse"));
    expect(own.isDirectory() && !own.isSymbolicLink()).toBe(true);
    for (const name of ["settings.json", "trust.json", ".settings.json.lock", ".trust.json.lock"]) {
      expect(await linkedTo(join(home, "muse", name), join(muse, name)), name).toBe(true);
    }
    for (const name of ["auth.json", ".auth.json.lock"]) expect(await missing(join(home, "muse", name)), name).toBe(true);

    // Nothing of the CLI login's changed, and removing the account leaves it as it was.
    await removeHome(home);
    expect(await missing(home)).toBe(true);
    expect(parseMuseAuth(await readFile(join(muse, "auth.json"), "utf8")).email).toBe("first@example.com");
    expect((await readdir(config)).sort()).toEqual(["git", "muse"]);
  });

  it("follows the daemon's own XDG_CONFIG_HOME", async () => {
    const xdg = join(root, "xdg");
    process.env.XDG_CONFIG_HOME = xdg;
    await mkdir(join(xdg, "muse"), { recursive: true });
    await writeFile(join(xdg, "muse", "settings.json"), "{}");
    await writeFile(join(xdg, "muse", "auth.json"), authJson("first@example.com"));
    const home = join(root, "paseo", "zerosub", "homes", "muse-a");
    await prepareMuseHome(home, true);
    expect(await linkedTo(join(home, "muse", "settings.json"), join(xdg, "muse", "settings.json"))).toBe(true);
    expect(await missing(join(home, "muse", "auth.json"))).toBe(true);
    expect(await missing(join(root, "me"))).toBe(true);
  });
});

describe("MuseAdapter.env", () => {
  it("makes an added account's home its XDG_CONFIG_HOME, and leaves the CLI login's as the daemon has it", async () => {
    expect(await new MuseAdapter("linux").env("/z/homes/muse-a")).toEqual({ XDG_CONFIG_HOME: "/z/homes/muse-a" });
    expect(await new MuseAdapter("linux").env(null)).toEqual({ XDG_CONFIG_HOME: null });
  });

  it("blanks a META_API_KEY the daemon's environment sets, for added accounts only", async () => {
    process.env.META_API_KEY = "key_daemon";
    expect(await new MuseAdapter("linux").env("/z/homes/muse-a")).toEqual({ XDG_CONFIG_HOME: "/z/homes/muse-a", META_API_KEY: "" });
    expect(await new MuseAdapter("linux").env(null)).toEqual({ XDG_CONFIG_HOME: null });
  });

  it("changes nothing off Linux, and refuses to make or sign in an account there", async () => {
    const adapter = new MuseAdapter("darwin");
    expect(await adapter.env(join(root, "h"))).toEqual({});
    expect((await adapter.available()).ok).toBe(false);
    await expect(adapter.prepareHome(join(root, "h"))).rejects.toThrow(/Linux only/);
    await expect(adapter.login(join(root, "h"))).rejects.toThrow(/Linux only/);
    expect(await missing(join(root, "h"))).toBe(true);
  });
});

describe("reading Muse", () => {
  it("reads the 5-hour block and the week from `muse usage --json`", () => {
    expect(parseMuseUsage(USAGE)).toEqual({
      tier: "Muse Code Max Usage",
      missing: null,
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 57, resetsAt: new Date(1797961541000).toISOString() },
        { id: "seven_day", label: "Weekly", usedPercent: 93, resetsAt: new Date(1798416000000).toISOString() },
      ],
    });
    expect(parseMuseUsage(JSON.stringify({ allowance: null, reason: "no_subscription", hint: "Subscribe to Muse Code." }))).toEqual({
      tier: null,
      windows: [],
      missing: "no_subscription Subscribe to Muse Code.",
    });
    expect(() => parseMuseUsage("not json")).toThrow();
    expect(musePlan("Muse Code Max Usage")).toBe("Max");
    expect(musePlan(null)).toBeNull();
  });

  it("reads who is signed in from auth.json's display fields only", () => {
    expect(parseMuseAuth(authJson("Me@Example.com"))).toEqual({ email: "Me@Example.com", name: "Synthetic User" });
    expect(parseMuseAuth("{")).toEqual({ email: null, name: null });
  });

  it("reads the device page and code `muse login` prints", () => {
    expect(readMuseLogin(PRINTED)).toEqual({ url: "https://auth.meta.com/oauth/device/?code=ABCD-EFGH", userCode: "ABCD-EFGH" });
    expect(readMuseLogin("Waiting…\n")).toBeNull();
    expect(readMuseLogin("see https://example.com/oauth/device/?code=X\n")).toBeNull();
  });
});

describe("the Muse CLI, run for an account", () => {
  it("is available from version 1.3", async () => {
    await fakeMuse();
    expect(await new MuseAdapter("linux").available()).toEqual({ ok: true, detail: null });
  });

  it("checks the sign-in with `muse usage` in the account's folder, never prompting the launcher's own sign-in", async () => {
    const calls = await fakeMuse();
    await mainFolders();
    const home = join(root, "paseo", "zerosub", "homes", "muse-a");
    const adapter = new MuseAdapter("linux");
    expect(await adapter.identity(null)).toEqual({ signedIn: true, email: "first@example.com", plan: "Max", organization: null, identity: "muse|first@example.com" });
    // An added account with no login yet is signed out, not an error.
    expect(await adapter.identity(home)).toEqual({ signedIn: false, email: null, plan: null, organization: null, identity: null });
    expect((await readFile(calls, "utf8")).trim().split("\n")).toEqual(["none|0|usage --json", `${home}|0|usage --json`]);
    const usage = await adapter.usage(null);
    expect(usage.error).toBeNull();
    expect(usage.windows.map((window) => [window.id, window.usedPercent])).toEqual([["five_hour", 57], ["seven_day", 93]]);
    expect((await adapter.usage(home)).error).toMatch(/not logged in/);
  });

  it("treats a check that fails any other way as unknown, not signed out", async () => {
    await mkdir(join(root, "bin"), { recursive: true });
    await writeFile(join(root, "bin", "muse"), "#!/bin/sh\necho 'muse: subscription allowance unavailable: network down' >&2\nexit 1\n");
    await chmod(join(root, "bin", "muse"), 0o755);
    await expect(new MuseAdapter("linux").identity(null)).rejects.toThrow(/network down/);
  });

  it("signs in with `muse login`, showing the device page and code, without opening a browser", async () => {
    const calls = await fakeMuse();
    const home = join(root, "paseo", "zerosub", "homes", "muse-a");
    await prepareMuseHome(home, true);
    const login = await new MuseAdapter("linux").login(home);
    expect(await login.finished).toEqual({ ok: true, message: null });
    expect(login.progress).toMatchObject({ step: "waiting", url: "https://auth.meta.com/oauth/device/?code=ABCD-EFGH", userCode: "ABCD-EFGH" });
    expect((await readFile(calls, "utf8")).trim()).toBe(`${home}|0|login`);
    expect(parseMuseAuth(await readFile(join(home, "muse", "auth.json"), "utf8")).email).toBe("second@example.com");
    await expect(login.submitCode("x")).rejects.toThrow(/pasted code/);

    await new MuseAdapter("linux").logout(home);
    expect(await missing(join(home, "muse", "auth.json"))).toBe(true);

    const failed = new MuseLogin("sh", ["-c", "echo 'muse: the sign-in request expired before it was approved' >&2; exit 1"], process.env);
    expect(await failed.finished).toEqual({ ok: false, message: "muse: the sign-in request expired before it was approved" });
  });
});

function turn(outcome: TurnEvent["outcome"], timeline: TurnEvent["timeline"] = []): TurnEvent {
  return { outcome, timeline, turnId: "t1" };
}

describe("Muse turns", () => {
  it("marks a turn stopped at the plan's limit, and nothing else", () => {
    expect(detectMuseLimit(turn({ kind: "failed", error: { message: "This turn stopped because your usage limit was reached.", code: "modelError" } }))).toEqual({
      kind: "window",
      resetsAt: null,
      message: "This turn stopped because your usage limit was reached.",
    });
    expect(detectMuseLimit(turn({ kind: "failed", error: { message: "Muse turn failed" } }, [{ type: "error", message: "No subscription allowance (weekly)" } as never]))).toMatchObject({ kind: "window" });
    expect(detectMuseLimit(turn({ kind: "failed", error: { message: "Muse host exited (1)." } }))).toBeNull();
    expect(detectMuseLimit(turn({ kind: "completed" }, [{ type: "error", message: "usage limit reached" } as never]))).toBeNull();
  });

  it("marks a turn refused for the login as signed out", () => {
    expect(detectMuseSignOut(turn({ kind: "failed", error: { message: "Run `muse login` or set META_API_KEY.", code: "authRequired" } }))).toBe("Run `muse login` or set META_API_KEY.");
    expect(detectMuseSignOut(turn({ kind: "failed", error: { message: "Something else", code: "authRequired" } }))).toBe("Something else");
    expect(detectMuseSignOut(turn({ kind: "failed", error: { message: "Muse host exited (1)." } }))).toBeNull();
    expect(detectMuseSignOut(turn({ kind: "completed" }))).toBeNull();
  });
});

describe("the service with Muse", () => {
  function paseoWith(agents: Array<{ id: string; history: boolean }> = [], providers: Record<string, unknown> = { muse: { enabled: true } }) {
    const list = agents.map(({ id, history }) => ({ id, provider: "muse", status: "idle", lastUserMessageAt: history ? new Date().toISOString() : null, labels: {} }));
    return {
      config: { get: async () => ({ config: { providers } }) },
      agents: {
        list: async () => ({ entries: list.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => ({ get: async () => list.find((agent) => agent.id === id) ?? null, refresh: async () => ({ agent: list.find((agent) => agent.id === id) }) }),
      },
    } as never;
  }

  it.skipIf(process.platform !== "linux")("adds a second Muse account, and opens new agents on the account picked for them", async () => {
    await fakeMuse();
    await mainFolders();
    const store = new StateStore(join(root, "paseo", "zerosub", "state.json"));
    const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), muse: new MuseAdapter("linux") }, store);
    try {
      await service.start();
      // The CLI login is registered and named.
      expect(findAccount(await store.read(), "muse-main")).toMatchObject({ signedIn: true, email: "first@example.com", plan: "Max" });

      const login = await service.startLogin("muse", "code");
      let shown = false;
      let added: string | undefined;
      for (let tries = 0; tries < 100 && !added; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        // The Accounts screen shows the device page and its code while the sign-in waits.
        const view = (await service.view(paseoWith())).logins.find((each) => each.id === login.id);
        if (view?.step === "waiting") {
          expect(view).toMatchObject({ url: "https://auth.meta.com/oauth/device/?code=ABCD-EFGH", userCode: "ABCD-EFGH" });
          shown = true;
        }
        added = (await store.read()).accounts.find((account) => account.family === "muse" && account.kind === "managed")?.id;
      }
      expect(shown).toBe(true);
      expect(added).toBeDefined();
      const account = findAccount(await store.read(), added)!;
      expect(account).toMatchObject({ signedIn: true, email: "second@example.com", identity: "muse|second@example.com" });
      expect(account.home).toBeTruthy();
      expect(parseMuseAuth(await readFile(join(account.home!, "muse", "auth.json"), "utf8")).email).toBe("second@example.com");

      // A new agent picked onto it opens there, and stays there.
      await service.setNextAgent(added!, true);
      const opened = await service.onSessionOpen(
        { provider: "muse", agentId: "agent-new", workspaceId: "w", cwd: root, reason: "create", purpose: "interactive", env: {} },
        { paseo: paseoWith() } as never,
      );
      expect(opened?.env).toMatchObject({ XDG_CONFIG_HOME: account.home });
      expect((await store.read()).bindings["agent-new"]).toMatchObject({ accountId: added });

      // Without a pick, a new agent follows the default; the CLI login runs as the daemon has it.
      const plain = await service.onSessionOpen(
        { provider: "muse", agentId: "agent-plain", workspaceId: "w", cwd: root, reason: "create", purpose: "interactive", env: {} },
        { paseo: paseoWith() } as never,
      );
      expect(plain?.env?.XDG_CONFIG_HOME).toBeUndefined();
      await service.setDefault(paseoWith(), added!);
      const followed = await service.onSessionOpen(
        { provider: "muse", agentId: "agent-default", workspaceId: "w", cwd: root, reason: "create", purpose: "interactive", env: {} },
        { paseo: paseoWith() } as never,
      );
      expect(followed?.env).toMatchObject({ XDG_CONFIG_HOME: account.home });

      // A conversation with history stays on the account it started on.
      await expect(service.setAgentAccount(paseoWith([{ id: "agent-new", history: true }]), "agent-new", "muse-main")).rejects.toThrow(/stay on the account they started on/);
    } finally {
      await service.stop();
    }
  });

  it.skipIf(process.platform !== "linux")("leaves Muse out while Paseo's muse provider is disabled, though `muse` is on PATH", async () => {
    const calls = await fakeMuse();
    await mainFolders();
    const providers = { muse: { enabled: false } };
    await mkdir(join(root, "paseo"), { recursive: true });
    await writeFile(join(root, "paseo", "config.json"), JSON.stringify({ agents: { providers } }));
    const store = new StateStore(join(root, "paseo", "zerosub", "state.json"));
    const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), muse: new MuseAdapter("linux") }, store);
    try {
      await service.start();
      await (service as unknown as { tick(): Promise<void> }).tick();
      // Its CLI login isn't registered, so the Accounts screen has no Muse section, and no sign-in starts.
      expect((await store.read()).accounts.some((account) => account.family === "muse")).toBe(false);
      expect(shownFamilies((await service.view(paseoWith([], providers))).accounts)).not.toContain("muse");
      await expect(service.startLogin("muse", "code")).rejects.toThrow(/Muse Code isn't installed/);
      // Nor is `muse` ever run: not for its version, nor to read usage.
      expect(await missing(calls)).toBe(true);
    } finally {
      await service.stop();
    }
  });
});
