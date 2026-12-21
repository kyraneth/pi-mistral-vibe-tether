# pi-mistral-vibe-tether 0.1.8

`/vibe-status` now reads your Vibe allowance the same way as every other tether. It shows the percentage used and the reset date exactly as Vibe reports them, and `/tether-usage` lists it beside the other tethers' allowances. Outside a session the check runs no model.

Each session now keeps its own private Vibe home under `~/.local/share/mistral-vibe-tether`. Vibe's conversation files stay there after the session ends and are never deleted by the tether.

Vibe turns now get a complete cost estimate: Mistral does not charge for cache writes, so that term no longer marks the cost as partial. When Vibe retries a request, Pi records why.

No sign-in or settings changes are needed.
