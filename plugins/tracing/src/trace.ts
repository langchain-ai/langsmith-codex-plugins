import type {
  AggregateMessage,
  EventMsgLine,
  EventMsgPayload,
  LineSchema,
  MergedMessage,
  ResponseItem,
  ResponseItemOf,
  Session,
  SessionMetaPayload,
  StandardMessage,
  SubagentSource,
  Task,
  TokenCount,
  ToolCallRecord,
} from "./models/rollout.js";
import type {
  CompletedTurn,
  ModelSpan,
  RolloutWalk,
  TraceConversionOptions,
  TimeWindow,
  TraceInput,
  MetadataContext,
  TurnDraft,
  TurnMetadata,
  TurnRequest,
  TurnRunContext,
} from "./models/trace-conversion.js";
import type { TurnMode } from "./models/tracing-policy.js";
import type { RunTree, RunTreeConfig } from "langsmith";
import type { ReconstructionToolOrigin } from "@langchain/plugins-base/tracing/reconstruction";
import {
  buildCodingAgentMetadata,
  type CodingAgentMetadataOptions,
} from "@langchain/plugins-base/metadata";

import { findLast } from "./utils/findLast.js";
import { skillNamesFromToolCall } from "./skills.js";
import { isPrimitive } from "./utils/isPrimitive.js";
import { createRunTree } from "./privacy.js";
import { defaultPrivacyPath, inheritedTurnMode, inheritThreadMode } from "./tracing-policy.js";
import { isRecord } from "./utils/isRecord.js";
import {
  isReviewResult,
  typedSkillNames,
  withoutCodexMarkup,
} from "./utils/contextualFragments.js";
import { omitKey } from "./utils/omitKey.js";
import { toolOutputText } from "./utils/customToolInput.js";
import { usageSince } from "./utils/tokenUsage.js";
import { toolOriginFromArgs } from "./tool-path.js";
import {
  findRolloutFileByThreadId,
  markLast,
  readSession,
  reasoningSummaryText,
} from "./utils/rollout.js";
import { extractSpawnedAgentId, extractSubagentActivities } from "./utils/subagents.js";
import { rolloutTurnMode } from "./turn-mode.js";
import {
  CHILD_SCOPE_RESET,
  DATA_URL_PATTERN,
  FAILED_TOOL_STATUSES,
  ITEM_COMPLETED_EVENT,
  LS_INTEGRATION,
  LS_INTEGRATION_VERSION,
  MODE_FULL,
  MODE_METADATA,
  MODE_OFF,
  NONZERO_EXIT_SUFFIX,
  OPEN_TURN_END,
  RUN_STATUS_CANCELLED,
  SKILL_SCOPE_RESET,
  SPAWN_AGENT_CALL,
  SUBAGENT_SCOPE_RESET,
  TOOL_END_EVENT_SUFFIX,
  TOOL_ITEM_TYPES,
  TOOL_STATUS_ERROR_PREFIX,
} from "./constants.js";

