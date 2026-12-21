# Changelog

## 0.1.8

- Read the Vibe allowance through pi-tether-core 0.1.6. `/vibe-status`, `/tether-usage` and the read-only `provider_allowance` tool report the percentage used and the reset time exactly as Vibe sends them. During a session the reading comes from that session's own Vibe connection; otherwise from a short check that runs no model. Missing values stay unknown, never zero, and Vibe's account and identity details are never recorded.
- Record why Vibe retried a request (rate limit, server error, timeout, connection or unknown) against the Pi session that started it.
- Keep each session's Vibe home in a private folder under `~/.local/share/mistral-vibe-tether` (or `$XDG_DATA_HOME/mistral-vibe-tether`), and journal which Vibe conversation served which Pi session. Vibe's conversation files stay after the session ends; the tether never deletes them. Allowance checks outside a session share one home.
- Price Vibe turns completely. Vibe never reports cache writes and Mistral does not charge for them, so the tether declares that term zero-rated; the cost no longer shows as partial for it. A turn that misses another counter shows a flagged lower bound instead of no total.
- If the private data folder, or a folder above it, can be written by other users, the turn now stops with a message naming the folder and the fix (make it private, or set `PI_MISTRAL_VIBE_TETHER_DATA_DIR`) instead of a bare `unsafe`. Nothing is retried and no Vibe process starts.
- Require pi-tether-core 0.1.6.

## 0.1.7

- Recognize Vibe 3.2.7's prompt usage as per-turn deltas, like 3.2.0 and 3.2.4, so it is recorded as verified instead of flagged. Vibe 3.2.7 keeps 3.2.4's usage computation and `usage_update` fields unchanged.

## 0.1.6

- Send prompt text to the model literally. Vibe treats a leading `/command`, a leading `/loop`, a leading `/skill` (including a lone `/` before the name) and every `/skill` mention outside code as instructions: it runs the command, appends hidden loop-scheduling text, or appends the skill's full body. The tether now wraps each such word in backticks, which Vibe leaves alone, across every text block it sends, replayed history included. It reads the live names from each `available_commands_update` (before any list arrives, every slash word counts), re-runs Vibe 3.1.5's exact rules over the final text and refuses the turn rather than send anything Vibe would still act on. Each quoted request records one log entry with counts only, never the text. Replaces the static slash-command table and the English "literal text" prefix, which did not stop mentions.
- Recognize Vibe 3.2.4's prompt usage as per-turn deltas, like 3.2.0, so it is recorded as verified instead of flagged. The qualified version sets now live in one module read by both the classifier and the unqualified-version notice.
- Declare a cache-write rate of zero for every listed model, citing Mistral's published pricing (Input, Cached input and Output only) and its prompt-caching guide, instead of reusing the cache-read rate. Today's estimates do not change, because Vibe reports no cache-write count; with a shared core that marks a total partial when a priced counter is missing, cache writes will not make every total partial.

## 0.1.5

- Register each model's served context window less Pi's compaction headroom instead of the catalog's default compaction point. Each session now stages the model's Vibe `auto_compact_threshold` at the highest value Vibe accepts for its window (window minus `min(24,000, window/4)`), and Pi's window stays 16,000 tokens below it, so Pi still compacts first. DeepSeek V4.1 Flash and other 1,048,576-token models move from 384,000 to 1,008,576 tokens; 262,144-token models from 186,144 to 222,144. A parked `vibe-acp` process is replaced when its staged threshold no longer matches the catalog.
- Stop the turn when Vibe starts its own automatic compaction, in every mode: cancel immediately (before the summary call or any answer from it), deny any permission Vibe asks for afterwards, retire the session, and end with a non-retryable context-overflow error that Pi's own compact-and-retry recognizes, keeping Vibe's reported usage on the error message, attributed against the prompt-start usage watermark so a stopped turn that spans a tool handoff is not charged twice. Previously the model answered from Vibe's summary and the turn ended as a normal reply.
- Correct the older-image notice to Vibe 3.1.5's actual rule: each request carries only the 8 most recent images and each older one is replaced with a short text note. The notice now appears only when a warm session's images exceed that window, and no longer on cold replays, where every replayed image is sent.

## 0.1.4

- Keep the npm description, README tagline and release card in sync with how the connector handles Pi’s prompt, tools and history. Update the shared core dependency to 0.1.4.

## 0.1.3

