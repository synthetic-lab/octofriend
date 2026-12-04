import { ParsedCliArgs } from "../cli/cli-args.ts";
import { desc, eq, inArray } from "drizzle-orm";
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

export type SessionMetadata = {
  sessionId: string | null;
  cwd: string;
  cliArgs: ParsedCliArgs;
};

export type Session = {
  metadata: SessionMetadata;
  treeId: number | null;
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
  constructor(readonly sessionId: string | null) {
    super(
      sessionId == null ? "Session has no saved history." : `Session ${sessionId} does not exist.`,
    );
    this.name = "SessionNotFoundError";
  }
}

export function latestModelJson(history: readonly HistoryNode[]): string | null {
  return history.at(-1)?.modelJson ?? null;
}

export function createSession(cwd: string, cliArgs: ParsedCliArgs): Session {
  return {
    metadata: { sessionId: null, cwd, cliArgs },
    treeId: null,
    launchId: null,
  };
}

export function listSessions(cwd: string): SessionSummary[] {
  return db()
    .select({
      sessionId: trees.name,
      updatedAt: trees.updatedAt,
      preview: previews.preview,
    })
    .from(trees)
    .leftJoin(previews, eq(previews.sessionId, trees.name))
    .where(eq(trees.cwd, cwd))
    .orderBy(desc(trees.updatedAt))
    .all();
}

