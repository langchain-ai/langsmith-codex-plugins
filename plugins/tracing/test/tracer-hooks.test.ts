import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PositionedHookNote } from "@langchain/plugins-base/tracer";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@langchain/plugins-base/plugin", async (original) => ({
  ...(await original<typeof import("@langchain/plugins-base/plugin")>()),
  launchDetachedWorker: vi.fn(async () => 1),
  openPluginSession: vi.fn(() => ({ session: { drain: async () => "drained" } })),
}));

import { launchDetachedWorker, openPluginSession } from "@langchain/plugins-base/plugin";
import { createCaptureStore } from "@langchain/plugins-base/storage/capture";
import { saveJobContext } from "../src/job-context.js";
import { readLegacySessions, sendTracerNote } from "../src/tracer-hooks.js";
import { contextSourceRef, transcriptSourceRef } from "../src/tracing-engine-locator.js";
import { handlePromptSubmit } from "../src/user-prompt-submit.js";

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), "codex-tracer-hooks-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("TRACE_TO_LANGSMITH", "true");
  vi.stubEnv("LANGSMITH_CODEX_API_KEY", "test-key");
  vi.stubEnv("LANGSMITH_CODEX_NOTICE_COOLDOWN", "off");
});

async function prompt(turnId: string, text: string): Promise<PositionedHookNote> {
  const input = {
    session_id: "thread",
    turn_id: turnId,
    cwd: home,
    prompt: text,
    transcript_path: join(home, "rollout.jsonl"),
    hook_event_name: "UserPromptSubmit" as const,
  };
  await handlePromptSubmit(input);
  await sendTracerNote(input);
  const notes = await fs.readFile(join(home, ".codex", "langsmith_plugins_base", "notes.jsonl"));
  return JSON.parse(String(notes).trim().split("\n").at(-1)!);
}

it("keeps a mute command's own turn at the mode it had before the command", async () => {
  const command = await prompt("t1", "langsmith-tracing:mute");
  const next = await prompt("t2", "next");

  expect(command).toMatchObject({ event: "UserPromptSubmit", sessionId: "thread" });
  expect(command.details).toMatchObject({ turnId: "t1" });
  expect([command.tracingMode, next.tracingMode]).toEqual(["full", "metadata"]);
});

it("tells a running worker a turn is off once tracing is turned off, without starting one", async () => {
  vi.stubEnv("TRACE_TO_LANGSMITH", "false");
  const folder = join(home, ".codex", "langsmith_plugins_base");
  await fs.mkdir(folder, { recursive: true });
  const input = {
    session_id: "thread",
    turn_id: "t1",
    cwd: home,
    prompt: "hi",
    transcript_path: join(home, "rollout.jsonl"),
    hook_event_name: "UserPromptSubmit" as const,
  };
  await sendTracerNote(input);
  await expect(fs.access(join(folder, "notes.jsonl"))).rejects.toThrow();

  await fs.writeFile(join(folder, "tracer.lock"), JSON.stringify({ pid: process.pid }));
  await sendTracerNote(input);
  const notes = String(await fs.readFile(join(folder, "notes.jsonl")))
    .trim()
    .split("\n");
  const hookNotes = notes.map((line) => JSON.parse(line)).filter((note) => note.event);
  expect(hookNotes.map((note) => note.tracingMode)).toEqual(["off"]);
  expect(launchDetachedWorker).not.toHaveBeenCalled();
});

it("puts what the hooks carried in the note only when Codex keeps no rollout and the turn is traced in full", async () => {
  const folder = join(home, ".codex", "langsmith_plugins_base");
  const input = {
    session_id: "thread",
    turn_id: "t1",
    cwd: home,
    prompt: "hi",
    transcript_path: null,
    hook_event_name: "UserPromptSubmit" as const,
  };
  await sendTracerNote(input);
  await handlePromptSubmit({ ...input, turn_id: "t2" });
  await sendTracerNote({ ...input, turn_id: "t2" });
  await sendTracerNote({ ...input, turn_id: "t2", transcript_path: join(home, "rollout.jsonl") });
  vi.stubEnv("TRACE_TO_LANGSMITH", "false");
  await fs.writeFile(join(folder, "tracer.lock"), JSON.stringify({ pid: process.pid }));
  await sendTracerNote(input);

  const notes = String(await fs.readFile(join(folder, "notes.jsonl")))
    .trim()
    .split("\n");
  const hookNotes = notes.map((line) => JSON.parse(line)).filter((note) => note.event);
  expect(hookNotes.map((note) => [note.tracingMode, note.details.hookPayload?.prompt])).toEqual([
    ["metadata", undefined],
    ["full", "hi"],
    ["full", undefined],
    ["off", undefined],
  ]);
});

