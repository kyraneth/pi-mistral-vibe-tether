/**
 * Login handoff.
 *
 * The official client owns its credentials in `~/.vibe`: an API-key `.env`
 * and/or an OIDC `oidc_tokens.json`. The tether symlinks the `.env` and copies
 * the OIDC token file into the private `VIBE_HOME` so `vibe-acp` reads the
 * login it already trusts, and never parses, prints, or logs credential bytes.
 * Vibe's token store rejects symlinks, so the OIDC file is copied; when Vibe
 * rotates it during a session, the copy is written back only if the host file
 * has not changed since it was staged. A broken staged credential is a hard
 * stop: there is no fallback credential path and no repair attempt.
 */

import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod,
  copyFile,
  constants as fsConstants,
  lstat,
  mkdir,
  readlink,
  rename,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostLoginPath } from "./data-dir.js";

export interface LoginMetadata {
  inode: string;
  size: number;
  mtimeMs: number;
}

export interface OidcTokensVerification {
  staged: boolean;
  intact: boolean;
  refreshed: boolean;
  syncedBack: boolean;
}

export interface LoginVerification {
  before: LoginMetadata;
  after: LoginMetadata;
  realMetadataChanged: boolean;
  symlinkIntact: boolean;
  oidcTokens?: OidcTokensVerification;
}

interface FileSnapshot {
  ino: number;
  size: number;
  mtimeMs: number;
}

let linkFault: string | undefined;

export function assertLoginSafe(): void {
  if (linkFault) throw new Error(linkFault);
}

function snapshot(st: Stats): FileSnapshot {
  return { ino: Number(st.ino), size: st.size, mtimeMs: st.mtimeMs };
}

function sameFile(a: FileSnapshot, b: FileSnapshot): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function metadata(s: FileSnapshot): LoginMetadata {
  return { inode: String(s.ino), size: s.size, mtimeMs: s.mtimeMs };
}

async function lstatIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function copyFileAtomic(source: string, dest: string): Promise<void> {
  const temp = `${dest}.tether-${process.pid}-${randomUUID()}`;
  try {
    await copyFile(source, temp, fsConstants.COPYFILE_EXCL);
    await chmod(temp, 0o600);
    await rename(temp, dest);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function loginFaultMessage(kind: "symlink" | "copy", state: "missing" | "replaced"): string {
  return `Mistral Vibe login metadata ${kind} ${state}; STOP, retain the private config and request account-owner review`;
}

/**
 * Link `real` (default: the official `.env` login) and copy an existing OIDC
 * token file into the private `vibeHome`; return the verification step the
 * caller repeats after the client has run. Metadata is reported, and a token
 * rotation performed by Vibe inside the private home is propagated back to the
 * unchanged host token file.
 */
export async function linkHostLogin(
  vibeHome: string,
  real = hostLoginPath(),
): Promise<() => Promise<LoginVerification>> {
  assertLoginSafe();
  const hostHome = dirname(real);
  const oidcReal = join(hostHome, "oidc_tokens.json");
  const oidcDest = join(vibeHome, "oidc_tokens.json");
  const link = join(vibeHome, ".env");

  let envBefore: FileSnapshot | undefined;
  try {
    envBefore = snapshot(await stat(real));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new Error(
        `Mistral Vibe login is not readable at ${real} (${code ?? "unknown error"}). Fix the official login; the tether does not copy or repair credentials.`,
      );
    }
  }

  const oidcHostStat = await lstatIfExists(oidcReal);
  if (oidcHostStat !== undefined && !oidcHostStat.isFile()) {
    throw new Error(
      `Mistral Vibe login is not readable at ${oidcReal} (not a regular file). Fix the official login; the tether does not repair credentials.`,
    );
  }
  if (envBefore === undefined && oidcHostStat === undefined) {
    throw new Error(
      `Mistral Vibe login not found at ${real} or ${oidcReal}. Sign in with the official Mistral Vibe first; the tether links that login and never creates one.`,
    );
  }

  let envStaged = false;
  if (envBefore !== undefined) {
    envStaged = true;
    await mkdir(dirname(link), { recursive: true, mode: 0o700 });
    try {
      await symlink(real, link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let stagedIntact = false;
    let stagedMissing = false;
    try {
      const privateState = await lstat(link);
      stagedIntact = privateState.isSymbolicLink() && (await readlink(link)) === real;
    } catch (error) {
      stagedMissing = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!stagedIntact) {
      linkFault = loginFaultMessage("symlink", stagedMissing ? "missing" : "replaced");
      throw new Error(linkFault);
    }
  }

  let oidcHostBefore: FileSnapshot | undefined;
  let oidcPrivateStaged: FileSnapshot | undefined;
  if (oidcHostStat !== undefined) {
    oidcHostBefore = snapshot(oidcHostStat);
    await mkdir(vibeHome, { recursive: true, mode: 0o700 });
    await copyFileAtomic(oidcReal, oidcDest);
    oidcPrivateStaged = snapshot(await lstat(oidcDest));
    const mechanism = await lstatIfExists(join(hostHome, "auth_mechanism.json"));
    if (mechanism?.isFile()) {
      await copyFileAtomic(join(hostHome, "auth_mechanism.json"), join(vibeHome, "auth_mechanism.json"));
    }
  }

  const primaryPath = envStaged ? real : oidcReal;
  let primaryBefore = (envStaged ? envBefore : oidcHostBefore)!;

  return async () => {
    let symlinkIntact = true;
    if (envStaged) {
      let intact = false;
      let missing = false;
      try {
        const privateState = await lstat(link);
        intact = privateState.isSymbolicLink() && (await readlink(link)) === real;
      } catch (error) {
        missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      }
      if (!intact) {
        linkFault = loginFaultMessage("symlink", missing ? "missing" : "replaced");
        throw new Error(linkFault);
      }
      symlinkIntact = intact;
    }

    let oidcTokens: OidcTokensVerification | undefined;
    if (oidcHostBefore !== undefined) {
      let privateState: Stats | undefined;
      let missing = false;
      try {
        privateState = await lstat(oidcDest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        missing = true;
      }
      if (privateState === undefined || !privateState.isFile()) {
        linkFault = loginFaultMessage("copy", missing ? "missing" : "replaced");
        throw new Error(linkFault);
      }
      const current = snapshot(privateState);
      let refreshed = false;
      let syncedBack = false;
      if (oidcPrivateStaged !== undefined && !sameFile(current, oidcPrivateStaged)) {
        refreshed = true;
        const hostNow = await lstatIfExists(oidcReal);
        if (hostNow?.isFile() && sameFile(snapshot(hostNow), oidcHostBefore)) {
          await copyFileAtomic(oidcDest, oidcReal);
          oidcHostBefore = snapshot(await lstat(oidcReal));
          syncedBack = true;
        }
      }
      oidcPrivateStaged = current;
      oidcTokens = { staged: true, intact: true, refreshed, syncedBack };
    }

    const after = snapshot(await stat(primaryPath));
    const result: LoginVerification = {
      before: metadata(primaryBefore),
      after: metadata(after),
      realMetadataChanged: !sameFile(primaryBefore, after),
      symlinkIntact,
      ...(oidcTokens ? { oidcTokens } : {}),
    };
    // A normal official-client refresh replaces the file. Report it; never
    // call it a credential incident and never repair the host login.
    primaryBefore = after;
    return result;
  };
}

/** Test seam: a fault from a previous test must not outlive it. */
export function resetLoginFaultForTests(): void {
  linkFault = undefined;
}
