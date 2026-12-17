import { existsSync } from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { desc, eq } from "drizzle-orm";
import {
  inputFieldAvailable,
  useAppStore,
  type LiveSessionMode,
  type PermissionUiState,
  type SessionMode,
} from "./state.ts";
import type { Config } from "./config.ts";
import { db } from "./db/db.ts";
import { expectExists } from "./db/query.ts";
import type { HistoryItem, HistoryNode, UserMessageNode } from "./session-history/index.ts";
import {
  createSession,
  deleteSession,
  hasHistoryItems,
  listSessions,
  loadSession,
  updateActiveHistoryPath,
} from "./session-history/index.ts";
import { serializeModelJson } from "./session-history/model-json.ts";
import type { OctoPermissionControl } from "./octo-permissions.ts";
import {
  historyItems,
  llmIrs,
  sessions,
  treeNodes,
} from "./session-history/schema/session-history-schema.ts";
import {
  answeredToolCallId,
  protocols,
  err,
  meaningfulTailIR,
  ok,
  unwrap,
  type Agent,
  type AssistantMessage,
  type LoweredIR,
  type ImageInfo,
  type UserMessage,
  type OwnToolRegistry,
  type Result,
  type TrajectoryMode,
} from "libocto";
import type { Backend } from "./protocols/run.ts";
import type { octoAgent, OctoIR } from "./ir/octo-ir.ts";
import type { OctoToolCall } from "./tools/index.ts";
import { LocalTransport } from "./transports/local.ts";

/*
 * Integration tests for the octo store wiring around libocto's Trajectory: history persistence
 * (exactly-once, on the same branch), the permission-gate store mirror, error-mode rectification
 * mirrors, and session lifecycle (boot/hydrate/swap/lost). Trajectory semantics themselves are
 * covered by libocto/source/trajectory.test.ts and are not re-tested here.
 */

type OctoAgent = typeof octoAgent;
type OctoAssistant = AssistantMessage<OctoAgent["tools"]>;
type ShellToolCall = Extract<OctoToolCall, { name: "shell" }>;

const config: Config = {
  yourName: "Test",
  models: [
    {
      nickname: "test-model",
      model: "test-model",
      context: 128_000,
      baseUrl: "http://localhost",
    },
  ],
};

const agentConfig: Config = {
  yourName: "Test",
  models: [
    {
      nickname: "test-model",
      model: "test-model",
      context: 128_000,
      baseUrl: "http://localhost",
      apiEnvVar: "OCTO_STATE_TEST_API_KEY",
    },
  ],
};

const testModelJson = serializeModelJson(config.models[0]);
const agentModelJson = serializeModelJson(agentConfig.models[0]);
const assistantSnapshot = ["request-snapshot-begin", "assistant", "request-snapshot-end"] as const;

// Captured while the store is still in its initial "booting" mode: booting's controls are the
// only boot path reachable from every later store state (the "lost" mode has no controls).
const bootControls = (
  useAppStore.getState().sessionMode as Extract<SessionMode, { mode: "booting" }>
).control;

const tempDirs: string[] = [];
const envBefore = process.env["OCTO_STATE_TEST_API_KEY"];

beforeEach(() => {
  process.env["OCTO_STATE_TEST_API_KEY"] = "test-key";
});