- Record transport usage through the shared `pi-tether-core/usage` contract: register the provider once at the extension factory and normalize the assistant message at the provider output boundary. Verified `3.1.5` cumulative and `3.2.0` per-turn shapes keep their delta attribution. Unverified or malformed builds are no longer withheld: their terminal counters are normalized with the newest qualified semantics (`3.2.0` per-turn deltas) and recorded with `versionVerified: false`, a reason naming the assumption, and `reconciliation.interpretation: "assumed-per-turn-delta-as-3.2.0"`. The true wire counters stay unchanged in `usage.transport.reconciliation`, and a per-turn terminal is lifted against the watermark observed before the ACP prompt, so one prompt that spans tool-handoff episodes charges each episode its own remainder instead of re-billing an earlier one. A sparse terminal snapshot is corroborated only in that same cumulative space, and only when its input and output both match the same episode's `_meta` exactly plus every other counter both report; only then is a missing cache read filled, so the live 3.1.5 input/cache breakdown is not lost. Conflicting, cache-only or otherwise different snapshots are never merged, and genuinely unreported counters stay `null`. A cumulative snapshot that moves below the session baseline is preserved as reconciliation evidence instead of being clamped to zero or charged as a whole-session total. Estimated cost uses the shared `list-price-estimate` basis. Vibe's catalog and private `usageReport.costBasis` use the same vocabulary: `list-price-estimate` for known list rates and `unavailable` for unlisted rates. Context occupancy remains separate from spend, and Pi's journal remains the durable record with an optional matching `flattrace-pi` point.
- Classify ACP `-31001` `UsageLimitError` responses carrying `data.reason === "usage_limit"` as non-retryable `quota_limit`, wrap leading `/usage` slash commands so they reach the model, and document Vibe `3.2.0`'s ~7.5 MiB per-image decoded size limit (visible vendor refusal; no separate Pi-side cap added).
- Preserve the last-good `models-store.json` snapshot and visible picker rows on transient scope/server probe failures (`unverified_scope`, `unavailable`, `error`) while still retiring parked `vibe-acp` children so the next turn verifies scope fresh before running, keeping clear-on-`signed_out` and clear-on-switched-scope intact.
- Extend same-scope background anti-shrink to compare per-model effort metadata (`effortLevels` set membership and `effortLevelsKnown`) in addition to model IDs so degraded same-ID rows cannot silently overwrite effort metadata, while keeping expansions, forced refreshes (`/vibe-status refresh`, `/vibe-login`), and scope switches intact.

## 0.1.2

- Populate the Mistral Vibe model catalog dynamically from the official `vibe-app-server` (`setup/status`, `config/read`, plus ephemeral `session/start` and `identity/read` on the same child), reading the signed-in account's runnable models, per-model thinking levels, and nonsecret account, workspace, organization, and endpoint scope without reading `.env` or computing account keys.
- Store the discovered catalog only in Pi's own provider model store (`models-store.json`) bound to Vibe's attested scope in the entry `etag`, removing hardcoded built-in models and the tether's private catalog cache. Startup restores scoped entries immediately via `O_NOFOLLOW` without waiting on Vibe (failing closed on unscoped or invalid entries), and before the first request or any parked-session reuse the tether verifies the live attested scope (reusing the session's own `vibe-acp` child on the default endpoint and `vibe-app-server` for custom endpoints), refusing the turn with a plain message pointing to `/vibe-login` and `/vibe-status refresh` and triggering a catalog refresh if the account changed, is signed out, or cannot be verified. Strict mode does not bypass this refusal.
- On live refresh, restore last-good rows only when Vibe attests the same scope; clear models and direct users to `/vibe-login` when signed out or scope is unverified; replace prior rows outright when Vibe attests a different account or endpoint scope (even when smaller); and hide prior rows with an explanation if the new scope's catalog read fails.
- Keep background refreshes never-shrink within the same attested scope; on forced refresh (`/vibe-login` and `/vibe-status refresh`), accept Vibe's parsed list verbatim and report on screen exactly which model IDs were removed.
- Send explicit `off` to Vibe when Pi is set to `off` on models that offer it, disclose Pi-clamped CLI thinking levels once per session on screen (refusing before spawning `vibe-acp` under `PI_MISTRAL_VIBE_TETHER_STRICT=1`), report truthful catalog-refresh errors for unknown or unobserved models, and apply ACP `configOptions` thinking levels only to the active model.

## 0.1.1

- Sign in with `/vibe-login` through Mistral Vibe's official `vibe-acp` delegated browser flow in Pi, showing a copyable sign-in link and cancelling cleanly on Ctrl+C, Esc, or abort, never reading or copying credential bytes, and asking you to run `vibe --setup` when delegated browser auth is unavailable. Strict mode does not affect `/vibe-login`.
- Support Vibe 3.1.5 session-scoped account and identity readouts (when reported) after login and in `/vibe-status`, warning plainly when the signed-in plan or workspace has no Vibe budget.
- Fix README install instructions to use `vibe --setup` instead of `vibe login`, document `/vibe-login` there, and note selecting the workspace with your Vibe subscription when an account has several.

## 0.1.0

- Drive Mistral's official `vibe-acp` from Pi on an existing Mistral Vibe subscription login, linked by reference in an isolated per-session Vibe home. No API key required.
- Pi owns the system prompt, tools, conversation history, and compaction, with context windows sized 16,000 tokens ahead of Vibe's auto-compaction threshold.
- Authorize and execute only Pi-declared tools for the active session in Pi, keeping Vibe's built-in local tools disabled and denied.
- Discover models and per-model effort levels live, with vision support checked per model, plus per-turn token usage and API-equivalent cost estimates from Mistral's published list rates — leaving unlisted models and unavailable spend clearly unavailable rather than zero.
- Reuse warm sessions between turns, with automatic history replay on restart, compaction, or process exit.
- Opt in to native web search and page fetch with `PI_MISTRAL_VIBE_TETHER_NATIVE_SEARCH=1`, narrowed to the web search connector's search and page-open tools, with visible source entries.
- Record standing route facts in the session ledger and `/vibe-status`, alongside the live account and budget readout, while actionable per-event notices appear on screen.
- Refuse disclosed transport limitations and native search instead of proceeding when `PI_MISTRAL_VIBE_TETHER_STRICT=1` is set.
