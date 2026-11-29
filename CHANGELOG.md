# Changelog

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
