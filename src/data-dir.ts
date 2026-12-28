/**
 * On-disk identity for this package. The tether never touches the official
 * client's own `~/.vibe` tree: it keeps its own data home and private
 * per-session `VIBE_HOME` trees, and links the existing login into them
 * (src/login.ts).
 *
 * Ephemeral socket scratch lives in the process's private runtime
 * directory, which is created on first use and removed on exit. Durable
 * per-incarnation homes live in provisioned stores under the private data
 * root and survive exit (src/retention.mjs). The discovered model catalog
 * lives only in Pi's own persisted model store; the tether keeps no
 * private catalog cache of its own.
 */

import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { resolveDataRoot } from "./retention.mjs";
import { existingRuntimeDir, runtimeDir } from "./runtime-dir.js";

/** Private cache home override. */
export const DATA_DIR_ENV = "PI_MISTRAL_VIBE_TETHER_DATA_DIR";

/** Existing official `VIBE_HOME` override (tests, isolated installs). */
export const SOURCE_VIBE_HOME_ENV = "PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME";

/** Vendor `VIBE_HOME` honored when no tether-specific override is set. */
export const VENDOR_VIBE_HOME_ENV = "VIBE_HOME";

function joinRealpath(base: string, rest: string, seen: Map<string, string | null>): string {
  let current = base;
  for (const name of rest.split("/")) {
    if (!name || name === ".") continue;
    if (name === "..") {
      if (current !== "/") {
        const idx = current.lastIndexOf("/");
        current = idx <= 0 ? "/" : current.slice(0, idx);
      }
      continue;
    }
    const newpath = current === "/" ? `/${name}` : `${current}/${name}`;
    let isSymlink = false;
    try {
      isSymlink = lstatSync(newpath).isSymbolicLink();
    } catch {
      isSymlink = false;
    }
    if (!isSymlink) {
      current = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      const cached = seen.get(newpath);
      if (cached !== null) {
        current = cached!;
        continue;
      }
      throw new Error(`Symlink loop while resolving VIBE_HOME path: ${newpath}`);
    }
    seen.set(newpath, null);
    const target = readlinkSync(newpath);
    const resolvedTarget = target.startsWith("/") ? joinRealpath("/", target, seen) : joinRealpath(current, target, seen);
    seen.set(newpath, resolvedTarget);
    current = resolvedTarget;
  }
  return current;
}

/** Normalize a vibe home: expand `~` and resolve against the caller cwd. */
export function normalizeVibeHomePath(raw: string): string {
  let expanded = raw;
  if (raw === "~") {
    expanded = homedir();
  } else if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) {
    expanded = `${homedir()}${sep}${raw.slice(2)}`;
  }
  if (process.platform === "win32") return resolve(expanded);
  const seen = new Map<string, string | null>();
  if (expanded.startsWith("/")) return joinRealpath("/", expanded, seen);
  const cwd = joinRealpath("/", process.cwd(), seen);
  return joinRealpath(cwd, expanded, seen);
}

/**
 * Root of everything this package owns durably: the private data root that
 * holds per-incarnation stores (src/retention.mjs is the single
 * implementation of the override/XDG rules). Read-only resolution;
 * provisioning creates the layout owner-only. Tests override
 * `DATA_DIR_ENV`.
 */
export function tetherDataDir(): string {
  return resolveDataRoot({ env: process.env });
}

/** The existing official client home the login is linked from. */
export function hostVibeHomePath(): string {
  const override = process.env[SOURCE_VIBE_HOME_ENV];
  if (override) return normalizeVibeHomePath(override);
  const vendor = process.env[VENDOR_VIBE_HOME_ENV];
  if (vendor) return normalizeVibeHomePath(vendor);
  return resolve(join(homedir(), ".vibe"));
}

/** The existing official `.env` login; linked, never parsed. */
export function hostLoginPath(): string {
  return join(hostVibeHomePath(), ".env");
}

/** The existing official OIDC token file; staged as a private copy by the login handoff. */
export function hostOidcTokensPath(): string {
  return join(hostVibeHomePath(), "oidc_tokens.json");
}

/** Reduce an id to characters that cannot escape or confuse a path. */
function safeFileSegment(value: string): string {
  const segment = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "session";
  return segment === "." || segment === ".." ? "session" : segment;
}

/**
 * Per-ACP-session staging inside the private runtime directory.
 *
 * Legacy helper path only (direct `stageSessionVibeHome` staging and
 * tests). Live incarnations never stage here: they use a provisioned
 * per-incarnation store under `tetherDataDir()` (src/retention.mjs),
 * whose payload root is the session's `VIBE_HOME`.
 */
export function sessionDir(sessionId: string): string {
  return join(runtimeDir(), "sessions", safeFileSegment(sessionId));
}

/** Existing per-session staging path without allocating a new runtime directory. */
export function existingSessionDir(sessionId: string): string | undefined {
  const base = existingRuntimeDir();
  return base ? join(base, "sessions", safeFileSegment(sessionId)) : undefined;
}

/** The private `VIBE_HOME` staged for one ACP session. */
export function sessionVibeHome(sessionId: string): string {
  return join(sessionDir(sessionId), "vibe-home");
}

/** The empty isolated workspace `vibe-acp` uses as its working directory. */
export function sessionWorkspaceDir(sessionId: string): string {
  return join(sessionVibeHome(sessionId), "workspace");
}