afterEach(async () => {
  const mode = useAppStore.getState().sessionMode;
  if (mode.mode === "live") {
    mode.trajectory.exitController.abort();
    await mode.trajectory.finished;
  }
  useAppStore.setState({
    isMenuOpen: false,
    query: "",
    attachedImages: [],
    messageEdit: null,
    whitelistState: new Set<string>(),
    unchained: false,
  });
  if (envBefore == null) delete process.env["OCTO_STATE_TEST_API_KEY"];
  else process.env["OCTO_STATE_TEST_API_KEY"] = envBefore;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function shellCall(id: string, cmd: string): ShellToolCall {
  return {
    type: "tool-call",
    name: "shell",
    toolCallId: id,
    original: { cmd, timeout: 60_000 },
    parsed: { cmd, timeout: 60_000 },
  };
}

function unansweredToolCallIds(history: readonly HistoryNode[]): string[] {
  const requested: string[] = [];
  const answered = new Set<string>();
  for (const item of history) {
    if (item.type !== "llm-ir") continue;
    const ir = item.ir;
    if (ir.role === "assistant") {
      for (const call of ir.toolCalls ?? []) {
        requested.push(call.toolCallId);
      }
      continue;
    }
    if (answeredToolCallId(ir) != null) answered.add(answeredToolCallId(ir)!);
  }
  return requested.filter(id => !answered.has(id));
}

function answerCountsByToolCallId(history: readonly HistoryNode[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of history) {
    if (item.type !== "llm-ir") continue;
    const id = answeredToolCallId(item.ir);
    if (id == null) continue;
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

function historyRoles(): string[] {
  return useAppStore
    .getState()
    .history.map(node => (node.type === "llm-ir" ? node.ir.role : node.type));
}

function sessionTreeId(sessionId: string) {
  return db()
    .select({ treeId: treeNodes.treeId })
    .from(sessions)
    .innerJoin(treeNodes, eq(treeNodes.id, sessions.endpointNodeId))
    .where(eq(sessions.sessionUuid, sessionId));
}

function dbNodeCount(sessionId: string): number {
  return db()
    .select({ id: treeNodes.id })
    .from(treeNodes)
    .where(eq(treeNodes.treeId, sessionTreeId(sessionId)))
    .all().length;
}

function dbLlmIrCount(sessionId: string, marker: string): number {
  return db()
    .select({ json: llmIrs.json })
    .from(llmIrs)
    .innerJoin(historyItems, eq(historyItems.llmIrId, llmIrs.id))
    .innerJoin(treeNodes, eq(treeNodes.historyItemId, historyItems.id))
    .where(eq(treeNodes.treeId, sessionTreeId(sessionId)))
    .all()
    .filter(row => row.json.includes(marker)).length;
}

async function waitFor<T>(
  cond: () => T | null | false | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const start = Date.now();
  while (true) {
    const value = cond();
    if (value != null && value !== false) return value;
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (error?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/* Mock protocol seam: state.ts lets tests inject a protocols.Protocol via BootEnv. */

type Emit = (tokens: string, type: "reasoning" | "content") => Promise<void>;
type ProtocolQueueItem = (
  onTokens: Emit,
  params: { abortSignal: AbortSignal },
) =>
  | Result<protocols.ProtocolSuccessData<OctoAgent>, protocols.ProtocolError>
  | Promise<Result<protocols.ProtocolSuccessData<OctoAgent>, protocols.ProtocolError>>;

function assistantMessage(opts: {
  content?: string;
  usage?: protocols.ProtocolUsage;
  toolCalls?: OctoAssistant["toolCalls"];
}): OctoAssistant {
  return {
    role: "assistant",
    content: opts.content ?? "",
    usage: opts.usage ?? protocols.protocolUsage(1, 1),
    toolCalls: opts.toolCalls,
  };
}

function okResult(
  output: OctoAssistant,
): Result<protocols.ProtocolSuccessData<OctoAgent>, protocols.ProtocolError> {
  return ok({ output, curl: "curl", headers: new Headers(), usage: output.usage });
}

function plain(content: string): ProtocolQueueItem {
  return () => okResult(assistantMessage({ content }));
}

// Parked error mode if a test under-queues: a never-rejected run promise would hit state.ts's
// process.exit crash path and kill the whole test file, so the queue never throws.
const QUEUE_EXHAUSTED: ProtocolQueueItem = () =>
  err({
    type: "payment-error",
    requestError: "mock protocol queue exhausted",
    curl: "curl",
    headers: new Headers(),
  });

function makeProtocol(queue: ProtocolQueueItem[]) {
  const calls: Array<{ irs: Array<LoweredIR<any>>; tools: string[]; model: string }> = [];
  const protocol: protocols.Protocol<Backend> = async <
    A extends Agent<any, any, any, any>,
    Tools extends Partial<OwnToolRegistry<A>> | undefined = undefined,
  >(
    params: protocols.ProtocolParams<A, Backend, Tools>,
  ): Promise<protocols.ProtocolResult<A, Tools>> => {
    calls.push({
      irs: [...params.irs] as Array<LoweredIR<any>>,
      tools: Object.keys(params.tools ?? {}),
      model: params.model.model,
    });
    const next = queue.shift() ?? QUEUE_EXHAUSTED;
    const result = await next(params.onTokens, params);
    return result as typeof result & protocols.ProtocolResult<A, Tools>;
  };
  return { protocol, calls };
}

/* Store-driving helpers. */

function currentLive(): LiveSessionMode | null {
  const mode = useAppStore.getState().sessionMode;
  return mode.mode === "live" ? mode : null;
}

function historyNodeForMessage(message: UserMessage): UserMessageNode {
  const target = useAppStore
    .getState()
    .history.find((node): node is UserMessageNode => node.type === "llm-ir" && node.ir === message);
  if (target == null) throw new Error("Expected the message in transcript history");
  return target;
}

async function waitTrajectoryMode<M extends TrajectoryMode<OctoAgent>["mode"]>(
  name: M,
  timeoutMs?: number,
): Promise<Extract<TrajectoryMode<OctoAgent>, { mode: M }>> {
  return waitFor(() => {
    const live = currentLive();
    if (live == null) return null;
    const mode = live.liveMode.trajectoryMode;
    if (mode.mode !== name) return null;
    return mode as Extract<TrajectoryMode<OctoAgent>, { mode: M }>;
  }, timeoutMs);
}

async function waitPermissionUi<T extends PermissionUiState["type"]>(
  type: T,
): Promise<Extract<PermissionUiState, { type: T }>> {
  return waitFor(() => {
    const live = currentLive();
    if (live == null) return null;
    const ui = live.liveMode.permissionUi;
    if (ui.type !== type) return null;
    return ui as Extract<PermissionUiState, { type: T }>;
  });
}

async function respond(text: string) {
  const mode = await waitTrajectoryMode("ready-for-request");
  await mode.control.enqueueSteering([{ type: "text", content: text }]);
}

const PARKED_MODES: ReadonlySet<TrajectoryMode<OctoAgent>["mode"]> = new Set([
  "ready-for-request",
  "tool-call-permission",
  "request-error",
  "compaction-error",
  "payment-error",
  "rate-limit-error",
  "auth-error",
]);

// Runs one turn: asserts the trajectory is parked, fires the trigger, and waits for the
// trajectory to unpark and park again. Waiting on the mode alone resolves immediately — the
// trajectory is already parked in ready-for-request after boot — and polling can miss a fast
// turn entirely, so follow mode changes through a store subscription instead.
async function waitForNextTurn(trigger: () => void | Promise<unknown>): Promise<void> {
  const before = currentLive();
  if (before == null) throw new Error("no live session");
  const parkedMode = before.liveMode.trajectoryMode.mode;
  if (!PARKED_MODES.has(parkedMode)) {
    throw new Error(`expected a parked mode before the turn, got ${parkedMode}`);
  }

  let sawUnpark = false;
  const finished = deferred();
  const unsubscribe = useAppStore.subscribe(state => {
    const sessionMode = state.sessionMode;
    if (sessionMode.mode !== "live") return;
    onMode(sessionMode.liveMode.trajectoryMode.mode);
  });
  const finish = () => {
    unsubscribe();
    finished.resolve();
  };
  const onMode = (mode: TrajectoryMode<OctoAgent>["mode"]) => {
    if (mode !== parkedMode) sawUnpark = true;
    if (sawUnpark && mode === "ready-for-request") finish();
  };
  const afterSubscribe = currentLive();
  if (afterSubscribe == null) {
    unsubscribe();
    throw new Error("session left the live mode mid-turn");
  }
  onMode(afterSubscribe.liveMode.trajectoryMode.mode);

  try {
    await trigger();
    const timeout = setTimeout(() => {
      unsubscribe();
      finished.reject(new Error("Timed out waiting for the turn to park again"));
    }, 10_000);
    try {
      await finished.promise;
    } finally {
      clearTimeout(timeout);
    }
  } catch (e) {
    unsubscribe();
    throw e;
  }
}

async function bootSession(queue: ProtocolQueueItem[]) {
  const transport = new LocalTransport();
  const { protocol, calls } = makeProtocol(queue);
  const session = await bootControls.newConversation(
    process.cwd(),
    { kind: "local" },
    {
      config: agentConfig,
      transport,
      protocol,
    },
  );
  await waitFor(currentLive);
  return { session, protocolCalls: calls, transport };
}

async function hydrateSession(items: HistoryItem[], queue: ProtocolQueueItem[]) {
  if (!hasHistoryItems(items)) throw new Error("Expected saved history for hydration");
  const transport = new LocalTransport();
  const { protocol, calls } = makeProtocol(queue);
  const { session, history: nodes } = updateActiveHistoryPath({
    session: createSession(process.cwd(), { kind: "local" }),
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: items,
    modelJson: testModelJson,
  });
  const initialSessionId = session.metadata.sessionId!;
  await bootControls.hydrate({
    session,
    history: nodes,
    config: agentConfig,
    transport,
    protocol,
  });
  await waitFor(currentLive);
  return { session, nodes, initialSessionId, protocolCalls: calls };
}

function permissionControl(): OctoPermissionControl {
  const ui = useAppStore.getState().sessionMode;
  if (ui.mode !== "live" || ui.liveMode.permissionUi.type !== "prompt") {
    throw new Error("expected a permission prompt");
  }
  return ui.liveMode.permissionUi.control;
}

function sessionError(error: unknown): never {
  throw error instanceof Error ? error : new Error(String(error));
}

/* Tests */

describe("message editing", () => {
  function editedImage(): ImageInfo {
    return {
      mimeType: "image/png",
      base64Data: "aW1hZ2U=",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
      filePath: "/tmp/edited.png",
      sizeBytes: 5,
    };
  }

  it.each(["responding", "payment-error"] as const)(
    "sends an edit while a child is in %s without continuing its old parent turn",
    async childMode => {
      const release = Promise.withResolvers<void>();
      const task = { task: "inspect" };
      const { protocolCalls } = await bootSession([
        () =>
          okResult(
            assistantMessage({
              toolCalls: [
                {
                  type: "tool-call",
                  name: "explore",
                  toolCallId: "child",
                  original: task,
                  parsed: task,
                },
                shellCall("pending", "echo superseded"),
              ],
            }),
          ),
        async onTokens => {
          if (childMode === "payment-error") {
            return err({
              type: "payment-error",
              requestError: "Insufficient credit",
              curl: "curl",
              headers: new Headers(),
            });
          }
          await onTokens("Thinking", "reasoning");
          await release.promise;
          return okResult(assistantMessage({ content: "Superseded answer" }));
        },
        plain("Edited answer"),
      ]);
      try {
        await respond("Original question");
        await waitFor(() => {
          const mode = currentLive()?.liveMode.trajectoryMode;
          return (
            mode?.mode === childMode &&
            !mode.root &&
            (mode.mode !== "responding" || mode.receivedTokens)
          );
        });
        const target = useAppStore.getState().history[0];
        if (target.type !== "llm-ir" || target.ir.role !== "user")
          throw new Error("Expected the root question");
        expect(
          useAppStore.getState().beginMessageEdit(historyNodeForMessage(target.ir)).success,
        ).toBe(true);
        const submitted = useAppStore.getState().sendMessageEdit("Edited question", []);
        release.resolve();
        expect((await submitted).success).toBe(true);
        await waitTrajectoryMode("ready-for-request");

        expect(protocolCalls).toHaveLength(3);
        expect(protocolCalls[2].irs).toMatchObject([
          { role: "user", content: [{ type: "text", content: "Edited question" }] },
        ]);
        expect(historyRoles()).toEqual(["user", ...assistantSnapshot]);
        const sessionId = expectExists(currentLive()?.session.metadata.sessionId);
        expect(loadSession(sessionId)?.history).toEqual(useAppStore.getState().history);
      } finally {
        release.resolve();
      }
    },
  );

  it("lets the response and queued steering continue when an edit is opened and cancelled", async () => {
    const target: UserMessage = { role: "user", content: [{ type: "text", content: "Original" }] };
    const finishResponse = deferred();
    const { session, protocolCalls } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Original answer" }) },
      ],
      [
        async onTokens => {
          await onTokens("Partial follow-up", "content");
          await finishResponse.promise;
          return okResult(assistantMessage({ content: "Completed follow-up" }));
        },
        plain("Steering answer"),
      ],
    );
    try {
      await respond("Follow-up");
      const responding = await waitTrajectoryMode("responding");
      await responding.control.enqueueSteering([{ type: "text", content: "Queued draft" }]);
      useAppStore.getState().setQuery("Unsent draft");
      expect(useAppStore.getState().beginMessageEdit(historyNodeForMessage(target)).success).toBe(
        true,
      );
      expect(useAppStore.getState().query).toBe("Original");
      expect(useAppStore.getState().cancelMessageEdit().success).toBe(true);
      expect(useAppStore.getState().query).toBe("Unsent draft");
      expect(useAppStore.getState().queuedSteering).toHaveLength(1);
      finishResponse.resolve();
      await waitFor(() => protocolCalls.length === 2);
      await waitTrajectoryMode("ready-for-request");
      expect(protocolCalls[1].irs).toContainEqual(
        expect.objectContaining({ role: "assistant", content: "Completed follow-up" }),
      );
      const sessionId = session.metadata.sessionId ?? sessionError("No session id");
      expect(loadSession(sessionId)?.history).toEqual(useAppStore.getState().history);
    } finally {
      finishResponse.resolve();
    }
  });

  it("keeps history and a newer edit when a submission is cancelled during interruption", async () => {
    const target: UserMessage = {
      role: "user",
      content: [{ type: "text", content: "Original question" }],
    };
    const finishAbort = deferred();
    const { session } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Original answer" }) },
      ],
      [
        async onTokens => {
          await onTokens("Thinking", "reasoning");
          await finishAbort.promise;
          return okResult(assistantMessage({ content: "Unreached" }));
        },
      ],
    );
    try {
      await respond("Follow-up");
      await waitTrajectoryMode("responding");
      useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
      const sending = useAppStore.getState().sendMessageEdit("Earlier changes", []);
      useAppStore.getState().cancelMessageEdit();
      useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
      useAppStore.getState().setQuery("Newer changes");
      finishAbort.resolve();
      expect(await sending).toMatchObject({ success: true, data: "cancelled" });
      await waitTrajectoryMode("ready-for-request");

      expect(historyRoles()).toEqual([
        "user",
        "assistant",
        "user",
        "request-snapshot-begin",
        "interrupted-by-user",
        "request-snapshot-end",
      ]);
      expect(useAppStore.getState().messageEdit?.target.ir).toBe(target);
      expect(useAppStore.getState().query).toBe("Newer changes");
      const sessionId = session.metadata.sessionId ?? sessionError("No session id");
      expect(loadSession(sessionId)?.history).toEqual(useAppStore.getState().history);
    } finally {
      finishAbort.resolve();
    }
  });

  it("preserves an image-only edit started while an earlier interruption is finishing", async () => {
    const finishAbort = Promise.withResolvers<void>();
    const image: ImageInfo = {
      mimeType: "image/png",
      base64Data: "aW1hZ2U=",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
      filePath: "/tmp/original.png",
      sizeBytes: 5,
    };
    const { session } = await bootSession([
      async onTokens => {
        await onTokens("Thinking", "reasoning");
        await finishAbort.promise;
        return okResult(assistantMessage({ content: "Unreached answer" }));
      },
    ]);
    try {
      const ready = await waitTrajectoryMode("ready-for-request");
      await ready.control.enqueueSteering([{ type: "image", image }]);
      const responding = await waitTrajectoryMode("responding");
      await responding.control.interrupt();
      const target = currentLive()?.trajectory.instance.messages[0];
      if (target?.role !== "user") throw new Error("Expected the image-only user message");
      useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
      finishAbort.resolve();
      await waitTrajectoryMode("ready-for-request");

      expect(useAppStore.getState().messageEdit?.target.ir).toBe(target);
      expect(useAppStore.getState().query).toBe("");
      expect(useAppStore.getState().attachedImages).toEqual([image]);
      expect(useAppStore.getState().history[0]).toMatchObject({ type: "llm-ir", ir: target });
      const sessionId = session.metadata.sessionId ?? sessionError("No session id");
      expect(loadSession(sessionId)?.history).toEqual(useAppStore.getState().history);
    } finally {
      finishAbort.resolve();
    }
  });

  it("keeps the conversation intact until sending and restores the draft when cancelled", async () => {
    const image: ImageInfo = {
      mimeType: "image/png",
      base64Data: "aW1hZ2U=",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
      filePath: "/tmp/original.png",
      sizeBytes: 5,
    };
    const target: UserMessage = {
      role: "user",
      content: [
        { type: "text", content: "Original\n" },
        { type: "image", image },
        { type: "text", content: "question" },
      ],
    };
    const { session, nodes, protocolCalls } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Original answer" }) },
      ],
      [],
    );
    const previousImage = { ...image, filePath: "/tmp/draft.png" };
    const originalDraft = useAppStore.getState();
    useAppStore.getState().setQuery("Unsent draft");
    originalDraft.addAttachedImage(previousImage, originalDraft.inputResetNonce);
    useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
    originalDraft.addAttachedImage(previousImage, originalDraft.inputResetNonce);
    const editingDraft = useAppStore.getState();

    expect(useAppStore.getState().query).toBe("Original\nquestion");
    expect(useAppStore.getState().attachedImages).toEqual([image]);
    expect(useAppStore.getState().history).toEqual(nodes);
    const sessionId = session.metadata.sessionId ?? sessionError("No session id");
    expect(loadSession(sessionId)?.history).toEqual(nodes);

    useAppStore.getState().setQuery("Edited question");
    useAppStore.getState().clearAttachedImages();
    editingDraft.addAttachedImage(previousImage, editingDraft.inputResetNonce);
    expect(useAppStore.getState().attachedImages).toEqual([previousImage]);
    expect(loadSession(sessionId)?.history).toEqual(nodes);

    useAppStore.getState().cancelMessageEdit();
    editingDraft.addAttachedImage(image, editingDraft.inputResetNonce);
    originalDraft.addAttachedImage(image, originalDraft.inputResetNonce);
    expect(useAppStore.getState().query).toBe("Unsent draft");
    expect(useAppStore.getState().attachedImages).toEqual([previousImage]);
    expect(useAppStore.getState().messageEdit).toBeNull();
    expect(useAppStore.getState().history).toEqual(nodes);
    expect(loadSession(sessionId)?.history).toEqual(nodes);
    expect(protocolCalls).toHaveLength(0);
  });

  it.each([0, 4])(
    "branches at message %i and keeps subsequent turns on the edited path without deleting history",
    async index => {
      const { protocolCalls } = await bootSession([
        plain("First answer"),
        plain("Second answer"),
        plain("Third answer"),
        plain("Edited answer"),
        plain("Follow-up answer"),
      ]);
      await waitForNextTurn(() => respond("First"));
      await waitForNextTurn(() => respond("Second"));
      useAppStore.getState().notify("Later notification");
      await waitForNextTurn(() => respond("Third"));
      const originalId = expectExists(currentLive()?.session.metadata.sessionId);
      const nodes = useAppStore.getState().history;
      const target = nodes.at(index);
      if (target?.type !== "llm-ir" || target.ir.role !== "user") {
        throw new Error("Expected the user message to edit");
      }
      const image = editedImage();
      useAppStore.getState().beginMessageEdit(historyNodeForMessage(target.ir));
      await waitForNextTurn(() => useAppStore.getState().sendMessageEdit("", [image]));

      expect(useAppStore.getState().history.slice(0, index)).toEqual(nodes.slice(0, index));
      expect(useAppStore.getState().history).toHaveLength(index + 4);
      expect(useAppStore.getState().messageEdit).toBeNull();
      expect(useAppStore.getState().query).toBe("");
      expect(useAppStore.getState().attachedImages).toEqual([]);
      expect(protocolCalls).toHaveLength(4);
      expect(protocolCalls[3].irs).toHaveLength(index === 0 ? 1 : 3);
      expect(protocolCalls[3].irs.at(-1)).toMatchObject({
        role: "user",
        content: [
          { type: "text", content: "" },
          { type: "image", image },
        ],
      });
      const sessionId = expectExists(currentLive()?.session.metadata.sessionId);
      expect(loadSession(sessionId)?.history).toEqual(useAppStore.getState().history);
      expect(listSessions(process.cwd()).find(row => row.sessionId === sessionId)?.preview).toBe(
        index === 0 ? null : "First",
      );

      useAppStore.getState().notify("On the edited branch");
      await waitForNextTurn(() => respond("Follow-up"));
      expect(loadSession(sessionId)?.history).toEqual(useAppStore.getState().history);
      if (index === 0) {
        expect(sessionId).not.toBe(originalId);
        expect(loadSession(originalId)?.history).toEqual(nodes);
      } else {
        expect(sessionId).toBe(originalId);
        expect(dbLlmIrCount(originalId, "Third answer")).toBe(1);
      }
    },
  );

  it("cancels an edit when switching sessions and ignores a stale message target", async () => {
    const target: UserMessage = {
      role: "user",
      content: [{ type: "text", content: "Old session" }],
    };
    const { session, nodes } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Old answer" }) },
      ],
      [],
    );
    const targetNode = historyNodeForMessage(target);
    useAppStore.getState().setQuery("Unsent draft");
    useAppStore.getState().beginMessageEdit(targetNode);
    useAppStore.getState().setQuery("Edited question");
    await bootSession([]);
    expect(useAppStore.getState().beginMessageEdit(targetNode).success).toBe(false);
    expect((await useAppStore.getState().sendMessageEdit("Edited question", [])).success).toBe(
      false,
    );

    expect(useAppStore.getState().messageEdit).toBeNull();
    expect(useAppStore.getState().query).toBe("Unsent draft");
    expect(useAppStore.getState().history).toEqual([]);
    const sessionId = session.metadata.sessionId ?? sessionError("No session id");
    expect(loadSession(sessionId)?.history).toEqual(nodes);
  });

  it("rejects an edit absent from the transcript without changing the draft", async () => {
    const target: UserMessage = {
      role: "user",
      content: [{ type: "text", content: "Original question" }],
    };
    const { session, nodes, protocolCalls } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Original answer" }) },
      ],
      [],
    );
    const targetNode = historyNodeForMessage(target);
    const history = nodes.slice(1);
    useAppStore.setState({ history, query: "Unsent draft" });

    const result = useAppStore.getState().beginMessageEdit(targetNode);

    expect(result).toMatchObject({ success: false, error: expect.any(String) });
    expect(useAppStore.getState().messageEdit).toBeNull();
    expect(useAppStore.getState().query).toBe("Unsent draft");
    expect(useAppStore.getState().history).toEqual(history);
    expect(protocolCalls).toHaveLength(0);
    const sessionId = session.metadata.sessionId ?? sessionError("No session id");
    expect(loadSession(sessionId)?.history).toEqual(nodes);
  });

  it("keeps the edited draft when another rewind removes its target", async () => {
    const target: UserMessage = { role: "user", content: [{ type: "text", content: "Original" }] };
    const { nodes } = await hydrateSession(
      [
        { type: "notification", content: "Retained" },
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Answer" }) },
      ],
      [],
    );
    useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
    useAppStore.getState().setQuery("My changes");
    const ready = await waitTrajectoryMode("ready-for-request");
    await ready.control.rewindTo(target);

    expect((await useAppStore.getState().sendMessageEdit("My changes", [])).success).toBe(false);
    expect(useAppStore.getState().query).toBe("My changes");
    expect(useAppStore.getState().cancelMessageEdit()).toMatchObject({
      success: false,
      error: expect.stringContaining("draft has been kept"),
    });
    expect(useAppStore.getState().history).toEqual(nodes.slice(0, 1));
    expect(useAppStore.getState().query).toBe("My changes");
  });

  it("keeps the edited draft if the session is deleted before replacing its root", async () => {
    const target: UserMessage = { role: "user", content: [{ type: "text", content: "Original" }] };
    const { initialSessionId } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "Answer" }) },
      ],
      [],
    );
    useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
    const image = editedImage();
    useAppStore.setState({ query: "My changes", attachedImages: [image] });
    expect(deleteSession(initialSessionId)).toBe(true);

    const result = await useAppStore.getState().sendMessageEdit("My changes", [image]);
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining(initialSessionId),
    });
    expect(useAppStore.getState().cancelMessageEdit().success).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      messageEdit: null,
      query: "My changes",
      attachedImages: [image],
    });
  });

  it("keeps both saved branches when another writer has added a reply under the edit target", async () => {
    const target: UserMessage = { role: "user", content: [{ type: "text", content: "Question" }] };
    const { session, nodes } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: assistantMessage({ content: "First answer" }) },
      ],
      [plain("Edited answer")],
    );
    useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
    useAppStore.getState().setQuery("Edited question");
    const sessionId = session.metadata.sessionId ?? sessionError("No session id");
    const other = loadSession(sessionId) ?? sessionError("Could not load session");
    const retained = other.history.slice(0, 1);
    const { history: otherHistory } = updateActiveHistoryPath({
      session: other.session,
      history: retained,
      firstDiscardedIndex: retained.length,
      itemsToInsert: [{ type: "llm-ir", ir: assistantMessage({ content: "Other answer" }) }],
      modelJson: testModelJson,
    });

    await waitForNextTurn(() => useAppStore.getState().sendMessageEdit("Edited question", []));
    const editedSessionId = expectExists(currentLive()?.session.metadata.sessionId);
    expect(editedSessionId).not.toBe(sessionId);
    expect(loadSession(sessionId)?.history).toEqual(otherHistory);
    expect(loadSession(editedSessionId)?.history).toEqual(useAppStore.getState().history);
    expect(dbLlmIrCount(sessionId, "Other answer")).toBe(1);
    expect(
      db()
        .select({ id: treeNodes.id })
        .from(treeNodes)
        .where(eq(treeNodes.id, nodes[1].nodeId))
        .get(),
    ).toEqual({ id: nodes[1].nodeId });
  });

  it("retains a paused error and its edited draft when persistence fails, then allows a retry", async () => {
    const target: UserMessage = {
      role: "user",
      content: [{ type: "text", content: "Original question" }],
    };
    const paymentError = { role: "payment-error", requestError: "Insufficient credit" } as const;
    const { session, nodes, protocolCalls } = await hydrateSession(
      [
        { type: "llm-ir", ir: target },
        { type: "llm-ir", ir: paymentError },
      ],
      [plain("Edited answer")],
    );
    const image = editedImage();
    const draftImage = { ...image, filePath: "/tmp/draft.png" };
    useAppStore.setState({ query: "Unsent draft", attachedImages: [draftImage] });
    useAppStore.getState().beginMessageEdit(historyNodeForMessage(target));
    useAppStore.setState({ query: "Edited question", attachedImages: [image] });
    db().run(`CREATE TEMP TRIGGER reject_edited_message BEFORE INSERT ON tree_nodes
      BEGIN SELECT RAISE(ABORT, 'Cannot insert edited message'); END`);
    try {
      const result = await useAppStore.getState().sendMessageEdit("Edited question", [image]);
      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining("Cannot insert edited message"),
      });
    } finally {
      db().run("DROP TRIGGER reject_edited_message");
    }

    expect(useAppStore.getState().query).toBe("Edited question");
    expect(useAppStore.getState().attachedImages).toEqual([image]);
    expect(useAppStore.getState().messageEdit).toMatchObject({
      target: historyNodeForMessage(target),
      submission: { status: "failed" },
      previousDraft: { query: "Unsent draft" },
    });
    expect(useAppStore.getState().history).toEqual(nodes);
    expect(currentLive()?.trajectory.instance.messages).toEqual([target, paymentError]);
    expect(currentLive()?.liveMode.trajectoryMode.mode).toBe("payment-error");
    expect(protocolCalls).toHaveLength(0);
    const originalSessionId = session.metadata.sessionId ?? sessionError("No session id");
    expect(loadSession(originalSessionId)?.history).toEqual(nodes);

    await waitForNextTurn(() => useAppStore.getState().sendMessageEdit("Edited question", [image]));
    expect(useAppStore.getState()).toMatchObject({
      query: "Unsent draft",
      attachedImages: [draftImage],
    });
    expect(protocolCalls).toHaveLength(1);
    expect(protocolCalls[0].irs[0]).toMatchObject({
      role: "user",
      content: [
        { type: "text", content: "Edited question" },
        { type: "image", image },
      ],
    });
    const editedSessionId = expectExists(currentLive()?.session.metadata.sessionId);
    expect(editedSessionId).not.toBe(originalSessionId);
    expect(loadSession(originalSessionId)?.history).toEqual(nodes);
    expect(loadSession(editedSessionId)?.history).toEqual(useAppStore.getState().history);
  });
});

