import { describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../db/db.ts";
import { expectExists } from "../db/query.ts";
import {
  historyItems,
  launches,
  llmIrs,
  notifications,
  sessions,
  treeNodes,
  trees,
} from "./schema/session-history-schema.ts";
import {
  createSession,
  deleteSession,
  endpointModelJson,
  listSessions,
  loadSession,
  MISSING_EDIT_TARGET,
  rewindActiveHistoryPath,
  updateActiveHistoryPath,
  SessionNotFoundError,
  type HistoryItem,
  type HistoryNode,
  type NonEmptyHistoryItems,
  type Session,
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

function treeIdForNode(node: HistoryNode) {
  return expectExists(
    db()
      .select({ treeId: treeNodes.treeId })
      .from(treeNodes)
      .where(eq(treeNodes.id, node.nodeId))
      .get(),
  ).treeId;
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
    updateActiveHistoryPath({
      session,
      history: [],
      firstDiscardedIndex: 0,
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
    const { history } = updateActiveHistoryPath({
      session,
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage("Initial message")],
      modelJson: TEST_MODEL_JSON,
    });
    const sessionId = session.metadata.sessionId;
    expect(sessionId).not.toBeNull();
    expect(deleteSession(sessionId!)).toBe(true);

    let thrown: unknown;
    try {
      updateActiveHistoryPath({
        session,
        history,
        firstDiscardedIndex: history.length,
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

    updateActiveHistoryPath({
      session,
      history: [],
      firstDiscardedIndex: 0,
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
    updateActiveHistoryPath({
      session: keep,
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage("Keep me")],
      modelJson: TEST_MODEL_JSON,
    });
    const drop = createSession("/test/drop-session", LOCAL_CLI_ARGS);
    updateActiveHistoryPath({
      session: drop,
      history: [],
      firstDiscardedIndex: 0,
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

  it("protects a shared tree until its last session is deleted", () => {
    const { session: original, history } = updateActiveHistoryPath({
      session: createSession("/test/shared-tree", LOCAL_CLI_ARGS),
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage("Shared"), userMessage("Original only")],
      modelJson: TEST_MODEL_JSON,
    });
    const treeId = treeIdForNode(history[0]);
    const branchId = crypto.randomUUID();
    db()
      .insert(sessions)
      .values({
        sessionUuid: branchId,
        endpointNodeId: history[0].nodeId,
      })
      .run();

    expect(deleteSession(expectExists(original.metadata.sessionId))).toBe(true);
    expect(() => db().delete(trees).where(eq(trees.id, treeId)).run()).toThrow(
      "FOREIGN KEY constraint failed",
    );
    expect(loadSession(branchId)?.history).toEqual([history[0]]);
    expect(deleteSession(branchId)).toBe(true);
    expect(db().select().from(trees).where(eq(trees.id, treeId)).get()).toBeUndefined();
  });
});

it("keeps both branches after an edit and rewind until the session is deleted", () => {
  const { session, history: original } = updateActiveHistoryPath({
    session: createSession("/test/protected-branches", LOCAL_CLI_ARGS),
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Root"), userMessage("Original")],
    modelJson: TEST_MODEL_JSON,
  });
  const { session: editedSession, history: edited } = updateActiveHistoryPath({
    session,
    history: original,
    firstDiscardedIndex: 1,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });
  const sessionId = expectExists(session.metadata.sessionId);
  const treeId = treeIdForNode(original[0]);
  const nodes = () =>
    db()
      .select({ id: treeNodes.id })
      .from(treeNodes)
      .where(eq(treeNodes.treeId, treeId))
      .orderBy(treeNodes.id)
      .all();

  expect(loadSession(sessionId)?.history).toEqual(edited);
  rewindActiveHistoryPath({
    session: editedSession,
    history: edited,
    firstDiscardedIndex: 1,
  });
  expect(loadSession(sessionId)?.history).toEqual([original[0]]);
  expect(nodes()).toEqual([
    { id: original[0].nodeId },
    { id: original[1].nodeId },
    { id: edited[1].nodeId },
  ]);

  expect(deleteSession(sessionId)).toBe(true);
  expect(nodes()).toEqual([]);
});

it("cannot rewind a session into another conversation's tree", () => {
  const save = (text: string) =>
    updateActiveHistoryPath({
      session: createSession("/test/unrelated-target", LOCAL_CLI_ARGS),
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage(text), userMessage("Follow-up")],
      modelJson: TEST_MODEL_JSON,
    });
  const { session, history } = save("First");
  const other = save("Second");

  expect(() =>
    rewindActiveHistoryPath({ session, history: other.history, firstDiscardedIndex: 1 }),
  ).toThrow(MISSING_EDIT_TARGET);
  expect(loadSession(expectExists(session.metadata.sessionId))?.history).toEqual(history);
});

it("resumes the last tab to write and keeps both branches", () => {
  const cwd = "/test/two-tabs";
  const append = (
    session: Session,
    history: readonly HistoryNode[],
    itemsToInsert: NonEmptyHistoryItems,
  ) =>
    updateActiveHistoryPath({
      session,
      history,
      firstDiscardedIndex: history.length,
      itemsToInsert,
      modelJson: TEST_MODEL_JSON,
    });
  const tabA = createSession(cwd, LOCAL_CLI_ARGS);
  const { history: original } = append(tabA, [], [userMessage("First"), userMessage("Second")]);
  const sessionId = expectExists(tabA.metadata.sessionId);
  const tabB = expectExists(loadSession(sessionId));
  tabB.session.metadata.cliArgs = { kind: "docker-connect", target: "second-tab" };

  const { history: prefix } = rewindActiveHistoryPath({
    session: tabA,
    history: original,
    firstDiscardedIndex: 1,
  });
  const { history: unchanged } = rewindActiveHistoryPath({
    session: tabB.session,
    history: tabB.history,
    firstDiscardedIndex: tabB.history.length,
  });
  expect(unchanged).toEqual(tabB.history);
  expect(loadSession(sessionId)?.history).toEqual(prefix);
  const { history: continued } = append(tabB.session, tabB.history, [userMessage("From B")]);
  const resumed = expectExists(loadSession(sessionId));
  expect(resumed.history).toEqual(continued);
  expect(resumed.session.metadata.cliArgs).toEqual(tabB.session.metadata.cliArgs);
  const { history: edited } = append(tabA, prefix, [userMessage("From A")]);
  expect(loadSession(sessionId)?.history).toEqual(edited);

  const { history: rewound } = rewindActiveHistoryPath({
    session: tabB.session,
    history: continued,
    firstDiscardedIndex: original.length,
  });
  const afterRewind = expectExists(loadSession(sessionId));
  expect(afterRewind.history).toEqual(rewound);
  expect(afterRewind.session.metadata.cliArgs).toEqual(LOCAL_CLI_ARGS);
  expect(listSessions(cwd).map(row => row.preview)).toEqual(["Second"]);
  const nodes = db()
    .select({ id: treeNodes.id, parentId: treeNodes.parentId })
    .from(treeNodes)
    .where(eq(treeNodes.treeId, treeIdForNode(original[0])))
    .orderBy(treeNodes.id)
    .all();
  expect(nodes).toEqual([
    { id: original[0].nodeId, parentId: null },
    { id: original[1].nodeId, parentId: original[0].nodeId },
    { id: continued[2].nodeId, parentId: original[1].nodeId },
    { id: edited[1].nodeId, parentId: original[0].nodeId },
  ]);

  append(tabA, edited, [{ type: "notification", content: "Resumed" }]);
  expect(listSessions(cwd).map(row => row.preview)).toEqual(["From A"]);
});

it("rewinds one session independently when two sessions share an endpoint", () => {
  using now = spyOn(Date, "now").mockReturnValue(1000);
  const cwd = "/test/shared-endpoint";
  const original = createSession(cwd, LOCAL_CLI_ARGS);
  const { history } = updateActiveHistoryPath({
    session: original,
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("First"), userMessage("Second")],
    modelJson: TEST_MODEL_JSON,
  });
  const branchId = crypto.randomUUID();
  db()
    .insert(sessions)
    .values({
      sessionUuid: branchId,
      endpointNodeId: history[1].nodeId,
    })
    .run();
  const branch = expectExists(loadSession(branchId));
  now.mockReturnValue(2000);
  rewindActiveHistoryPath({ ...branch, firstDiscardedIndex: 1 });

  const originalId = expectExists(original.metadata.sessionId);
  expect(loadSession(originalId)?.history).toEqual(history);
  expect(loadSession(branchId)?.history).toEqual(history.slice(0, 1));
  expect(listSessions(cwd)).toEqual([
    { sessionId: branchId, preview: "First", updatedAt: 2000 },
    { sessionId: originalId, preview: "Second", updatedAt: 1000 },
  ]);

  now.mockReturnValue(3000);
  updateActiveHistoryPath({
    session: original,
    history,
    firstDiscardedIndex: history.length,
    itemsToInsert: [{ type: "notification", content: "Resumed" }],
    modelJson: TEST_MODEL_JSON,
  });
  expect(listSessions(cwd)).toEqual([
    { sessionId: originalId, preview: "Second", updatedAt: 3000 },
    { sessionId: branchId, preview: "First", updatedAt: 2000 },
  ]);
});

it("starts a new session for a root replacement and retains the original branch", () => {
  const session = createSession("/test/branched-edit", LOCAL_CLI_ARGS);
  const { history: original } = updateActiveHistoryPath({
    session,
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Original"), { type: "notification", content: "Later" }],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const { session: editedSession, history: edited } = updateActiveHistoryPath({
    session,
    history: original,
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });

  const editedSessionId = expectExists(editedSession.metadata.sessionId);
  expect(session.metadata.sessionId).toBe(originalSessionId);
  expect(editedSessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);
  expect(loadSession(editedSessionId)?.history).toEqual(edited);
  expect(treeIdForNode(edited[0])).not.toBe(treeIdForNode(original[0]));
});

it("reloads a pure partial rewind without deleting the old leaf or changing sessions", async () => {
  const session = createSession("/test/branched-rewind", LOCAL_CLI_ARGS);
  const { history: original } = updateActiveHistoryPath({
    session,
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Original"), { type: "notification", content: "Later" }],
    modelJson: TEST_MODEL_JSON,
  });
  const sessionId = session.metadata.sessionId!;
  const resumed = expectExists(loadSession(sessionId));
  const launchCount = await db().$count(launches);
  const { session: retainedSession, history: rewound } = rewindActiveHistoryPath({
    session: resumed.session,
    history: resumed.history,
    firstDiscardedIndex: 1,
  });

  expect(rewound).toEqual(original.slice(0, 1));
  expect(retainedSession).toBe(resumed.session);
  expect(loadSession(sessionId)?.history).toEqual(rewound);
  expect(await db().$count(launches)).toBe(launchCount);
  expect(db().select({ id: treeNodes.id }).from(treeNodes).all()).toContainEqual({
    id: original[1].nodeId,
  });
});

it("lazily creates a new session after a full root rewind and another message", () => {
  const session = createSession("/test/full-rewind", LOCAL_CLI_ARGS);
  const { history: original } = updateActiveHistoryPath({
    session,
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Original"), { type: "notification", content: "Later" }],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;

  const { session: nextSession, history: rewound } = rewindActiveHistoryPath({
    session,
    history: original,
    firstDiscardedIndex: 0,
  });

  expect(rewound).toEqual([]);
  expect(session.metadata.sessionId).toBe(originalSessionId);
  expect(nextSession).toMatchObject({
    metadata: { sessionId: null },
    launchId: null,
  });
  expect(loadSession(originalSessionId)?.history).toEqual(original);

  const { session: savedSession, history: next } = updateActiveHistoryPath({
    session: nextSession,
    history: rewound,
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Next")],
    modelJson: TEST_MODEL_JSON,
  });

  const nextSessionId = expectExists(savedSession.metadata.sessionId);
  expect(nextSessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);
  expect(loadSession(nextSessionId)?.history).toEqual(next);
});

it("keeps the original live session intact when a root replacement fails", () => {
  const session = createSession("/test/root-edit-failure", LOCAL_CLI_ARGS);
  const { history: original } = updateActiveHistoryPath({
    session,
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Original")],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const originalMetadata = session.metadata;
  const originalLaunchId = session.launchId;
  const rootEdit = {
    session,
    history: original,
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Edited")] satisfies NonEmptyHistoryItems,
    modelJson: TEST_MODEL_JSON,
  };

  db().run(`CREATE TEMP TRIGGER reject_root_edit BEFORE INSERT ON tree_nodes
    BEGIN SELECT RAISE(ABORT, 'Cannot insert edited message'); END`);
  try {
    expect(() => updateActiveHistoryPath(rootEdit)).toThrow("Cannot insert edited message");
  } finally {
    db().run("DROP TRIGGER reject_root_edit");
  }

  expect(session.metadata).toEqual(originalMetadata);
  expect(session.launchId).toBe(originalLaunchId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);

  const { session: editedSession, history: edited } = updateActiveHistoryPath(rootEdit);
  const editedSessionId = expectExists(editedSession.metadata.sessionId);
  expect(editedSessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(original);
  expect(loadSession(editedSessionId)?.history).toEqual(edited);
});

it("starts a new session for a root edit after a concurrent writer extends the original", () => {
  const session = createSession("/test/concurrent-root-edit", LOCAL_CLI_ARGS);
  const { history: original } = updateActiveHistoryPath({
    session,
    history: [],
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Original")],
    modelJson: TEST_MODEL_JSON,
  });
  const originalSessionId = session.metadata.sessionId!;
  const other = loadSession(originalSessionId)!;
  const { history: otherHistory } = updateActiveHistoryPath({
    session: other.session,
    history: other.history,
    firstDiscardedIndex: other.history.length,
    itemsToInsert: [{ type: "notification", content: "Other writer" }],
    modelJson: TEST_MODEL_JSON,
  });

  const { session: editedSession, history: edited } = updateActiveHistoryPath({
    session,
    history: original,
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });

  const editedSessionId = expectExists(editedSession.metadata.sessionId);
  expect(editedSessionId).not.toBe(originalSessionId);
  expect(loadSession(originalSessionId)?.history).toEqual(otherHistory);
  expect(loadSession(editedSessionId)?.history).toEqual(edited);
});

it("branches from a message with more than a thousand saved descendants", () => {
  const session = createSession("/test/long-edit", LOCAL_CLI_ARGS);
  const { history } = updateActiveHistoryPath({
    session,
    history: [],
    firstDiscardedIndex: 0,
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
  const { session: editedSession, history: edited } = updateActiveHistoryPath({
    session,
    history,
    firstDiscardedIndex: 0,
    itemsToInsert: [userMessage("Edited")],
    modelJson: TEST_MODEL_JSON,
  });
  const sessionId = expectExists(editedSession.metadata.sessionId);
  expect(sessionId).not.toBe(originalSessionId);
  expect(edited).toHaveLength(1);
  expect(loadSession(originalSessionId)?.history).toEqual(history);
  expect(loadSession(sessionId)?.history).toEqual(edited);
});

describe("model identifiers", () => {
  it("persists the serialized model on history nodes", () => {
    const session = createSession("/test/model-json", LOCAL_CLI_ARGS);
    const smartModelJson = serializeModelJson(testModel("smart-model"));
    updateActiveHistoryPath({
      session,
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage("Hello")],
      modelJson: smartModelJson,
    });
    const sessionId = session.metadata.sessionId!;

    const loaded = loadSession(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.history.map(node => node.modelJson)).toEqual([smartModelJson]);
    expect(endpointModelJson(loaded!.history)).toBe(smartModelJson);
  });

  it("resumes with the most recently persisted model", () => {
    const session = createSession("/test/model-switch", LOCAL_CLI_ARGS);
    const smartModelJson = serializeModelJson(testModel("smart-model"));
    const fastModelJson = serializeModelJson(testModel("fast-model"));
    const { history: first } = updateActiveHistoryPath({
      session,
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage("Hello")],
      modelJson: smartModelJson,
    });
    updateActiveHistoryPath({
      session,
      history: first,
      firstDiscardedIndex: first.length,
      itemsToInsert: [userMessage("Switch")],
      modelJson: fastModelJson,
    });
    const sessionId = session.metadata.sessionId!;

    const loaded = loadSession(sessionId)!;
    expect(loaded.history.map(node => node.modelJson)).toEqual([smartModelJson, fastModelJson]);
    expect(endpointModelJson(loaded.history)).toBe(fastModelJson);
  });

  it("treats the legacy sentinel as no recorded model", () => {
    const session = createSession("/test/model-legacy", LOCAL_CLI_ARGS);
    updateActiveHistoryPath({
      session,
      history: [],
      firstDiscardedIndex: 0,
      itemsToInsert: [userMessage("Hello")],
      modelJson: NO_MODEL_RECORDED,
    });
    const sessionId = session.metadata.sessionId!;

    const loaded = loadSession(sessionId)!;
    expect(loaded.history.map(node => node.modelJson)).toEqual([null]);
    expect(endpointModelJson(loaded.history)).toBeNull();
  });
});
