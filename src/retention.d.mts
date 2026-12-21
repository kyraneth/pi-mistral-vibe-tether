/**
 * Declarations for the Mistral Vibe retention descriptor and its private
 * per-incarnation layout helpers. The implementation is plain Node ESM
 * (`retention.mjs`) using only Node built-ins plus the plain-Node
 * `pi-tether-core/runtime` and `pi-tether-core/retention` modules.
 */

import type { Descriptor, Store, StoreConfig } from "pi-tether-core/retention";

export const PROVIDER: "mistral-vibe";
export const LAYOUT: "per-incarnation-v1";
export const PROBE_INCARNATION_ID: "00000000-0000-4000-8000-000000000001";

/** Read-only private data root for `config` (override, else core XDG). */
export function resolveDataRoot(config?: StoreConfig): string;

/**
 * Provision one incarnation store (payload home + control binding) and
 * return its core `Store`. Idempotent per incarnation id. Refusals carry
 * the fixed `unsafe` error (`code: "unsafe"`).
 */
export function provisionIncarnation(config: StoreConfig | undefined, incarnationId: string): Store;

export const descriptor: Descriptor;