describe("boot and response mirror", () => {
  it("boots a session, runs a response, and persists history exactly once", async () => {
    const { session, protocolCalls } = await bootSession([plain("boot-assistant-marker")]);

    expect(currentLive()!.liveMode.turnState).toBe("initial");
    await waitForNextTurn(() => respond("hello"));

    expect(currentLive()!.liveMode.turnState).toBe("active");
    expect(historyRoles()).toEqual(["user", ...assistantSnapshot]);
    expect(protocolCalls.length).toBe(1);
    expect(protocolCalls[0].irs.map(m => m.role)).toEqual(["user"]);

    const sessionId = session.metadata.sessionId ?? sessionError(new Error("no session id"));
    expect(dbNodeCount(sessionId)).toBe(4);
    expect(dbLlmIrCount(sessionId, "boot-assistant-marker")).toBe(1);
  });

  it("swapping sessions aborts the old trajectory, resets buffers, and keeps the model override", async () => {
    const first = await bootSession([plain("first-assistant-marker")]);
    await waitForNextTurn(() => respond("hi"));

    const firstLive = currentLive();
    if (firstLive == null) throw new Error("expected live session");
    const firstTrajectory = firstLive.trajectory.instance;
    const noncesBefore = {
      inputReset: useAppStore.getState().inputResetNonce,
      hydration: useAppStore.getState().sessionHydrationNonce,
    };
    useAppStore.getState().setModelOverride(agentConfig.models[0]);
    useAppStore.getState().openMenu();

    const second = await bootSession([plain("second")]);

    expect(firstTrajectory.mode.mode).toBe("aborted");
    expect(currentLive()!.liveMode.turnState).toBe("initial");
    expect(useAppStore.getState().isMenuOpen).toBe(false);
    expect(useAppStore.getState().history).toHaveLength(0);
    expect(useAppStore.getState().query).toBe("");
    expect(useAppStore.getState().modelOverride).toBe(agentModelJson);
    expect(useAppStore.getState().inputResetNonce).toBeGreaterThan(noncesBefore.inputReset);
    expect(useAppStore.getState().sessionHydrationNonce).toBeGreaterThan(noncesBefore.hydration);

    await waitForNextTurn(() => respond("again"));
    expect(historyRoles()).toEqual(["user", ...assistantSnapshot]);
    const secondId = second.session.metadata.sessionId!;
    const firstId = first.session.metadata.sessionId!;
    expect(secondId).not.toBe(firstId);
    expect(dbLlmIrCount(firstId, "first-assistant-marker")).toBe(1);
  });

  it("installs the selected model before accepting new-session input", async () => {
    await bootSession([]);
    const previous = currentLive()!.trajectory.instance;
    const selectedModel = {
      ...agentConfig.models[0],
      nickname: "selected-model",
      model: "selected-model",
    };
    useAppStore.getState().setModelOverride(selectedModel);

    let submitted = false;
    const installedModels: Array<string | null> = [];
    const enqueued = deferred();
    const unsubscribe = useAppStore.subscribe(state => {
      const session = state.sessionMode;
      if (submitted || session.mode !== "live" || session.trajectory.instance === previous) return;
      const mode = session.liveMode.trajectoryMode;
      if (mode.mode !== "ready-for-request") return;
      submitted = true;
      installedModels.push(state.modelOverride);
      enqueued.resolve(mode.control.enqueueSteering([{ type: "text", content: "first request" }]));
    });
    try {
      const { protocol, calls: protocolCalls } = makeProtocol([plain("selected-model response")]);
      await bootControls.newConversation(
        process.cwd(),
        { kind: "local" },
        {
          config: { ...agentConfig, models: [...agentConfig.models, selectedModel] },
          transport: new LocalTransport(),
          protocol,
        },
      );
      expect(submitted).toBe(true);
      expect(installedModels).toEqual([serializeModelJson(selectedModel)]);
      await enqueued.promise;
      await waitFor(() => protocolCalls.length > 0);
      await waitTrajectoryMode("ready-for-request");

      expect(protocolCalls).toHaveLength(1);
      expect(protocolCalls[0].model).toEqual(selectedModel.model);
      expect(protocolCalls[0].irs).toEqual([
        { role: "user", content: [{ type: "text", content: "first request" }] },
      ]);
      expect(useAppStore.getState().modelOverride).toBe(serializeModelJson(selectedModel));
    } finally {
      unsubscribe();
      useAppStore.getState().setModelOverride(agentConfig.models[0]);
    }
  });
});

