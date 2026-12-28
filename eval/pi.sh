#!/bin/sh
# Loads only the Claude provider and the eval, so other extensions cannot affect runs.
here=$(dirname "$(realpath "$0")")
exec pi -p -ne -ns -np -nc -nt --no-mcp --no-session -e "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/npm/node_modules/pi-claude-bridge/src/index.ts" -e "$here/run.ts" /afterword-eval