export function deleteSession(sessionId: string): boolean {
  return db().transaction(tx => {
    const sessionLaunches = tx
      .selectDistinct({ id: treeNodes.launchId })
      .from(trees)
      .innerJoin(treeNodes, eq(treeNodes.treeId, trees.id))
      .where(eq(trees.name, sessionId))
      .all();

    const treeExists = tx
      .select({ id: trees.id })
      .from(trees)
      .where(eq(trees.name, sessionId))
      .get();
    if (treeExists == null) return false;
    tx.delete(trees).where(eq(trees.name, sessionId)).run();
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
  const tree = loadSessionTree(sessionId);
  if (tree == null) return null;

  const nodesById = new Map<number, SessionTreeNode>();
  for (const node of tree.nodes) nodesById.set(node.id, node);
  if (tree.activePathNodeId == null) return null;

  const activePathNode = nodesById.get(tree.activePathNodeId);
  if (activePathNode === undefined) return null;

  const history: HistoryNode[] = [];
  const visitedNodeIds = new Set<number>();
  let current: SessionTreeNode | undefined = activePathNode;
  while (current != null) {
    visitedNodeIds.add(current.id);
    history.push(historyNodeFromRow(current));

    if (current.parentId == null) break;
    current = nodesById.get(current.parentId);
  }
  history.reverse();

  const cliArgs = cliArgsFromRow(activePathNode);
  return {
    session: {
      metadata: {
        sessionId,
        cwd: tree.cwd,
        cliArgs,
      },
      treeId: tree.id,
      launchId: null,
    },
    history,
  };
}

function loadSessionTree(sessionId: string) {
  return db()
    .query.trees.findFirst({
      where: (table, { eq }) => eq(table.name, sessionId),
      with: {
        nodes: {
          with: {
            historyItem: {
              with: {
                requestFailedItem: true,
                compactionFailedItem: true,
                notification: true,
                llmIr: true,
              },
            },
            launch: {
              with: {
                local: true,
                docker: true,
              },
            },
          },
        },
      },
    })
    .sync();
}

type SessionTree = NonNullable<ReturnType<typeof loadSessionTree>>;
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

function cliArgsFromRow(node: SessionTreeNode): ParsedCliArgs {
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

// If the historyItem is a user message with some non-empty text, its preview is an excerpt of that.
function userMessagePreview(historyItem: HistoryItem): string | null {
  if (historyItem.type !== "llm-ir" || historyItem.ir.role !== "user") return null;
  const text = historyItem.ir.content.find(part => part.type === "text")?.content;
  return text ? excerpt(text) : null;
}

function setSessionActivePath(
  tx: DbTransaction,
  treeId: number,
  sessionId: string,
  history: readonly HistoryNode[],
) {
  let preview: string | null = null;
  for (let i = history.length - 1; i >= 0 && preview == null; i--) {
    preview = userMessagePreview(history[i]);
  }
  if (preview != null) updateSessionPreview(tx, sessionId, preview, "latest-user-message");
  else tx.delete(previews).where(eq(previews.sessionId, sessionId)).run();
  tx.update(trees)
    .set({ updatedAt: Date.now(), activePathNodeId: history.at(-1)?.nodeId ?? null })
    .where(eq(trees.id, treeId))
    .run();
}

function insertHistoryNode(
  tx: DbTransaction,
  treeId: number,
  launchId: number,
  parentId: number | null,
  item: HistoryItem,
  modelJson: string,
): HistoryNode {
  const historyItemId = insertHistoryItem(tx, item, modelJson);
  const { id } = tx
    .insert(treeNodes)
    .values({ treeId, historyItemId, parentId, isLeaf: true, launchId })
    .returning({ id: treeNodes.id })
    .get();
  return { ...item, nodeId: id, modelJson };
}

export function rewindActiveHistoryPath({
  session,
  history,
  startIndex,
}: {
  session: Session;
  history: readonly HistoryNode[];
  startIndex: number;
}): readonly HistoryNode[] {
  if (startIndex === history.length) return history;
  if (startIndex === 0) {
    Object.assign(session, createSession(session.metadata.cwd, session.metadata.cliArgs));
    return [];
  }

  const updated = history.slice(0, startIndex);
  db().transaction(tx => {
    const { treeId, sessionId } = persistedSessionTree(tx, session);
    setSessionActivePath(tx, treeId, sessionId, updated);
  });
  return updated;
}

export function updateActiveHistoryPath({
  session,
  history,
  startIndex,
  itemsToInsert,
  modelJson,
}: {
  session: Session;
  history: readonly HistoryNode[];
  startIndex: number;
  itemsToInsert: NonEmptyHistoryItems;
  modelJson: string;
}): HistoryNode[] {
  if (startIndex === 0 && history.length > 0) {
    const replacementSession = createSession(session.metadata.cwd, session.metadata.cliArgs);
    const updated = updateActiveHistoryPath({
      session: replacementSession,
      history: [],
      startIndex: 0,
      itemsToInsert,
      modelJson,
    });
    Object.assign(session, replacementSession);
    return updated;
  }

  // sessionId is null until the first durable history item is persisted; generate it lazily.
  const sessionId = session.metadata.sessionId ?? crypto.randomUUID();
  if (session.metadata.sessionId == null) {
    session.metadata = { ...session.metadata, sessionId };
  }

  const result = db().transaction(tx => {
    // we don't create a session tree or uuid until at least one history item is available
    const treeId =
      session.treeId == null
        ? createTree(tx, session.metadata)
        : persistedSessionTree(tx, session).treeId;
    const launchId = session.launchId ?? createLaunch(tx, session.metadata.cliArgs);

    const updated = history.slice(0, startIndex);
    for (const historyItem of itemsToInsert) {
      const parentId = updated.at(-1)?.nodeId ?? null;
      updated.push(insertHistoryNode(tx, treeId, launchId, parentId, historyItem, modelJson));
    }

    setSessionActivePath(tx, treeId, sessionId, updated);
    return { treeId, launchId, updated };
  });

  session.treeId = result.treeId;
  session.launchId = result.launchId;
  return result.updated;
}

// Rewrites a persisted LLM IR in place: a growing IR object (a subagent trajectory picking
// up child appends) stays one node, re-serialized whole on each append rather than
// inserting flat rows that would revive as root conversation.
export function overwriteLlmIrNode(
  node: Extract<HistoryNode, { type: "llm-ir" }>,
  history: readonly HistoryNode[],
): Result<null, string> {
  const { nodeId, ir } = node;
  return db().transaction(tx => {
    const row = tx
      .select({ llmIrId: historyItems.llmIrId, treeId: trees.id, sessionId: trees.name })
      .from(treeNodes)
      .innerJoin(historyItems, eq(historyItems.id, treeNodes.historyItemId))
      .innerJoin(trees, eq(trees.id, treeNodes.treeId))
      .where(eq(treeNodes.id, nodeId))
      .get();
    if (row?.llmIrId == null) return err(`History node ${nodeId} has no LLM IR payload.`);
    tx.update(llmIrs)
      .set({ json: serializeLlmIr(ir) })
      .where(eq(llmIrs.id, row.llmIrId))
      .run();
    setSessionActivePath(tx, row.treeId, row.sessionId, history);
    return ok(null);
  });
}

function persistedSessionTree(tx: DbTransaction, session: Session) {
  const { sessionId } = session.metadata;
  if (sessionId == null) throw new SessionNotFoundError(sessionId);
  const tree = tx.select({ id: trees.id }).from(trees).where(eq(trees.name, sessionId)).get();
  if (tree == null || tree.id !== session.treeId) throw new SessionNotFoundError(sessionId);
  return { treeId: tree.id, sessionId };
}

function createTree(tx: DbTransaction, metadata: SessionMetadata): number {
  const sessionId = metadata.sessionId;
  if (sessionId == null) throw new Error("Cannot create a tree without a session id.");
  tx.insert(trees).values({ name: sessionId, cwd: metadata.cwd }).onConflictDoNothing().run();

  const tree = tx
    .select({ id: trees.id, cwd: trees.cwd })
    .from(trees)
    .where(eq(trees.name, sessionId))
    .get();
  if (tree == null) throw new Error("Failed to create history tree.");
  if (tree.cwd !== metadata.cwd) {
    throw new Error(`Session ${sessionId} belongs to a different working directory.`);
  }
  return tree.id;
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