describe("runnable session hydration", () => {
  it("restores an unanswered user prompt without making a request", async () => {
    const { initialSessionId, protocolCalls } = await hydrateSession(
      [
        {
          type: "llm-ir",
          ir: { role: "user", content: [{ type: "text", content: "unfinished prompt" }] },
        },
      ],
      [plain("must not execute")],
    );
    await waitTrajectoryMode("ready-for-request");
    await waitFor(() => useAppStore.getState().history.length === 0);
    expect(useAppStore.getState().query).toBe("unfinished prompt");
    expect(protocolCalls).toEqual([]);
    expect(dbNodeCount(initialSessionId)).toBe(2);
  });

  it("keeps a draft while interrupting an unanswered saved prompt", async () => {
    useAppStore.getState().setQuery("existing draft");
    const { session, protocolCalls } = await hydrateSession(
      [
        {
          type: "llm-ir",
          ir: { role: "user", content: [{ type: "text", content: "unfinished prompt" }] },
        },
      ],
      [plain("must not execute")],
    );
    await waitTrajectoryMode("ready-for-request");
    expect(protocolCalls).toEqual([]);
    expect(useAppStore.getState().query).toBe("existing draft");
    expect(historyRoles()).toEqual(["user", "interrupted-by-user"]);
    expect(loadSession(session.metadata.sessionId!)?.history).toEqual(
      JSON.parse(JSON.stringify(useAppStore.getState().history)),
    );
  });

  it.each([false, true])(
    "interrupts saved delegation work without running it (child already inserted=%s)",
    async inserted => {
      const delegate: Extract<OctoToolCall, { name: "explore" }> = {
        type: "tool-call",
        name: "explore",
        toolCallId: "delegate",
        original: { task: "inspect" },
        parsed: { task: "inspect" },
      };
      const read: Extract<OctoToolCall, { name: "read" }> = {
        type: "tool-call",
        name: "read",
        toolCallId: "child-read",
        original: { filePath: "/must-not-read" },
        parsed: { filePath: "/must-not-read" },
      };
      const child: Extract<OctoIR, { role: "subagent-trajectory" }> = {
        role: "subagent-trajectory",
        subagent: "explore",
        toolCall: delegate,
        task: [{ type: "text", content: "inspect" }],
        ir: [
          { role: "user", content: [{ type: "text", content: "inspect" }] },
          {
            role: "assistant",
            content: "",
            usage: protocols.protocolUsage(1, 1),
            toolCalls: [read],
          },
        ],
      };
      const irs: OctoIR[] = [
        { role: "user", content: [{ type: "text", content: "run" }] },
        assistantMessage({ toolCalls: [delegate, shellCall("pending", "echo must-not-run")] }),
        {
          role: "tool-invoke-subagent",
          subagent: "explore",
          toolCall: delegate,
          message: child.task,
        },
      ];
      if (inserted) irs.push(child);
      const { session, nodes, protocolCalls } = await hydrateSession(
        irs.map(ir => ({ type: "llm-ir", ir })),
        [plain("must not execute")],
      );
      await waitTrajectoryMode("ready-for-request");
      expect(protocolCalls).toEqual([]);
      expect(currentLive()!.liveMode.permissionUi.type).toBe("idle");
      const children = useAppStore
        .getState()
        .history.filter(node => node.type === "llm-ir" && node.ir.role === "subagent-trajectory");
      expect(children).toHaveLength(inserted ? 1 : 0);
      if (inserted) {
        expect(children[0].nodeId).toBe(nodes[3].nodeId);
        expect(child.ir.map(ir => ir.role)).toEqual([
          "user",
          "assistant",
          "tool-skip-output",
          "interrupted-by-user",
        ]);
      }
      expect(unansweredToolCallIds(useAppStore.getState().history)).toEqual([]);
      expect(loadSession(session.metadata.sessionId!)?.history).toEqual(
        JSON.parse(JSON.stringify(useAppStore.getState().history)),
      );
    },
  );

  it("swapping away from unfinished work preserves the previous session", async () => {
    const { session } = await bootSession([
      () => okResult(assistantMessage({ toolCalls: [shellCall("pending", "echo must-not-run")] })),
    ]);
    await respond("run");
    await waitPermissionUi("prompt");
    const saved = JSON.parse(JSON.stringify(useAppStore.getState().history));
    await bootSession([]);
    expect(loadSession(session.metadata.sessionId!)?.history).toEqual(saved);
    expect(useAppStore.getState().history).toEqual([]);
  });
});

