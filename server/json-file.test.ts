import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readJson, renameAtomic, writeJsonAtomic } from "./json-file";

function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("renameAtomic", () => {
  it("retries transient EPERM, EBUSY, and EACCES errors on win32", async () => {
    const errors = [fsError("EPERM"), fsError("EBUSY"), fsError("EACCES")];
    const renameFn = vi.fn(async () => {
      const next = errors.shift();
      if (next) throw next;
    });
    await renameAtomic("a.tmp", "a.json", { platform: "win32", delays: [0, 0, 0, 0], renameFn });
    expect(renameFn).toHaveBeenCalledTimes(4);
  });

  it("does not retry non-transient errors on win32", async () => {
    const renameFn = vi.fn(async () => { throw fsError("ENOENT"); });
    await expect(renameAtomic("a.tmp", "a.json", { platform: "win32", delays: [0, 0], renameFn })).rejects.toThrow("mock ENOENT");
    expect(renameFn).toHaveBeenCalledTimes(1);
  });

  it("rethrows after exhausting retries on win32", async () => {
    const renameFn = vi.fn(async () => { throw fsError("EPERM"); });
    await expect(renameAtomic("a.tmp", "a.json", { platform: "win32", delays: [0, 0], renameFn })).rejects.toThrow("mock EPERM");
    expect(renameFn).toHaveBeenCalledTimes(3);
  });

  it("does not retry off win32", async () => {
    const renameFn = vi.fn(async () => { throw fsError("EPERM"); });
    await expect(renameAtomic("a.tmp", "a.json", { platform: "linux", delays: [0, 0], renameFn })).rejects.toThrow("mock EPERM");
    expect(renameFn).toHaveBeenCalledTimes(1);
  });
});

describe("writeJsonAtomic", () => {
  it("writes JSON atomically and leaves no temp files behind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerosub-json-file-"));
    try {
      const target = join(dir, "state.json");
      await writeJsonAtomic(target, { ok: true, count: 1 }, { durable: false });
      await writeJsonAtomic(target, { ok: true, count: 2 }, { durable: false });
      expect(await readJson(target)).toEqual({ ok: true, count: 2 });
      expect(await readdir(dir)).toEqual(["state.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
