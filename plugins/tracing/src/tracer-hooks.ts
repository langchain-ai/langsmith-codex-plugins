import { launchDetachedWorker } from "@langchain/plugins-base/plugin";
import { createCaptureStore } from "@langchain/plugins-base/storage/capture";
import { sendHookNote, startTracerWorker, tracerPaths } from "@langchain/plugins-base/tracer";
import type { LegacySession } from "@langchain/plugins-base/tracer";
import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { getConfig } from "./config.js";
import {
  CODEX_ARCHIVED_SESSIONS_DIRECTORY,
  CODEX_CONFIG_DIRECTORY,
  CODEX_SESSIONS_DIRECTORY,
  ENGINE_STORAGE_DIRECTORY,
  ENGINE_WORKER_FLAG,
  LS_INTEGRATION,
  MISSING_ROLLOUT_UPDATED_AT,
  MODE_OFF,
  NO_UPLOAD_CREDENTIALS,
  PLUGIN_VERSION,
  MODE_METADATA,
  POST_MODEL_REQUEST_EVENT,
  INTERRUPT_EVENT,
} from "./constants.js";
import { readJobState } from "./job-context.js";
import type { CodexHookInput, HookPayload } from "./models/hook-input.js";
import type { NoteDetails } from "./models/trace-conversion.js";
import type { TurnMode } from "./models/tracing-policy.js";
import { createCodexTranscriptBuilder } from "./tracer-builder.js";
import { engineStorageRoot, runCodexEngineWorker, writerOptions } from "./tracing-engine.js";
import { lockedTurnMode } from "./tracing-policy.js";
import { homeDirectory } from "./utils/home.js";
import { findRolloutInDirectory, readSession } from "./utils/rollout.js";

function payloadFromHook(input: CodexHookInput, tracingMode: TurnMode): HookPayload {
  const payload = {
    time: new Date().toISOString(),
    cwd: input.cwd,
    model: input.model,
    tool_name: input.tool_name,
    kind: input.kind,
    status: input.status,
    token_usage: input.token_usage,
  };
  if (tracingMode === MODE_METADATA) return payload;
  return {
    ...payload,
    prompt: input.prompt,
    tool_input: input.tool_input,
    tool_response: input.tool_response,
    last_assistant_message: input.last_assistant_message,
  };
}

export async function sendTracerNote(input: CodexHookInput): Promise<void> {
  const hookOnlyEvent =
    input.hook_event_name === POST_MODEL_REQUEST_EVENT || input.hook_event_name === INTERRUPT_EVENT;
  if (input.transcript_path && hookOnlyEvent) return;
  const home = homeDirectory();
  const config = await getConfig({ home, cwd: input.cwd, env: process.env });
  const writer = writerOptions(config, engineStorageRoot(home));
  if (!writer || !input.session_id || !input.turn_id) return;
  const paths = tracerPaths(path.join(home, CODEX_CONFIG_DIRECTORY));
  if (!config.enabled && !existsSync(paths.lock)) return;
  let launch: Promise<unknown> | undefined;
  const tracingMode = config.enabled
    ? lockedTurnMode(config, input.session_id, input.turn_id)
    : MODE_OFF;
  const sendsHookPayload = !input.transcript_path && tracingMode !== MODE_OFF;
  if (hookOnlyEvent && !sendsHookPayload) return;
  sendHookNote(
    {
      integration: LS_INTEGRATION,
      event: input.hook_event_name,
      sessionId: input.session_id,
      ...(input.transcript_path ? { transcriptPath: input.transcript_path } : {}),
      tracingMode,
      details: {
        turnId: input.turn_id,
        toolUseId: input.tool_use_id,
        metadata: config.metadata,
        parentHeaders: config.parent_headers,
        ...(sendsHookPayload ? { hookPayload: payloadFromHook(input, tracingMode) } : {}),
      } satisfies NoteDetails,
      writer,
    },
    {
      paths,
      version: PLUGIN_VERSION,
      startWorker: () => {
        if (!config.enabled) return;
        launch = launchDetachedWorker([ENGINE_WORKER_FLAG, input.cwd], {
          storageRoot: paths.folder,
        });
      },
    },
  );
  await launch;
}

function rolloutCwd(transcriptPath: string): string | undefined {
  for (const line of readSession(transcriptPath))
    return line.type === "session_meta" ? line.payload.cwd : undefined;
  return undefined;
}

export async function readLegacySessions(home: string): Promise<LegacySession[]> {
  const jobs = readJobState(home);
  const oldStorage = path.join(home, CODEX_CONFIG_DIRECTORY, ENGINE_STORAGE_DIRECTORY);
  const queued = await createCaptureStore(oldStorage)
    .enumerateSessions(LS_INTEGRATION)
    .catch(() => []);
  const sessionsFolder = path.join(home, CODEX_CONFIG_DIRECTORY, CODEX_SESSIONS_DIRECTORY);
  const archiveFolder = path.join(home, CODEX_CONFIG_DIRECTORY, CODEX_ARCHIVED_SESSIONS_DIRECTORY);
  const queuedIds = queued.map((s) => s.sessionId);
  const sessions: LegacySession[] = [];
  for (const sessionId of new Set([...Object.keys(jobs), ...queuedIds])) {
    const transcriptPath = findRolloutInDirectory(sessionsFolder, sessionId);
    if (transcriptPath === undefined && !queuedIds.includes(sessionId)) continue;
    const job = Object.hasOwn(jobs, sessionId) ? jobs[sessionId] : undefined;
    const context = Object.values(job?.queued_jobs ?? {}).at(-1);
    let cwd = context?.cwd;
    if (cwd === undefined && transcriptPath !== undefined) cwd = rolloutCwd(transcriptPath);
    if (cwd === undefined && transcriptPath === undefined) {
      const archive = findRolloutInDirectory(archiveFolder, sessionId);
      if (archive !== undefined) {
        try {
          cwd = rolloutCwd(archive);
          if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
            throw new Error("Archived Codex transcript has no absolute workspace path");
          }
        } catch (error) {
          sessions.push({
            sessionId,
            transcriptPath: "",
            updatedAt: MISSING_ROLLOUT_UPDATED_AT,
            writer: NO_UPLOAD_CREDENTIALS,
            recover: () => Promise.reject(error),
          });
          continue;
        }
      }
    }
    cwd ??= home;
    const config = await getConfig({ home, cwd, env: process.env });
    const writer = writerOptions({ ...config, ...context }, engineStorageRoot(home));
    if (writer === undefined) continue;
    const updatedAt =
      transcriptPath === undefined
        ? MISSING_ROLLOUT_UPDATED_AT
        : job
          ? Date.parse(job.updated)
          : statSync(transcriptPath).mtimeMs;
    const recover = () => runCodexEngineWorker(sessionId, cwd, oldStorage);
    sessions.push({ sessionId, transcriptPath: transcriptPath ?? "", updatedAt, writer, recover });
  }
  return sessions;
}

export async function runTracerWorker(cwd: string): Promise<void> {
  const home = homeDirectory();
  const legacySessions = await readLegacySessions(home);
  const config = await getConfig({ home, cwd, env: process.env });
  await startTracerWorker({
    agentStateFolder: path.join(home, CODEX_CONFIG_DIRECTORY),
    integration: LS_INTEGRATION,
    version: PLUGIN_VERSION,
    credentials: writerOptions(config, engineStorageRoot(home)) ?? NO_UPLOAD_CREDENTIALS,
    createBuilder: createCodexTranscriptBuilder,
    readLegacySessions: () => legacySessions,
  });
}