describe("Git tools", () => {
  it.each(["root", "explore"])(
    "%s reads history, status and both sides of the index without a permission prompt",
    async agent => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "octo-git-"));
      tempDirs.push(cwd);
      const task = "Review the latest commit and uncommitted work";
      const delegate: OctoToolCall = {
        type: "tool-call",
        name: "explore",
        toolCallId: "delegate",
        original: { task },
        parsed: { task },
      };
      const revisions = { base: "HEAD^", head: "HEAD" };
      const calls: OctoAssistant["toolCalls"] = [
        { type: "tool-call", name: "git-log", toolCallId: "log", original: {}, parsed: {} },
        {
          type: "tool-call",
          name: "git-show",
          toolCallId: "show",
          original: { filePath: "notes.txt" },
          parsed: { filePath: "notes.txt" },
        },
        { type: "tool-call", name: "git-status", toolCallId: "status", original: {}, parsed: {} },
        {
          type: "tool-call",
          name: "git-diff-staged",
          toolCallId: "staged",
          original: {},
          parsed: {},
        },
        {
          type: "tool-call",
          name: "git-diff-working-tree",
          toolCallId: "unstaged",
          original: {},
          parsed: {},
        },
        {
          type: "tool-call",
          name: "git-diff-revisions",
          toolCallId: "revisions",
          original: revisions,
          parsed: revisions,
        },
      ];
      const review = () => okResult(assistantMessage({ toolCalls: calls }));
      const { transport, protocolCalls } = await bootSession(
        agent === "root"
          ? [review, plain("Done")]
          : [
              () => okResult(assistantMessage({ toolCalls: [delegate] })),
              review,
              plain("Reviewed the changes"),
              plain("Done"),
            ],
      );
      transport.cwd = cwd;
      const signal = AbortSignal.timeout(10_000);
      unwrap(await transport.shell(signal, "git init --quiet", 5000));
      const file = path.join(cwd, "notes.txt");
      for (const version of ["initial", "committed"]) {
        await fs.writeFile(file, `${version} line\n`);
        unwrap(await transport.shell(signal, "git add notes.txt", 5000));
        unwrap(
          await transport.shell(
            signal,
            `git -c user.name=Octo -c user.email=octo@example.com -c core.hooksPath=/dev/null commit --no-gpg-sign -m ${version}`,
            5000,
          ),
        );
      }
      await fs.writeFile(file, "staged line\n");
      unwrap(await transport.shell(signal, "git add notes.txt", 5000));
      await fs.writeFile(file, "working line\n");
      await fs.writeFile(path.join(cwd, "new.txt"), "untracked\n");

      await waitForNextTurn(() => respond(task));
      const outputs = protocolCalls[agent === "root" ? 1 : 2].irs.filter(
        ir => ir.role === "tool-output",
      );
      expect(outputs.map(ir => ir.content)).toEqual([
        [{ type: "text", content: expect.stringContaining(" initial\n") }],
        [{ type: "text", content: "committed line\n" }],
        [{ type: "text", content: expect.stringContaining("MM notes.txt\n?? new.txt") }],
        [{ type: "text", content: expect.stringContaining("-committed line\n+staged line") }],
        [{ type: "text", content: expect.stringContaining("-staged line\n+working line") }],
        [{ type: "text", content: expect.stringContaining("-initial line\n+committed line") }],
      ]);
    },
  );
});

