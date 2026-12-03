# Set Up LangSmith Tracing for Codex

These steps are for an agent setting up LangSmith tracing on someone's machine. Follow them in order and tell the person what you did and what's left for them.

## Rules

- Never ask for, read, print or write a LangSmith API key or any other secret. The person adds their own credentials.
- Besides what the setup script changes, only edit `~/.codex/langsmith.json` and only the keys named below.

## 1. Install the plugin

Run this in a terminal on the machine where Codex runs:

```bash
curl -fsSL https://raw.githubusercontent.com/langchain-ai/langsmith-codex-plugins/main/scripts/setup.sh | sh
```

On Windows without `sh`, run `codex plugin marketplace add langchain-ai/langsmith-codex-plugins` and then `codex plugin add tracing@langsmith-codex-plugins` instead, and stop if either fails.

The script checks that the `codex` command exists, adds this repository as a Codex plugin marketplace and installs the `tracing` plugin, which is safe to run again. If it says Codex isn't installed then stop and tell the person. On Linux and Windows the plugin also needs Node.js 22 or newer, so tell the person if `node --version` shows anything older or nothing.

## 2. Turn tracing on

Tracing stays off until `~/.codex/langsmith.json` turns it on. Ask the person which LangSmith agent or project should receive traces, then create or update that file so it keeps any keys already there:

```json
{ "enabled": true, "agent_id": "<agent the person named>" }
```

Use `"project"` instead of `"agent_id"` if they name a project, since that's for project-based workspaces, and remove any existing `"agent_id"` since it would win over the project. With neither set traces go to the `codex` project. Add `"api_url"` only if they use a LangSmith server other than `https://api.smith.langchain.com`, such as EU or self-hosted.

Each of these also has an environment variable that wins over the file: `TRACE_TO_LANGSMITH`, `LANGSMITH_AGENT_ID`, `LANGSMITH_CODEX_PROJECT` and `LANGSMITH_CODEX_ENDPOINT`.

## 3. Hand over what only the person can do

Tell the person to finish these two steps themselves:

- **Trust the plugin's hooks.** Run `/hooks` inside Codex and approve the tracing hooks, then restart Codex. Nothing traces until they do, and Codex only asks in its interactive interface.
- **Sign in to LangSmith.** Run `langsmith auth login` once with the [LangSmith CLI](https://docs.langchain.com/langsmith/langsmith-cli#install), or set `LANGSMITH_CODEX_API_KEY` in their shell or `"api_key"` in `~/.codex/langsmith.json` with a key from smith.langchain.com under Settings then API Keys.

After that they complete one turn in Codex and the trace shows up in LangSmith. Every setting is listed in the [README](https://github.com/langchain-ai/langsmith-codex-plugins#settings).
