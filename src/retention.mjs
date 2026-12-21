/**
 * Vendor-session retention descriptor for Mistral Vibe (plain Node ESM).
 *
 * This module is the single implementation of the private-root layout and
 * override rules: the live TypeScript provisioning path and offline
 * inventory both use it, never parallel rules. Discovery (`resolveStores`)
 * is read-only; provisioning (`provisionIncarnation`) is explicit and
 * creates only the private layout dirs, the payload home and its core
 * binding. Nothing here spawns a vendor process, reads or follows the
 * login link, or deletes a vendor file.
 *
 * Layout: one store per incarnation (one `vibe-acp` process, or one probe).
 * The payload root *is* that incarnation's `VIBE_HOME`; the sibling control
 * directory holds the core binding and writer claims. Vendor sessions live
 * at `logs/session/unified/<vendorSessionId>` inside the payload.
 */
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";
import { PrivateRootError, ensurePrivateRoot, inspectPrivateDirectory, resolvePrivateRoot } from "pi-tether-core/runtime";
import { provisionStore, resolveStore } from "pi-tether-core/retention";

export const PROVIDER = "mistral-vibe";
export const LAYOUT = "per-incarnation-v1";

/** Leaf name of the package data root under the XDG data home. */
const ROOT_PROVIDER = "mistral-vibe-tether";
const DATA_DIR_ENV = "PI_MISTRAL_VIBE_TETHER_DATA_DIR";
const INCARNATIONS_DIR = "incarnations";
const CONTROL_DIR = "control";
const SESSIONS_REL = "logs/session/unified";

// Vendor session ids are UUID-shaped in current builds; the vendor store's
// own validation accepts one alphanumeric-led segment of these characters.
const VENDOR_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Incarnation ids are minted by this adapter as UUIDs.
/** The one fixed store every sessionless account check reuses. */
export const PROBE_INCARNATION_ID = "00000000-0000-4000-8000-000000000001";
const INCARNATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The one fixed refusal for unsafe or incomplete enumeration. */
function unsafeError(cause) {
  const error = new Error("unsafe");
  error.code = "unsafe";
  if (cause !== undefined) error.cause = cause;
  return error;
}

function lstatQuiet(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw unsafeError(error);
  }
}

/**
 * Check every existing component of an absolute path itself (via `lstat`,
 * never following a link): a symbolic link or non-directory component is
 * unsafe. Returns false when a component is absent, which is safe only
 * because every ancestor above it was checked and found real.
 */
function assertRealDirectoryAncestors(path) {
  const { root, segments } = (() => {
    const parsed = parse(path);
    return { root: parsed.root, segments: path.slice(parsed.root.length).split("/").filter(Boolean) };
  })();
  let current = root;
  for (const segment of segments) {
    if (segment === "..") throw unsafeError();
    current = join(current, segment);
    const stat = lstatQuiet(current);
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafeError();
  }
  return true;
}

/**
 * The private data root for `config`: explicit override first (the adapter
 * data-dir variable in the supplied environment counts as one), else the
 * core private-root resolution. Read-only; creates nothing.
 */
export function resolveDataRoot(config = {}) {
  const env = config.env ?? process.env;
  const override = config.override ?? env[DATA_DIR_ENV];
  try {
    if (override !== undefined) {
      if (typeof override !== "string" || override === "" || !isAbsolute(override)) {
        throw unsafeError();
      }
      return override;
    }
    return resolvePrivateRoot({ provider: ROOT_PROVIDER, env });
  } catch (error) {
    if (error instanceof PrivateRootError) throw unsafeError(error);
    throw error;
  }
}

function ensureLayoutDir(path) {
  if (!lstatQuiet(path)) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (!(error && error.code === "EEXIST")) throw unsafeError(error);
    }
  }
  let inspection;
  try {
    inspection = inspectPrivateDirectory(path);
  } catch (error) {
    throw unsafeError(error);
  }
  if (!inspection.identity || inspection.path !== path) throw unsafeError();
}