describe("explore subagent", () => {
  it("auto-allows exploration and persists child progress in one trajectory row", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "octo-explore-test-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "notes.txt");
    await fs.writeFile(filePath, "explore-file-marker: oranges are citrus fruits");
    const task = `Find the fruit description in ${filePath}`;
    const delegate: Extract<OctoToolCall, { name: "explore" }> = {
      type: "tool-call",
      name: "explore",
      toolCallId: "delegate",
      original: { task },
      parsed: { task },
    };
    const read: Extract<OctoToolCall, { name: "read" }> = {
      type: "tool-call",
      name: "read",
      toolCallId: "child-read",
      original: { filePath },
      parsed: { filePath },
    };
    const release = deferred();
    const { session, protocolCalls } = await bootSession([
      () => okResult(assistantMessage({ toolCalls: [delegate] })),
      () => okResult(assistantMessage({ toolCalls: [read] })),
      async onTokens => {
        await onTokens("explore-stream-marker", "content");
        await release.promise;
        return okResult(
          assistantMessage({ content: "explore-report-marker: oranges are citrus fruits" }),
        );
      },
      plain("parent-final-marker"),
    ]);
    let prompted = false;
    const unsubscribe = useAppStore.subscribe(state => {
      if (
        state.sessionMode.mode === "live" &&
        state.sessionMode.liveMode.permissionUi.type === "prompt"
      ) {
        prompted = true;
      }
    });
    try {
      await respond(task);
      await waitFor(() => protocolCalls.length === 3 && useAppStore.getState().byteCount > 0);
      expect(protocolCalls[0].tools).toContain("explore");
      expect(protocolCalls[1].tools.sort()).toEqual([
        "git-diff-revisions",
        "git-diff-staged",
        "git-diff-working-tree",
        "git-log",
        "git-show",
        "git-status",
        "glob",
        "grep",
        "list",
        "partial-read",
        "read",
      ]);
      const directive = protocolCalls[1].irs[0];
      if (directive.role !== "user") throw new Error("Expected child directive");
      expect(directive.content.some(part => part.type === "text" && part.content === task)).toBe(
        true,
      );
      expect(protocolCalls[2].irs.at(-1)).toMatchObject({
        role: "tool-output",
        toolCall: { toolCallId: "child-read" },
      });
      expect(currentLive()!.liveMode.trajectoryMode).toMatchObject({
        root: false,
        subagent: "explore",
      });
      expect(useAppStore.getState().inflightResponse).toBeNull();
      expect(historyRoles()).toEqual([
        "user",
        ...assistantSnapshot,
        "tool-invoke-subagent",
        "subagent-trajectory",
      ]);
      const node = useAppStore.getState().history[5];
      if (
        node.type !== "llm-ir" ||
        node.ir.role !== "subagent-trajectory" ||
        node.ir.subagent !== "explore"
      )
        throw new Error("Expected explore trajectory");
      const trajectory = node.ir;
      expect(trajectory.ir.map(ir => ir.role)).toEqual(["user", ...assistantSnapshot, "file-read"]);
      const sessionId = session.metadata.sessionId!;
      expect(dbNodeCount(sessionId)).toBe(6);
      expect(dbLlmIrCount(sessionId, "explore-file-marker")).toBe(1);

      release.resolve();
      await waitTrajectoryMode("ready-for-request");
      expect(prompted).toBe(false);
      expect(dbNodeCount(sessionId)).toBe(9);
      expect(dbLlmIrCount(sessionId, "explore-report-marker")).toBe(1);
      expect(historyRoles()).toEqual([
        "user",
        ...assistantSnapshot,
        "tool-invoke-subagent",
        "subagent-trajectory",
        ...assistantSnapshot,
      ]);
      const updated = useAppStore.getState().history[5];
      expect(updated.nodeId).toBe(node.nodeId);
      expect(updated).not.toBe(node);
      if (updated.type !== "llm-ir") throw new Error("Expected persisted IR");
      expect(updated.ir).toBe(trajectory);
      const [tail] = meaningfulTailIR(trajectory.ir);
      expect(tail).toMatchObject({
        role: "assistant",
        content: "explore-report-marker: oranges are citrus fruits",
      });
      expect(trajectory.ir.map(ir => ir.role)).toEqual([
        "user",
        ...assistantSnapshot,
        "file-read",
        ...assistantSnapshot,
      ]);
      expect(protocolCalls[3].irs.at(-1)).toMatchObject({
        role: "tool-output",
        toolCall: { toolCallId: "delegate" },
        content: [{ type: "text", content: "explore-report-marker: oranges are citrus fruits" }],
      });
      const persisted = loadSession(sessionId);
      expect(persisted?.history).toEqual(
        JSON.parse(JSON.stringify(useAppStore.getState().history)),
      );
    } finally {
      release.resolve();
      unsubscribe();
    }
  });
});

describe("permission gate mirror", () => {
  it("parks on the gate with the input hidden, allows, and persists the run exactly once", async () => {
    const callA = shellCall("call_a", "echo echo-permission-marker");
    const { session } = await bootSession([
      () => okResult(assistantMessage({ toolCalls: [callA] })),
      plain("permission-final-marker"),
    ]);

    await respond("run it");
    const prompt = await waitPermissionUi("prompt");

    const live = currentLive()!;
    expect(live.liveMode.trajectoryMode.mode).toBe("tool-call-permission");
    expect(inputFieldAvailable(live.liveMode.trajectoryMode, live.liveMode.permissionUi)).toBe(
      false,
    );
    expect(permissionControl().toolCall.toolCallId).toBe("call_a");
    await waitForNextTurn(() => prompt.control.allow());

    expect(historyRoles()).toEqual([
      "user",
      ...assistantSnapshot,
      "tool-output",
      ...assistantSnapshot,
    ]);
    expect(answerCountsByToolCallId(useAppStore.getState().history)).toEqual({ call_a: 1 });
    expect(currentLive()!.liveMode.permissionUi.type).toBe("idle");
    const parked = currentLive()!;
    expect(inputFieldAvailable(parked.liveMode.trajectoryMode, parked.liveMode.permissionUi)).toBe(
      true,
    );

    const sessionId = session.metadata.sessionId!;
    expect(dbNodeCount(sessionId)).toBe(8);
    expect(dbLlmIrCount(sessionId, "echo-permission-marker")).toBe(2); // request + output, once each
    expect(dbLlmIrCount(sessionId, "permission-final-marker")).toBe(1);
  });

  it("mirrors rejection: input returns while steering, and the steering is persisted exactly once", async () => {
    const callA = shellCall("call_a", "echo a");
    const callB = shellCall("call_b", "echo b");
    const { session } = await bootSession([
      () => okResult(assistantMessage({ toolCalls: [callA, callB] })),
      plain("reject-final-marker"),
    ]);

    await respond("run both");
    const prompt = await waitPermissionUi("prompt");
    prompt.control.beginReject();

    const awaiting = await waitPermissionUi("awaiting-steering");
    const live = currentLive()!;
    expect(inputFieldAvailable(live.liveMode.trajectoryMode, live.liveMode.permissionUi)).toBe(
      true,
    );

    await waitForNextTurn(() =>
      awaiting.rejectionTx.commitRejection([{ type: "text", content: "steering-reject-marker" }]),
    );

    expect(historyRoles()).toEqual([
      "user",
      ...assistantSnapshot,
      "tool-reject",
      "tool-skip-output",
      "user",
      ...assistantSnapshot,
    ]);
    expect(answerCountsByToolCallId(useAppStore.getState().history)).toEqual({
      call_a: 1,
      call_b: 1,
    });
    expect(currentLive()!.liveMode.permissionUi.type).toBe("idle");

    const sessionId = session.metadata.sessionId!;
    expect(dbLlmIrCount(sessionId, "steering-reject-marker")).toBe(1);
    expect(dbLlmIrCount(sessionId, "reject-final-marker")).toBe(1);
  });

  it("whitelisting auto-allows later batches of the same tool without prompting", async () => {
    const callA = shellCall("call_a", "echo a");
    const callB = shellCall("call_b", "echo b");
    const { session } = await bootSession([
      () => okResult(assistantMessage({ toolCalls: [callA] })),
      plain("first done"),
      () => okResult(assistantMessage({ toolCalls: [callB] })),
      plain("second done"),
    ]);

    await respond("run one");
    const prompt = await waitPermissionUi("prompt");
    await waitForNextTurn(() => prompt.control.allowAndWhitelist());

    expect(useAppStore.getState().whitelistState.has("shell:*")).toBe(true);

    // If the whitelist didn't apply, the gate parks forever and this times out.
    await waitForNextTurn(() => respond("run another"));

    expect(historyRoles()).toEqual([
      "user",
      ...assistantSnapshot,
      "tool-output",
      ...assistantSnapshot,
      "user",
      ...assistantSnapshot,
      "tool-output",
      ...assistantSnapshot,
    ]);
    expect(answerCountsByToolCallId(useAppStore.getState().history)).toEqual({
      call_a: 1,
      call_b: 1,
    });
    const sessionId = session.metadata.sessionId!;
    expect(dbNodeCount(sessionId)).toBe(16);
  });

  it("interrupting at the gate persists skip markers so no tool call dangles", async () => {
    const callA = shellCall("call_a", "echo a");
    const callB = shellCall("call_b", "echo b");
    await bootSession([() => okResult(assistantMessage({ toolCalls: [callA, callB] }))]);

    await respond("run both");
    (await waitPermissionUi("prompt")).control.allow();

    // Wait specifically for call_b's prompt: the mirror may still show call_a's park.
    await waitFor(() => {
      const live = currentLive();
      if (live == null) return null;
      const ui = live.liveMode.permissionUi;
      return ui.type === "prompt" && ui.control.toolCall.toolCallId === "call_b" ? ui : null;
    });
    const parked = await waitTrajectoryMode("tool-call-permission");
    await waitForNextTurn(() => parked.control.interrupt());

    expect(historyRoles()).toEqual([
      "user",
      ...assistantSnapshot,
      "tool-output",
      "tool-skip-output",
    ]);
    expect(currentLive()!.liveMode.turnState).toBe("interrupted");
    expect(unansweredToolCallIds(useAppStore.getState().history)).toEqual([]);
  });

  it("quit preserves unanswered calls and loading deliberately interrupts them without execution", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "octo-state-test-"));
    tempDirs.push(dir);
    const marker = path.join(dir, "started");

    const callA = shellCall("call_a", `touch ${marker} && sleep 30`);
    const callB = shellCall("call_b", "echo b");
    const { session } = await bootSession([
      () => okResult(assistantMessage({ toolCalls: [callA, callB] })),
    ]);

    await respond("run both");
    (await waitPermissionUi("prompt")).control.allow();
    await waitFor(() => existsSync(marker));

    const saved = JSON.stringify(useAppStore.getState().history);
    const live = currentLive()!;
    live.trajectory.exitController.abort();
    await live.trajectory.finished;

    expect(currentLive()!.liveMode.trajectoryMode.mode).toBe("aborted");
    expect(JSON.stringify(useAppStore.getState().history)).toBe(saved);
    expect(unansweredToolCallIds(useAppStore.getState().history)).toEqual(["call_a", "call_b"]);
    const sessionId = session.metadata.sessionId!;
    const loaded = loadSession(sessionId);
    if (loaded == null) throw new Error("Expected saved session");
    expect(loaded.history).toEqual(JSON.parse(saved));

    const mockProtocol = makeProtocol([]);
    await bootControls.hydrate({
      ...loaded,
      config: agentConfig,
      transport: new LocalTransport(),
      protocol: mockProtocol.protocol,
    });
    await waitTrajectoryMode("ready-for-request");
    expect(mockProtocol.calls).toEqual([]);
    expect(currentLive()!.liveMode.permissionUi.type).toBe("idle");
    expect(historyRoles()).toEqual([
      "user",
      ...assistantSnapshot,
      "tool-skip-output",
      "tool-skip-output",
    ]);
    expect(answerCountsByToolCallId(useAppStore.getState().history)).toEqual({
      call_a: 1,
      call_b: 1,
    });
    expect(loadSession(sessionId)?.history).toEqual(
      JSON.parse(JSON.stringify(useAppStore.getState().history)),
    );
  }, 30_000);
});

