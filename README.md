# pi-mistral-vibe-tether

Use your Mistral Vibe subscription in [Pi](https://pi.dev) through the official Vibe client; Pi runs your tools and keeps your history, with Pi's system prompt preserved, plus the client's own guidance and tether instructions.

## How it works

- **Client:** Uses the official Vibe client.
- **Access:** Uses your Mistral Vibe subscription.
- **System prompt:** Preserves Pi's system prompt text byte for byte.
- **Client guidance:** The client adds its own instructions or context.
- **Tether note:** The tether adds its own instructions to the system prompt.
- **Tools:** Pi runs your tools.
- **History:** Pi keeps your conversation history.

The tether asks `vibe-app-server` which models your account can use and sends prompts through `vibe-acp`. Vibe adds its own guidance around the preserved Pi text. Its built-in file and shell tools are disabled; the tether adds routing instructions when Pi tools are available.

```mermaid
flowchart LR
  Pi["Pi"] -->|prompt| Tether["pi-mistral-vibe-tether"]
  Tether <-->|model list| App["vibe-app-server"]
  Tether --> Client["vibe-acp"]
  Client <--> Service["Mistral Vibe"]
  Client -->|tool request| Tether
  Tether -->|run in Pi| Pi
```

Follow-ups can reuse the same Vibe session. After a restart or when Pi summarizes a long conversation, the tether sends Pi’s history to Vibe without earlier thinking blocks.

Vibe treats a leading `/command` or `/loop`, and a mention of one of its skills such as `/vibe:worktree`, as an instruction to itself. The tether wraps those words in backticks so your text reaches the model as written, and refuses to send a prompt if any remain.

## Requirements

- **Node.js:** 22.12 or later in the 22.x series, or 24+
- **Pi:** 1.5.0 or newer
- **Official client:** Mistral Vibe CLI with `vibe-acp` and `vibe-app-server` on your `PATH`. The tether doesn’t enforce a version range.
- **Account:** A Vibe allowance in the workspace you select

## Install and sign in

```sh
pi install npm:pi-mistral-vibe-tether
```

If you already use Vibe, run `/vibe-status` in Pi to check your account and workspace. Otherwise:

1. Run `/vibe-login`, open the link in your browser and choose the workspace with your subscription.
2. If browser sign-in isn’t available, run `vibe --setup` in a terminal, then `/vibe-status refresh` in Pi.

Open `/model` and choose a model under **mistral-vibe**.

## Commands, tools and settings

The tether adds no tools for the model's work. Its allowance reader adds `/tether-usage` and a read-only `provider_allowance` tool, shared with other tethers, that report your Vibe budget. You can optionally let Vibe search the web itself.

| In Pi | When to use it |
| --- | --- |
| `/vibe-login` | Sign in or change workspaces. Signing in refreshes the model list. |
| `/vibe-status` | Check your account, workspace and budget. After a turn, check the selected model, thinking level, usage warnings and last error. |
| `/vibe-status refresh` | Get a fresh model list and see which models were removed. |
| `/tether-usage` | See the allowance of every installed tether in one place. |

Set these optional environment variables before starting Pi.

| Variable | Effect |
| --- | --- |
| `PI_MISTRAL_VIBE_TETHER_CLI` | Point to `vibe-acp`. |
| `PI_MISTRAL_VIBE_TETHER_APP_SERVER` | Point to `vibe-app-server` if you override the client path and the two programs aren’t together. |
| `PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME` | Choose a Vibe home instead of `VIBE_HOME` or its default, `~/.vibe`. |
| `PI_MISTRAL_VIBE_TETHER_NATIVE_SEARCH=1` | Let Vibe search the web and open pages. Searches count against your allowance. |

With search enabled, Vibe reads connector metadata. Only web searches and opening URLs are allowed through Vibe’s connectors. Pi records queries, URLs and sources in search entries, not full pages.

### Details

- `PI_MISTRAL_VIBE_TETHER_RUNTIME_DIR` sets a short, writable path for temporary session files and sockets.
- `PI_MISTRAL_VIBE_TETHER_DATA_DIR` sets the private folder that holds each session's Vibe home.
- `PI_MISTRAL_VIBE_TETHER_STRICT=1` stops requests whenever a limitation applies. **This blocks ordinary prompts** because Vibe always adds guidance. Sign-in still works.
- `PI_MISTRAL_VIBE_TETHER_DUMP` saves diagnostic messages to `frames.jsonl` in the directory you specify. Leave it unset to avoid logging conversations.

## Models

Vibe supplies the model list, image support and thinking levels. You may still see a saved list while Vibe is unavailable. Before sending a prompt, the tether checks that the current account and server match the saved list. If it can’t verify them, it stops.

For the same account and server, background updates keep known models and thinking levels. Run `/vibe-status refresh` to accept a smaller list.

Each session raises Vibe's own compaction threshold to the highest value Vibe allows for the model, and Pi's context window sits 16,000 tokens below it. Pi compacts first, while using nearly the whole window: 1,008,576 tokens on a 1,048,576-token model, rather than the 384,000 that Vibe's default threshold of 400,000 would leave.

## Usage and limits

**Use `/vibe-status` to check your allowance.** It shows the percentage used and reset time when Vibe reports them. During a session it asks that session's own Vibe connection; otherwise it starts a short check that runs no model. Missing values stay unknown rather than zero. When Vibe retries a request, Pi records the reason category. The client version appears only if `/vibe-login` or a live turn has reported it since Pi started.

Pi’s journal separates tokens spent from context size. Pi understands the running totals from Vibe 3.1.5 and per-prompt counts from 3.2.0, 3.2.4 and 3.2.7. For other or unreadable versions, it assumes per-prompt counts and flags them as unverified. Missing counts or prices can leave totals unknown. Dollar amounts are API list-price estimates, not subscription charges.

Vibe uses its own defaults for `temperature` and `maxTokens`. It may shorten tool results over 16,000 characters before the model sees them. Ask for smaller excerpts when details matter. Pi keeps the full result.

Vibe decides when to compact from its own size estimate, which can run above the real token count on dense input. If Vibe starts compacting anyway, the tether stops the turn before Vibe writes or answers from its summary and returns a context-overflow error with the usage Vibe reported. Pi then compacts its own history and retries. A single message too large to compact fails with that error instead of being answered from a summary.

## Privacy and terms

Each model session gets its own private Vibe home under `~/.local/share/mistral-vibe-tether` (or `$XDG_DATA_HOME/mistral-vibe-tether`), readable only by you. The tether links your Vibe `.env` login (normally `~/.vibe/.env`) into it and stages a private `0600` copy of `~/.vibe/oidc_tokens.json` when present; it never parses, prints, or logs credential bytes, and removes the staged login when the session ends. If Vibe rotates its token file during a session, the refreshed copy is written back to the host only when the host file has not changed since staging. Vibe's own conversation files stay there afterwards; the tether never deletes them. Allowance checks outside a session share one such home, which keeps its staged login. Sign-in and model checks use your real Vibe home, where Vibe can write files. The private home doesn’t restrict filesystem access.

Pi saves the model list with account, workspace, organization and server information in `models-store.json` in its agent directory.

The tether removes inherited `MISTRAL_API_KEY`, `MISTRAL_VIBE_API_KEY` and `VIBE_*` settings before launching Vibe. It configures Vibe to disable update checks, automatic updates, telemetry and keyring access.

This independent extension isn’t a Mistral product. Check the terms and allowance for your workspace.

## Troubleshooting

- **No models or no budget:** Check `/vibe-status`. Use `/vibe-login` to select the right workspace, then refresh the list if needed.
- **Image refused:** Choose a vision model and send at most eight images per prompt. Resize large images if Vibe rejects them. In a long session Vibe sends only the eight most recent images with each request and replaces older ones with a short note; Pi keeps the originals.

## Versions

**0.1.8** reads your Vibe allowance through the shared tether core, keeps each session’s Vibe home, and prices Vibe turns completely. [Changelog](https://github.com/kyraneth/pi-mistral-vibe-tether/blob/main/CHANGELOG.md) · [Releases](https://github.com/kyraneth/pi-mistral-vibe-tether/releases)

Part of the Pi tether family:

- [pi-tether-core](https://github.com/kyraneth/pi-tether-core) — shared library for building Pi tethers.
- [pi-agy-tether](https://github.com/kyraneth/pi-agy-tether) — Google Antigravity through `agy`.
- [pi-claude-tether](https://github.com/kyraneth/pi-claude-tether) — Claude through Claude Code.
- [pi-muse-tether](https://github.com/kyraneth/pi-muse-tether) — Meta Muse through Muse Code.
- [pi-refuseless](https://github.com/kyraneth/pi-refuseless) (`pi-refuseless-tether` on npm) — Refuseless models and credits with an API key.

## License

[MIT](https://github.com/kyraneth/pi-mistral-vibe-tether/blob/main/LICENSE) · [Source and attribution](https://github.com/kyraneth/pi-mistral-vibe-tether/blob/main/SOURCE.md)
