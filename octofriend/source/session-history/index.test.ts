import { describe, expect, it } from "bun:test";
import { db } from "../db/db.ts";
import { historyItems, llmIrs, notifications, treeNodes } from "./schema/session-history-schema.ts";
import {
  createSession,
  deleteSession,
  latestModelJson,
  loadSession,
  rewriteHistoryTail,
  SessionNotFoundError,
  type HistoryItem,
} from "./index.ts";
import { NO_MODEL_RECORDED, serializeModelJson } from "./model-json.ts";
import type { ModelConfig } from "../config.ts";

const LOCAL_CLI_ARGS = { kind: "local" } as const;

function testModel(nickname: string): ModelConfig {
  return {
    nickname,
    model: nickname,
    context: 128_000,
    baseUrl: "http://localhost",
  };
}

const TEST_MODEL_JSON = serializeModelJson(testModel("test-model"));

function userMessage(content: string): HistoryItem {
  return {
    type: "llm-ir",
    ir: {
      role: "user",
      content: [{ type: "text", content }],
    },
  };
}

function countRows() {
  return {
    historyItems: db().select({ id: historyItems.id }).from(historyItems).all().length,
    llmIrs: db().select({ id: llmIrs.id }).from(llmIrs).all().length,
    notifications: db().select({ id: notifications.id }).from(notifications).all().length,
  };
}

