import {
  COMPLETED_REQUEST_STATUS,
  HOOK_ONLY_SOURCE,
  INTERRUPTED_TURN_REASON,
  INTERRUPT_EVENT,
  POST_MODEL_REQUEST_EVENT,
  POST_TOOL_USE_EVENT,
  SAMPLING_REQUEST_KIND,
  STOP_EVENT,
  USER_PROMPT_SUBMIT_EVENT,
} from "./constants.js";
import type { HookPayload } from "./models/hook-input.js";
import type { LineSchema, ResponseItem } from "./models/rollout.js";
import type { HookRolloutState, NoteDetails } from "./models/trace-conversion.js";
import { addUsage } from "./utils/tokenUsage.js";

export function freshHookRollout(): HookRolloutState {
  return { pendingToolCalls: [], pendingToolOutputs: [] };
}

function responseItem(timestamp: string, payload: ResponseItem): LineSchema {
  return { timestamp, type: "response_item", payload };
}

function tokenCountLines(state: HookRolloutState, timestamp: string): LineSchema[] {
  const usage = state.pendingUsage;
  if (usage === undefined) return [];
  state.pendingUsage = undefined;
  state.totalUsage = addUsage(state.totalUsage, usage);
  const info = { last_token_usage: usage, total_token_usage: state.totalUsage };
  return [{ timestamp, type: "event_msg", payload: { type: "token_count", info } }];
}

function heldToolLines(state: HookRolloutState): LineSchema[] {
  const calls = state.pendingToolCalls;
  if (calls.length === 0) return [];
  const lines = [
    ...calls,
    ...tokenCountLines(state, calls[0].timestamp),
    ...state.pendingToolOutputs,
  ];
  state.pendingToolCalls = [];
  state.pendingToolOutputs = [];
  return lines;
}

function interruptedTurnLines(state: HookRolloutState): LineSchema[] {
  const turnId = state.openTurnId;
  const time = state.lastHookTime;
  if (turnId === undefined || time === undefined) return [];
  state.openTurnId = undefined;
  const aborted: LineSchema = {
    timestamp: time,
    type: "event_msg",
    payload: { type: "turn_aborted", turn_id: turnId, reason: INTERRUPTED_TURN_REASON },
  };
  return [...heldToolLines(state), ...tokenCountLines(state, time), aborted];
}

function newTurnLines(
  state: HookRolloutState,
  sessionId: string,
  turnId: string,
  hook: HookPayload,
): LineSchema[] {
  const interrupted = interruptedTurnLines(state);
  state.openTurnId = turnId;
  state.lastModelRequestTime = hook.time;
  const session = {
    id: sessionId,
    timestamp: hook.time,
    cwd: hook.cwd,
    originator: HOOK_ONLY_SOURCE,
    source: HOOK_ONLY_SOURCE,
  };
  const context = { turn_id: turnId, cwd: hook.cwd, model: hook.model ?? "" };
  const prompt = [{ type: "input_text", text: hook.prompt ?? "" }];
  return [
    ...interrupted,
    { timestamp: hook.time, type: "session_meta", payload: session },
    { timestamp: hook.time, type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { timestamp: hook.time, type: "turn_context", payload: context },
    responseItem(hook.time, { type: "message", role: "user", content: prompt }),
  ];
}

function holdToolCall(state: HookRolloutState, callId: string, hook: HookPayload) {
  state.pendingToolCalls.push(
    responseItem(state.lastModelRequestTime ?? hook.time, {
      type: "function_call",
      name: hook.tool_name ?? "",
      arguments: JSON.stringify(hook.tool_input ?? null),
      call_id: callId,
    }),
  );
  state.pendingToolOutputs.push(
    responseItem(hook.time, {
      type: "function_call_output",
      call_id: callId,
      output: hook.tool_response,
    }),
  );
}

function finishedModelCallLines(state: HookRolloutState, hook: HookPayload): LineSchema[] {
  const counted = hook.kind === SAMPLING_REQUEST_KIND && hook.status === COMPLETED_REQUEST_STATUS;
  if (!counted || !hook.token_usage) return [];
  const lines = heldToolLines(state);
  state.pendingUsage = addUsage(state.pendingUsage, hook.token_usage);
  state.lastModelRequestTime = hook.time;
  return lines;
}

function finalAnswerLines(state: HookRolloutState, hook: HookPayload): LineSchema[] {
  const lines = heldToolLines(state);
  const answer = hook.last_assistant_message;
  if (answer || state.pendingUsage) {
    const content = answer ? [{ type: "output_text", text: answer }] : [];
    lines.push(responseItem(hook.time, { type: "message", role: "assistant", content }));
  }
  return [...lines, ...tokenCountLines(state, hook.time)];
}

export function hookRolloutLines(
  state: HookRolloutState,
  sessionId: string,
  event: string,
  details: NoteDetails,
  hook: HookPayload,
): LineSchema[] {
  const lines: LineSchema[] = [];
  const inOpenTurn = details.turnId !== undefined && details.turnId === state.openTurnId;
  if (event === USER_PROMPT_SUBMIT_EVENT && details.turnId !== undefined)
    lines.push(...newTurnLines(state, sessionId, details.turnId, hook));
  if (event === POST_TOOL_USE_EVENT && inOpenTurn && details.toolUseId !== undefined)
    holdToolCall(state, details.toolUseId, hook);
  if (event === POST_MODEL_REQUEST_EVENT && inOpenTurn)
    lines.push(...finishedModelCallLines(state, hook));
  if (event === STOP_EVENT) lines.push(...finalAnswerLines(state, hook));
  if (event === INTERRUPT_EVENT && inOpenTurn) lines.push(...interruptedTurnLines(state));
  state.lastHookTime = hook.time;
  return lines;
}
