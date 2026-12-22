import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FAMILIES, type Family } from "../shared/model";
import { acpCommand, familiesFromConfig } from "./families";
import { readJson } from "./json-file";
import { dataDir, paseoHome } from "./paths";

export interface Command {
  command: string;
  /** Arguments that precede ours when the provider is configured with a wrapper command. */
  prefix: string[];
}

const CACHE_MS = 60_000;
let cache: { at: number; value: Record<string, Command> } | null = null;

/** The CLI Paseo launches for a provider: `agents.providers.<id>.command` when set, else the name on PATH. */
export async function providerCommand(provider: Family): Promise<Command> {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    const value: Record<string, Command> = {};
    try {
      const config = (await readJson(join(paseoHome(), "config.json"))) as
        | { agents?: { providers?: Record<string, { command?: unknown }> } }
        | undefined;
      for (const id of FAMILIES) {
        const command = config?.agents?.providers?.[id]?.command;
        if (Array.isArray(command) && typeof command[0] === "string" && command.every((part) => typeof part === "string")) {
          value[id] = { command: command[0], prefix: command.slice(1) as string[] };
        }
      }
    } catch {
      // Unreadable config: fall back to PATH lookups.
    }
    cache = { at: Date.now(), value };
  }
  // Paseo's Pi provider also takes its binary from PI_COMMAND (or the older PI_ACP_PI_COMMAND).
  const fallback = provider === "pi" ? process.env.PI_COMMAND?.trim() || process.env.PI_ACP_PI_COMMAND?.trim() || "pi" : provider === "antigravity" ? "agy" : provider;
  return cache.value[provider] ?? { command: fallback, prefix: [] };
}

/**
 * The binary of the Paseo provider that runs Grok Build (see `ACP_COMMANDS` in families.ts), preferring
 * one with the id `grok`, as Paseo's catalog names it; null when no provider runs Grok, or the config
 * can't be read.
 */
export function grokBinary(): Promise<string | null> {
  return acpBinary("grok");
}

/** The same for Cursor's agent (`cursor-agent acp`), preferring the provider with the id `cursor`. */
export function cursorBinary(): Promise<string | null> {
  return acpBinary("cursor");
}

/**
 * The Antigravity binary (`agy`) Paseo launches: the routed built-in `antigravity` provider's command
 * when set, else a custom ACP Antigravity provider's binary, else `"agy"` on PATH.
 */
export async function antigravityBinary(): Promise<string> {
  try {
    const config = (await readJson(join(paseoHome(), "config.json"))) as { agents?: { providers?: Record<string, unknown> } } | undefined;
    const providers = config?.agents?.providers;
    const routed = familiesFromConfig(providers);
    if (routed.antigravity === "antigravity") {
      const entry = providers?.antigravity;
      const command = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as { command?: unknown }).command : undefined;
      if (Array.isArray(command) && typeof command[0] === "string" && command[0] && command.every((part) => typeof part === "string")) {
        return command[0];
      }
    }
    const binary = acpBinaryFrom(providers, routed, "antigravity");
    if (binary) return binary;
  } catch {
    // Unreadable config: fall back to PATH lookup.
  }
  return "agy";
}

/**
 * Whether a Paseo provider runs Muse Code, as `familiesFromConfig` routes them: the built-in `muse`
 * provider unless it's disabled, or a profile that extends it. With the config unreadable, the
 * built-in one does, as `FamilyResolver` falls back to Paseo's built-in providers.
 */
export async function museRouted(): Promise<boolean> {
  const config = (await readJson(join(paseoHome(), "config.json")).catch(() => undefined)) as
    | { agents?: { providers?: Record<string, unknown> } }
    | undefined;
  return Object.values(familiesFromConfig(config?.agents?.providers)).includes("muse");
}

function acpBinaryFrom(
  providers: Record<string, unknown> | undefined,
  routed: Readonly<Record<string, Family>>,
  family: Family,
): string | null {
  const ids = Object.entries(routed)
    .filter(([, found]) => found === family)
    .map(([id]) => id)
    .sort((a, b) => (a === family ? -1 : b === family ? 1 : 0));
  for (const id of ids) {
    const entry = providers?.[id];
    const binary = acpCommand(family, entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : undefined);
    if (binary) return binary;
  }
  return null;
}

/** The binary of a custom ACP provider of `family`, preferring the one whose id is the family's. */
async function acpBinary(family: Family): Promise<string | null> {
  try {
    const config = (await readJson(join(paseoHome(), "config.json"))) as { agents?: { providers?: Record<string, unknown> } } | undefined;
    const providers = config?.agents?.providers;
    return acpBinaryFrom(providers, familiesFromConfig(providers), family);
  } catch {
    // Unreadable config: no provider to go by.
  }
  return null;
}

let browserShim: Promise<string | null> | null = null;

/**
 * A `$BROWSER` stand-in that records the URL instead of opening a window on the daemon machine,
 * so the sign-in link can be opened on whatever device the user is holding.
 */
export function browserCaptureScript(): Promise<string | null> {
  if (process.platform === "win32") return Promise.resolve(null);
  browserShim ??= (async () => {
    const directory = join(dataDir(), "bin");
    const path = join(directory, "capture-url");
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(
        path,
        '#!/bin/sh\n[ -n "$ZEROSUB_BROWSER_OUT" ] && printf \'%s\\n\' "$1" > "$ZEROSUB_BROWSER_OUT"\nexit 0\n',
        { mode: 0o700 },
      );
      await chmod(path, 0o700);
      return path;
    } catch (error) {
      console.warn("[ZeroSub] could not create the browser shim", error instanceof Error ? error.message : error);
      return null;
    }
  })();
  return browserShim;
}