function ensurePayloadDir(path) {
  if (!lstatQuiet(path)) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (!(error && error.code === "EEXIST")) throw unsafeError(error);
    }
  }
  let inspection;
  try {
    inspection = inspectPrivateDirectory(path);
  } catch (error) {
    throw unsafeError(error);
  }
  if (!inspection.identity || inspection.path !== path) throw unsafeError();
}

/**
 * Provision one incarnation store: private layout dirs, the payload home
 * and its persistent core binding. Idempotent for the same incarnation id
 * (repeated calls return the same storeRef). Never touches the payload
 * contents beyond creating the empty home.
 */
export function provisionIncarnation(config, incarnationId) {
  if (typeof incarnationId !== "string" || !INCARNATION_ID.test(incarnationId)) {
    throw unsafeError();
  }
  const root = resolveDataRoot(config ?? {});
  try {
    ensurePrivateRoot(root);
  } catch (error) {
    if (error instanceof PrivateRootError || (error && error.code === "unsafe")) {
      throw unsafeError(error);
    }
    throw unsafeError(error);
  }
  const incarnations = join(root, INCARNATIONS_DIR);
  const controlRoot = join(root, CONTROL_DIR);
  ensureLayoutDir(incarnations);
  ensureLayoutDir(controlRoot);
  const payload = join(incarnations, incarnationId);
  ensurePayloadDir(payload);
  try {
    return provisionStore(payload, join(controlRoot, incarnationId), LAYOUT);
  } catch (error) {
    throw unsafeError(error);
  }
}

function validatedPrivateDir(path) {
  let inspection;
  try {
    inspection = inspectPrivateDirectory(path);
  } catch (error) {
    throw unsafeError(error);
  }
  if (inspection.path !== path) throw unsafeError();
  return inspection.identity;
}

function storeRootOf(store) {
  if (!store || typeof store !== "object" || typeof store.root !== "string" || !isAbsolute(store.root)) {
    throw unsafeError();
  }
  return store.root;
}