describe("error-mode mirrors", () => {
  it("maps a missing API key to the auth-error mode without a protocol call", async () => {
    delete process.env["OCTO_STATE_TEST_API_KEY"];
    const { protocolCalls } = await bootSession([plain("auth-after-marker")]);

    await respond("hi");
    const authError = await waitTrajectoryMode("auth-error");

    expect(protocolCalls.length).toBe(0);
    expect(authError.authError.length).toBeGreaterThan(0);

    process.env["OCTO_STATE_TEST_API_KEY"] = "test-key";
    await waitForNextTurn(() => authError.control.retry());
    expect(protocolCalls.length).toBe(1);
    expect(historyRoles()).toEqual(["user", "auth-error", "error-retry", ...assistantSnapshot]);
  });

  it("mirrors a legacy compaction-error rewind, restoring the draft and slicing history", async () => {
    const seededUsage = protocols.protocolUsage(200_000, 10);
    const { session, protocolCalls } = await hydrateSession(
      [
        {
          type: "llm-ir",
          ir: { role: "user", content: [{ type: "text", content: "original prompt" }] },
        },
        { type: "llm-ir", ir: assistantMessage({ content: "seeded answer", usage: seededUsage }) },
        {
          type: "llm-ir",
          ir: { role: "user", content: [{ type: "text", content: "new question" }] },
        },
        {
          type: "llm-ir",
          ir: { role: "compaction-error", requestError: "empty summary", curl: null },
        },
      ],
      [
        // After the rewind, the seeded usage trips autocompaction on the edited request.
        plain("rewind-summary-marker"),
        plain("edited-response-marker"),
      ],
    );

    const nonceAfterHydrate = useAppStore.getState().inputResetNonce;
    const compactionError = await waitTrajectoryMode("compaction-error");
    expect(protocolCalls).toHaveLength(0);

    await waitForNextTurn(() => compactionError.control.rewind());

    // The rewind trims back past the failed prompt, restores it as the draft query, and leaves
    // the hydrated prefix intact.
    expect(useAppStore.getState().query).toBe("new question");
    expect(useAppStore.getState().inputResetNonce).toBeGreaterThan(nonceAfterHydrate);
    expect(historyRoles()).toEqual(["user", "assistant"]);
    expect(dbNodeCount(session.metadata.sessionId!)).toBe(4);

    await waitForNextTurn(() => respond("edited prompt text"));

    expect(protocolCalls.length).toBe(2);
    expect(historyRoles()).toEqual([
      "user",
      "assistant",
      "user",
      "request-snapshot-begin",
      "checkpoint",
      "request-snapshot-end",
      ...assistantSnapshot,
    ]);
    expect(dbNodeCount(session.metadata.sessionId!)).toBe(11);
    // The edited request reaches the model in the re-compaction; after it, requests lower to
    // just the checkpoint.
    const compactionRequest = protocolCalls[0].irs;
    expect(compactionRequest.map(m => m.role)).toEqual(["user", "assistant", "user", "user"]);
    const editedUser = compactionRequest[2];
    if (editedUser.role !== "user") throw new Error("impossible");
    expect(editedUser.content).toEqual([{ type: "text", content: "edited prompt text" }]);
    expect(protocolCalls[1].irs.map(m => m.role)).toEqual(["lowered-checkpoint"]);
  });

  it("preserves a rewind draft when the session disappears", async () => {
    const image = {
      mimeType: "image/png" as const,
      base64Data: "aW1hZ2U=",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
      filePath: "/test/deleted-session.png",
      sizeBytes: 5,
    };
    const { initialSessionId } = await hydrateSession(
      [
        {
          type: "llm-ir",
          ir: { role: "user", content: [{ type: "text", content: "original prompt" }] },
        },
        { type: "llm-ir", ir: assistantMessage({ content: "seeded answer" }) },
        {
          type: "llm-ir",
          ir: {
            role: "user",
            content: [
              { type: "text", content: "preserve this draft" },
              { type: "image", image },
            ],
          },
        },
        {
          type: "llm-ir",
          ir: { role: "compaction-error", requestError: "empty summary", curl: null },
        },
      ],
      [],
    );
    const compactionError = await waitTrajectoryMode("compaction-error");
    const historyBeforeRewind = useAppStore.getState().history;
    const nonceBeforeRewind = useAppStore.getState().inputResetNonce;
    expect(deleteSession(initialSessionId)).toBe(true);

    await compactionError.control.rewind();

    const lost = useAppStore.getState().sessionMode;
    expect(lost.mode).toBe("lost");
    if (lost.mode !== "lost") throw new Error("Expected a lost session");
    await lost.trajectory.finished;
    expect(lost.trajectory.instance.mode.mode).toBe("aborted");
    expect(lost.sessionId).toBe(initialSessionId);
    expect(lost.sessionLostError).toContain("does not exist");
    expect(useAppStore.getState().history).toEqual(historyBeforeRewind);
    expect(useAppStore.getState().query).toBe("preserve this draft");
    expect(useAppStore.getState().attachedImages).toEqual([image]);
    expect(useAppStore.getState().inputResetNonce).toBeGreaterThan(nonceBeforeRewind);
  });

  it("degrades to the lost mode when the session is deleted before the next turn", async () => {
    const { session } = await bootSession([plain("first")]);
    await waitForNextTurn(() => respond("hi"));
    const sessionId = session.metadata.sessionId!;

    expect(deleteSession(sessionId)).toBe(true);

    await respond("again");
    const lost = await waitFor(() => {
      const mode = useAppStore.getState().sessionMode;
      return mode.mode === "lost" ? mode : null;
    });

    expect(lost.sessionId).toBe(sessionId);
    expect(lost.sessionLostError).toContain("does not exist");
    expect(useAppStore.getState().history).toHaveLength(4);
  });
});

