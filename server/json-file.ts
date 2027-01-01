import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The file's text, or `undefined` when there is no file. */
export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The file's JSON, or `undefined` when there is no file. */
export async function readJson(path: string): Promise<unknown | undefined> {
  const raw = await readText(path);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // The parser's message quotes the text around the mistake, and settings files hold keys and tokens.
    throw new Error(`${path} isn't valid JSON`);
  }
}

/**
 * Writes through a sibling temp file and rename, so readers never see a partial file. When
 * `durable`, the data is on disk before the rename and the rename after it, so a crash leaves the
 * old file or the new one, never an empty one. (On macOS each of those syncs is a full flush that
 * takes milliseconds, so files that are only a spare copy skip them.)
 */
export async function writeJsonAtomic(path: string, value: unknown, { mode = 0o600, durable = true } = {}): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const file = await open(temporary, "wx", mode);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
    await renameAtomic(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true, maxRetries: 3 }).catch(() => undefined);
    throw error;
  }
  if (durable) await syncDirectory(directory);
}

export interface RenameAtomicOptions {
  platform?: NodeJS.Platform;
  delays?: readonly number[];
  renameFn?: (from: string, to: string) => Promise<void>;
}

const WINDOWS_RENAME_DELAYS = [25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 500, 500] as const;

/** Retries transient Windows EPERM/EBUSY/EACCES locks (e.g. AV scans or concurrent readers) during atomic replacement. */
export async function renameAtomic(from: string, to: string, options: RenameAtomicOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const doRename = options.renameFn ?? rename;
  if (platform !== "win32") {
    await doRename(from, to);
    return;
  }
  const delays = options.delays ?? WINDOWS_RENAME_DELAYS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await doRename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = delays[attempt];
      if (delay === undefined || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Makes a rename in `directory` durable. Where a directory can't be opened or synced, it's skipped. */
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r").catch(() => null);
  if (!handle) return;
  await handle.sync().catch(() => undefined);
  await handle.close();
}

/** Runs async sections one at a time, in call order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(section: () => Promise<T>): Promise<T> {
    const result = this.tail.then(section, section);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
