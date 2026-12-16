import type { PROMPT_COMMANDS } from "../constants.js";
import type { Config } from "./config.js";
import type { TokenUsage } from "./rollout.js";

export interface CodexHookInput {
  session_id: string;
  turn_id: string;
  transcript_path: string | null;
  hook_event_name: "Stop" | "UserPromptSubmit" | "PostToolUse" | "PostModelRequest" | "Interrupt";
  cwd: string;
  prompt: string;
  tool_use_id?: string;
  model?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  kind?: string;
  status?: string;
  token_usage?: TokenUsage | null;
  last_assistant_message?: string | null;
}

export type HookPayload = Pick<
  CodexHookInput,
  "cwd" | "model" | "tool_name" | "kind" | "status" | "token_usage"
> &
  Partial<
    Pick<CodexHookInput, "prompt" | "tool_input" | "tool_response" | "last_assistant_message">
  > & {
    time: string;
  };

export type PromptSubmitInput = Pick<CodexHookInput, "session_id" | "turn_id" | "cwd" | "prompt">;

export type PromptCommandName = (typeof PROMPT_COMMANDS)[number]["name"];

export type TurnEvidence =
  | { config: Config; warning?: string; failure?: undefined }
  | { config?: Config; failure: string };

export interface CommandContext {
  input: PromptSubmitInput;
  turn: TurnEvidence;
}
