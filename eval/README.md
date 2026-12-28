# Lesson writer eval

Compares models at writing afterwords. Each writer gets the same past chats, prompt, 20-second deadline and shortening retries as the extension. Judges then see the chat with the notes shuffled and unlabelled, score them and rank them.

This makes paid requests and sends chats to every writer's and judge's provider. Only chats held entirely with `openai-codex` and `claude-bridge` models are used.

```sh
LIMIT=1 eval/pi.sh        # first case only
eval/pi.sh                # the rest; finished runs are kept
node eval/report.mjs      # summary
```

Needs `pi-claude-bridge` installed through Pi. Settings, as environment variables:

- `WRITERS`, `JUDGES`: comma-separated `provider/model:thinking`. At most three writers.
- `CASES`: chats to select on the first run (20), balanced by provider and size, at most two per project.
- `LIMIT`: run only the first cases.
- `CAP`: stop starting requests $3 below this estimated total cost (35).
- `OUT`: results directory (`~/.local/state/pi-afterword/eval`). It holds private chat copies; never commit it. Use a new one when changing writers or judges, and pass it to `report.mjs`.