describe("history persistence (BUGS.md #8, #12)", () => {
  it("persists each failed-batch commit in one SQL transaction", async () => {
    const { session } = await bootSession([
      () => {
        return okResult(
          assistantMessage({
            toolCalls: [
              {
                type: "malformed-tool-request",
                error: "bad json",
                call: { original: { name: "shell", arguments: "{oops" } },
                toolCallId: "malformed",
              },
              shellCall("skipped", "echo must-not-run"),
            ],
          }),
        );
      },
      plain("recovered"),
    ]);
    const database = db();
    const transaction = database.transaction.bind(database);
    const committedHistories: Array<readonly HistoryNode[]> = [];
    // Observe our transaction boundaries, not individual SQL statements or store
    // updates: splitting one commit across multiple transactions must fail this test.
    const transactions = spyOn(database, "transaction").mockImplementation((callback, options) => {
      const result = transaction(callback, options);
      const sessionId =
        session.metadata.sessionId ??
        expectExists(
          database
            .select({ uuid: sessions.sessionUuid })
            .from(sessions)
            .orderBy(desc(sessions.id))
            .get(),
        ).uuid;
      const loaded = loadSession(sessionId);
      if (loaded == null) throw new Error("Committed session could not be reloaded");
      committedHistories.push(loaded.history);
      return result;
    });
    try {
      await waitForNextTurn(() => respond("try the tools"));
    } finally {
      transactions.mockRestore();
    }

    const failedBatch = [
      "user",
      "request-snapshot-begin",
      "assistant",
      "tool-parse-error",
      "tool-skip-output",
      "request-snapshot-end",
    ] as const;
    expect(
      committedHistories.map(history => {
        return history.map(node => (node.type === "llm-ir" ? node.ir.role : node.type));
      }),
    ).toEqual([["user"], [...failedBatch], [...failedBatch, ...assistantSnapshot]]);
    expect(unansweredToolCallIds(committedHistories[1])).toEqual([]);
    expect(committedHistories.at(-1)).toEqual(
      JSON.parse(JSON.stringify(useAppStore.getState().history)),
    );
  });

  it("persists compaction and retry IRs exactly once in the same run", async () => {
    const malformed = {
      type: "malformed-tool-request" as const,
      error: "bad json",
      call: { original: { name: "shell", arguments: "{oops" } },
      toolCallId: "call_mixed",
    };
    const { session, protocolCalls } = await bootSession([
      () =>
        okResult(
          assistantMessage({
            content: "mixed-attempt-marker",
            usage: protocols.protocolUsage(200_000, 10),
            toolCalls: [malformed],
          }),
        ),
      plain("mixed-summary-marker"), // compaction summary
      plain("mixed-final-marker"),
    ]);

    await waitForNextTurn(() => respond("hi"));

    expect(protocolCalls.length).toBe(3);
    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "assistant",
      "tool-parse-error",
      "request-snapshot-end",
      "request-snapshot-begin",
      "checkpoint",
      "request-snapshot-end",
      ...assistantSnapshot,
    ]);
    expect(unansweredToolCallIds(useAppStore.getState().history)).toEqual([]);

    const sessionId = session.metadata.sessionId!;
    expect(dbNodeCount(sessionId)).toBe(11);
    expect(dbLlmIrCount(sessionId, "mixed-attempt-marker")).toBe(1);
    expect(dbLlmIrCount(sessionId, "call_mixed")).toBe(2); // request + parse error, once each
    expect(dbLlmIrCount(sessionId, "mixed-summary-marker")).toBe(1);
    expect(dbLlmIrCount(sessionId, "mixed-final-marker")).toBe(1);
  });

  it("keeps a notification appended mid-run on the same branch", async () => {
    const gate = deferred();
    const { session } = await bootSession([
      async () => {
        await gate.promise;
        return okResult(assistantMessage({ content: "notify-after-marker" }));
      },
    ]);

    await respond("hi");
    await waitFor(() => useAppStore.getState().history.length === 1);
    useAppStore.getState().notify("mid-run-notify-marker");
    gate.resolve();
    await waitTrajectoryMode("ready-for-request");

    expect(historyRoles()).toEqual(["user", "notification", ...assistantSnapshot]);
    const sessionId = session.metadata.sessionId!;
    expect(dbNodeCount(sessionId)).toBe(5);
    expect(dbLlmIrCount(sessionId, "notify-after-marker")).toBe(1);
  });

  it("persists the partial response exactly once when interrupted mid-stream", async () => {
    const { session } = await bootSession([
      async (onTokens, params) => {
        await onTokens("partial-stream-marker", "content");
        // Abort-aware park: the arc must see the abort after tokens were emitted.
        await new Promise<void>(resolve => {
          if (params.abortSignal.aborted) return resolve();
          params.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return okResult(assistantMessage({ content: "unreached-full-answer" }));
      },
    ]);

    await respond("hi");
    const responding = await waitTrajectoryMode("responding");
    await responding.control.interrupt();
    await waitTrajectoryMode("ready-for-request");

    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "assistant",
      "interrupted-by-user",
      "request-snapshot-end",
    ]);
    const sessionId = session.metadata.sessionId!;
    expect(dbNodeCount(sessionId)).toBe(5);
    expect(dbLlmIrCount(sessionId, "partial-stream-marker")).toBe(1);
    expect(dbLlmIrCount(sessionId, "unreached-full-answer")).toBe(0);
  });

  it("transparently rewinds an interrupted reasoning-only turn, restoring the draft", async () => {
    const { session } = await bootSession([
      async (onTokens, params) => {
        await onTokens("reasoning-stream-marker", "reasoning");
        // Abort-aware park: the arc must see the abort after tokens were emitted.
        await new Promise<void>(resolve => {
          if (params.abortSignal.aborted) return resolve();
          params.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return okResult(assistantMessage({ content: "unreached-full-answer" }));
      },
      plain("edited-response-marker"),
    ]);

    await respond("hi");
    const originalSessionId = await waitFor(() => session.metadata.sessionId);
    const responding = await waitTrajectoryMode("responding");
    await responding.control.interrupt();
    await waitTrajectoryMode("ready-for-request");
    await waitFor(() => useAppStore.getState().history.length === 0);

    expect(useAppStore.getState().query).toBe("hi");
    expect(useAppStore.getState().inflightResponse).toBeNull();
    expect(session.metadata.sessionId).toBe(originalSessionId);
    const rewoundSession = expectExists(currentLive()).session;
    expect(rewoundSession.metadata.sessionId).toBeNull();
    expect(dbLlmIrCount(originalSessionId, "reasoning-stream-marker")).toBe(0);
    expect(dbLlmIrCount(originalSessionId, "unreached-full-answer")).toBe(0);
    expect(dbNodeCount(originalSessionId)).toBe(4);

    // The restored draft can be edited and sent, continuing the turn cleanly.
    await waitForNextTurn(() => respond("edited hi"));
    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "assistant",
      "request-snapshot-end",
    ]);
    const newSessionId = expectExists(rewoundSession.metadata.sessionId);
    expect(newSessionId).not.toBe(originalSessionId);
    expect(dbNodeCount(originalSessionId)).toBe(4);
    expect(dbNodeCount(newSessionId)).toBe(4);
    expect(loadSession(newSessionId)?.history).toEqual(
      JSON.parse(JSON.stringify(useAppStore.getState().history)),
    );
  });

  it("keeps an interrupted reasoning-only turn when a draft was in progress", async () => {
    await bootSession([
      async (onTokens, params) => {
        await onTokens("reasoning-stream-marker", "reasoning");
        await new Promise<void>(resolve => {
          if (params.abortSignal.aborted) return resolve();
          params.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return okResult(assistantMessage({ content: "unreached-full-answer" }));
      },
    ]);

    await respond("hi");
    const responding = await waitTrajectoryMode("responding");
    useAppStore.getState().setQuery("draft in progress");
    await responding.control.interrupt();
    await waitTrajectoryMode("ready-for-request");

    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "interrupted-by-user",
      "request-snapshot-end",
    ]);
    expect(useAppStore.getState().query).toBe("draft in progress");
  });

  it("drops mid-turn reasoning progress without rewinding when interrupted", async () => {
    await bootSession([
      () => okResult(assistantMessage({ toolCalls: [shellCall("call_a", "echo hi")] })),
      async (onTokens, params) => {
        await onTokens("reasoning-stream-marker", "reasoning");
        await new Promise<void>(resolve => {
          if (params.abortSignal.aborted) return resolve();
          params.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return okResult(assistantMessage({ content: "unreached-full-answer" }));
      },
    ]);

    useAppStore.setState({ unchained: true });
    await respond("hi");
    // Wait out the first tool-calling response before arming on the second one.
    await waitFor(() => historyRoles().includes("tool-output"));
    const responding = await waitTrajectoryMode("responding");
    await responding.control.interrupt();
    await waitTrajectoryMode("ready-for-request");

    // The reasoning tokens are gone, the interruption is marked, and the turn is kept: the
    // rewind only fires when the interrupted turn began with a user message.
    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "assistant",
      "request-snapshot-end",
      "tool-output",
      "request-snapshot-begin",
      "interrupted-by-user",
      "request-snapshot-end",
    ]);
    expect(useAppStore.getState().query).toBe("");
    expect(useAppStore.getState().inflightResponse).toBeNull();
  });

  it("salvages queued steering into the draft instead of rolling back when interrupted", async () => {
    await bootSession([
      async (onTokens, params) => {
        await onTokens("reasoning-stream-marker", "reasoning");
        await new Promise<void>(resolve => {
          if (params.abortSignal.aborted) return resolve();
          params.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return okResult(assistantMessage({ content: "unreached-full-answer" }));
      },
    ]);

    await respond("hi");
    const responding = await waitTrajectoryMode("responding");
    await responding.control.enqueueSteering([{ type: "text", content: "queued one" }]);
    await responding.control.enqueueSteering([{ type: "text", content: "queued two" }]);
    await waitFor(() => useAppStore.getState().queuedSteering.length === 2);
    await responding.control.interrupt();
    await waitTrajectoryMode("ready-for-request");

    // The salvaged queue lands in the draft concatenated, and the turn is kept: the
    // now-non-empty draft vetoes the transparent rewind.
    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "interrupted-by-user",
      "request-snapshot-end",
    ]);
    expect(useAppStore.getState().queuedSteering).toEqual([]);
    expect(useAppStore.getState().query).toBe("queued one\nqueued two");
  });

  it("appends an in-progress draft after salvaged steering when interrupted", async () => {
    await bootSession([
      async (onTokens, params) => {
        await onTokens("reasoning-stream-marker", "reasoning");
        await new Promise<void>(resolve => {
          if (params.abortSignal.aborted) return resolve();
          params.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return okResult(assistantMessage({ content: "unreached-full-answer" }));
      },
    ]);

    await respond("hi");
    const responding = await waitTrajectoryMode("responding");
    await responding.control.enqueueSteering([{ type: "text", content: "queued steering" }]);
    useAppStore.getState().setQuery("draft in progress");
    await responding.control.interrupt();
    await waitTrajectoryMode("ready-for-request");

    expect(historyRoles()).toEqual([
      "user",
      "request-snapshot-begin",
      "interrupted-by-user",
      "request-snapshot-end",
    ]);
    expect(useAppStore.getState().query).toBe("queued steering\ndraft in progress");
  });
});

describe("inputFieldAvailable", () => {
  const idle: PermissionUiState = { type: "idle" };
  const steering: PermissionUiState = {
    type: "awaiting-steering",
    rejectionTx: { commitRejection: () => {} },
  };
  const ready: TrajectoryMode<OctoAgent> = {
    root: true,
    mode: "ready-for-request",
    control: {
      running: false,
      enqueueSteering: async () => {},
      requestCompaction: () => false,
      rewindTo: async () => {},
    },
  };
  const error: TrajectoryMode<OctoAgent> = {
    root: true,
    mode: "request-error",
    requestError: "boom",
    curl: null,
    control: { running: false, retry: () => {}, rewind: async () => {} },
  };

  it("is available when ready for a request", () => {
    expect(inputFieldAvailable(ready, idle)).toBe(true);
  });

  it("stays available during a permission check with no visible prompt", () => {
    const toolCall = shellCall("permission", "echo test");
    const permission: TrajectoryMode<OctoAgent> = {
      root: true,
      mode: "tool-call-permission",
      toolCalls: [toolCall],
      toolCall,
      control: {
        running: true,
        enqueueSteering: async () => {},
        requestCompaction: () => false,
        interrupt: async () => {},
      },
    };
    expect(inputFieldAvailable(permission, idle)).toBe(true);
  });

  it("is hidden while an error mode is parked, and shown again when steering a rejection", () => {
    expect(inputFieldAvailable(error, idle)).toBe(false);
    expect(inputFieldAvailable(error, steering)).toBe(true);
  });

  it("is hidden when aborted", () => {
    expect(
      inputFieldAvailable({ root: true, mode: "aborted", control: { running: false } }, idle),
    ).toBe(false);
  });
});
