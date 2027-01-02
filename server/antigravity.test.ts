import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shownFamilies } from "../shared/model";
import { preferences } from "../shared/preferences";
import { missingAdapter, type Identity } from "./adapter";
import { AntigravityAdapter, AntigravityLogin, antigravityConversationId, antigravityEmail, copyAntigravityBrain, copyAntigravityConversation, ensureAntigravityConversation, forgetAntigravitySignIn, migrateAllAntigravityConversations, parseAntigravityUsage, signedInAntigravityEmail, syncAntigravitySharedConfig } from "./antigravity";
import { antigravityBinary } from "./binaries";
import { acpCommand, familiesFromConfig } from "./families";
import { removeHome } from "./homes";
import { detectAntigravityLimit } from "./limits";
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

const supported = process.platform === "linux" || process.platform === "win32";

describe.skipIf(!supported)("Antigravity identity checks", () => {
  const prompt = "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const failure = { code: 1, stdout: "", stderr: prompt, timedOut: false };

  beforeEach(() => googleAnswers(false));

  it("only takes the sign-in prompt as signed out when the token file is absent or Google answers", async () => {
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue(failure);
    const adapter = new AntigravityAdapter();
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    try {
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "antigravity-oauth-token-unified"), JSON.stringify({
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

  it.skipIf(process.platform !== "win32").each([
    ["empty", { code: 0, stdout: "Currently stored credentials:\r\n\r\n* NONE *\r\n", stderr: "", timedOut: false }, false],
    ["unrelated targets", { code: 0, stdout: "    Target: LegacyGeneric:target=gemini:antigravity-other\r\n    Target: foo-gemini:antigravity\r\n", stderr: "", timedOut: false }, false],
    ["unified entry", { code: 0, stdout: "    Target: LegacyGeneric:target=gemini:antigravity-unified\r\n", stderr: "", timedOut: false }, true],
    ["legacy entry", { code: 0, stdout: "    Target: LegacyGeneric:target=gemini:antigravity\r\n", stderr: "", timedOut: false }, true],
    ["timed out", { code: null, stdout: "", stderr: "", timedOut: true }, true],
    ["unavailable", { code: 1, stdout: "", stderr: "error", timedOut: false }, true],
  ] as const)("checks Windows Credential Manager when it is %s", async (_label, store, indeterminate) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-wincred-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ USERPROFILE: home, HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : store);
    try {
      if (indeterminate) await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      else {
        await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
        const directory = join(home, ".gemini", "antigravity-cli");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
        await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      }
      expect(run).toHaveBeenCalledWith("cmdkey", ["/list"], expect.any(Object));
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "win32")("skips Windows Credential Manager when file token storage is forced", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-win-file-only-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ USERPROFILE: home, HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : {
      code: 0, stdout: "    Target: LegacyGeneric:target=gemini:antigravity-unified\r\n", stderr: "", timedOut: false,
    });
    try {
      await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("checks both antigravity-unified and legacy antigravity in the desktop keyring", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-desktop-unified-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({
      HOME: home, SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture",
    });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command, args) => {
      if (command === "agy") return failure;
      const query = args.at(-1) ?? "";
      return query.includes("antigravity-unified")
        ? { code: 0, stdout: "([objectpath '/unified'], @ao [])", stderr: "", timedOut: false }
        : { code: 0, stdout: "(@ao [], @ao [])", stderr: "", timedOut: false };
    });
    try {
      await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      expect(run).toHaveBeenCalledWith("gdbus", expect.arrayContaining([expect.stringContaining("antigravity-unified")]), expect.any(Object));
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux").each([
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
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux").each([
    ["explicitly selects file storage", { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }],
    ["runs in an SSH session", { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" }],
    // Not "could not check": that would list a CLI login that was never signed in ahead of a gateway.
    ["has no D-Bus session bus", { DBUS_SESSION_BUS_ADDRESS: "", SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" }],
  ])("uses only the token file when the CLI login %s", async (_label, storage) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-file-only-"));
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
      await rm(home, { recursive: true });
    }
  });

  it("asks Google's token service through the proxy agy would use", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-proxy-"));
    const adapter = new AntigravityAdapter();
    const proxy = { https_proxy: "", HTTPS_PROXY: "http://127.0.0.1:7890", no_proxy: "", NO_PROXY: "" };
    vi.spyOn(adapter, "env").mockResolvedValue(
      process.platform === "win32"
        ? { USERPROFILE: home, HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", ...proxy }
        : { HOME: home, SSH_CONNECTION: "paseo", ...proxy },
    );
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

const hasNodeSqlite = await import("node:sqlite").then(() => true, () => false);

describe("Antigravity accounts", () => {
  it("reads the native conversation ID from Paseo's versioned persistence token", () => {
    const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
    expect(antigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { conversationId: id } })}`)).toBe(id);
    expect(antigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { sessionId: id } })}`)).toBe(id);
    expect(antigravityConversationId("plugin:invalid")).toBeNull();
    expect(antigravityConversationId('plugin:{"version":2,"data":{"conversationId":"unknown"}}')).toBeNull();
  });
  it.skipIf(!supported || spawnSync("sqlite3", ["-version"]).status !== 0)(
    "snapshots one conversation and refuses a newer or open destination",
    async () => {
      const { run: realRun } = await vi.importActual<typeof import("./process")>("./process");
      vi.mocked(run).mockImplementation(realRun);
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
        expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" }).replaceAll("\r\n", "\n")).toBe("first\n");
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
          expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" }).replaceAll("\r\n", "\n")).toBe("first\nfrom WAL\n");
        } finally {
          writer.stdin.end();
          await exited;
        }
        const newer = new Date(Date.now() + 1000);
        await utimes(db(to), newer, newer);
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        const older = new Date(Date.now() - 1000);
        await utimes(db(to), older, older);
        // An idle open WAL connection on dest (not just an active write transaction) must be refused.
        execFileSync("sqlite3", [db(to), "PRAGMA journal_mode=WAL;"]);
        await utimes(db(to), older, older);
        const destHolder = spawn("sqlite3", ["-batch", db(to)]);
        const destExited = once(destHolder, "exit");
        try {
          const opened = once(destHolder.stdout, "data");
          destHolder.stdin.write("SELECT count(*) FROM history;\n");
          expect(String((await opened)[0]).trim()).toBe("2");
          expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        } finally {
          destHolder.stdin.end();
          await destExited;
        }
        // A rollback journal on dest is never cleaned up.
        await utimes(db(to), older, older);
        await writeFile(db(to) + "-journal", "fixture");
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        await rm(db(to) + "-journal", { force: true });
        // An orphaned 0-byte -wal left behind after a process exited without checkpointing is recovered.
        await utimes(db(to), older, older);
        await writeFile(db(to) + "-wal", "");
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "linux" || !hasNodeSqlite)("snapshots and recovers orphaned WAL via built-in node:sqlite without the sqlite3 CLI", async () => {
    vi.mocked(run).mockClear().mockResolvedValue({ code: null, stdout: "", stderr: "spawn sqlite3 ENOENT", timedOut: false });
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-node-sqlite-"));
    try {
      const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
      const from = join(root, "from");
      const to = join(root, "to");
      const directory = (home: string) => join(home, ".gemini", "antigravity-cli", "conversations");
      const dbPath = (home: string) => join(directory(home), `${id}.db`);
      await mkdir(directory(from), { recursive: true });
      const { DatabaseSync } = await import("node:sqlite");
      const srcDb = new DatabaseSync(dbPath(from));
      try {
        srcDb.exec("PRAGMA journal_mode=WAL; CREATE TABLE history (message); INSERT INTO history VALUES ('via node:sqlite');");
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
        // Simulate realistic orphaned non-empty -wal/-shm sidecars older than src -> recovers and updates.
        const walCopy = join(root, "wal-src.db");
        const w = new DatabaseSync(walCopy);
        try {
          w.exec("PRAGMA journal_mode=WAL; CREATE TABLE history (message); INSERT INTO history VALUES ('older');");
          await copyFile(walCopy, dbPath(to));
          await copyFile(walCopy + "-wal", dbPath(to) + "-wal");
          await copyFile(walCopy + "-shm", dbPath(to) + "-shm");
        } finally {
          w.close();
        }
        // Newer non-empty orphaned -wal on dest must be refused.
        const future = new Date(Date.now() + 5000);
        await utimes(dbPath(to) + "-wal", future, future);
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        // Older non-empty orphaned -wal on dest is recovered and replaced with src.
        const past = new Date(Date.now() - 5000);
        await utimes(dbPath(to), past, past);
        await utimes(dbPath(to) + "-wal", past, past);
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
      } finally {
        srcDb.close();
      }
      expect(run).not.toHaveBeenCalled();
      const dstDb = new DatabaseSync(dbPath(to), { readOnly: true });
      try {
        expect(dstDb.prepare("SELECT message FROM history").all()).toEqual([{ message: "via node:sqlite" }]);
      } finally {
        dstDb.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!supported || !hasNodeSqlite)("syncs brain/<id>/ on conversation copy, finds freshest home via ensureAntigravityConversation, and migrates all conversations losslessly", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-brain-transfer-"));
    try {
      const id1 = "11111111-2222-3333-4444-555555555555";
      const id2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const homeA = join(root, "a");
      const homeB = join(root, "b");
      const homeC = join(root, "c");
      const conv = (home: string, id: string) => join(home, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
      const brain = (home: string, id: string, ...parts: string[]) => join(home, ".gemini", "antigravity-cli", "brain", id, ...parts);
      const { DatabaseSync } = await import("node:sqlite");
      await mkdir(join(homeA, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
      await mkdir(brain(homeA, id1, "scratch"), { recursive: true });
      await mkdir(brain(homeA, id1, ".user_uploaded"), { recursive: true });
      await mkdir(brain(homeA, id1, ".system_generated", "steps", "1"), { recursive: true });
      await writeFile(brain(homeA, id1, "plan.md"), "# Plan v1");
      await writeFile(brain(homeA, id1, "scratch", "notes.txt"), "note");
      await writeFile(brain(homeA, id1, ".user_uploaded", "shot.png"), "png-bytes");
      await writeFile(brain(homeA, id1, ".system_generated", "steps", "1", "output.txt"), "huge-ephemeral-output");
      // Symlink inside brain must be skipped (never traversed).
      const outside = join(root, "secret.txt");
      await writeFile(outside, "do-not-copy");
      await symlink(outside, brain(homeA, id1, "escape.txt")).catch(() => undefined);

      for (const [id, msg] of [[id1, "conv1"], [id2, "conv2"]] as const) {
        const db = new DatabaseSync(conv(homeA, id));
        try {
          db.exec(`CREATE TABLE history (m); INSERT INTO history VALUES ('${msg}');`);
        } finally {
          db.close();
        }
      }

      // ensureAntigravityConversation finds homeA as freshest among [homeA, homeC], copies DB + user brain to homeB (skipping .system_generated).
      const first = await ensureAntigravityConversation(id1, homeB, [homeC, homeA]);
      expect(first).toEqual({ ok: true, copied: true });
      expect(await readFile(brain(homeB, id1, "plan.md"), "utf8")).toBe("# Plan v1");
      expect(await readFile(brain(homeB, id1, "scratch", "notes.txt"), "utf8")).toBe("note");
      expect(await readFile(brain(homeB, id1, ".user_uploaded", "shot.png"), "utf8")).toBe("png-bytes");
      expect(await lstat(brain(homeB, id1, ".system_generated")).catch(() => null)).toBeNull();
      expect(await lstat(brain(homeB, id1, "escape.txt")).catch(() => null)).toBeNull();

      // Repeat call is a fast no-op once homeB already has the freshest DB; syncBrainWhenCurrent (account migration) still syncs late brain files.
      await writeFile(brain(homeA, id1, "scratch", "late.txt"), "added-after-db-copy");
      await writeFile(brain(homeA, id1, ".zerosub-stale.tmp"), "ignore-tmp");
      expect(await ensureAntigravityConversation(id1, homeB, [homeC, homeA])).toEqual({ ok: true, copied: false });
      expect(await lstat(brain(homeB, id1, "scratch", "late.txt")).catch(() => null)).toBeNull();
      expect(await ensureAntigravityConversation(id1, homeB, [homeC, homeA], { syncBrainWhenCurrent: true })).toEqual({ ok: true, copied: false });
      expect(await readFile(brain(homeB, id1, "scratch", "late.txt"), "utf8")).toBe("added-after-db-copy");
      expect(await lstat(brain(homeB, id1, ".zerosub-stale.tmp")).catch(() => null)).toBeNull();

      // Non-UUID IDs fail closed instead of claiming the target holds the conversation.
      expect(await ensureAntigravityConversation("not-a-uuid", homeB, [homeA])).toEqual({ ok: false, freshestHome: undefined });

      // Destination directory symlinks must never be traversed or written through.
      const outsideDir = join(root, "outside-dir");
      await mkdir(outsideDir, { recursive: true });
      await mkdir(brain(homeA, id1, "linked"), { recursive: true });
      await writeFile(brain(homeA, id1, "linked", "pwn.txt"), "nope");
      await symlink(outsideDir, brain(homeB, id1, "linked"), process.platform === "win32" ? "junction" : "dir").catch(() => undefined);
      await copyAntigravityBrain(id1, homeA, homeB);
      expect(await lstat(join(outsideDir, "pwn.txt")).catch(() => null)).toBeNull();

      // Strictly newer brain file in destination is never overwritten by an older source file.
      const future = new Date(Date.now() + 60_000);
      await writeFile(brain(homeB, id1, "plan.md"), "# Plan v2 (newer)");
      await utimes(brain(homeB, id1, "plan.md"), future, future);
      await copyAntigravityBrain(id1, homeA, homeB);
      expect(await readFile(brain(homeB, id1, "plan.md"), "utf8")).toBe("# Plan v2 (newer)");

      // migrateAllAntigravityConversations copies remaining conversations from homeA to homeB and reports locked failures.
      await writeFile(join(homeA, ".gemini", "antigravity-cli", "conversations", "ignore-not-uuid.db"), "x");
      const migrated = await migrateAllAntigravityConversations(homeA, homeB);
      // id1's `linked/` can't go where the link is: it's reported, so a home about to be deleted keeps it.
      expect(migrated).toEqual({ migrated: 1, failed: [], incomplete: [id1] });
      const db2 = new DatabaseSync(conv(homeB, id2), { readOnly: true });
      try {
        expect(db2.prepare("SELECT m FROM history").all()).toEqual([{ m: "conv2" }]);
      } finally {
        db2.close();
      }

      // Locked destination reports failure in both ensureAntigravityConversation and migrateAllAntigravityConversations.
      await mkdir(join(homeC, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
      await writeFile(conv(homeC, id1) + "-journal", "busy");
      expect(await ensureAntigravityConversation(id1, homeC, [homeA])).toEqual({ ok: false, freshestHome: homeA });
      const partial = await migrateAllAntigravityConversations(homeA, homeC);
      expect(partial.failed).toEqual([id1]);
      expect(partial.migrated).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!supported)("says what it couldn't move off a home, and signs a home out without touching its conversations", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-left-behind-"));
    try {
      const id = "12345678-90ab-cdef-1234-567890abcdef";
      const from = join(root, "from");
      const to = join(root, "to");
      const agy = (home: string, ...parts: string[]) => join(home, ".gemini", "antigravity-cli", ...parts);
      // A conversations folder that can't be read may still hold some, so it's never taken for empty.
      await mkdir(agy(from), { recursive: true });
      await writeFile(agy(from, "conversations"), "not a folder");
      expect(await migrateAllAntigravityConversations(from, to)).toEqual({ migrated: 0, failed: ["*"], incomplete: [] });
      expect(await migrateAllAntigravityConversations(join(root, "none"), to)).toEqual({ migrated: 0, failed: [], incomplete: [] });

      // A brain file with something else in its place at the destination isn't copied, and that's said.
      await mkdir(agy(from, "brain", id), { recursive: true });
      await writeFile(agy(from, "brain", id, "plan.md"), "# Plan");
      await writeFile(agy(from, "brain", id, "notes.md"), "notes");
      await mkdir(agy(to, "brain", id, "plan.md"), { recursive: true });
      expect(await copyAntigravityBrain(id, from, to)).toBe(false);
      expect(await readFile(agy(to, "brain", id, "notes.md"), "utf8")).toBe("notes");
      await rm(agy(to, "brain", id, "plan.md"), { recursive: true });
      expect(await copyAntigravityBrain(id, from, to)).toBe(true);
      expect(await readFile(agy(to, "brain", id, "plan.md"), "utf8")).toBe("# Plan");

      // Signing a home out deletes agy's token files and a gateway's key, and nothing else.
      const signIn = [agy(from, "antigravity-oauth-token"), agy(from, "antigravity-oauth-token-unified"), join(from, "zerosub-gateway.json")];
      for (const file of signIn) await writeFile(file, "secret");
      await forgetAntigravitySignIn(from);
      for (const file of signIn) expect(await lstat(file).catch(() => null)).toBeNull();
      expect(await readFile(agy(from, "brain", id, "plan.md"), "utf8")).toBe("# Plan");
      await expect(forgetAntigravitySignIn(join(root, "never-signed-in"))).resolves.toBeUndefined();
      // Never through a link: the sign-in of a folder linked in from elsewhere (the CLI's own, say) stays.
      const elsewhere = agy(join(root, "cli"));
      await mkdir(elsewhere, { recursive: true });
      await writeFile(join(elsewhere, "antigravity-oauth-token"), "the CLI's");
      const linked = join(root, "linked");
      await mkdir(join(linked, ".gemini"), { recursive: true });
      await symlink(elsewhere, agy(linked), process.platform === "win32" ? "junction" : "dir");
      await forgetAntigravitySignIn(linked);
      expect(await readFile(join(elsewhere, "antigravity-oauth-token"), "utf8")).toBe("the CLI's");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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
    expect(acpCommand("antigravity", { extends: "acp", command: ["C:/Users/me/AppData/Local/agy/bin/agy.exe", "acp", "--disable-telemetry"] }))
      .toBe("C:/Users/me/AppData/Local/agy/bin/agy.exe");
    if (process.platform === "win32") {
      expect(acpCommand("antigravity", { extends: "acp", command: ["C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe", "acp", "--disable-telemetry"] }))
        .toBe("C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe");
    }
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

  it.skipIf(!supported)("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject(
      process.platform === "win32"
        ? {
            USERPROFILE: "/isolated", HOME: "/isolated", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
            GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
            AGY_LLM_GATEWAY_API_KEY: "", AGY_LLM_GATEWAY_URL: "",
          }
        : {
            HOME: "/isolated", SSH_CONNECTION: "paseo", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
            AGY_LLM_GATEWAY_API_KEY: "", AGY_LLM_GATEWAY_URL: "",
          },
    );
  });

  it.skipIf(!supported)("launches a gateway account with its own credentials and proxy", async () => {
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
      if (process.platform !== "win32") expect((await stat(join(home, "zerosub-gateway.json"))).mode & 0o777).toBe(0o600);
      expect(await adapter.api(home)).toEqual({ baseUrl, keyHint: "-key" });
      expect(await adapter.env(home)).toMatchObject({
        HOME: home,
        ...(process.platform === "win32" ? { USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" } : {}),
        AGY_LLM_GATEWAY_URL: baseUrl, AGY_LLM_GATEWAY_API_KEY: key,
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

  it.skipIf(!supported)("routes the next Paseo agent through the account picked in ZeroSub", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-route-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    // Added homes link main's ~/.gemini/config: the test's own, never the real one.
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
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
      const home = state.accounts.find((account) => account.id === id)!.home!;
      expect(await realpath(join(home, ".gemini", "config"))).toBe(await realpath(join(root, ".gemini", "config")));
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

  it("handles missing login binaries cleanly without leaving cancel timers behind", async () => {
    const login = new AntigravityLogin(join(tmpdir(), "zerosub-nonexistent-agy-binary"), process.env);
    await expect(login.finished).resolves.toEqual({ ok: false, message: "Could not start Antigravity sign-in." });
    login.cancel();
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
      await expect(signedInAntigravityEmail(env)).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail(desktop)).resolves.toBe("desktop@example.test");
      await expect(signedInAntigravityEmail({ ...desktop, SSH_CONNECTION: "fixture" })).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail({ ...env, GEMINI_API_KEY: "fixture" })).resolves.toBeNull();
      // Unified token takes precedence over a stale legacy token file, including for enterprise auth.
      await writeFile(join(dir, "antigravity-oauth-token-unified"), '{"auth_method":"enterprise","id_token_email":"corp@example.test"}');
      await expect(signedInAntigravityEmail(env)).resolves.toBeNull();
      await writeFile(join(dir, "antigravity-oauth-token-unified"), '{"auth_method":"consumer","id_token_email":"unified@example.test"}');
      await expect(signedInAntigravityEmail(env)).resolves.toBe("unified@example.test");
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("respects unified keyring precedence and bails on secret-tool errors", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-secret-tool-"));
    const desktop = { HOME: home, DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture" };
    try {
      // Enterprise unified entry must not fall through to a stale legacy consumer entry.
      vi.mocked(run).mockClear().mockImplementation(async (_cmd, args) =>
        args.includes("antigravity-unified")
          ? { code: 0, stdout: '{"auth_method":"enterprise","id_token_email":"corp@example.test"}', stderr: "", timedOut: false }
          : { code: 0, stdout: '{"auth_method":"consumer","id_token_email":"stale@example.test"}', stderr: "", timedOut: false },
      );
      await expect(signedInAntigravityEmail(desktop)).resolves.toBeNull();
      expect(run).toHaveBeenCalledTimes(1);

      // Missing unified entry falls back to legacy entry.
      vi.mocked(run).mockClear().mockImplementation(async (_cmd, args) =>
        args.includes("antigravity-unified")
          ? { code: 1, stdout: "", stderr: "", timedOut: false }
          : { code: 0, stdout: '{"auth_method":"consumer","id_token_email":"legacy@example.test"}', stderr: "", timedOut: false },
      );
      await expect(signedInAntigravityEmail(desktop)).resolves.toBe("legacy@example.test");
      expect(run).toHaveBeenCalledTimes(2);

      // Timeout or spawn error bails on the first call without doubling latency.
      vi.mocked(run).mockClear().mockResolvedValue({ code: null, stdout: "", stderr: "", timedOut: true });
      await expect(signedInAntigravityEmail(desktop)).resolves.toBeNull();
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "win32")("reads the Windows file-backed token only when file token storage is forced", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-win-email-"));
    const dir = join(home, ".gemini", "antigravity-cli");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "antigravity-oauth-token"), '{"auth_method":"consumer","id_token_email":"legacy@example.test"}');
      await expect(signedInAntigravityEmail({ USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" })).resolves.toBe("legacy@example.test");
      // Enterprise unified token must not fall back to a stale legacy consumer token.
      await writeFile(join(dir, "antigravity-oauth-token-unified"), '{"auth_method":"enterprise","id_token_email":"corp@example.test"}');
      await expect(signedInAntigravityEmail({ USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" })).resolves.toBeNull();
      await writeFile(join(dir, "antigravity-oauth-token-unified"), '{"auth_method":"consumer","id_token_email":"unified@example.test"}');
      await expect(signedInAntigravityEmail({ USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" })).resolves.toBe("unified@example.test");
      await expect(signedInAntigravityEmail({ USERPROFILE: home })).resolves.toBeNull();
      await expect(signedInAntigravityEmail({ USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", GEMINI_API_KEY: "fixture" })).resolves.toBeNull();
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(!supported)("discovers a real CLI sign-in and pauses it when the same account is already used", async () => {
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

  it.skipIf(!supported)("keeps new agents off a gateway when the CLI sign-in couldn't be checked", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-unchecked-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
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

  it("shows quota buckets as usage with window durations and ignores disabled and malformed windows", () => {
    expect(parseAntigravityUsage(JSON.stringify({ response: [
      "Gemini Models\tWeekly Limit Remaining\t25%\t2026-11-30T19:58:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t99.5%\t",
      "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
      "invalid",
      "Other\tWeekly Limit Remaining\t101%",
    ].join("\n") }))).toEqual([
      { id: "agy-gemini-models-weekly", label: "Weekly · Gemini Models", usedPercent: 75, resetsAt: "2026-11-30T19:58:00.000Z", minutes: 10_080 },
      { id: "agy-claude-and-gpt-models-5-hour", label: "5-hour · Claude and GPT models", usedPercent: 0.5, resetsAt: null, minutes: 300 },
    ]);
    expect(parseAntigravityUsage("<error>")).toEqual([]);
  });

  it.skipIf(!supported)("tracks Antigravity pool modelLimits across 5-hour/weekly windows, lifts stale limits, enforces ceilings on clearLimit, and exposes UI state", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-pool-limits-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const adapter = new AntigravityAdapter();
    Object.assign(adapter, { usageSpacingMs: 0 });
    vi.spyOn(adapter, "available").mockResolvedValue({ ok: true, detail: null });
    vi.spyOn(adapter, "identity").mockResolvedValue({ signedIn: true, email: "person@example.test", identity: "antigravity|person@example.test", organization: null, plan: null });
    const futureWeek = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const futureHour = new Date(Date.now() + 3 * 3_600_000).toISOString();
    let windows = [
      { id: "agy-gemini-models-weekly", label: "Weekly · Gemini Models", usedPercent: 100, resetsAt: futureWeek, minutes: 10_080 },
      { id: "agy-gemini-models-5-hour", label: "5-hour · Gemini Models", usedPercent: 12, resetsAt: futureHour, minutes: 300 },
      { id: "agy-claude-and-gpt-models-weekly", label: "Weekly · Claude and GPT models", usedPercent: 0, resetsAt: null, minutes: 10_080 },
      { id: "agy-claude-and-gpt-models-5-hour", label: "5-hour · Claude and GPT models", usedPercent: 0, resetsAt: null, minutes: 300 },
    ];
    const usageSpy = vi.spyOn(adapter, "usage").mockImplementation(async () => ({
      fetchedAt: new Date().toISOString(), windows, error: null, cached: false, resets: null,
    }));
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => null }),
      },
    } as never;
    const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: adapter }, store);
    try {
      await store.update((draft) => {
        draft.accounts.push(StoredAccountSchema.parse({
          id: "antigravity-main", family: "antigravity", kind: "main", auth: "subscription",
          label: "Antigravity (CLI login)", home: null, signedIn: true,
          email: "person@example.test", identity: "antigravity|person@example.test",
          createdAt: new Date().toISOString(),
        }));
      });
      await service.refreshUsage("antigravity-main", true);
      // Full weekly Gemini window must set modelLimits["gemini"] and NOT be cleared by the roomy 12% 5-hour Gemini window.
      const main = findAccount(await store.read(), "antigravity-main")!;
      expect(main.modelLimits.gemini).toMatchObject({ until: futureWeek, source: "reading" });
      expect(main.modelLimits["claude and gpt"]).toBeUndefined();
      expect(main.limitedUntil).toBeNull();

      // view() exposes active modelLimits with ceilingHit: false so the card shows a badge and Mark as available.
      let view = await service.view(paseo);
      expect(view.accounts.find((a) => a.id === "antigravity-main")).toMatchObject({
        status: "ready",
        ceilingHit: false,
        modelLimits: { gemini: futureWeek },
      });

      // When a ceiling covers every active modelLimit scope, ceilingHit becomes true and clearLimit refuses.
      await service.setQuotaCeiling("antigravity-main", "agy-gemini-models-weekly", 80);
      expect(findAccount(await store.read(), "antigravity-main")?.quotaCeilings).toEqual({ "agy-gemini-models-weekly": 80 });
      view = await service.view(paseo);
      expect(view.accounts.find((a) => a.id === "antigravity-main")).toMatchObject({ status: "ready", ceilingHit: true });
      await expect(service.clearLimit("antigravity-main")).rejects.toThrow("Raise the quota maximum");

      // If EVERY present pool is at a ceiling, the whole account becomes status: "limited".
      windows = windows.map((w) => w.id === "agy-claude-and-gpt-models-weekly" ? { ...w, usedPercent: 85 } : w);
      await service.refreshUsage("antigravity-main", true);
      await service.setQuotaCeiling("antigravity-main", "agy-claude-and-gpt-models-weekly", 80);
      view = await service.view(paseo);
      expect(view.accounts.find((a) => a.id === "antigravity-main")).toMatchObject({ status: "limited", ceilingHit: true });

      // Raise ceilings back to 100%, lower usage so background refresh after clearLimit stays roomy, and clearLimit.
      await service.setQuotaCeiling("antigravity-main", "agy-gemini-models-weekly", 100);
      await service.setQuotaCeiling("antigravity-main", "agy-claude-and-gpt-models-weekly", 100);
      windows = windows.map((w) => ({ ...w, usedPercent: w.id === "agy-gemini-models-5-hour" ? 12 : 2 }));
      const callsBeforeClear = usageSpy.mock.calls.length;
      await service.clearLimit("antigravity-main");
      await vi.waitFor(() => expect(usageSpy.mock.calls.length).toBeGreaterThan(callsBeforeClear));
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits).toEqual({});
      view = await service.view(paseo);
      expect(view.accounts.find((a) => a.id === "antigravity-main")?.modelLimits).toBeUndefined();

      // 5-hour at 100% + weekly at 12% sets until to futureHour; when weekly later hits 100%, until extends to futureWeek.
      windows = windows.map((w) => w.id === "agy-gemini-models-5-hour" ? { ...w, usedPercent: 100 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits.gemini).toMatchObject({ until: futureHour, source: "reading" });
      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 100 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits.gemini).toMatchObject({ until: futureWeek, source: "reading" });
      // When weekly clears while 5-hour is still 100%, reading-set until shrinks cleanly back to futureHour.
      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 10 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits.gemini).toMatchObject({ until: futureHour, source: "reading" });

      // A turn-set limit with a short fallback until extends when a live reading shows a longer 100% window.
      const settledAt = new Date(Date.now() - 60 * 60_000).toISOString();
      await store.update((draft) => {
        findAccount(draft, "antigravity-main")!.modelLimits = {
          gemini: { until: futureHour, at: settledAt, source: "turn" },
        };
      });
      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 100 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits.gemini).toMatchObject({ until: futureWeek, source: "turn" });

      // A stale per-model limit from an older turn (e.g. "gemini-4-neon") stays while Gemini is >= 90% and lifts once both Gemini windows are < 90%.
      await store.update((draft) => {
        findAccount(draft, "antigravity-main")!.modelLimits = {
          "gemini-4-neon": { until: futureWeek, at: settledAt, source: "turn" },
        };
      });
      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 95 } : w.id === "agy-gemini-models-5-hour" ? { ...w, usedPercent: 12 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits).toHaveProperty("gemini-4-neon");

      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 2 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.modelLimits).toEqual({});

      // Unscoped account-wide limitedUntil on Antigravity stays while any agy-* window is >= 90%, and clears once all are roomy.
      await store.update((draft) => {
        const mainSlot = findAccount(draft, "antigravity-main")!;
        mainSlot.limitedUntil = futureWeek;
        mainSlot.limitKind = "window";
        mainSlot.limitedAt = settledAt;
        mainSlot.limitSource = "turn";
      });
      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 95 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.limitedUntil).toBe(futureWeek);
      windows = windows.map((w) => w.id === "agy-gemini-models-weekly" ? { ...w, usedPercent: 2 } : w);
      await service.refreshUsage("antigravity-main", true);
      expect(findAccount(await store.read(), "antigravity-main")?.limitedUntil).toBeNull();
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("shares ~/.gemini/config (including dotfiles symlinks) and ~/.agents into fresh isolated homes and is idempotent", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-shared-config-"));
    try {
      const mainHome = join(root, "main");
      const dotfilesConfig = join(root, "dotfiles-gemini-config");
      const mainAgents = join(mainHome, ".agents", "skills", "custom-skill");
      await mkdir(join(dotfilesConfig, "skills", "paseo"), { recursive: true });
      await mkdir(join(mainHome, ".gemini"), { recursive: true });
      await mkdir(mainAgents, { recursive: true });
      await writeFile(join(dotfilesConfig, "mcp_config.json"), JSON.stringify({ mcpServers: { hvmcp: { command: "hvmcp" } } }));
      await writeFile(join(dotfilesConfig, "config.json"), JSON.stringify({ userSettings: { verboseConversationSteps: true } }));
      await writeFile(join(mainAgents, "SKILL.md"), "# custom");
      // Main's ~/.gemini/config is itself a symlink (dotfiles setup); isolated home should link to its realpath.
      await symlink(dotfilesConfig, join(mainHome, ".gemini", "config"), process.platform === "win32" ? "junction" : undefined);

      const fresh = join(root, "fresh");
      await syncAntigravitySharedConfig(fresh, mainHome);
      expect((await lstat(join(fresh, ".gemini", "config"))).isSymbolicLink()).toBe(true);
      expect(await realpath(join(fresh, ".gemini", "config"))).toBe(await realpath(dotfilesConfig));
      expect(JSON.parse(await readFile(join(fresh, ".gemini", "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: { hvmcp: { command: "hvmcp" } },
      });
      expect((await lstat(join(fresh, ".agents"))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(fresh, ".agents", "skills", "custom-skill", "SKILL.md"), "utf8")).toBe("# custom");

      // Repeat call is a clean idempotent no-op.
      await syncAntigravitySharedConfig(fresh, mainHome);
      expect((await lstat(join(fresh, ".gemini", "config"))).isSymbolicLink()).toBe(true);
      expect(await realpath(join(fresh, ".gemini", "config"))).toBe(await realpath(dotfilesConfig));

      // Auto-creates main/.gemini/config when absent, and does not create .agents when main has none.
      const emptyMain = join(root, "empty-main");
      const fresh2 = join(root, "fresh2");
      await syncAntigravitySharedConfig(fresh2, emptyMain);
      expect((await stat(join(emptyMain, ".gemini", "config"))).isDirectory()).toBe(true);
      expect((await lstat(join(fresh2, ".gemini", "config"))).isSymbolicLink()).toBe(true);
      expect(await lstat(join(fresh2, ".agents")).catch(() => null)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves main's shared ~/.gemini/config and ~/.agents when removeHome deletes an Antigravity account", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-remove-home-"));
    const prevPaseo = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const mainHome = join(root, "main");
      const mainConfig = join(mainHome, ".gemini", "config");
      const mainAgents = join(mainHome, ".agents", "skills", "demo");
      await mkdir(mainConfig, { recursive: true });
      await mkdir(mainAgents, { recursive: true });
      await writeFile(join(mainConfig, "mcp_config.json"), JSON.stringify({ mcpServers: { hvmcp: { command: "hvmcp" } } }));
      await writeFile(join(mainAgents, "SKILL.md"), "# keep");

      const accountHome = join(root, "zerosub", "homes", "antigravity-deadbeef");
      await mkdir(accountHome, { recursive: true });
      await syncAntigravitySharedConfig(accountHome, mainHome);
      expect((await lstat(join(accountHome, ".gemini", "config"))).isSymbolicLink()).toBe(true);

      await removeHome(accountHome);
      expect(await lstat(accountHome).catch(() => null)).toBeNull();
      expect(JSON.parse(await readFile(join(mainConfig, "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: { hvmcp: { command: "hvmcp" } },
      });
      expect(await readFile(join(mainAgents, "SKILL.md"), "utf8")).toBe("# keep");
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("upgrades untouched default agy stubs and preserves any user customizations", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-stub-upgrade-"));
    try {
      const mainHome = join(root, "main");
      const mainConfig = join(mainHome, ".gemini", "config");
      await mkdir(mainConfig, { recursive: true });
      await writeFile(join(mainConfig, "mcp_config.json"), JSON.stringify({ mcpServers: { hvmcp: { command: "hvmcp" } } }));

      // Untouched default stubs (0-byte mcp_config.json, swarm enabled:true, empty plugins/skills/sidecars, default project) upgrade to link.
      const legacy = join(root, "legacy");
      const legacyConfig = join(legacy, ".gemini", "config");
      await mkdir(join(legacyConfig, "plugins"), { recursive: true });
      await mkdir(join(legacyConfig, "skills"), { recursive: true });
      await mkdir(join(legacyConfig, "sidecars"), { recursive: true });
      await mkdir(join(legacyConfig, "projects"), { recursive: true });
      await writeFile(join(legacyConfig, ".migrated"), "");
      await writeFile(join(legacyConfig, "mcp_config.json"), "");
      await writeFile(join(legacyConfig, "config.json"), JSON.stringify({ plugins: { swarm: { enabled: true } } }));
      await writeFile(join(legacyConfig, "projects", "default-cli-project.json"), JSON.stringify({
        id: "default-cli-project",
        name: "CLI Project",
        projectResources: {},
      }));
      await syncAntigravitySharedConfig(legacy, mainHome);
      expect((await lstat(legacyConfig)).isSymbolicLink()).toBe(true);
      expect(JSON.parse(await readFile(join(legacyConfig, "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: { hvmcp: { command: "hvmcp" } },
      });

      // Any customization inside .gemini/config must NOT be overwritten.
      const customCases: Array<{ name: string; setup: (dir: string) => Promise<void> }> = [
        { name: "custom-mcp", setup: (d) => writeFile(join(d, "mcp_config.json"), JSON.stringify({ mcpServers: { localOnly: { command: "foo" } } })) },
        { name: "swarm-disabled", setup: (d) => writeFile(join(d, "config.json"), JSON.stringify({ plugins: { swarm: { enabled: false } } })) },
        { name: "extra-config-key", setup: (d) => writeFile(join(d, "config.json"), JSON.stringify({ userSettings: { verboseConversationSteps: true } })) },
        { name: "non-empty-plugins", setup: async (d) => { await mkdir(join(d, "plugins", "my-plugin"), { recursive: true }); } },
        { name: "extra-project-file", setup: async (d) => { await mkdir(join(d, "projects"), { recursive: true }); await writeFile(join(d, "projects", "custom.json"), "{}"); } },
        { name: "unknown-file", setup: (d) => writeFile(join(d, "hooks.json"), "{}") },
        { name: "non-empty-migrated", setup: (d) => writeFile(join(d, ".migrated"), "1") },
        { name: "symlink-child", setup: async (d) => { await symlink(mainConfig, join(d, "plugins"), process.platform === "win32" ? "junction" : undefined); } },
      ];
      for (const tc of customCases) {
        const home = join(root, tc.name);
        const cfg = join(home, ".gemini", "config");
        await mkdir(cfg, { recursive: true });
        await tc.setup(cfg);
        await syncAntigravitySharedConfig(home, mainHome);
        expect((await lstat(cfg)).isSymbolicLink(), tc.name).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("handles stale/broken links, invalid mainConfig, dangling .agents cleanup, and same-dir aliases safely", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-edge-cases-"));
    try {
      const mainHome = join(root, "main");
      const mainConfig = join(mainHome, ".gemini", "config");
      const mainAgents = join(mainHome, ".agents");
      await mkdir(mainConfig, { recursive: true });
      await mkdir(mainAgents, { recursive: true });
      await writeFile(join(mainConfig, "mcp_config.json"), "");

      // Stale symlink at <home>/.gemini/config pointing elsewhere is replaced.
      const otherDir = join(root, "other");
      await mkdir(otherDir, { recursive: true });
      const staleHome = join(root, "stale");
      await mkdir(join(staleHome, ".gemini"), { recursive: true });
      await symlink(otherDir, join(staleHome, ".gemini", "config"), process.platform === "win32" ? "junction" : undefined);
      await syncAntigravitySharedConfig(staleHome, mainHome);
      expect(await realpath(join(staleHome, ".gemini", "config"))).toBe(await realpath(mainConfig));

      // Dangling .agents link is cleaned up if main/.agents disappears, while a real .agents directory stays untouched.
      expect((await lstat(join(staleHome, ".agents"))).isSymbolicLink()).toBe(true);
      const ownAgentsHome = join(root, "own-agents");
      await mkdir(join(ownAgentsHome, ".agents"), { recursive: true });
      await writeFile(join(ownAgentsHome, ".agents", "keep.txt"), "mine");
      await rm(mainAgents, { recursive: true, force: true });
      await syncAntigravitySharedConfig(staleHome, mainHome);
      expect(await lstat(join(staleHome, ".agents")).catch(() => null)).toBeNull();
      await syncAntigravitySharedConfig(ownAgentsHome, mainHome);
      expect(await readFile(join(ownAgentsHome, ".agents", "keep.txt"), "utf8")).toBe("mine");

      // Symlinked alias to mainHome or <home>/.gemini -> main/.gemini never deletes mainConfig.
      const homeAlias = join(root, "main-alias");
      await symlink(mainHome, homeAlias, process.platform === "win32" ? "junction" : undefined);
      await syncAntigravitySharedConfig(homeAlias, mainHome);
      expect((await lstat(mainConfig)).isDirectory()).toBe(true);
      expect((await lstat(mainConfig)).isSymbolicLink()).toBe(false);

      const geminiAliasHome = join(root, "gemini-alias");
      await mkdir(geminiAliasHome, { recursive: true });
      await symlink(join(mainHome, ".gemini"), join(geminiAliasHome, ".gemini"), process.platform === "win32" ? "junction" : undefined);
      await syncAntigravitySharedConfig(geminiAliasHome, mainHome);
      expect((await lstat(mainConfig)).isDirectory()).toBe(true);
      expect((await lstat(mainConfig)).isSymbolicLink()).toBe(false);

      // Broken symlink or regular file at main/.gemini/config is skipped gracefully without throwing.
      const brokenMain = join(root, "broken-main");
      await mkdir(join(brokenMain, ".gemini"), { recursive: true });
      await writeFile(join(brokenMain, ".gemini", "config"), "not-a-dir");
      const targetHome = join(root, "target-home");
      await expect(syncAntigravitySharedConfig(targetHome, brokenMain)).resolves.toBeUndefined();
      expect(await lstat(join(targetHome, ".gemini", "config")).catch(() => null)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!supported)("prepareHome honors wanted() cancellation without creating the home or throwing", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-wanted-"));
    try {
      const adapter = new AntigravityAdapter();
      const unwanted = join(root, "deleted-account");
      await expect(adapter.prepareHome(unwanted, async () => false)).resolves.toBeUndefined();
      expect(await lstat(unwanted).catch(() => null)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
