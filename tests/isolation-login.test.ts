import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  RUNTIME_FILE_MODE,
  cleanupRuntimeDir,
  existingRuntimeDir,
  removeTreeSync,
  resetRuntimeDirForTests,
  runtimeDir,
  runtimeFile,
} from "../src/runtime-dir.js";
import {
  DATA_DIR_ENV,
  SOURCE_VIBE_HOME_ENV,
  VENDOR_VIBE_HOME_ENV,
  existingSessionDir,
  hostLoginPath,
  hostVibeHomePath,
  normalizeVibeHomePath,
  sessionDir,
  sessionVibeHome,
  sessionWorkspaceDir,
  tetherDataDir,
} from "../src/data-dir.js";
import {
  linkHostLogin,
  resetLoginFaultForTests,
} from "../src/login.js";

const tempDirs: string[] = [];

function track(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

function freshDir(prefix: string): string {
  return track(mkdtempSync(join(tmpdir(), prefix)));
}

afterEach(() => {
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  resetLoginFaultForTests();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort test cleanup */
    }
  }
});

describe("runtime directory", () => {
  it("is private and owned by this process", () => {
    const dir = runtimeDir();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(() => statSync(dir)).not.toThrow();
  });

  it("returns the same directory across calls", () => {
    expect(runtimeDir()).toBe(runtimeDir());
    expect(existingRuntimeDir()).toBe(runtimeDir());
  });

  it("honours the explicit runtime base override", () => {
    // Beside the per-test TMPDIR, as setup does: core refuses a runtime base
    // inside the session-writable temporary directory.
    const base = track(mkdtempSync(join(dirname(tmpdir()), "t-rt-base-")));
    process.env.PI_MISTRAL_VIBE_TETHER_RUNTIME_DIR = base;
    resetRuntimeDirForTests();
    expect(runtimeDir().startsWith(join(base, "pi-mistral-vibe-"))).toBe(true);
    expect(statSync(runtimeDir()).mode & 0o777).toBe(0o700);
  });

  it("falls back outside the session temporary directory", () => {
    delete process.env.PI_MISTRAL_VIBE_TETHER_RUNTIME_DIR;
    resetRuntimeDirForTests();
    const dir = runtimeDir();
    // Core candidates: XDG_RUNTIME_DIR first, then the system temp root.
    // Either is outside the session TMPDIR scratch by physical ancestry.
    const bases = [process.env.XDG_RUNTIME_DIR, "/tmp"].filter(Boolean) as string[];
    expect(bases.some((base) => dir.startsWith(base))).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("names files inside the private directory", () => {
    expect(dirname(runtimeFile("handoff.sock"))).toBe(runtimeDir());
    expect(runtimeFile("catalog-cache.json")).toBe(join(runtimeDir(), "catalog-cache.json"));
  });

  it("cleans up so the next lookup is fresh", () => {
    const dir = runtimeDir();
    cleanupRuntimeDir();
    expect(existsSync(dir)).toBe(false);
    expect(existingRuntimeDir()).toBeUndefined();
    const next = runtimeDir();
    expect(next.startsWith(dir)).toBe(false);
    expect(existsSync(next)).toBe(true);
  });

  it("removes read-only trees without touching symlink targets", () => {
    const dir = runtimeDir();
    const frozen = join(dir, "frozen");
    const inner = join(frozen, "inner");
    mkdirSync(inner, { recursive: true });
    const frozenFile = join(inner, "locked.txt");
    writeFileSync(frozenFile, "locked");
    chmodSync(frozenFile, 0o400);
    const externalDir = freshDir("t-external-");
    const externalFile = join(externalDir, "external.txt");
    writeFileSync(externalFile, "external-contents");
    chmodSync(externalFile, 0o640);
    const beforeMode = statSync(externalFile).mode & 0o777;
    symlinkSync(externalFile, join(inner, "link-to-external"));
    chmodSync(inner, 0o500);
    chmodSync(frozen, 0o500);
    cleanupRuntimeDir();
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(externalFile)).toBe(true);
    expect(readFileSync(externalFile, "utf8")).toBe("external-contents");
    expect(statSync(externalFile).mode & 0o777).toBe(beforeMode);
  });

  it("does not mutate the mode of a file also held outside the retired tree", () => {
    const outsideDir = freshDir("t-outside-");
    const outside = join(outsideDir, "outside.txt");
    writeFileSync(outside, "inert fixture");
    chmodSync(outside, 0o644);
    const tree = freshDir("t-locked-tree-");
    linkSync(outside, join(tree, "alias.txt"));
    chmodSync(tree, 0o500);
    removeTreeSync(tree);
    expect(existsSync(tree)).toBe(false);
    expect(statSync(outside).mode & 0o777).toBe(0o644);
  });

  it("uses a restrictive file mode for secrets", () => {
    expect(RUNTIME_FILE_MODE).toBe(0o600);
  });
});

describe("tether data directory", () => {
  it("honours the data dir override", () => {
    expect(tetherDataDir()).toBe(process.env[DATA_DIR_ENV]);
  });

  it("falls back to the core private root under the XDG data home", () => {
    delete process.env[DATA_DIR_ENV];
    const xdg = track(mkdtempSync(join(tmpdir(), "t-xdg-data-")));
    process.env.XDG_DATA_HOME = xdg;
    try {
      expect(tetherDataDir()).toBe(join(realpathSync(xdg), "mistral-vibe-tether"));
    } finally {
      delete process.env.XDG_DATA_HOME;
    }
  });

  it("resolves the official CLI state home", () => {
    expect(hostVibeHomePath()).toBe(realpathSync(process.env[SOURCE_VIBE_HOME_ENV]!));
    delete process.env[SOURCE_VIBE_HOME_ENV];
    expect(hostVibeHomePath()).toBe(join(homedir(), ".vibe"));
  });

  it("prefers the tether override over the vendor VIBE_HOME", () => {
    const vendor = freshDir("t-vendor-");
    process.env[VENDOR_VIBE_HOME_ENV] = vendor;
    expect(hostVibeHomePath()).toBe(realpathSync(resolve(process.env[SOURCE_VIBE_HOME_ENV]!)));
  });

  it("prefers the vendor VIBE_HOME over the default home", () => {
    const vendor = freshDir("t-vendor-");
    delete process.env[SOURCE_VIBE_HOME_ENV];
    process.env[VENDOR_VIBE_HOME_ENV] = vendor;
    expect(hostVibeHomePath()).toBe(realpathSync(vendor));
  });

  it("expands tilde homes", () => {
    expect(normalizeVibeHomePath("~")).toBe(homedir());
    expect(normalizeVibeHomePath("~/foo/bar")).toBe(join(homedir(), "foo/bar"));
  });

  it("resolves a relative vendor home against the caller cwd", () => {
    const caller = freshDir("t-caller-");
    const originalCwd = process.cwd();
    process.chdir(caller);
    try {
      delete process.env[SOURCE_VIBE_HOME_ENV];
      process.env[VENDOR_VIBE_HOME_ENV] = "relative-vibe-home";
      expect(hostVibeHomePath()).toBe(join(realpathSync(caller), "relative-vibe-home"));
      expect(normalizeVibeHomePath("relative-vibe-home")).toBe(join(realpathSync(caller), "relative-vibe-home"));
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("points at the official login file it never reads", () => {
    expect(hostLoginPath()).toBe(join(hostVibeHomePath(), ".env"));
  });

  it("exports no private catalog cache helpers", async () => {
    const dataDir = await import("../src/data-dir.js");
    expect("catalogCachePath" in dataDir).toBe(false);
    expect("hostCatalogCachePath" in dataDir).toBe(false);
  });
});

describe("symlink-aware home normalization", () => {
  it("resolves a direct symlinked home to its real target", () => {
    const root = freshDir("t-home-direct-");
    const target = join(root, "real-home");
    mkdirSync(target);
    const link = join(root, "link-home");
    symlinkSync(target, link);
    expect(normalizeVibeHomePath(link)).toBe(realpathSync(target));
  });

  it("resolves symlink plus parent traversal to the sibling of the real target", () => {
    const root = freshDir("t-home-parent-");
    const relativeBase = join(root, "link-base");
    const targetBase = join(root, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(join(targetBase, "chosen"));
    mkdirSync(join(relativeBase, "chosen"), { recursive: true });
    symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
    expect(normalizeVibeHomePath(`${relativeBase}/link/../chosen`)).toBe(realpathSync(join(targetBase, "chosen")));
  });

  it("resolves symlink plus parent traversal for a missing target", () => {
    const root = freshDir("t-home-missing-");
    const relativeBase = join(root, "link-base");
    const targetBase = join(root, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(relativeBase, { recursive: true });
    symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
    expect(normalizeVibeHomePath(`${relativeBase}/link/../chosen-missing`)).toBe(join(realpathSync(targetBase), "chosen-missing"));
  });

  it("resolves symlink plus parent traversal with a relative symlink target", () => {
    const root = freshDir("t-home-relative-target-");
    const relativeBase = join(root, "link-base");
    const targetBase = join(root, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(join(targetBase, "chosen"));
    mkdirSync(join(relativeBase, "chosen"), { recursive: true });
    symlinkSync(join("..", "symlink-target", "child"), join(relativeBase, "link"));
    expect(normalizeVibeHomePath(`${relativeBase}/link/../chosen`)).toBe(realpathSync(join(targetBase, "chosen")));
  });

  it("resolves a direct symlinked vendor home through the host path", () => {
    const savedSource = process.env[SOURCE_VIBE_HOME_ENV];
    const savedVendor = process.env[VENDOR_VIBE_HOME_ENV];
    try {
      const root = freshDir("t-vendor-direct-");
      const target = join(root, "real-home");
      mkdirSync(target);
      const link = join(root, "link-home");
      symlinkSync(target, link);
      delete process.env[SOURCE_VIBE_HOME_ENV];
      process.env[VENDOR_VIBE_HOME_ENV] = link;
      expect(hostVibeHomePath()).toBe(realpathSync(target));
    } finally {
      if (savedSource === undefined) delete process.env[SOURCE_VIBE_HOME_ENV];
      else process.env[SOURCE_VIBE_HOME_ENV] = savedSource;
      if (savedVendor === undefined) delete process.env[VENDOR_VIBE_HOME_ENV];
      else process.env[VENDOR_VIBE_HOME_ENV] = savedVendor;
    }
  });

  it("resolves a symlinked vendor home with parent traversal through the host path", () => {
    const savedSource = process.env[SOURCE_VIBE_HOME_ENV];
    const savedVendor = process.env[VENDOR_VIBE_HOME_ENV];
    try {
      const root = freshDir("t-vendor-parent-");
      const relativeBase = join(root, "link-base");
      const targetBase = join(root, "symlink-target");
      mkdirSync(join(targetBase, "child"), { recursive: true });
      mkdirSync(join(targetBase, "chosen"));
      mkdirSync(join(relativeBase, "chosen"), { recursive: true });
      symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
      delete process.env[SOURCE_VIBE_HOME_ENV];
      process.env[VENDOR_VIBE_HOME_ENV] = `${relativeBase}/link/../chosen`;
      expect(hostVibeHomePath()).toBe(realpathSync(join(targetBase, "chosen")));
    } finally {
      if (savedSource === undefined) delete process.env[SOURCE_VIBE_HOME_ENV];
      else process.env[SOURCE_VIBE_HOME_ENV] = savedSource;
      if (savedVendor === undefined) delete process.env[VENDOR_VIBE_HOME_ENV];
      else process.env[VENDOR_VIBE_HOME_ENV] = savedVendor;
    }
  });

  it("resolves a direct symlinked source override ahead of the vendor home", () => {
    const savedSource = process.env[SOURCE_VIBE_HOME_ENV];
    const savedVendor = process.env[VENDOR_VIBE_HOME_ENV];
    try {
      const root = freshDir("t-override-direct-");
      const target = join(root, "real-source");
      mkdirSync(target);
      const link = join(root, "link-source");
      symlinkSync(target, link);
      const vendor = freshDir("t-override-vendor-");
      process.env[VENDOR_VIBE_HOME_ENV] = vendor;
      process.env[SOURCE_VIBE_HOME_ENV] = link;
      expect(hostVibeHomePath()).toBe(realpathSync(target));
    } finally {
      if (savedSource === undefined) delete process.env[SOURCE_VIBE_HOME_ENV];
      else process.env[SOURCE_VIBE_HOME_ENV] = savedSource;
      if (savedVendor === undefined) delete process.env[VENDOR_VIBE_HOME_ENV];
      else process.env[VENDOR_VIBE_HOME_ENV] = savedVendor;
    }
  });

  it("resolves a symlinked source override with parent traversal over the vendor home", () => {
    const savedSource = process.env[SOURCE_VIBE_HOME_ENV];
    const savedVendor = process.env[VENDOR_VIBE_HOME_ENV];
    try {
      const root = freshDir("t-override-parent-");
      const relativeBase = join(root, "link-base");
      const targetBase = join(root, "symlink-target");
      mkdirSync(join(targetBase, "child"), { recursive: true });
      mkdirSync(join(targetBase, "chosen"));
      mkdirSync(join(relativeBase, "chosen"), { recursive: true });
      symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
      const vendor = freshDir("t-override-vendor2-");
      process.env[VENDOR_VIBE_HOME_ENV] = vendor;
      process.env[SOURCE_VIBE_HOME_ENV] = `${relativeBase}/link/../chosen`;
      expect(hostVibeHomePath()).toBe(realpathSync(join(targetBase, "chosen")));
    } finally {
      if (savedSource === undefined) delete process.env[SOURCE_VIBE_HOME_ENV];
      else process.env[SOURCE_VIBE_HOME_ENV] = savedSource;
      if (savedVendor === undefined) delete process.env[VENDOR_VIBE_HOME_ENV];
      else process.env[VENDOR_VIBE_HOME_ENV] = savedVendor;
    }
  });

  it("resolves a relative path with symlink plus parent traversal against the working directory", () => {
    const originalCwd = process.cwd();
    const caller = freshDir("t-relative-cwd-");
    const relativeBase = join(caller, "link-base");
    const targetBase = join(caller, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(join(targetBase, "chosen"));
    mkdirSync(join(relativeBase, "chosen"), { recursive: true });
    symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
    const savedSource = process.env[SOURCE_VIBE_HOME_ENV];
    const savedVendor = process.env[VENDOR_VIBE_HOME_ENV];
    process.chdir(caller);
    try {
      expect(normalizeVibeHomePath("link-base/link/../chosen")).toBe(realpathSync(join(targetBase, "chosen")));
      try {
        delete process.env[SOURCE_VIBE_HOME_ENV];
        process.env[VENDOR_VIBE_HOME_ENV] = "link-base/link/../chosen";
        expect(hostVibeHomePath()).toBe(realpathSync(join(targetBase, "chosen")));
      } finally {
        if (savedSource === undefined) delete process.env[SOURCE_VIBE_HOME_ENV];
        else process.env[SOURCE_VIBE_HOME_ENV] = savedSource;
        if (savedVendor === undefined) delete process.env[VENDOR_VIBE_HOME_ENV];
        else process.env[VENDOR_VIBE_HOME_ENV] = savedVendor;
      }
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("resolves tilde expansion through a symlink before parent traversal", () => {
    const savedHome = process.env.HOME;
    const root = freshDir("t-home-tilde-");
    try {
      process.env.HOME = root;
      const relativeBase = join(root, "link-base");
      const targetBase = join(root, "symlink-target");
      mkdirSync(join(targetBase, "child"), { recursive: true });
      mkdirSync(join(targetBase, "chosen"));
      mkdirSync(join(relativeBase, "chosen"), { recursive: true });
      symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
      expect(normalizeVibeHomePath("~/link-base/link/../chosen")).toBe(realpathSync(join(targetBase, "chosen")));
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });

  it("fails closed on a symlink loop", () => {
    const root = freshDir("t-home-loop-");
    const a = join(root, "a");
    const b = join(root, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    expect(() => normalizeVibeHomePath(a)).toThrow(/symlink loop/i);
  });
});

describe("per-session paths", () => {
  it("are distinct per session and inside the runtime directory", () => {
    const one = sessionDir("sess-1");
    const two = sessionDir("sess-2");
    expect(one).not.toBe(two);
    expect(one.startsWith(runtimeDir())).toBe(true);
    expect(two.startsWith(runtimeDir())).toBe(true);
  });

  it("stage the VIBE_HOME and workspace beneath the session directory", () => {
    const home = sessionVibeHome("sess-1");
    expect(home.startsWith(sessionDir("sess-1"))).toBe(true);
    expect(sessionWorkspaceDir("sess-1")).toBe(join(home, "workspace"));
  });

  it("reduce hostile session ids to safe segments", () => {
    const hostile = sessionDir("../../etc/passwd");
    expect(dirname(hostile)).toBe(join(runtimeDir(), "sessions"));
    expect(hostile.endsWith(".._.._etc_passwd")).toBe(true);
    expect(hostile.includes("/etc")).toBe(false);
    expect(sessionDir("a/b:c").startsWith(runtimeDir())).toBe(true);
  });

  it("map dot-only session ids to a neutral segment", () => {
    expect(sessionDir(".")).toContain(`${join("", "sessions", "session")}`);
    expect(sessionDir("..")).toContain(`${join("", "sessions", "session")}`);
  });

  it("resolve the existing staging path without allocating a runtime directory", () => {
    expect(existingSessionDir("sess-1")).toBeUndefined();
    const allocated = sessionDir("sess-1");
    expect(existingSessionDir("sess-1")).toBe(allocated);
  });
});

describe("stat-only login handoff", () => {
  function arrangeHostLogin(): { hostHome: string; vibeHome: string } {
    const hostHome = freshDir("t-host-");
    process.env[SOURCE_VIBE_HOME_ENV] = hostHome;
    writeFileSync(join(hostHome, ".env"), "VIBE_TOKEN=placeholder\n");
    const vibeHome = freshDir("t-vibe-");
    return { hostHome, vibeHome };
  }

  it("links the host login into the private home and verifies by metadata", async () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    const verify = await linkHostLogin(vibeHome);
    const link = join(vibeHome, ".env");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(realpathSync(join(hostHome, ".env")));

    const result = await verify();
    expect(result.before.inode).toBe(String(statSync(join(hostHome, ".env")).ino));
    expect(result.after.inode).toBe(result.before.inode);
    expect(result.after.size).toBe(result.before.size);
    expect(result.realMetadataChanged).toBe(false);
    expect(result.symlinkIntact).toBe(true);
  });

  it("reports a host-side refresh as a metadata change, not a reopened link", async () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    const verify = await linkHostLogin(vibeHome);
    writeFileSync(join(hostHome, ".env"), "VIBE_TOKEN=refreshed-token-value\n");
    const result = await verify();
    expect(result.realMetadataChanged).toBe(true);
    expect(result.symlinkIntact).toBe(true);
  });

  it("fails loudly when the official login is missing", async () => {
    const vibeHome = freshDir("t-vibe-");
    process.env[SOURCE_VIBE_HOME_ENV] = freshDir("t-empty-");
    const error: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("official Mistral Vibe");
    expect((error as Error).message).toContain(".env");
  });

  it("treats a replaced link as a hard fault until reset", async () => {
    const { vibeHome } = arrangeHostLogin();
    const verify = await linkHostLogin(vibeHome);
    rmSync(join(vibeHome, ".env"));
    writeFileSync(join(vibeHome, ".env"), "not a link\n");

    const first: unknown = await verify().then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((first as Error).message).toContain("replaced");

    const second: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((second as Error).message).toBe((first as Error).message);

    resetLoginFaultForTests();
    rmSync(join(vibeHome, ".env"));
    await expect(linkHostLogin(vibeHome)).resolves.toBeDefined();
  });

  it("rejects immediately when a regular file preexists at the staged .env", async () => {
    const { vibeHome } = arrangeHostLogin();
    writeFileSync(join(vibeHome, ".env"), "inert replacement\n");
    const first: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/symlink/i);
    const second: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((second as Error).message).toBe((first as Error).message);
  });

  it("rejects immediately when a wrong-target symlink preexists at the staged .env", async () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    const wrong = join(hostHome, "wrong.env");
    writeFileSync(wrong, "wrong\n");
    symlinkSync(wrong, join(vibeHome, ".env"));
    const first: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/symlink/i);
    const second: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((second as Error).message).toBe((first as Error).message);
  });

  it("treats a missing link as a hard fault", async () => {
    const { vibeHome } = arrangeHostLogin();
    const verify = await linkHostLogin(vibeHome);
    rmSync(join(vibeHome, ".env"));
    const error: unknown = await verify().then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toContain("missing");
  });

  it("never surfaces credential bytes in its reports or messages", async () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    writeFileSync(join(hostHome, ".env"), "TOPSECRET-token-value-12345\n");
    const verify = await linkHostLogin(vibeHome);
    const result = await verify();
    expect(JSON.stringify(result)).not.toContain("TOPSECRET");
    rmSync(join(vibeHome, ".env"));
    const error: unknown = await verify().then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((error as Error).message).not.toContain("TOPSECRET");
  });

  it("reuses an existing correct link instead of failing", async () => {
    const { vibeHome } = arrangeHostLogin();
    await linkHostLogin(vibeHome);
    resetLoginFaultForTests();
    const verifyAgain = await linkHostLogin(vibeHome);
    const result = await verifyAgain();
    expect(result.symlinkIntact).toBe(true);
  });

  it("can link a foreign-file placeholder without copying it", async () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    await linkHostLogin(vibeHome);
    const linkStat = lstatSync(join(vibeHome, ".env"));
    expect(linkStat.size).toBe(realpathSync(join(hostHome, ".env")).length);
  });

  it("keeps the link target inside the host home, not the private tree", () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    expect(hostLoginPath()).toBe(realpathSync(join(hostHome, ".env")));
    expect(hostLoginPath().startsWith(vibeHome)).toBe(false);
  });

  it("points at a link location that is never the host file itself", () => {
    const { hostHome, vibeHome } = arrangeHostLogin();
    symlinkSync(join(hostHome, ".env"), join(vibeHome, ".env"));
    expect(lstatSync(join(vibeHome, ".env")).isSymbolicLink()).toBe(true);
  });
});

describe("OIDC file login handoff", () => {
  const tokenA = '{"version":1,"entries":{"cli-oidc:v1:tokens":"A"}}\n';
  const tokenB = '{"version":1,"entries":{"cli-oidc:v1:tokens":"B"}}\n';

  // Vibe's token store replaces the file atomically (temp + rename).
  function replaceAtomic(path: string, contents: string): void {
    const temp = `${path}.tmp-${Math.random().toString(16).slice(2)}`;
    writeFileSync(temp, contents, { mode: 0o600 });
    renameSync(temp, path);
  }

  function arrangeOidcLogin(contents = tokenA): { hostHome: string; vibeHome: string } {
    const hostHome = freshDir("t-host-oidc-");
    process.env[SOURCE_VIBE_HOME_ENV] = hostHome;
    writeFileSync(join(hostHome, "oidc_tokens.json"), contents, { mode: 0o600 });
    const vibeHome = freshDir("t-vibe-oidc-");
    return { hostHome, vibeHome };
  }

  it("stages a private copy without a .env symlink and verifies it", async () => {
    const { hostHome, vibeHome } = arrangeOidcLogin();
    const verify = await linkHostLogin(vibeHome);
    const staged = join(vibeHome, "oidc_tokens.json");
    expect(lstatSync(staged).isSymbolicLink()).toBe(false);
    expect(lstatSync(staged).isFile()).toBe(true);
    expect(statSync(staged).mode & 0o777).toBe(0o600);
    expect(existsSync(join(vibeHome, ".env"))).toBe(false);
    expect(readFileSync(staged, "utf8")).toBe(tokenA);
    expect(statSync(staged).ino).not.toBe(statSync(join(hostHome, "oidc_tokens.json")).ino);

    const result = await verify();
    expect(result.oidcTokens).toEqual({
      staged: true,
      intact: true,
      refreshed: false,
      syncedBack: false,
    });
    expect(result.realMetadataChanged).toBe(false);
  });

  it("copies auth_mechanism.json when present", async () => {
    const { hostHome, vibeHome } = arrangeOidcLogin();
    writeFileSync(join(hostHome, "auth_mechanism.json"), '{"mechanism":"oidc"}\n');
    await linkHostLogin(vibeHome);
    expect(readFileSync(join(vibeHome, "auth_mechanism.json"), "utf8")).toContain("oidc");
  });

  it("syncs a refreshed private token file back to an unchanged host file", async () => {
    const { hostHome, vibeHome } = arrangeOidcLogin();
    const verify = await linkHostLogin(vibeHome);
    replaceAtomic(join(vibeHome, "oidc_tokens.json"), tokenB);
    const result = await verify();
    expect(result.oidcTokens).toEqual({
      staged: true,
      intact: true,
      refreshed: true,
      syncedBack: true,
    });
    expect(readFileSync(join(hostHome, "oidc_tokens.json"), "utf8")).toBe(tokenB);
    expect(statSync(join(hostHome, "oidc_tokens.json")).mode & 0o777).toBe(0o600);
    const again = await verify();
    expect(again.oidcTokens?.refreshed).toBe(false);
  });

  it("never overwrites a host token file changed during the session", async () => {
    const { hostHome, vibeHome } = arrangeOidcLogin();
    const verify = await linkHostLogin(vibeHome);
    const other = '{"version":1,"entries":{"cli-oidc:v1:tokens":"HOST"}}\n';
    replaceAtomic(join(hostHome, "oidc_tokens.json"), other);
    replaceAtomic(join(vibeHome, "oidc_tokens.json"), tokenB);
    const result = await verify();
    expect(result.oidcTokens).toEqual({
      staged: true,
      intact: true,
      refreshed: true,
      syncedBack: false,
    });
    expect(readFileSync(join(hostHome, "oidc_tokens.json"), "utf8")).toBe(other);
  });

  it("treats a replaced or missing private token file as a hard fault", async () => {
    const { vibeHome } = arrangeOidcLogin();
    const verify = await linkHostLogin(vibeHome);
    rmSync(join(vibeHome, "oidc_tokens.json"));
    symlinkSync(join(vibeHome, ".env"), join(vibeHome, "oidc_tokens.json"));
    const replaced: unknown = await verify().then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((replaced as Error).message).toContain("replaced");
    resetLoginFaultForTests();
    const { vibeHome: secondHome } = arrangeOidcLogin();
    const verifySecond = await linkHostLogin(secondHome);
    rmSync(join(secondHome, "oidc_tokens.json"));
    const missing: unknown = await verifySecond().then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect((missing as Error).message).toContain("missing");
  });

  it("rejects a symlinked host token file", async () => {
    const { hostHome, vibeHome } = arrangeOidcLogin();
    writeFileSync(join(hostHome, "real-tokens.json"), tokenA, { mode: 0o600 });
    rmSync(join(hostHome, "oidc_tokens.json"));
    symlinkSync(join(hostHome, "real-tokens.json"), join(hostHome, "oidc_tokens.json"));
    const error: unknown = await linkHostLogin(vibeHome).then(
      () => new Error("expected a rejection"),
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("not a regular file");
  });

  it("never surfaces OIDC credential bytes in verification results", async () => {
    const { vibeHome } = arrangeOidcLogin('{"version":1,"entries":{"cli-oidc:v1:tokens":"TOPSECRET-oidc-value"}}\n');
    const verify = await linkHostLogin(vibeHome);
    const result = await verify();
    expect(JSON.stringify(result)).not.toContain("TOPSECRET");
  });
});