describe("deleteSession", () => {
  it("deletes an existing session", () => {
    const session = createSession("/test/delete-session", LOCAL_CLI_ARGS);
    rewriteHistoryTail({
      session,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Delete me")],
      modelJson: TEST_MODEL_JSON,
    });
    const sessionId = session.metadata.sessionId;
    expect(sessionId).not.toBeNull();

    expect(deleteSession(sessionId!)).toBe(true);
    expect(loadSession(sessionId!)).toBeNull();
    expect(deleteSession(sessionId!)).toBe(false);
  });

  it("reports a deleted session before inserting more history", () => {
    const session = createSession("/test/stale-session", LOCAL_CLI_ARGS);
    const history = rewriteHistoryTail({
      session,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Initial message")],
      modelJson: TEST_MODEL_JSON,
    });
    const sessionId = session.metadata.sessionId;
    expect(sessionId).not.toBeNull();
    expect(deleteSession(sessionId!)).toBe(true);

    let thrown: unknown;
    try {
      rewriteHistoryTail({
        session,
        history,
        from: history.length,
        itemsToInsert: [userMessage("Late message")],
        modelJson: TEST_MODEL_JSON,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SessionNotFoundError);
    expect(thrown).toMatchObject({
      sessionId,
      message: `Session ${sessionId} does not exist.`,
    });
  });

  it("removes the session's history items and their payload rows", () => {
    const session = createSession("/test/delete-payloads", LOCAL_CLI_ARGS);
    const baseline = countRows();

    rewriteHistoryTail({
      session,
      history: [],
      from: 0,
      itemsToInsert: [
        userMessage("Garbage collect me"),
        { type: "notification", content: "and me" },
      ],
      modelJson: TEST_MODEL_JSON,
    });
    expect(countRows()).toEqual({
      historyItems: baseline.historyItems + 2,
      llmIrs: baseline.llmIrs + 1,
      notifications: baseline.notifications + 1,
    });

    expect(deleteSession(session.metadata.sessionId!)).toBe(true);
    expect(countRows()).toEqual(baseline);
  });

  it("leaves other sessions' history rows intact", () => {
    const keep = createSession("/test/keep-session", LOCAL_CLI_ARGS);
    rewriteHistoryTail({
      session: keep,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Keep me")],
      modelJson: TEST_MODEL_JSON,
    });
    const drop = createSession("/test/drop-session", LOCAL_CLI_ARGS);
    rewriteHistoryTail({
      session: drop,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Drop me")],
      modelJson: TEST_MODEL_JSON,
    });

    expect(deleteSession(drop.metadata.sessionId!)).toBe(true);

    expect(loadSession(keep.metadata.sessionId!)).not.toBeNull();
    const remaining = db()
      .select({ json: llmIrs.json })
      .from(llmIrs)
      .all()
      .map(row => row.json);
    expect(remaining.some(json => json.includes("Keep me"))).toBe(true);
    expect(remaining.some(json => json.includes("Drop me"))).toBe(false);
  });
});

it("starts a new session for a root replacement and retains the original branch", () => {
  const session = createSession("/test/branched-edit", LOCAL_CLI_ARGS);
  const original = rewriteHistoryTail({
    session,
    history: [],
    from: 0,
    itemsToInsert: [userMessage("Original"), { type: "notification", content: "Later" }],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const originalTreeId = session.treeId;
  const edited = rewriteHistoryTail({
    session,
    history: original,
    from: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });

  const editedSessionId = session.metadata.sessionId!;
  expect(editedSessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);
  expect(loadSession(editedSessionId)?.history).toEqual(edited);
  expect(
    db()
      .select({ id: treeNodes.id, parentId: treeNodes.parentId, treeId: treeNodes.treeId })
      .from(treeNodes)
      .all(),
  ).toEqual(
    expect.arrayContaining([
      { id: original[0].nodeId, parentId: null, treeId: originalTreeId },
      { id: original[1].nodeId, parentId: original[0].nodeId, treeId: originalTreeId },
      { id: edited[0].nodeId, parentId: null, treeId: session.treeId },
    ]),
  );
});

it("reloads a pure partial rewind without deleting the old leaf or changing sessions", () => {
  const session = createSession("/test/branched-rewind", LOCAL_CLI_ARGS);
  const original = rewriteHistoryTail({
    session,
    history: [],
    from: 0,
    itemsToInsert: [userMessage("Original"), { type: "notification", content: "Later" }],
    modelJson: TEST_MODEL_JSON,
  });
  const sessionId = session.metadata.sessionId!;
  const rewound = rewriteHistoryTail({
    session,
    history: original,
    from: 1,
    itemsToInsert: [],
    modelJson: TEST_MODEL_JSON,
  });

  expect(rewound).toEqual(original.slice(0, 1));
  expect(session.metadata.sessionId).toBe(sessionId);
  expect(loadSession(sessionId)?.history).toEqual(rewound);
  expect(db().select({ id: treeNodes.id }).from(treeNodes).all()).toContainEqual({
    id: original[1].nodeId,
  });
});

it("lazily creates a new session after a full root rewind and another message", () => {
  const session = createSession("/test/full-rewind", LOCAL_CLI_ARGS);
  const original = rewriteHistoryTail({
    session,
    history: [],
    from: 0,
    itemsToInsert: [userMessage("Original"), { type: "notification", content: "Later" }],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;

  const rewound = rewriteHistoryTail({
    session,
    history: original,
    from: 0,
    itemsToInsert: [],
    modelJson: TEST_MODEL_JSON,
  });

  expect(rewound).toEqual([]);
  expect(session).toMatchObject({ metadata: { sessionId: null }, treeId: null, launchId: null });
  expect(loadSession(originalSessionId)?.history).toEqual(original);

  const next = rewriteHistoryTail({
    session,
    history: rewound,
    from: 0,
    itemsToInsert: [userMessage("Next")],
    modelJson: TEST_MODEL_JSON,
  });

  const nextSessionId = session.metadata.sessionId!;
  expect(nextSessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);
  expect(loadSession(nextSessionId)?.history).toEqual(next);
});

it("keeps the original live session intact when a root replacement fails", () => {
  const session = createSession("/test/root-edit-failure", LOCAL_CLI_ARGS);
  const original = rewriteHistoryTail({
    session,
    history: [],
    from: 0,
    itemsToInsert: [userMessage("Original")],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const originalMetadata = session.metadata;
  const originalTreeId = session.treeId;
  const originalLaunchId = session.launchId;
  const rootEdit = {
    session,
    history: original,
    from: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  };

  db().run(`CREATE TEMP TRIGGER reject_root_edit BEFORE INSERT ON tree_nodes
    BEGIN SELECT RAISE(ABORT, 'Cannot insert edited message'); END`);
  try {
    expect(() => rewriteHistoryTail(rootEdit)).toThrow("Cannot insert edited message");
  } finally {
    db().run("DROP TRIGGER reject_root_edit");
  }

  expect(session.metadata).toEqual(originalMetadata);
  expect(session.treeId).toBe(originalTreeId);
  expect(session.launchId).toBe(originalLaunchId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);

  const edited = rewriteHistoryTail(rootEdit);
  expect(session.metadata.sessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);
  expect(loadSession(session.metadata.sessionId!)?.history).toEqual(edited);
});

it("starts a new session for a root edit after a concurrent writer extends the original", () => {
  const session = createSession("/test/concurrent-root-edit", LOCAL_CLI_ARGS);
  const original = rewriteHistoryTail({
    session,
    history: [],
    from: 0,
    itemsToInsert: [userMessage("Original")],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const other = loadSession(originalSessionId)!;
  const otherHistory = rewriteHistoryTail({
    session: other.session,
    history: other.history,
    from: other.history.length,
    itemsToInsert: [{ type: "notification", content: "Other writer" }],
    modelJson: TEST_MODEL_JSON,
  });

  const edited = rewriteHistoryTail({
    session,
    history: original,
    from: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });

  expect(session.metadata.sessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(otherHistory);
  expect(loadSession(session.metadata.sessionId!)?.history).toEqual(edited);
});

it("branches from a message with more than a thousand saved descendants", () => {
  const session = createSession("/test/long-edit", LOCAL_CLI_ARGS);
  const history = rewriteHistoryTail({
    session,
    history: [],
    from: 0,
    itemsToInsert: [
      userMessage("Original"),
      ...Array.from(
        { length: 1200 },
        (): HistoryItem => ({ type: "notification", content: "Later" }),
      ),
    ],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const edited = rewriteHistoryTail({
    session,
    history,
    from: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });
  const sessionId = session.metadata.sessionId;
  if (sessionId == null) throw new Error("Missing session id");
  expect(sessionId).not.toBe(originalSessionId);
  expect(edited).toHaveLength(1);
  expect(loadSession(originalSessionId)?.history).toEqual(history);
  expect(loadSession(sessionId)?.history).toEqual(edited);
});

describe("model identifiers", () => {
  it("persists the serialized model on history nodes", () => {
    const session = createSession("/test/model-json", LOCAL_CLI_ARGS);
    const smartModelJson = serializeModelJson(testModel("smart-model"));
    rewriteHistoryTail({
      session,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Hello")],
      modelJson: smartModelJson,
    });
    const sessionId = session.metadata.sessionId!;

    const loaded = loadSession(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.history.map(node => node.modelJson)).toEqual([smartModelJson]);
    expect(latestModelJson(loaded!.history)).toBe(smartModelJson);
  });

  it("resumes with the most recently persisted model", () => {
    const session = createSession("/test/model-switch", LOCAL_CLI_ARGS);
    const smartModelJson = serializeModelJson(testModel("smart-model"));
    const fastModelJson = serializeModelJson(testModel("fast-model"));
    const first = rewriteHistoryTail({
      session,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Hello")],
      modelJson: smartModelJson,
    });
    rewriteHistoryTail({
      session,
      history: first,
      from: first.length,
      itemsToInsert: [userMessage("Switch")],
      modelJson: fastModelJson,
    });
    const sessionId = session.metadata.sessionId!;

    const loaded = loadSession(sessionId)!;
    expect(loaded.history.map(node => node.modelJson)).toEqual([smartModelJson, fastModelJson]);
    expect(latestModelJson(loaded.history)).toBe(fastModelJson);
  });

  it("treats the legacy sentinel as no recorded model", () => {
    const session = createSession("/test/model-legacy", LOCAL_CLI_ARGS);
    rewriteHistoryTail({
      session,
      history: [],
      from: 0,
      itemsToInsert: [userMessage("Hello")],
      modelJson: NO_MODEL_RECORDED,
    });
    const sessionId = session.metadata.sessionId!;

    const loaded = loadSession(sessionId)!;
    expect(loaded.history.map(node => node.modelJson)).toEqual([null]);
    expect(latestModelJson(loaded.history)).toBeNull();
  });
});
