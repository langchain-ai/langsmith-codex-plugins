#!/bin/sh
set -eu

MARKETPLACE_SOURCE="langchain-ai/langsmith-codex-plugins"
MARKETPLACE="langsmith-codex-plugins"
PLUGIN="tracing"

if ! command -v codex >/dev/null 2>&1; then
  echo "Codex isn't installed or isn't on your PATH. Install it from https://developers.openai.com/codex and run this again." >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ] && ! command -v node >/dev/null 2>&1; then
  echo "Install Node.js 22 or newer before using Codex, since the plugin runs on it outside macOS." >&2
fi

codex plugin marketplace add "$MARKETPLACE_SOURCE"
codex plugin marketplace upgrade "$MARKETPLACE"
codex plugin add "$PLUGIN@$MARKETPLACE"

cat <<'EOF'

The LangSmith tracing plugin is installed. Nothing traces until you finish these steps:

1. Sign in by running `langsmith auth login` once, or set LANGSMITH_CODEX_API_KEY in your shell.

2. Switch tracing on by trusting the plugin's hooks with /hooks in Codex, restarting Codex and
   sending `langsmith-tracing:setup` as a message.

3. Everything else is in https://github.com/langchain-ai/langsmith-codex-plugins#settings
EOF