it("skips the model request and interrupt hooks when Codex keeps a rollout or tracing is off", async () => {
  const folder = join(home, ".codex", "langsmith_plugins_base");
  const input = {
    session_id: "thread",
    turn_id: "t1",
    cwd: home,
    prompt: "",
    transcript_path: join(home, "rollout.jsonl"),
    hook_event_name: "PostModelRequest" as const,
  };
  await sendTracerNote(input);
  await sendTracerNote({ ...input, hook_event_name: "Interrupt" });
  await expect(fs.access(folder)).rejects.toThrow();
  vi.stubEnv("TRACE_TO_LANGSMITH", "false");
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, "tracer.lock"), JSON.stringify({ pid: process.pid }));
  await sendTracerNote({ ...input, transcript_path: null });
  await sendTracerNote({ ...input, transcript_path: null, hook_event_name: "Interrupt" });
  await expect(fs.access(join(folder, "notes.jsonl"))).rejects.toThrow();
  expect(launchDetachedWorker).not.toHaveBeenCalled();
});

it("hands the engine each old session that still has queued work, with the writer it would have used", async () => {
  const sessions = join(home, ".codex", "sessions", "2026");
  await fs.mkdir(sessions, { recursive: true });
  for (const id of ["job", "upload"]) {
    const meta = {
      timestamp: "2026-11-14T00:00:00.000Z",
      type: "session_meta",
      payload: { id, cwd: home },
    };
    await fs.writeFile(join(sessions, `rollout-2026-${id}.jsonl`), `${JSON.stringify(meta)}\n`);
  }
  const context = { cwd: home, project: "queued", metadata: undefined, parent_headers: undefined };
  for (const id of ["job", "no-rollout"]) {
    const ref = contextSourceRef(id, "t1", transcriptSourceRef(join(sessions, "x")), "full");
    await saveJobContext(home, id, ref, context);
  }
  await createCaptureStore(join(home, ".codex", "langsmith_engine")).capture({
    integration: "openai-codex",
    sessionId: "upload",
    turnId: "t1",
    eventId: "e1",
    runId: "r1",
    destinationFingerprint: "d1",
    eventKind: "run",
    normalizedPayload: {},
    turnEvidence: {},
    metadataProvenance: {},
  });

  const found = await readLegacySessions(home);
  const projects = found.map(({ sessionId, writer }) => [
    sessionId,
    writer?.destinations[0]?.projectName,
  ]);
  expect(projects.toSorted()).toEqual([
    ["job", "queued"],
    ["upload", "codex"],
  ]);
  expect(found.find(({ sessionId }) => sessionId === "upload")?.transcriptPath).toBe(
    join(sessions, "rollout-2026-upload.jsonl"),
  );

  await found.find(({ sessionId }) => sessionId === "upload")?.recover?.();
  expect(openPluginSession).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "upload",
      storageRoot: join(home, ".codex", "langsmith_engine"),
    }),
  );
});

it("hands the engine an old queued session whose log was archived, kept out of the new worker", async () => {
  await createCaptureStore(join(home, ".codex", "langsmith_engine")).capture({
    integration: "openai-codex",
    sessionId: "archived",
    turnId: "t1",
    eventId: "e1",
    runId: "r1",
    destinationFingerprint: "d1",
    eventKind: "run",
    normalizedPayload: {},
    turnEvidence: {},
    metadataProvenance: {},
  });

  const [archived] = await readLegacySessions(home);
  expect(archived).toMatchObject({ sessionId: "archived", updatedAt: 0 });
  expect(archived?.writer?.destinations[0]?.projectName).toBe("codex");
});
