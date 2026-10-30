import { ParsedCliArgs } from "../cli/cli-args.ts";
import { desc, eq, inArray, sql } from "drizzle-orm";
import { db, DbTransaction, schema } from "../db/db.ts";
import { OctoIR } from "../ir/octo-ir.ts";
import {
  compactionFailedItems,
  dockerLaunches,
  historyItems,
  launches,
  llmIrs,
  localLaunches,
  notifications,
  previews,
  requestFailedItems,
  sessions,
  treeNodes,
  trees,
} from "./schema/session-history-schema.ts";
import { deserializeLlmIr, serializeLlmIr } from "./llm-ir-json.ts";
import { NO_MODEL_RECORDED } from "./model-json.ts";
import { err, ok, type Result } from "libocto";
import { excerpt } from "../str.ts";

export type TransportKind = "local" | "docker-connect" | "docker-run";

export type SessionPreviewType = "latest-user-message";

export type HistoryItem =
  | { type: "request-failed" }
  | { type: "compaction-failed" }
  | { type: "notification"; content: string }
  | { type: "llm-ir"; ir: OctoIR };

export type NonEmptyHistoryItems = readonly [HistoryItem, ...HistoryItem[]];

export function hasHistoryItems(items: readonly HistoryItem[]): items is NonEmptyHistoryItems {
  return items.length > 0;
}

export type HistoryNode = HistoryItem & {
  nodeId: number;
  modelJson: string | null;
};

export const MISSING_EDIT_TARGET = "The message is no longer in this conversation.";

export function findMessageIndex(history: readonly HistoryNode[], message: OctoIR): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const node = history[i];
    if (node.type === "llm-ir" && node.ir === message) return i;
  }
  return -1;
}

export type SessionMetadata = {
  sessionId: string | null;
  cwd: string;
  cliArgs: ParsedCliArgs;
};

export type Session = {
  metadata: SessionMetadata;
  launchId: number | null;
};

export type LoadedSession = {
  session: Session;
  history: readonly HistoryNode[];
};

export type SessionSummary = {
  sessionId: string;
  updatedAt: number;
  preview: string | null;
};