export const descriptor = {
  provider: PROVIDER,
  layout: LAYOUT,
  // One managed `vibe-acp` process exclusively uses each incarnation home,
  // and the live path takes a writer lease before spawn (see cli-process).
  // Destructive qualification stays the retention owner's separate core
  // `qualifyStore` step; this field alone grants nothing.
  writerModel: "exclusive-home",

  /**
   * Every provisioned incarnation store under the data root, read-only.
   * Absent/unprovisioned layout yields `[]`; any unsafe, partially
   * provisioned or incompletely enumerable state refuses with `unsafe`.
   */
  resolveStores(config) {
    let root;
    try {
      root = resolveDataRoot(config ?? {});
    } catch (error) {
      if (error && error.code === "unsafe") throw error;
      throw unsafeError(error);
    }
    const rootStat = lstatQuiet(root);
    if (!rootStat) {
      // Absence is safe only when every existing ancestor was checked:
      // a missing override beneath a linked ancestor is unsafe, not empty.
      assertRealDirectoryAncestors(root);
      validatedPrivateDir(root);
      return [];
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw unsafeError();
    validatedPrivateDir(root);
    const incarnations = join(root, INCARNATIONS_DIR);
    const controlRoot = join(root, CONTROL_DIR);
    const incarnationsStat = lstatQuiet(incarnations);
    const controlStat = lstatQuiet(controlRoot);
    if (!incarnationsStat && !controlStat) return [];
    if (!incarnationsStat || !controlStat) throw unsafeError();
    if (incarnationsStat.isSymbolicLink() || !incarnationsStat.isDirectory()) throw unsafeError();
    if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) throw unsafeError();
    validatedPrivateDir(incarnations);
    validatedPrivateDir(controlRoot);
    let names;
    let controlNames;
    try {
      names = readdirSync(incarnations).sort();
      controlNames = readdirSync(controlRoot).sort();
    } catch (error) {
      throw unsafeError(error);
    }
    if (names.length !== controlNames.length || names.some((name, index) => name !== controlNames[index])) {
      throw unsafeError();
    }
    const stores = [];
    for (const name of names) {
      if (!INCARNATION_ID.test(name)) throw unsafeError();
      const payload = join(incarnations, name);
      const control = join(controlRoot, name);
      const payloadStat = lstatQuiet(payload);
      const controlEntryStat = lstatQuiet(control);
      if (!payloadStat || payloadStat.isSymbolicLink() || !payloadStat.isDirectory()) throw unsafeError();
      if (!controlEntryStat || controlEntryStat.isSymbolicLink() || !controlEntryStat.isDirectory()) throw unsafeError();
      let store;
      try {
        store = resolveStore(payload, control, LAYOUT);
      } catch (error) {
        throw unsafeError(error);
      }
      // A payload without its binding is partially provisioned: refuse the
      // whole enumeration rather than silently list a subset.
      if (!store) throw unsafeError();
      stores.push(store);
    }
    return stores;
  },

  validateId(id) {
    return typeof id === "string" && VENDOR_ID.test(id);
  },

  /** Vendor session ids on disk in this store; symlinks/specials refuse. */
  listIds(store) {
    const root = storeRootOf(store);
    if (!assertRealDirectoryAncestors(root)) return [];
    // Walk logs/session/unified component by component: an intermediate
    // link (including a dangling one) is unsafe, never followed and never
    // mistaken for an absent directory.
    let directory = root;
    for (const segment of SESSIONS_REL.split("/")) {
      directory = join(directory, segment);
      const stat = lstatQuiet(directory);
      if (!stat) return [];
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafeError();
    }
    let names;
    try {
      names = readdirSync(directory).sort();
    } catch (error) {
      throw unsafeError(error);
    }
    for (const name of names) {
      if (typeof name !== "string" || !VENDOR_ID.test(name)) throw unsafeError();
      const entry = join(directory, name);
      const entryStat = lstatQuiet(entry);
      if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        throw unsafeError();
      }
    }
    return names;
  },

  ownedRoots(id) {
    if (typeof id !== "string" || !VENDOR_ID.test(id)) throw unsafeError();
    return [`${SESSIONS_REL}/${id}`];
  },

  /**
   * Known shared files/dirs in the home that retention must report but
   * never delete per-session. The login link is deliberately absent: it is
   * credential material by reference and is never inventoried.
   */
  sharedResidue(store, _id) {
    const root = storeRootOf(store);
    const known = [
      ["logs/vibe.log", "shared-log"],
      ["vibehistory", "shared-history"],
      ["cache.toml", "shared-cache"],
      ["model_catalog_cache.json", "shared-cache"],
      ["managed_config_cache.json", "shared-cache"],
      ["whoami_cache.json", "shared-cache"],
      ["utility_model_cache.json", "shared-cache"],
      ["connector_bootstrap_cache.json", "shared-cache"],
      ["experiment_eval_cache.json", "shared-cache"],
      ["experiment_held_eval_cache.json", "shared-cache"],
      ["projects.toml", "shared-projects"],
      ["local_projects.toml", "shared-projects"],
      ["trusted_folders.toml", "shared-trust"],
      ["locks/config", "shared-config-locks"],
      ["logs/session/.session_index.json", "shared-session-index"],
      ["logs/session/active", "shared-session-leases"],
    ];
    const rows = [];
    for (const [relative, reason] of known) {
      const parts = relative.split("/");
      let absolute = root;
      let present = true;
      for (let index = 0; index < parts.length; index += 1) {
        absolute = join(absolute, parts[index]);
        const stat = lstatQuiet(absolute);
        if (!stat) {
          present = false;
          break;
        }
        if (stat.isSymbolicLink()) throw unsafeError();
        const leaf = index === parts.length - 1;
        if (!leaf && !stat.isDirectory()) throw unsafeError();
        if (leaf && !stat.isDirectory() && !stat.isFile()) throw unsafeError();
      }
      if (present) rows.push({ relative, reason });
    }
    return rows;
  },
};