function formatError(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value || undefined;
  if (isPrimitive(value)) return String(value);

  if (isRecord(value)) {
    const message = typeof value.message === "string" ? value.message : undefined;
    const details =
      typeof value.additional_details === "string" ? value.additional_details : undefined;
    const info = value.codex_error_info;
    const infoText =
      typeof info === "string" ? info : info != null ? JSON.stringify(info) : undefined;
    const parts = [message, details, infoText].filter((part) => part != null && part.length > 0);
    if (parts.length > 0) return parts.join(" — ");
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function mergeMessages(result: AggregateMessage<StandardMessage>[]) {
  return result.reduce<MergedMessage<StandardMessage>[]>(
    (acc, { message, timestamp, tokenCount, subagentThreads }) => {
      const last = acc.length > 0 ? acc[acc.length - 1] : undefined;

      if (!["ai", "user", "system"].includes(message.role) || last?.message.role !== message.role) {
        acc.push({
          message,
          timestamp: { start: timestamp, end: timestamp },
          tokenCount,
          subagentThreads,
        });
        return acc;
      }

      const nextLast = structuredClone(last);
      nextLast.message.content.push(...message.content);
      nextLast.subagentThreads.push(...subagentThreads);
      nextLast.timestamp.start = Math.min(nextLast.timestamp.start, timestamp);
      nextLast.timestamp.end = Math.max(nextLast.timestamp.end, timestamp);
      if (tokenCount != null) nextLast.tokenCount = tokenCount;

      acc[acc.length - 1] = nextLast;
      return acc;
    },
    [],
  );
}

function convertContent(c: Record<string, unknown>): StandardMessage["content"][number] {
  if (c.type === "input_text") return { type: "text", text: c.text };

  if (c.type === "output_text") return { type: "text", text: c.text };

  if (c.type === "text") {
    return { type: "text", text: c.text };
  }

  if (c.type === "input_image") {
    const dataUrl = typeof c.image_url === "string" ? DATA_URL_PATTERN.exec(c.image_url) : null;
    return dataUrl != null
      ? { type: "image", source_type: "base64", mime_type: dataUrl[1], data: dataUrl[2] }
      : { type: "image", source_type: "url", url: c.image_url };
  }

  return { type: "non_standard", value: c };
}

function convertMessage(message: ResponseItemOf<"message">): StandardMessage {
  const role = (() => {
    if (message.role === "developer") return "system";
    if (message.role === "assistant") return "ai";
    return message.role;
  })();

  const content = message.content.map(convertContent);

  return { role, content };
}

function convertFunctionCall(message: ResponseItemOf<"function_call">): StandardMessage {
  const name = message.name;
  const id = message.call_id;
  const args = message.arguments;

  try {
    return {
      role: "ai",
      content: [{ type: "tool_call", name, id, args: JSON.parse(args) }],
    };
  } catch {
    return {
      role: "ai",
      content: [{ type: "tool_call_chunk", name, id, args }],
    };
  }
}

function convertToolOutputPart(part: Record<string, unknown>): StandardMessage["content"][number] {
  const content = convertContent(part);
  return content.type === "text" ? { ...content, text: toolOutputText(content.text) } : content;
}

function convertToolOutput(
  message: ResponseItemOf<"function_call_output"> | ResponseItemOf<"custom_tool_call_output">,
): StandardMessage {
  const content = Array.isArray(message.output)
    ? message.output.filter(isRecord).map(convertToolOutputPart)
    : [{ type: "text", text: toolOutputText(message.output) }];

  return {
    role: "tool",
    content,
    tool_call_id: message.call_id,
  };
}

function convertCustomToolCall(message: ResponseItemOf<"custom_tool_call">): StandardMessage {
  const name = message.name;
  const id = message.call_id;

  return {
    role: "ai",
    content: [{ type: "tool_call", name, id, args: { input: message.input } }],
  };
}

function convertToolSearchCall(message: ResponseItemOf<"tool_search_call">): StandardMessage {
  return {
    role: "ai",
    content: [
      {
        type: "tool_call",
        name: message.type,
        id: message.call_id,
        args: message.arguments,
      },
    ],
  };
}

function convertToolSearchOutput(message: ResponseItemOf<"tool_search_output">): StandardMessage {
  const text = toolOutputText(message.tools);
  return {
    role: "tool",
    content: [{ type: "text", text }],
    tool_call_id: message.call_id,
  };
}

function convertReasoning(message: ResponseItemOf<"reasoning">): StandardMessage | undefined {
  // Only include reasoning if it has non-encrypted content
  if (!message.content?.length && !message.summary?.length) return undefined;
  const { type: _, content: reasoningRaw, encrypted_content: _encrypted, ...extras } = message;

  const reasoning = message.content?.length
    ? typeof message.content === "string"
      ? message.content
      : JSON.stringify(message.content)
    : reasoningSummaryText(message.summary) || undefined;

  return {
    role: "ai",
    content: [{ type: "reasoning", reasoning, extras }],
  };
}

function convertAgentMessage(
  message: ResponseItemOf<"agent_message">,
): StandardMessage | undefined {
  const content = message.content
    .filter((part) => part.type !== "encrypted_content")
    .map(convertContent);
  return content.length > 0 ? { role: "user", content } : undefined;
}

function convertHostedToolCall(
  message:
    | ResponseItemOf<"local_shell_call">
    | ResponseItemOf<"web_search_call">
    | ResponseItemOf<"image_generation_call">,
): StandardMessage {
  const id = message.type === "local_shell_call" ? message.call_id : message.id;
  const args =
    message.type === "image_generation_call"
      ? { revised_prompt: message.revised_prompt }
      : message.action;
  return { role: "ai", content: [{ type: "tool_call", name: message.type, id, args }] };
}

function convertItem(message: ResponseItem): StandardMessage | undefined {
  if (message.type === "message") return convertMessage(message);
  if (message.type === "function_call") return convertFunctionCall(message);
  if (message.type === "function_call_output") return convertToolOutput(message);
  if (message.type === "custom_tool_call") return convertCustomToolCall(message);
  if (message.type === "custom_tool_call_output") return convertToolOutput(message);
  if (message.type === "tool_search_call") return convertToolSearchCall(message);
  if (message.type === "tool_search_output") return convertToolSearchOutput(message);
  if (message.type === "reasoning") return convertReasoning(message);
  if (message.type === "agent_message") return convertAgentMessage(message);
  if (
    message.type === "local_shell_call" ||
    message.type === "web_search_call" ||
    message.type === "image_generation_call"
  ) {
    return convertHostedToolCall(message);
  }
  return undefined;
}

function convertToStandardMessages(messages: AggregateMessage<ResponseItem>[]) {
  return messages.flatMap(({ message, ...rest }): AggregateMessage<StandardMessage>[] => {
    const converted = convertItem(message);
    return converted == null ? [] : [{ message: converted, ...rest }];
  });
}

function buildChildRunMetadata(
  options: CodingAgentMetadataOptions,
  reset: Record<string, undefined> = CHILD_SCOPE_RESET,
): Record<string, unknown> {
  return Object.assign(buildCodingAgentMetadata(options), reset);
}

function getUsageMetadata(counts: TokenCount | undefined): Record<string, unknown> | undefined {
  if (counts == null || Object.values(counts ?? {}).every((value) => value == null)) {
    return undefined;
  }

  return {
    input_tokens: counts.input_tokens,
    output_tokens: counts.output_tokens,
    total_tokens: counts.total_tokens,
    input_token_details: { cache_read: counts.cached_input_tokens },
    output_token_details: { reasoning: counts.reasoning_output_tokens },
  };
}

function getSystemMessage(
  session: Session | undefined,
  task: Task | undefined,
): AggregateMessage<StandardMessage>[] {
  if (session?.base_instructions == null || task?.turnId == null) {
    return [];
  }

  return [
    {
      message: {
        role: "system",
        content: [{ type: "text", text: session.base_instructions }],
      },
      timestamp: task.turnId.timestamp,
      tokenCount: undefined,
      subagentThreads: [],
    },
  ];
}

export function combinedTurnMode(nativeMode: TurnMode, privacyMode?: TurnMode): TurnMode {
  return nativeMode === MODE_OFF || privacyMode === MODE_OFF
    ? MODE_OFF
    : privacyMode === MODE_METADATA || nativeMode === MODE_METADATA
      ? MODE_METADATA
      : MODE_FULL;
}

async function resolveTurnMode(
  task: Task,
  sessionMeta: Session | undefined,
  privacyTurnId: string | undefined,
  request: TurnRequest,
): Promise<TurnMode> {
  const nativeMode = sessionMeta?.session_id
    ? await rolloutTurnMode(request.rolloutFile, sessionMeta.session_id, privacyTurnId)
    : MODE_METADATA;
  const mode = combinedTurnMode(nativeMode, request.options.privacyMode);
  // Persist launch inheritance even when master-off evidence skips this turn.
  for (const child of task.subagentThreads) {
    try {
      await inheritThreadMode(defaultPrivacyPath(), child, mode);
    } catch {
      /* Corrupt/unwritable policy is resolved metadata-only by child uploads. */
    }
  }
  return mode;
}

function turnMetadata(
  task: Task,
  sessionMeta: Session | undefined,
  options: TraceConversionOptions,
): TurnMetadata {
  // Codex turn-context carries the workspace + policy details for this turn.
  const cwd =
    (typeof task.context?.cwd === "string" ? task.context.cwd : undefined) ?? sessionMeta?.cwd;

  const sandboxType = (() => {
    const policy = task.context?.sandbox_policy;
    if (typeof policy === "string") return policy;
    if (policy != null && typeof policy === "object") {
      const type = (policy as { type?: unknown }).type;
      if (typeof type === "string") return type;
    }
    return undefined;
  })();

  const approvalPolicy = (() => {
    const policy = task.context?.approval_policy;
    if (typeof policy === "string") return policy;
    if (policy != null) return JSON.stringify(policy);
    return undefined;
  })();

  const isSubagent = sessionMeta?.is_subagent === true;

  // Subagents are separate rollouts; group under the parent thread, not their own.
  const conversationThreadId =
    (isSubagent ? sessionMeta?.parent_thread_id : undefined) ?? sessionMeta?.session_id;

  // coding-agent-v1 base contract, stamped onto every run below.
  const metadataBase = {
    ...options.metadata,
    ...omitKey(task.context, "approval_policy"),
    ...(cwd === undefined ? {} : { cwd }),
    ...(sandboxType === undefined ? {} : { sandbox_type: sandboxType }),
  };
  const metadataContext: MetadataContext = {
    integration: LS_INTEGRATION,
    integrationVersion: LS_INTEGRATION_VERSION,
    runtimeVersion: sessionMeta?.cli_version,
    threadId: conversationThreadId ?? "",
    turnId: task.turnId?.id,
    turnNumber: task.turnNumber,
    agentType: isSubagent ? ("subagent" as const) : ("root" as const),
  };

  return { metadataContext, metadataBase, isSubagent, approvalPolicy, cwd };
}

function parentProviderMetadata(task: Task, sessionMeta: Session | undefined) {
  return {
    codex_cli_version: sessionMeta?.cli_version,
    ls_message_format: "anthropic",
    // Non-reserved key: backend auto-aggregates child llm usage into the
    // parent, so usage_metadata here would double-count.
    ls_raw_aggregated_usage: getUsageMetadata(
      usageSince(task.tokenCount?.total_token_usage, task.startTokenTotal),
    ),
  };
}

function createParentRun(
  draft: TurnDraft,
  user: AggregateMessage<StandardMessage> | undefined,
  agent: MergedMessage<StandardMessage>[],
): RunTree {
  const { task, sessionMeta, isSubagent, approvalPolicy, metadataContext, metadataBase } = draft;
  const { mode, parentStartTime } = draft;
  const options = draft.request.options;
  const parentEndTime = task.abortedAt ?? agent.at(-1)?.timestamp.end ?? parentStartTime;

  // Scope-restricted keys: approval_policy on root only, ls_subagent_* on
  // subagent only. Set undefined elsewhere to override inherited values.
  const parentMetadata: CodingAgentMetadataOptions = {
    ...metadataContext,
    runType: task.isErrorInterrupt ? "interrupted" : "root",
    approvalPolicy: isSubagent ? undefined : approvalPolicy,
    subagentId: isSubagent ? sessionMeta?.session_id : undefined,
    subagentType: isSubagent ? (sessionMeta?.agent_role ?? sessionMeta?.agent_nickname) : undefined,
    providerMetadata: parentProviderMetadata(task, sessionMeta),
    base: {
      ...metadataBase,
      ...(task.isErrorInterrupt ? { ls_is_error_interrupt: true } : {}),
    },
  };
  const parentConfig: RunTreeConfig = {
    id: options.nextRunId(),
    name: "openai.codex",
    client: options.client,
    project_name: options.projectName,
    run_type: "chain",
    replicas: options.replicas,
    inputs: { messages: user != null ? [user.message] : [] },
    outputs: { messages: agent.map((i) => i.message) },
    error: task.error,
    start_time: parentStartTime,
    end_time: parentEndTime,
    extra: {
      metadata: Object.assign(
        buildCodingAgentMetadata(parentMetadata),
        isSubagent ? SUBAGENT_SCOPE_RESET : {},
      ),
    },
  };
  const parent = createRunTree(parentConfig, mode, options.parentRunTree);
  // A user stop is a deliberate cancel, not a paused run. Set on the tree
  // directly so it works before and after langsmith's RunTree knows `status`.
  if (task.isErrorInterrupt) Object.assign(parent, { status: RUN_STATUS_CANCELLED });

  options.captureRun(parent, mode, parentMetadata);
  return parent;
}

function modelSpans(fullMessages: MergedMessage<StandardMessage>[]): ModelSpan[] {
  const aiMessageIndicies = fullMessages.reduce<number[]>((acc, item, idx) => {
    if (item.message.role === "ai") acc.push(idx);
    return acc;
  }, []);

  return aiMessageIndicies.map((start) => {
    const targetList = Array.from({ length: start + 1 })
      .fill(null)
      .concat(fullMessages.slice(start + 1));

    const nonToolIdx = targetList.findIndex((i, idx) => {
      const value = i as { message: StandardMessage } | null;
      if (value == null) return false;
      const next = targetList[idx + 1] as { message: StandardMessage } | undefined;
      if (value.message.role === "system" && next?.message.role === "tool") return false;
      return value?.message.role !== "tool";
    });

    if (nonToolIdx > start) {
      return { start, length: nonToolIdx - start };
    }
    return { start, length: fullMessages.length - start };
  });
}

function postSubagentThread(context: TurnRunContext, subagentThread: string) {
  if (context.postedSubagentThreads.has(subagentThread)) return;
  context.postedSubagentThreads.add(subagentThread);

  const subagentFile = findRolloutFileByThreadId(context.request.rolloutFile, subagentThread);
  if (subagentFile == null) return;

  let lastEvent: { payload: { turn_id: string } } | undefined;
  for (const event of readSession(subagentFile)) {
    if (event.type === "event_msg" && event.payload.turn_id != null)
      lastEvent = event as { payload: { turn_id: string } };
  }

  const input = { transcript_path: subagentFile, turn_id: lastEvent?.payload.turn_id ?? null };
  const options = { ...context.request.options, parentRunTree: context.parent };
  const nativeMode = inheritedTurnMode(defaultPrivacyPath(), subagentThread) ?? context.mode;
  const mode = combinedTurnMode(nativeMode, options.privacyMode);
  const seenTurnIds = new Set<string>();
  for (const { task, sessionMeta, completedTurnId } of completedTurns(input)) {
    if (completedTurnId == null || !seenTurnIds.has(completedTurnId)) {
      postTurn(task, sessionMeta, mode, { rolloutFile: subagentFile, options });
    }
    if (completedTurnId != null) seenTurnIds.add(completedTurnId);
  }
}

function postModelRun(
  context: TurnRunContext,
  fullMessages: MergedMessage<StandardMessage>[],
  output: ModelSpan,
) {
  const { task, sessionMeta, metadataContext, childMetadataBase, mode, parent } = context;
  const { parentStartTime } = context;
  const options = context.request.options;
  const inputMessages = fullMessages.slice(0, output.start);
  const aiMessage = fullMessages.slice(output.start, output.start + 1);
  const toolMessages = fullMessages.slice(output.start + 1, output.start + output.length);

  // Span the LLM from the prior message to its response, not its own instant.
  const outputStartTime =
    inputMessages.at(-1)?.timestamp.end ?? aiMessage.at(0)?.timestamp.start ?? parentStartTime;
  const outputEndTime = Math.max(
    aiMessage.at(-1)?.timestamp.end ?? outputStartTime,
    outputStartTime,
  );

  const tokenCounts = findLast(
    [...aiMessage, ...toolMessages],
    (i) => i.tokenCount != null,
  )?.tokenCount;
  const subagentThreads = findLast(
    aiMessage,
    (message) => message.subagentThreads.length > 0,
  )?.subagentThreads;

  const llmMetadata: CodingAgentMetadataOptions = {
    ...metadataContext,
    runType: "llm",
    clearSubagent: true,
    modelName: typeof task.context?.model === "string" ? task.context.model : undefined,
    usageMetadata: getUsageMetadata(tokenCounts),
    providerMetadata: {
      ls_model_type: "chat",
      ls_provider: sessionMeta?.model_provider ?? undefined,
      ls_invocation_params: task.context,
    },
    base: childMetadataBase,
  };
  const llmChild = createRunTree(
    {
      id: options.nextRunId(),
      name: "openai.codex.turn",
      run_type: "llm",
      start_time: outputStartTime,
      end_time: outputEndTime,
      inputs: { messages: inputMessages.map((i) => i.message) },
      outputs: { messages: aiMessage.map((i) => i.message) },
      extra: {
        metadata: buildChildRunMetadata(llmMetadata),
      },
    },
    mode,
    parent,
  );
  options.captureRun(llmChild, mode, llmMetadata);

  return { aiMessage, toolMessages, subagentThreads };
}

function postSkillRuns(
  context: TurnRunContext,
  skillNames: string[],
  window: TimeWindow,
  success: boolean,
) {
  const { metadataContext, childMetadataBase, mode, parent } = context;
  const { min, max } = window;
  const options = context.request.options;
  for (const skillName of skillNames) {
    const skillMetadata: CodingAgentMetadataOptions = {
      ...metadataContext,
      runType: "tool",
      clearSubagent: true,
      skillName,
      base: childMetadataBase,
    };
    const skillRun = createRunTree(
      {
        id: options.nextRunId(),
        name: "Skill",
        run_type: "tool",
        // Only the call's own window is known, not when each read ran inside it.
        start_time: min,
        end_time: max,
        // Wrapped like every other tool run, so one JSON path fits every harness.
        inputs: { input: { skill: skillName } },
        // The rollout never shows the skill's own result, only the read's.
        outputs: { output: { commandName: skillName, success } },
        extra: {
          metadata: buildChildRunMetadata(skillMetadata, SKILL_SCOPE_RESET),
        },
      },
      mode,
      parent,
    );
    options.captureRun(skillRun, mode, skillMetadata);
  }
}

function postToolRuns(
  context: TurnRunContext,
  aiMessage: MergedMessage<StandardMessage>[],
  toolMessages: MergedMessage<StandardMessage>[],
) {
  const { task, sessionMeta, metadataContext, childMetadataBase, mode, parent } = context;
  const options = context.request.options;
  for (const toolMessage of toolMessages) {
    if (toolMessage.message.role !== "tool") continue;
    const toolCallId =
      typeof toolMessage.message.tool_call_id === "string"
        ? toolMessage.message.tool_call_id
        : undefined;

    const msgToolCall = aiMessage
      .at(0)
      ?.message.content.find((c) => c.type === "tool_call" && c.id === toolCallId);

    // Ignore tool calls that don't have a tool call id
    if (toolCallId == null || msgToolCall == null) continue;

    const toolCall = task.toolCalls?.[toolCallId] ?? {
      error: undefined,
      timings: [],
      outputs: {},
    };

    // Span the tool from its call to its output (begin/end events if present).
    const callTime = aiMessage.at(0)?.timestamp.start;
    const min = Math.min(
      toolMessage.timestamp.start,
      ...(callTime != null ? [callTime] : []),
      ...toolCall.timings,
    );
    const max = Math.max(toolMessage.timestamp.end, ...toolCall.timings);

    const nativeToolName = typeof msgToolCall.name === "string" ? msgToolCall.name : undefined;
    const runName = nativeToolName ?? "openai.codex.tool";

    const skillNames = skillNamesFromToolCall(nativeToolName, msgToolCall.args);

    const toolMetadata: CodingAgentMetadataOptions = {
      ...metadataContext,
      runType: "tool",
      clearSubagent: true,
      modelName: typeof task.context?.model === "string" ? task.context.model : undefined,
      ...(nativeToolName == null ? {} : { toolName: nativeToolName, runName }),
      providerMetadata: {
        ls_model_type: "chat",
        ls_provider: sessionMeta?.model_provider ?? undefined,
        ls_invocation_params: task.context,
      },
      base: toolMetadataBase(context, msgToolCall.args),
    };
    const sequentialId = options.nextRunId();
    const toolRun = createRunTree(
      {
        id: options.toolRunId?.(toolCallId) ?? sequentialId,
        name: runName,
        run_type: "tool",
        start_time: min,
        end_time: max,
        inputs: { input: msgToolCall.args },
        outputs: { ...toolCall.outputs, messages: [toolMessage.message] },
        error: toolCall.error,
        extra: {
          metadata: buildChildRunMetadata(toolMetadata),
        },
      },
      mode,
      parent,
    );
    options.captureRun(toolRun, mode, toolMetadata);

    const text = toolMessage.message.content.find((c) => c.type === "text")?.text;
    const succeeded =
      toolCall.error == null && !(typeof text === "string" && NONZERO_EXIT_SUFFIX.test(text));
    postSkillRuns(context, skillNames, { min, max }, succeeded);
  }
}

function postModelAndToolRuns(
  context: TurnRunContext,
  messages: AggregateMessage<StandardMessage>[],
) {
  const fullMessages = mergeMessages([
    ...getSystemMessage(context.sessionMeta, context.task),
    ...messages,
  ]);

  const readSkills = new Set(
    fullMessages.flatMap(({ message }) =>
      message.role === "ai"
        ? message.content
            .filter((c) => c.type === "tool_call")
            .flatMap((c) =>
              skillNamesFromToolCall(typeof c.name === "string" ? c.name : undefined, c.args),
            )
        : [],
    ),
  );
  const typed = context.task.typedSkills.filter((name) => !readSkills.has(name));
  const start = context.parentStartTime;
  postSkillRuns(context, typed, { min: start, max: start }, true);

  for (const output of modelSpans(fullMessages)) {
    const { aiMessage, toolMessages, subagentThreads } = postModelRun(
      context,
      fullMessages,
      output,
    );
    postToolRuns(context, aiMessage, toolMessages);

    for (const subagentThread of subagentThreads ?? []) {
      postSubagentThread(context, subagentThread);
    }
  }
}

export function postTurn(
  task: Task,
  sessionMeta: Session | undefined,
  mode: TurnMode,
  request: TurnRequest,
) {
  if (mode === MODE_OFF) return;
  const fallbackTime = Date.now();

  const messages = convertToStandardMessages(task.messages);
  const userIndex = userMessageIndex(task);

  const user =
    userIndex != null
      ? convertToStandardMessages(task.messages.slice(userIndex, userIndex + 1)).at(0)
      : undefined;

  const agent = mergeMessages(
    userIndex != null ? convertToStandardMessages(task.messages.slice(userIndex + 1)) : messages,
  );
  if (
    user == null &&
    task.error == null &&
    task.subagentThreads.length === 0 &&
    agent.every(({ message }) => message.role === "system")
  ) {
    return;
  }

  const parentStartTime = task.turnId?.timestamp ?? fallbackTime;

  const unattributed = turnMetadata(task, sessionMeta, request.options);
  const attributor = mode === MODE_FULL ? request.options.attributor : undefined;
  const origins = attributor ? toolOrigins(messages, unattributed.cwd) : [];
  const draft: TurnDraft = {
    ...unattributed,
    metadataBase:
      attributor?.turnMetadata(unattributed.metadataBase, unattributed.cwd, origins) ??
      unattributed.metadataBase,
    task,
    sessionMeta,
    request,
    mode,
    parentStartTime,
  };
  const context: TurnRunContext = {
    ...draft,
    childMetadataBase: childBase(draft.metadataBase, draft),
    unattributedChildBase: childBase(unattributed.metadataBase, draft),
    parent: createParentRun(draft, user, agent),
    postedSubagentThreads: new Set<string>(),
  };

  if (!task.isReviewResult) postModelAndToolRuns(context, messages);

  // Canonical activity records can arrive without a matching response item.
  for (const subagentThread of task.subagentThreads) {
    postSubagentThread(context, subagentThread);
  }
}

function userMessageIndex(task: Task): number | undefined {
  if (task.userMessageIndex != null || task.context != null) return task.userMessageIndex;
  const index = task.messages.findIndex(({ message }) => isUserInput(message));
  return index === -1 ? undefined : index;
}

function isUserInput(item: ResponseItem): boolean {
  return (item.type === "message" && item.role === "user") || item.type === "agent_message";
}

function childBase(base: Record<string, unknown>, draft: TurnDraft): Record<string, unknown> {
  return draft.mode === MODE_FULL
    ? {
        ...base,
        ...omitKey(
          parentProviderMetadata(draft.task, draft.sessionMeta),
          "ls_raw_aggregated_usage",
        ),
      }
    : base;
}

function toolOrigins(
  messages: AggregateMessage<StandardMessage>[],
  cwd: string | undefined,
): ReconstructionToolOrigin[] {
  return messages.flatMap(({ message }) =>
    message.role === "ai"
      ? message.content
          .filter((c) => c.type === "tool_call")
          .map((c) => toolOriginFromArgs(c.args, cwd))
      : [],
  );
}

function toolMetadataBase(context: TurnRunContext, args: unknown): Record<string, unknown> {
  const attributor = context.mode === MODE_FULL ? context.request.options.attributor : undefined;
  if (!attributor) return context.childMetadataBase;
  const origin = toolOriginFromArgs(args, context.cwd);
  return (
    attributor.toolMetadata(context.unattributedChildBase, origin) ?? context.childMetadataBase
  );
}

function createTask(): Task {
  return {
    turnId: undefined,
    turnNumber: undefined,
    messages: [],
    userMessageIndex: undefined,
    context: undefined,
    tokenCount: undefined,
    startTokenTotal: undefined,
    error: undefined,
    isErrorInterrupt: false,
    abortedAt: undefined,
    isReviewResult: false,
    typedSkills: [],
    subagentThreads: [],
    toolCalls: {},
  };
}

function recordSubagentThread(walk: RolloutWalk, task: Task, threadId: string, callId?: string) {
  if (!task.subagentThreads.includes(threadId)) task.subagentThreads.push(threadId);

  if (callId == null) return;
  const message = walk.spawnAgentMessages.get(callId);
  if (message != null && !message.subagentThreads.includes(threadId)) {
    message.subagentThreads.push(threadId);
  }
}

function readSessionMeta(payload: SessionMetaPayload): Session {
  // Subagent threads carry `source.subagent.thread_spawn`; roots use "cli".
  const source = payload.source;
  const threadSpawn =
    source != null && typeof source === "object" && "subagent" in source
      ? (source as SubagentSource).subagent?.thread_spawn
      : undefined;

  const isSubagent =
    threadSpawn != null ||
    (payload.thread_source === "subagent" && typeof payload.parent_thread_id === "string");

  return {
    session_id: payload.id,
    model_provider: payload.model_provider ?? undefined,
    base_instructions: payload.base_instructions?.text,
    cli_version: payload.cli_version,
    cwd: payload.cwd,
    is_subagent: isSubagent,
    parent_thread_id: threadSpawn?.parent_thread_id ?? payload.parent_thread_id ?? undefined,
    agent_role: threadSpawn?.agent_role ?? payload.agent_role ?? undefined,
    agent_nickname: threadSpawn?.agent_nickname ?? payload.agent_nickname ?? undefined,
  };
}

function recordResponseItem(walk: RolloutWalk, item: ResponseItem, timestamp: string) {
  walk.task ??= createTask();
  const task = walk.task;
  if (isReviewResult(item)) task.isReviewResult = true;
  for (const name of typedSkillNames(item)) {
    if (!task.typedSkills.includes(name)) task.typedSkills.push(name);
  }
  const payload = withoutCodexMarkup(item);
  if (payload == null) return;
  const message = {
    timestamp: Date.parse(timestamp),
    message: payload,
    tokenCount: undefined,
    subagentThreads: [],
  };
  task.messages.push(message);

  // multi_agent_v1 discovery: attach the child id from spawn_agent's output.
  if (payload.type === "function_call" && payload.name === SPAWN_AGENT_CALL) {
    walk.spawnAgentMessages.set(payload.call_id, message);
  } else if (
    payload.type === "function_call_output" &&
    walk.spawnAgentMessages.has(payload.call_id)
  ) {
    const childId = extractSpawnedAgentId(payload.output);
    if (childId != null) recordSubagentThread(walk, task, childId, payload.call_id);
  }

  // Only capture the user message after we retrieved to turn context,
  // since <environment_context /> is being sent as user message
  if (task.context != null && task.userMessageIndex == null && isUserInput(payload)) {
    task.userMessageIndex = task.messages.length - 1;
  }
}

function toolCallEntry(task: Task, callId: string) {
  task.toolCalls[callId] ??= { error: undefined, timings: [], outputs: {} };
  return task.toolCalls[callId];
}

function recordToolCallEnd(
  toolCall: ToolCallRecord,
  payload: Record<string, unknown>,
  outputs: Record<string, unknown>,
) {
  // attempt to find an error message
  if (FAILED_TOOL_STATUSES.includes(payload.status)) {
    const stdout = (() => {
      if (typeof payload.aggregated_output === "string") {
        return payload.aggregated_output || undefined;
      }

      const bestEffort = [payload.stdout, payload.stderr].filter(Boolean).join("\n");
      if (!bestEffort) return undefined;
      return bestEffort;
    })();

    const exitCode = (() => {
      if (typeof payload.exit_code === "number") return `Exit code: ${payload.exit_code}`;
      return undefined;
    })();

    const error = payload.error ?? payload.codex_error_info ?? stdout ?? exitCode;
    toolCall.error =
      error != null ? (isPrimitive(error) ? String(error) : JSON.stringify(error)) : undefined;
  }

  Object.assign(toolCall.outputs, outputs);
}

function recordToolCallEvent(task: Task, payload: EventMsgPayload, eventTime: number) {
  const toolCall = toolCallEntry(task, payload.call_id as string);
  toolCall.timings.push(eventTime);

  if (payload.type.endsWith(TOOL_END_EVENT_SUFFIX)) {
    const outputs: Record<string, unknown> = { ...payload };
    delete outputs.call_id;
    delete outputs.turn_id;
    delete outputs.type;

    recordToolCallEnd(toolCall, payload, outputs);
  }
}

function recordToolItem(task: Task, item: Record<string, unknown>, eventTime: number) {
  const toolCall = toolCallEntry(task, item.id as string);
  toolCall.timings.push(eventTime);

  const outputs: Record<string, unknown> = { ...item };
  delete outputs.id;
  delete outputs.type;

  recordToolCallEnd(toolCall, item, outputs);
  if (FAILED_TOOL_STATUSES.includes(item.status)) {
    toolCall.error =
      toolItemErrorText(item) ?? toolCall.error ?? `${TOOL_STATUS_ERROR_PREFIX}${item.status}`;
  }
}

function toolItemErrorText(item: Record<string, unknown>) {
  if (isRecord(item.error) && typeof item.error.message === "string") return item.error.message;
  if (!isRecord(item.result) || !Array.isArray(item.result.content)) return undefined;
  const text = item.result.content
    .filter((part) => isRecord(part) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
  return text || undefined;
}

function recordTurnError(task: Task, payload: EventMsgPayload) {
  if (payload.type === "stream_error") {
    task.error = formatError(payload);
  }

  if (payload.type === "task_complete" || payload.type === "turn_complete") {
    task.error = formatError(payload.error);
  }

  if (payload.type === "turn_aborted") {
    const explicitError = formatError(payload.error);
    if (explicitError != null) {
      task.error = explicitError;
    } else if (task.error == null && payload.reason !== "review_ended") {
      const interrupted = payload.reason === "interrupted";
      task.isErrorInterrupt = interrupted;
      task.error = interrupted ? "Turn interrupted" : `Turn aborted: ${payload.reason}`;
    }
  }
}

function recordEventMessage(walk: RolloutWalk, payload: EventMsgPayload, eventTime: number) {
  if (payload.type === "task_started") {
    // TODO: should we try to flush?
    walk.task = createTask();
    walk.turnNumber += 1;
    walk.task.turnId = { id: payload.turn_id, timestamp: eventTime };
    walk.task.turnNumber = walk.turnNumber;
    walk.task.startTokenTotal = walk.sessionTokenTotal;
  }

  if (typeof payload.call_id === "string") {
    walk.task ??= createTask();
    recordToolCallEvent(walk.task, payload, eventTime);
  }

  if (
    payload.type === ITEM_COMPLETED_EVENT &&
    isRecord(payload.item) &&
    TOOL_ITEM_TYPES.includes(payload.item.type)
  ) {
    walk.task ??= createTask();
    recordToolItem(walk.task, payload.item, eventTime);
  }

  if (payload.type === "token_count" && payload.info != null) {
    walk.task ??= createTask();
    const task = walk.task;

    // Token count is usually sent after LLM finishes, so we attach the token count to last response item
    const usage = payload.info.last_token_usage;
    const last = task?.messages.at(-1);
    if (last != null && (usage?.input_tokens || usage?.output_tokens)) last.tokenCount = usage;

    // Also update last message as well
    task.tokenCount = payload.info;
    walk.sessionTokenTotal = payload.info.total_token_usage;
  }

  for (const activity of extractSubagentActivities(payload)) {
    walk.task ??= createTask();
    recordSubagentThread(walk, walk.task, activity.threadId, activity.callId);
  }

  if (payload.type === "collab_agent_spawn_end" && payload.new_thread_id != null) {
    walk.task ??= createTask();
    recordSubagentThread(walk, walk.task, payload.new_thread_id, payload.call_id);
  }

  if (
    payload.type === "stream_error" ||
    payload.type === "task_complete" ||
    payload.type === "turn_complete" ||
    payload.type === "turn_aborted"
  ) {
    walk.task ??= createTask();
    recordTurnError(walk.task, payload);
    if (payload.type === "turn_aborted") walk.task.abortedAt = eventTime;
  }
}

function endsTurn(walk: RolloutWalk, payload: EventMsgPayload, closeOpenTurn: boolean): boolean {
  return (
    payload.type === "task_complete" ||
    payload.type === "turn_complete" ||
    payload.type === "turn_aborted" ||
    (walk.task != null && closeOpenTurn)
  );
}

function* rolloutEvents(input: TraceInput): Generator<LineSchema> {
  let last: LineSchema | undefined;
  for (const event of readSession(input.transcript_path)) {
    last = event;
    yield event;
  }
  if (input.includeOpenTurn && last !== undefined && last.type !== "event_msg") {
    const end: EventMsgLine = {
      timestamp: last.timestamp,
      type: "event_msg",
      payload: { type: OPEN_TURN_END },
    };
    yield end;
  }
}

export function createRolloutWalk(): RolloutWalk {
  return {
    sessionMeta: undefined,
    task: undefined,
    // 1-based native turn index within this thread; incremented per task_started.
    turnNumber: 0,
    // spawn_agent call_id → its AI message, so the child id from the matching
    // function_call_output attaches there.
    spawnAgentMessages: new Map<string, { subagentThreads: string[] }>(),
    sessionTokenTotal: undefined,
  };
}

export function readRolloutLine(
  walk: RolloutWalk,
  { type, payload, timestamp }: LineSchema,
  closeOpenTurn: boolean,
): boolean {
  if (type === "session_meta") walk.sessionMeta = readSessionMeta(payload);

  if (type === "response_item") recordResponseItem(walk, payload, timestamp);

  if (type === "turn_context") {
    walk.task ??= createTask();
    walk.task.context = payload;
  }

  if (type !== "event_msg") return false;
  recordEventMessage(walk, payload, Date.parse(timestamp));
  return endsTurn(walk, payload, closeOpenTurn);
}

export function finishTurn(
  walk: RolloutWalk,
  eventTime: number,
  fallbackTurnId: string | undefined,
): CompletedTurn {
  walk.task ??= createTask();
  const task = walk.task;
  // Delivery may fall back to the Stop ID, but privacy must never assign
  // that current ID to historical content with no native launch evidence.
  const privacyTurnId = task.turnId?.id;
  const completedTurnId = task.turnId?.id ?? fallbackTurnId;
  // Ensure a turn marker for turns completed without a task_started.
  if (task.turnId == null && completedTurnId != null) {
    task.turnId = { id: completedTurnId, timestamp: eventTime };
  }
  if (task.turnNumber == null) {
    walk.turnNumber += 1;
    task.turnNumber = walk.turnNumber;
  }
  walk.task = undefined;
  return { task, sessionMeta: walk.sessionMeta, privacyTurnId, completedTurnId };
}

function* completedTurns(input: TraceInput): Generator<CompletedTurn> {
  const walk = createRolloutWalk();
  for (const [line, isLast] of markLast(rolloutEvents(input))) {
    if (readRolloutLine(walk, line, isLast && input.turn_id != null)) {
      yield finishTurn(walk, Date.parse(line.timestamp), input.turn_id ?? undefined);
    }
  }
}

export async function convertToRunTree(input: TraceInput, options: TraceConversionOptions) {
  const captures: unknown[] = [];
  const request: TurnRequest = {
    rolloutFile: input.transcript_path,
    options: {
      ...options,
      captureRun: (...run) => {
        captures.push(options.captureRun(...run));
      },
    },
  };
  const seenTurnIds = new Set<string>();
  const skipBacklog = options.replayHistory !== true;
  for (const { task, sessionMeta, privacyTurnId, completedTurnId } of completedTurns(input)) {
    const alreadySeen = completedTurnId != null && seenTurnIds.has(completedTurnId);
    const isBacklog = skipBacklog && input.turn_id != null && completedTurnId !== input.turn_id;
    if (!alreadySeen && !isBacklog) {
      const mode = await resolveTurnMode(task, sessionMeta, privacyTurnId, request);
      postTurn(task, sessionMeta, mode, request);
    }
    if (completedTurnId != null) seenTurnIds.add(completedTurnId);
  }
  await Promise.all(captures);
}