export class SessionNotFoundError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} does not exist.`);
    this.name = "SessionNotFoundError";
  }
}

export function endpointModelJson(history: readonly HistoryNode[]): string | null {
  return history.at(-1)?.modelJson ?? null;
}

export function createSession(cwd: string, cliArgs: ParsedCliArgs): Session {
  return {
    metadata: { sessionId: null, cwd, cliArgs },
    launchId: null,
  };
}

export function listSessions(cwd: string): SessionSummary[] {
  return db()
    .select({
      sessionId: sessions.sessionUuid,
      updatedAt: sessions.updatedAt,
      preview: previews.preview,
    })
    .from(sessions)
    .innerJoin(treeNodes, eq(treeNodes.id, sessions.endpointNodeId))
    .innerJoin(trees, eq(trees.id, treeNodes.treeId))
    .leftJoin(previews, eq(previews.sessionId, sessions.sessionUuid))
    .where(eq(trees.cwd, cwd))
    .orderBy(desc(sessions.updatedAt))
    .all();
}

export function deleteSession(sessionId: string): boolean {
  return db().transaction(tx => {
    const sessionTreeIdQuery = tx
      .select({ treeId: treeNodes.treeId })
      .from(treeNodes)
      .where(eq(treeNodes.id, sessions.endpointNodeId));
    const deletedSession = tx
      .delete(sessions)
      .where(eq(sessions.sessionUuid, sessionId))
      .returning({ treeId: sql<number>`${sessionTreeIdQuery}` })
      .get();
    if (deletedSession == null) return false;
    const { treeId } = deletedSession;

    // one tree may contain several sessions due to forking
    // we only delete from the trees table if this tree has zero remaining sessions in it
    const remainingSessionInTree = tx
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(treeNodes, eq(treeNodes.id, sessions.endpointNodeId))
      .where(eq(treeNodes.treeId, treeId))
      .get();
    if (remainingSessionInTree != null) return true;

    const sessionLaunches = tx
      .selectDistinct({ id: treeNodes.launchId })
      .from(treeNodes)
      .where(eq(treeNodes.treeId, treeId))
      .all();
    tx.delete(trees).where(eq(trees.id, treeId)).run();
    if (sessionLaunches.length === 0) return true;

    const deletedLaunches = tx
      .delete(launches)
      .where(
        inArray(
          launches.id,
          sessionLaunches.map(launch => launch.id),
        ),
      )
      .returning({
        dockerLaunchId: launches.dockerLaunchId,
        localLaunchId: launches.localLaunchId,
      })
      .all();

    const dockerLaunchIds = deletedLaunches.flatMap(launch =>
      launch.dockerLaunchId == null ? [] : [launch.dockerLaunchId],
    );
    if (dockerLaunchIds.length > 0) {
      tx.delete(dockerLaunches).where(inArray(dockerLaunches.id, dockerLaunchIds)).run();
    }

    const localLaunchIds = deletedLaunches.flatMap(launch =>
      launch.localLaunchId == null ? [] : [launch.localLaunchId],
    );
    if (localLaunchIds.length > 0) {
      tx.delete(localLaunches).where(inArray(localLaunches.id, localLaunchIds)).run();
    }

    return true;
  });
}

export function listPreviousSessions(
  cwd: string,
  currentSessionId: string | null,
): SessionSummary[] {
  return listSessions(cwd).filter(session => session.sessionId !== currentSessionId);
}

export function loadSession(sessionId: string): LoadedSession | null {
  const endpoint = loadSessionEndpoint(sessionId);
  if (endpoint == null) return null;
  const { tree } = endpoint;

  const nodesById = new Map<number, SessionTreeNode>();
  for (const node of tree.nodes) nodesById.set(node.id, node);

  let current = nodesById.get(endpoint.id);
  if (current == null) return null;

  const history: HistoryNode[] = [];
  while (current != null) {
    history.push(historyNodeFromRow(current));

    if (current.parentId == null) break;
    current = nodesById.get(current.parentId);
  }
  history.reverse();

  const cliArgs = cliArgsFromRow(endpoint);
  return {
    session: {
      metadata: {
        sessionId,
        cwd: tree.cwd,
        cliArgs,
      },
      launchId: null,
    },
    history,
  };
}

function sessionPathNodeIds(sessionId: string) {
  const database = db();
  const columns = { id: treeNodes.id, parentId: treeNodes.parentId };
  const endpoint = database
    .select(columns)
    .from(treeNodes)
    .innerJoin(sessions, eq(sessions.endpointNodeId, treeNodes.id))
    .where(eq(sessions.sessionUuid, sessionId));

  const path = database.$with("session_path"); // Name the recursive CTE.
  const child = path.as(endpoint); // Use the endpoint's columns for the self-reference.
  const parents = database // Follow each node's parent link.
    .select(columns)
    .from(treeNodes)
    .innerJoin(child, eq(treeNodes.id, child.parentId));
  const sessionPath = path.as(endpoint.unionAll(parents));
  return database.with(sessionPath).select({ id: sessionPath.id }).from(sessionPath);
}

function loadSessionEndpoint(sessionId: string) {
  return db()
    .query.sessions.findFirst({
      where: (table, { eq }) => eq(table.sessionUuid, sessionId),
      columns: {},
      with: {
        endpoint: {
          columns: { id: true },
          with: {
            launch: {
              columns: {},
              with: { local: true, docker: true },
            },
            tree: {
              columns: { cwd: true },
              with: {
                nodes: {
                  columns: { id: true, parentId: true },
                  where: inArray(treeNodes.id, sessionPathNodeIds(sessionId)),
                  with: {
                    historyItem: {
                      columns: { modelJson: true },
                      with: {
                        requestFailedItem: true,
                        compactionFailedItem: true,
                        notification: true,
                        llmIr: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    })
    .sync()?.endpoint;
}

type SessionEndpoint = NonNullable<ReturnType<typeof loadSessionEndpoint>>;
type SessionTree = SessionEndpoint["tree"];
type SessionTreeNode = SessionTree["nodes"][number];

function historyNodeFromRow(node: SessionTreeNode): HistoryNode {
  const item = node.historyItem;
  const modelJson = item.modelJson === NO_MODEL_RECORDED ? null : item.modelJson;
  if (item.llmIr != null) {
    return {
      nodeId: node.id,
      modelJson,
      type: "llm-ir",
      ir: deserializeLlmIr(item.llmIr.json),
    };
  }
  if (item.notification != null) {
    return {
      nodeId: node.id,
      modelJson,
      type: "notification",
      content: item.notification.content,
    };
  }
  if (item.requestFailedItem != null) {
    return { nodeId: node.id, modelJson, type: "request-failed" };
  }
  if (item.compactionFailedItem != null) {
    return { nodeId: node.id, modelJson, type: "compaction-failed" };
  }
  throw new Error(`History node ${node.id} has no payload.`);
}

function cliArgsFromRow(node: SessionEndpoint): ParsedCliArgs {
  const { local, docker } = node.launch;
  if (local != null) {
    return {
      kind: "local",
      config: local.config ?? undefined,
      unchained: local.unchained || undefined,
    };
  }
  if (docker == null) {
    throw new Error("Session history node has no launch configuration.");
  }
  if (docker.kind === "connect") {
    if (docker.containerTarget == null) {
      throw new Error("Docker connect launch has no container target.");
    }
    return {
      kind: "docker-connect",
      target: docker.containerTarget,
      config: docker.config ?? undefined,
      unchained: docker.unchained || undefined,
    };
  }
  if (docker.dockerRunArgsJson == null) throw new Error("Docker run launch has no arguments.");
  return {
    kind: "docker-run",
    dockerRunArgs: JSON.parse(docker.dockerRunArgsJson),
    config: docker.config ?? undefined,
    unchained: docker.unchained || undefined,
  };
}

function updateSessionPreview(
  tx: DbTransaction,
  sessionId: string,
  previewStr: string,
  previewType: SessionPreviewType,
) {
  tx.insert(previews)
    .values({
      preview: previewStr,
      sessionId,
      previewType,
    })
    .onConflictDoUpdate({
      target: previews.sessionId,
      set: {
        preview: previewStr,
        previewType,
      },
    })
    .run();
}

// If the historyItem is a user message with some non-empty text update the session's preview to be an excerpt of that.
function maybeUpdateSessionPreview(tx: DbTransaction, sessionId: string, historyItem: HistoryItem) {
  if (historyItem.type === "llm-ir" && historyItem.ir.role === "user") {
    for (const contentBlock of historyItem.ir.content) {
      if (contentBlock.type === "text" && contentBlock.content) {
        updateSessionPreview(tx, sessionId, excerpt(contentBlock.content), "latest-user-message");
        return true;
      }
    }
  }
  return false;
}

function maybeRestoreSessionPreview(
  tx: DbTransaction,
  sessionId: string,
  history: readonly HistoryNode[],
) {
  for (let i = history.length - 1; i >= 0; i--) {
    if (maybeUpdateSessionPreview(tx, sessionId, history[i])) return;
  }
  tx.delete(previews).where(eq(previews.sessionId, sessionId)).run();
}

export function rewindActiveHistoryPath({
  session,
  history,
  firstDiscardedIndex,
}: {
  session: Session;
  history: readonly HistoryNode[];
  firstDiscardedIndex: number;
}): LoadedSession {
  if (firstDiscardedIndex === history.length) return { session, history };
  if (firstDiscardedIndex === 0) {
    // make a new session when the first index of history is discarded
    return { session: createSession(session.metadata.cwd, session.metadata.cliArgs), history: [] };
  }
  const endpoint = history[firstDiscardedIndex - 1];
  if (endpoint == null) throw new Error("Rewind target is missing from history.");
  const { sessionId } = session.metadata;
  if (sessionId == null) throw new Error("Rewind target has no saved session.");
  const retained = history.slice(0, firstDiscardedIndex);
  db().transaction(tx => {
    const updated = tx
      .update(sessions)
      .set({ endpointNodeId: endpoint.nodeId })
      .where(eq(sessions.sessionUuid, sessionId))
      .returning({ id: sessions.id })
      .get();
    if (updated == null) throw new SessionNotFoundError(sessionId);
    maybeRestoreSessionPreview(tx, sessionId, retained);
  });
  return { session, history: retained };
}

export function updateActiveHistoryPath({
  session,
  history,
  firstDiscardedIndex,
  itemsToInsert,
  modelJson,
}: {
  session: Session;
  history: readonly HistoryNode[];
  firstDiscardedIndex: number;
  itemsToInsert: NonEmptyHistoryItems;
  modelJson: string;
}): LoadedSession {
  if (
    !Number.isInteger(firstDiscardedIndex) ||
    firstDiscardedIndex < 0 ||
    firstDiscardedIndex > history.length
  ) {
    throw new Error("Edit target is missing from history.");
  }
  const prefix = history.slice(0, firstDiscardedIndex);
  const target =
    firstDiscardedIndex === 0 && history.length > 0
      ? createSession(session.metadata.cwd, session.metadata.cliArgs)
      : session;
  const inserted = insertHistoryItems(target, prefix, itemsToInsert, modelJson);
  return { session: target, history: [...prefix, ...inserted] };
}

export function insertHistoryItems(
  session: Session,
  history: readonly HistoryNode[],
  itemsToInsert: NonEmptyHistoryItems,
  modelJson: string,
): HistoryNode[] {
  // sessionId is null until the first durable history item is persisted; generate it lazily.
  const { sessionId, cwd, cliArgs } = session.metadata;
  const result = db().transaction(tx => {
    // we don't create a session tree or uuid until at least one history item is available
    const { treeId, endpointNodeId } = sessionForHistoryInsert(tx, sessionId, cwd);
    const parentNodeId = history.at(-1)?.nodeId ?? null;
    const launchId = session.launchId ?? createLaunch(tx, cliArgs);

    const insertNode = (item: HistoryItem, parentId: number | null): HistoryNode => {
      const historyItemId = insertHistoryItem(tx, item, modelJson);
      const node = tx
        .insert(treeNodes)
        .values({ treeId, historyItemId, parentId, isLeaf: true, launchId })
        .returning({ id: treeNodes.id })
        .get();
      return {
        ...item,
        nodeId: node.id,
        modelJson: modelJson === NO_MODEL_RECORDED ? null : modelJson,
      };
    };

    const [first, ...rest] = itemsToInsert;
    let endpoint = insertNode(first, parentNodeId);
    const insertedNodes = [endpoint];
    for (const item of rest) {
      endpoint = insertNode(item, endpoint.nodeId);
      insertedNodes.push(endpoint);
    }

    const sessionUuid = sessionId ?? crypto.randomUUID();
    if (sessionId == null) {
      tx.insert(sessions).values({ sessionUuid, endpointNodeId: endpoint.nodeId }).run();
    } else {
      tx.update(sessions)
        .set({ endpointNodeId: endpoint.nodeId })
        .where(eq(sessions.sessionUuid, sessionId))
        .run();
      if (parentNodeId !== endpointNodeId) {
        maybeRestoreSessionPreview(tx, sessionId, history);
      }
    }
    for (const item of itemsToInsert) maybeUpdateSessionPreview(tx, sessionUuid, item);
    return { sessionUuid, launchId, insertedNodes };
  });

  if (sessionId == null) session.metadata = { ...session.metadata, sessionId: result.sessionUuid };
  session.launchId = result.launchId;
  return result.insertedNodes;
}

// Rewrites a persisted LLM IR in place: a growing IR object (a subagent trajectory picking
// up child appends) stays one node, re-serialized whole on each append rather than
// inserting flat rows that would revive as root conversation.
export function overwriteLlmIrNode(nodeId: number, ir: OctoIR): Result<null, string> {
  const payload = db()
    .select({ id: historyItems.llmIrId })
    .from(treeNodes)
    .innerJoin(historyItems, eq(historyItems.id, treeNodes.historyItemId))
    .where(eq(treeNodes.id, nodeId));
  const updated = db()
    .update(llmIrs)
    .set({ json: serializeLlmIr(ir) })
    .where(eq(llmIrs.id, payload))
    .returning({ id: llmIrs.id })
    .get();
  if (updated == null) return err(`History node ${nodeId} has no LLM IR payload.`);
  return ok(null);
}

function sessionForHistoryInsert(tx: DbTransaction, sessionId: string | null, cwd: string) {
  if (sessionId == null) {
    const tree = tx.insert(trees).values({ cwd }).returning({ id: trees.id }).get();
    return { treeId: tree.id, endpointNodeId: null };
  }

  const saved = tx
    .select({ treeId: treeNodes.treeId, endpointNodeId: sessions.endpointNodeId })
    .from(sessions)
    .innerJoin(treeNodes, eq(treeNodes.id, sessions.endpointNodeId))
    .where(eq(sessions.sessionUuid, sessionId))
    .get();
  if (saved == null) throw new SessionNotFoundError(sessionId);
  return saved;
}

function createLaunch(tx: DbTransaction, cliArgs: ParsedCliArgs): number {
  const shared = { config: cliArgs.config ?? null, unchained: !!cliArgs.unchained };
  let localLaunchId: number | null = null;
  let dockerLaunchId: number | null = null;

  if (cliArgs.kind === "local") {
    localLaunchId = tx
      .insert(schema.localLaunches)
      .values(shared)
      .returning({ id: schema.localLaunches.id })
      .get().id;
  } else {
    dockerLaunchId = tx
      .insert(schema.dockerLaunches)
      .values({
        ...shared,
        kind: cliArgs.kind === "docker-connect" ? "connect" : "run",
        containerTarget: cliArgs.kind === "docker-connect" ? cliArgs.target : null,
        dockerRunArgsJson:
          cliArgs.kind === "docker-run" ? JSON.stringify(cliArgs.dockerRunArgs) : null,
      })
      .returning({ id: schema.dockerLaunches.id })
      .get().id;
  }

  return tx
    .insert(launches)
    .values({ localLaunchId, dockerLaunchId })
    .returning({ id: launches.id })
    .get().id;
}

function insertHistoryItem(tx: DbTransaction, item: HistoryItem, modelJson: string): number {
  let requestFailedId: number | null = null;
  let compactionFailedId: number | null = null;
  let notificationId: number | null = null;
  let llmIrId: number | null = null;

  switch (item.type) {
    case "llm-ir": {
      const row = tx
        .insert(llmIrs)
        .values({ json: serializeLlmIr(item.ir) })
        .returning()
        .get();
      llmIrId = row.id;
      break;
    }
    case "notification": {
      const row = tx.insert(notifications).values({ content: item.content }).returning().get();
      notificationId = row.id;
      break;
    }
    case "request-failed": {
      requestFailedId = tx
        .insert(requestFailedItems)
        .values({})
        .returning({ id: requestFailedItems.id })
        .get().id;
      break;
    }
    case "compaction-failed": {
      compactionFailedId = tx
        .insert(compactionFailedItems)
        .values({})
        .returning({ id: compactionFailedItems.id })
        .get().id;
      break;
    }
  }

  const insertedHistoryItem = tx
    .insert(historyItems)
    .values({ modelJson, requestFailedId, compactionFailedId, notificationId, llmIrId })
    .returning({ id: historyItems.id })
    .get();
  return insertedHistoryItem.id;
}
