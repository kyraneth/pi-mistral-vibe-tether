/**
 * Private runtime directory for this package: disposable socket scratch.
 *
 * The directory itself is core's `createRuntimeDirectory` (one rule for
 * every tether: explicit owner-private base, else XDG runtime, else the
 * system temp root — always outside the session-writable TMPDIR and short
 * enough for a handoff socket). It holds only adapter scratch
 * (`handoff.sock`, `handoff.secret`, probe cwds). Vendor homes live in the
 * provisioned per-incarnation stores under the private data root
 * (src/retention.mjs), never here, so cleaning this directory on exit can
 * never delete a vendor session original.
 *
 * The explicit base override is this package's own variable, passed to the
 * core allocator as its `override`; the core instance is recreated when the
 * variable changes before allocation (tests) and never after.
 */

import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRuntimeDirectory, HANDOFF_SOCKET_NAME, RUNTIME_FILE_MODE } from "pi-tether-core/runtime";
import type { RuntimeDirectory } from "pi-tether-core/runtime";

export { HANDOFF_SOCKET_NAME, RUNTIME_FILE_MODE };

/** Explicit base directory override for isolated installs and tests. */
export const RUNTIME_DIR_ENV = "PI_MISTRAL_VIBE_TETHER_RUNTIME_DIR";

const PREFIX = "pi-mistral-vibe-";

let impl: RuntimeDirectory | undefined;
let implOverride: string | undefined;

function currentImpl(): RuntimeDirectory {
  const override = process.env[RUNTIME_DIR_ENV] || undefined;
  if (!impl || (implOverride !== override && impl.existingRuntimeDir() === undefined)) {
    impl = createRuntimeDirectory(PREFIX, { override });
    implOverride = override;
  }
  return impl;
}

/** The private directory for this process, created on first use (mode 0700). */
export function runtimeDir(): string {
  return currentImpl().runtimeDir();
}

/** The cached directory, without allocating during shutdown cleanup. */
export function existingRuntimeDir(): string | undefined {
  return impl?.existingRuntimeDir();
}

/** Path to `name` inside the private directory. */
export function runtimeFile(name: string): string {
  return currentImpl().runtimeFile(name);
}

/**
 * Remove the directory and everything in it. Registered on `process.on("exit")`,
 * so it must stay synchronous. A killed process can still leak the directory —
 * but it leaks a `0700` directory no other user can open. Only disposable
 * adapter scratch lives here; vendor files are never under it.
 */
export function cleanupRuntimeDir(): void {
  // Core removes with a plain recursive rm, which cannot enter a directory
  // the client made read-only; restore owner permissions on directories first
  // (never files, never symlink targets) so such a tree is not leaked.
  const dir = impl?.existingRuntimeDir();
  if (dir) restorePermissions(dir);
  impl?.cleanupRuntimeDir();
}

/** Test seam: forget the current directory without removing it. */
export function resetRuntimeDirForTests(): void {
  impl?.resetRuntimeDirForTests();
  // Forget the stamped override too: the next allocation re-reads the env.
  impl = undefined;
  implOverride = undefined;
}

/**
 * Recursively restore owner permissions on directories only so a tree the
 * client locked down (read-only directories) can be removed. Files are
 * never chmodded: unlinking a file needs only a writable parent, and
 * mutating a file's mode would mutate a hardlink held outside the tree.
 * Symlinks are never followed, chmodded, or recursed into: their targets
 * are outside the tree and must be left untouched.
 *
 * Only for known disposable adapter scratch (legacy staged homes and probe
 * cwds). Never point this at a provisioned incarnation store.
 */
function restorePermissions(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try {
      chmodSync(path, 0o700);
    } catch {
      /* already writable, or not ours to change */
    }
    let entries: string[] = [];
    try {
      entries = readdirSync(path);
    } catch {
      entries = [];
    }
    for (const entry of entries) restorePermissions(join(path, entry));
  }
}

/** Remove a known disposable adapter-scratch tree. Never a vendor store. */
export function removeTreeSync(target: string): void {
  restorePermissions(target);
  rmSync(target, { recursive: true, force: true });
}
