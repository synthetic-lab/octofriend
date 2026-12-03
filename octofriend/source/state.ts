import {
  Config,
  ModelConfig,
  useConfig,
  getModelFromConfig,
  readAuthForModel,
  readSearchConfig,
  runNotifyCommand,
} from "./config.ts";
import {
  DEFAULT_MAX_TOOL_OUTPUT_FRACTION,
  ImageInfo,
  Transport,
  Trajectory,
  err,
  logger,
  lowerMessages,
  messageText,
  ok,
  protocols,
  errorToString,
  type Result,
  type ExecutionModel,
  type TrajectoryMode,
  type TrajectoryModelResult,
  type UserMessage,
} from "libocto";
import {
  createSession,
  hasHistoryItems,
  MISSING_EDIT_TARGET,
  HistoryNode,
  HistoryItem,
  rewindActiveHistoryPath,
  overwriteLlmIrNode,
  endpointModelJson,
  updateActiveHistoryPath,
  Session,
  SessionNotFoundError,
  UserMessageNode,
} from "./session-history/index.ts";
import { serializeModelJson } from "./session-history/model-json.ts";
import {
  assertToolCallPairing,
  repairOrphanedToolOutputs,
} from "./session-history/tool-pairing.ts";
import type { ParsedCliArgs } from "./cli/cli-args.ts";
import { create } from "zustand";
import { useShallow } from "zustand/shallow";
import { toLlmIR } from "./ir/convert-history-ir.ts";
import { run, type Backend } from "./protocols/run.ts";
import {
  octoPermissionGate,
  whitelistKey,
  type OctoGateState,
  type OctoPermissionControl,
  type RejectionTransaction,
} from "./octo-permissions.ts";
import { parseQuotaJson, QuotaData } from "./utils/quota.ts";
import { throttledBuffer } from "./throttled-buffer.ts";
import { SKIP_CONFIRMATION_TOOLS } from "./tools/index.ts";
import { estimateTokens } from "./ir/count-ir-tokens.ts";
import { octoAgent, type OctoIR } from "./ir/octo-ir.ts";
import { drain } from "./logger.ts";
import { createWebSearch } from "./web-search.ts";

export const MAX_RETRY_COUNT = 20;

export type InflightResponseType = {
  type: "inflight-response";
  content: string;
  reasoningContent?: string | null;
};

export type PermissionUiState =
  | { type: "idle" }
  | { type: "prompt"; control: OctoPermissionControl }
  | { type: "awaiting-steering"; rejectionTx: RejectionTransaction };

export type TurnState = "initial" | "active" | "interrupted";

export type LiveMirror = {
  trajectoryMode: TrajectoryMode<typeof octoAgent>;
  permissionUi: PermissionUiState;
  turnState: TurnState;
};

export type LiveTrajectory = {
  instance: Trajectory<typeof octoAgent, Backend>;
  exitController: AbortController;
  finished: Promise<void>;
  replaceUserMessage: (
    targetNodeId: number,
    replacement: UserMessage,
  ) => Promise<MessageEditResult>;
};

export type BootEnv = {
  config: Config;
  transport: Transport;
  protocol?: protocols.Protocol<Backend>;
};

type SessionControls = {
  hydrate: (args: BootEnv & { session: Session; history: readonly HistoryNode[] }) => Promise<void>;
  newConversation: (cwd: string, cliArgs: ParsedCliArgs, env: BootEnv) => Promise<Session>;
};

export type LiveSessionMode = {
  mode: "live";
  config: Config;
  transport: Transport;
  session: Session;
  trajectory: LiveTrajectory;
  liveMode: LiveMirror;
  control: SessionControls & { updateConfig: (config: Config) => void };
};

export type SessionMode =
  | { mode: "booting"; control: SessionControls }
  | LiveSessionMode
  | {
      mode: "lost";
      config: Config;
      transport: Transport;
      trajectory: LiveTrajectory;
      sessionId: string | null;
      sessionLostError: string;
    };

export function userMessageContent(query: string, images?: ImageInfo[]): UserMessage["content"] {
  return [
    { type: "text", content: query },
    ...(images ?? []).map(image => ({ type: "image" as const, image })),
  ];
}

function messageDraft(content: UserMessage["content"]) {
  return {
    query: content
      .filter(part => part.type === "text")
      .map(part => part.content)
      .join(""),
    attachedImages: content.filter(part => part.type === "image").map(part => part.image),
  };
}

const PREVIEW_CHARS = 200;

type MessageEdit = {
  targetNodeId: number;
  previousDraft: { query: string; attachedImages: ImageInfo[] };
  replacement: UserMessage | null;
};

type MessageEditResult = Result<"sent" | "cancelled", string>;

function findIrIndex(history: readonly HistoryNode[], needle: OctoIR): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const node = history[i];
    if (node.type === "llm-ir" && node.ir === needle) return i;
  }
  return -1;
}

export type UiState = {
  isMenuOpen: boolean;
  _notifyTimer: NodeJS.Timeout | null;
  sessionAutoNotify: boolean;
  notifyOnce: boolean;

  sessionMode: SessionMode;

  inflightResponse: InflightResponseType | null;
  queuedSteering: readonly UserMessage["content"][];

  modelOverride: string | null;
  quotaData: QuotaData | null;
  byteCount: number;
  query: string;
  attachedImages: ImageInfo[];
  messageEdit: MessageEdit | null;
  inputResetNonce: number;
  sessionHydrationNonce: number;
  whitelistState: Set<string>;
  unchained: boolean;
  readonly history: readonly HistoryNode[];

  notifyReadyForInput: (config: Config) => void;
  cancelNotifyReadyForInput: () => void;
  setNotifyOnce: (notifyOnce: boolean) => void;
  setNotifySession: (notifySession: boolean) => void;
  notify: (notif: string) => void;
  toggleMenu: () => void;
  openMenu: () => void;
  closeMenu: () => void;
  setModelOverride: (m: ModelConfig) => void;
  setQuery: (query: string) => void;
  beginMessageEdit: (target: UserMessageNode) => Result<void, string>;
  cancelMessageEdit: () => Result<void, string>;
  sendMessageEdit: (query: string, images: ImageInfo[]) => Promise<MessageEditResult>;
  addAttachedImage: (image: ImageInfo, expectedInputResetNonce: number) => void;
  removeLastAttachedImage: () => void;
  clearAttachedImages: () => void;
  setUnchained: (unchained: boolean) => void;
};

export function isActiveMode(mode: TrajectoryMode<typeof octoAgent>["mode"]) {
  return (
    mode === "responding" ||
    mode === "compacting" ||
    mode === "autofix-json" ||
    mode === "autofix-tool" ||
    mode === "request-error-retrying" ||
    mode === "tool-call" ||
    mode === "running-tool"
  );
}

export function inputFieldAvailable(
  trajectoryMode: TrajectoryMode<typeof octoAgent>,
  permissionUi: PermissionUiState,
): boolean {
  if (permissionUi.type === "awaiting-steering") return true;
  if (permissionUi.type === "prompt") return false;
  switch (trajectoryMode.mode) {
    case "request-error":
    case "compaction-error":
    case "payment-error":
    case "rate-limit-error":
    case "auth-error":
    case "aborted":
      return false;
    // DO NOT turn these cases into "default".
    // each new mode should consider whether the input field should be available
    case "ready-for-request":
    case "responding":
    case "compacting":
    case "autofix-json":
    case "autofix-tool":
    case "request-error-retrying":
    case "tool-call":
    case "tool-call-permission":
    case "running-tool":
      return true;
  }
}

// The inflight mirror belongs to the root conversation; child streams only tick the byte
// count, so their scopes leave the mirror untouched.
function updateInflightResponse(
  event: { root: boolean },
  state: UiState,
  inflightResponse: InflightResponseType,
): InflightResponseType | null {
  if (!event.root) return state.inflightResponse;
  return inflightResponse;
}

export const useAppStore = create<UiState>((set, get) => {
  const currentConfig = (): Config => {
    const mode = get().sessionMode;
    if (mode.mode === "booting") {
      throw new Error("trajectory callbacks require a booted session");
    }
    return mode.config;
  };

  const currentModel = (): ModelConfig => {
    return getModelFromConfig(currentConfig(), get().modelOverride);
  };

  const setPermissionUi = (permissionUi: PermissionUiState) => {
    set(state =>
      state.sessionMode.mode !== "live"
        ? {}
        : {
            sessionMode: {
              ...state.sessionMode,
              liveMode: { ...state.sessionMode.liveMode, permissionUi },
            },
          },
    );
  };

  const createTrajectory = (args: {
    history: readonly HistoryNode[];
    config: Config;
    transport: Transport;
    protocol: protocols.Protocol<Backend>;
    start: { reason: "open" } | { reason: "edit"; previousRun: Promise<void> };
  }): LiveTrajectory => {
    const { history, config, transport, protocol, start } = args;
    const exitController = new AbortController();
    const throttle = throttledBuffer<Partial<UiState>>(300, set);
    let responseByteCount = 0;
    let compactionByteCount = 0;
    let rewindInterruptedTurn = false;
    let editInterruption: ReturnType<typeof Promise.withResolvers<void>> | null = null;

    const currentLiveMode = () => {
      const mode = get().sessionMode;
      return mode.mode === "live" && mode.trajectory.instance === instance ? mode : null;
    };
    const isCurrent = () => currentLiveMode() != null;

    const handlePersistenceError = (error: unknown): boolean => {
      if (!(error instanceof SessionNotFoundError)) return false;
      const sessionNotFound = error;
      set(state =>
        state.sessionMode.mode !== "live"
          ? {}
          : {
              sessionMode: {
                mode: "lost",
                config: state.sessionMode.config,
                transport: state.sessionMode.transport,
                trajectory: state.sessionMode.trajectory,
                sessionId: sessionNotFound.sessionId,
                sessionLostError: sessionNotFound.message,
              },
            },
      );
      exitController.abort();
      return true;
    };

    const gateState: OctoGateState = {
      rejectionTx: null,
      whitelistState: get().whitelistState,
    };

    const insertIrs = (irs: OctoIR[]) => {
      const items = irs.map<HistoryItem>(ir => ({ type: "llm-ir", ir }));
      if (!hasHistoryItems(items)) return;
      const sessionMode = currentLiveMode();
      if (!sessionMode) return;
      // One database transaction for the entire commit; retain every IR's node identity
      // for rewinds and subsequent nested-trajectory overwrites.
      const previous = get().history;
      const { session, history } = updateActiveHistoryPath({
        session: sessionMode.session,
        history: previous,
        firstDiscardedIndex: previous.length,
        itemsToInsert: items,
        modelJson: serializeModelJson(currentModel()),
      });
      set({ sessionMode: { ...sessionMode, session }, history, inflightResponse: null });
    };

    const countTokens: ExecutionModel<Backend>["countTokens"] = async irs =>
      irs.reduce((tokens, ir) => tokens + estimateTokens(messageText(ir)), 0);

    const instance = new Trajectory({
      agent: octoAgent,
      messages: toLlmIR([...history]),
      abortSignal: exitController.signal,
      model: async (): Promise<TrajectoryModelResult<Backend>> => {
        const model = currentModel();
        if (model.type === "codex") {
          const authResult = await readAuthForModel(model, currentConfig());
          if (!authResult.ok) {
            return err({ type: "auth-error", authError: authResult.error.message });
          }
          return ok({
            provider: { type: "codex", auth: authResult.auth, model },
            model: model.model,
            contextWindow: model.context,
            modalities: model.modalities ?? null,
            countTokens,
          });
        }
        const authResult = await readAuthForModel(model, currentConfig());
        if (!authResult.ok) {
          return err({ type: "auth-error", authError: authResult.error.message });
        }
        return ok({
          provider: { type: "api", auth: authResult.auth, model },
          model: model.model,
          contextWindow: model.context,
          modalities: model.modalities ?? null,
          countTokens,
        });
      },
      toolContentTooLargeError: async (ir, tokens, model) => {
        let text = "";
        if (ir.role === "tool-output") {
          for (const part of ir.content) {
            if (part.type === "text") text += part.content;
          }
        } else if (ir.role === "file-read" || ir.role === "file-mutate") {
          text = ir.content;
        } else if (ir.role === "tool-runtime-error") {
          text = ir.error;
        }
        const preview = text.slice(0, PREVIEW_CHARS);
        return (
          `Tool output was too large: approximately ${tokens} tokens, which is ` +
          `${DEFAULT_MAX_TOOL_OUTPUT_FRACTION * 100}% or more of the model's ` +
          `${model.contextWindow}-token context window. The output was discarded to protect the ` +
          `context window. Retry with a more targeted approach: page through the file with ` +
          `partial-read using offset/limit, narrow searches with tighter patterns or ` +
          `maxResults, or limit shell output (e.g. pipe through head/tail/grep). Before it ` +
          `was discarded, the first ${PREVIEW_CHARS} characters were preserved so you can ` +
          `inspect them; here they are:\n${preview}`
        );
      },
      getData: async () => {
        const config = currentConfig();
        const searchConfig = await readSearchConfig(config);
        return {
          ...config,
          fetchUrl: (url: string, signal: AbortSignal) => fetch(url, { signal }),
          search: searchConfig == null ? null : createWebSearch(searchConfig),
          skillPaths: config.skills?.paths,
          lsp: config.lsp === false ? { disabled: true, config: {} } : { config: config.lsp ?? {} },
        };
      },
      protocol,
      lowerMessages,
      transport,
      requestErrorRetries: {
        maxRetryCount: MAX_RETRY_COUNT,
        backoffMs: 2000,
        maxBackoffMs: 30_000,
      },
      permission: octoPermissionGate({
        state: gateState,
        onWhitelist: whitelistState => {
          gateState.whitelistState = whitelistState;
          set({ whitelistState });
        },
        onBeginRejection: rejectionTx => {
          if (!isCurrent()) return;
          setPermissionUi({ type: "awaiting-steering", rejectionTx });
        },
        onCommitRejection: () => {
          if (!isCurrent()) return;
          setPermissionUi({ type: "idle" });
        },
        controller: control => {
          if (!isCurrent()) {
            control.allow();
            return;
          }
          const { unchained, whitelistState } = get();
          const toolCall = control.toolCall;
          if (
            unchained ||
            SKIP_CONFIRMATION_TOOLS.includes(toolCall.name) ||
            whitelistState.has(whitelistKey(toolCall))
          ) {
            control.allow();
            return;
          }
          setPermissionUi({ type: "prompt", control });
          get().notifyReadyForInput(config);
        },
      }),
      handler: {
        modeChange: ({ mode }) => {
          if (!mode.control.running) {
            editInterruption?.resolve();
            editInterruption = null;
          }
          if (!isCurrent()) return;
          throttle.flush();
          set(state => {
            if (state.sessionMode.mode !== "live") return {};
            const streaming = mode.mode === "responding" || mode.mode === "compacting";
            return {
              sessionMode: {
                ...state.sessionMode,
                liveMode: {
                  trajectoryMode: mode,
                  permissionUi: { type: "idle" },
                  turnState:
                    isActiveMode(mode.mode) || mode.mode === "tool-call-permission"
                      ? "active"
                      : state.sessionMode.liveMode.turnState,
                },
              },
              inflightResponse: (() => {
                // Children never alter inflight response state.
                if (!mode.root) return state.inflightResponse;
                // Moving to a non-streaming root mode clears any inflight response.
                if (!streaming) return null;
                return state.inflightResponse;
              })(),
              byteCount: streaming ? state.byteCount : 0,
            };
          });
          if (mode.mode === "ready-for-request") get().notifyReadyForInput(config);
          if (rewindInterruptedTurn && mode.root && mode.mode === "ready-for-request") {
            rewindInterruptedTurn = false;
            const { query, attachedImages, messageEdit } = get();
            // Veto only: a draft typed since the event cancels the rewind, never triggers it.
            if (messageEdit == null && query.trim() === "" && attachedImages.length === 0) {
              const [tail, prev] = instance.meaningfulTailIR();
              if (tail?.role === "interrupted-by-user" && prev?.role === "user") {
                void mode.control.rewindTo(prev);
              }
            }
          }
        },
        onMessages: event => {
          if (!isCurrent()) return;
          throttle.flush();
          try {
            if (event.root) {
              insertIrs(event.irs);
            } else {
              const trajectory = event.scope.toplevelSubagentIR;
              const { history } = get();
              const index = findIrIndex(history, trajectory);
              if (index < 0) {
                insertIrs([trajectory]);
              } else {
                const node = history[index];
                const overwritten = overwriteLlmIrNode(node.nodeId, trajectory);
                if (!overwritten.success) throw new Error(overwritten.error);
                const updated: HistoryNode = { ...node, type: "llm-ir", ir: trajectory };
                const updatedHistory = history.slice();
                updatedHistory[index] = updated;
                set({ history: updatedHistory });
              }
            }
          } catch (e) {
            if (handlePersistenceError(e)) return;
            throw e;
          }
        },
        rewind: ({ removed, content }) => {
          const sessionMode = currentLiveMode();
          if (!sessionMode || exitController.signal.aborted) return;
          if (removed.length > 0) {
            const rewindDraft = (state: UiState) => {
              const textParts = content?.filter(part => part.type === "text") || [];
              const images = content?.filter(part => part.type === "image") || [];
              return {
                query: textParts.map(item => item.content).join(""),
                attachedImages: images.map(item => item.image),
                inputResetNonce: state.inputResetNonce + 1,
              };
            };
            try {
              const currentHistory = get().history;
              const firstDiscardedIndex = findIrIndex(currentHistory, removed[0]);
              if (firstDiscardedIndex < 0) {
                get().notify(MISSING_EDIT_TARGET);
                return;
              }
              // Moving the active path retains the old branch without resurrecting it on reload.
              const { session, history } = rewindActiveHistoryPath({
                session: sessionMode.session,
                history: currentHistory,
                firstDiscardedIndex,
              });
              set(state => ({
                sessionMode: { ...sessionMode, session },
                history,
                ...(state.messageEdit == null ? rewindDraft(state) : {}),
              }));
            } catch (e) {
              if (!handlePersistenceError(e)) throw e;
              set(state => (state.messageEdit == null ? rewindDraft(state) : {}));
            }
            return;
          }
          set(state => {
            if (state.messageEdit != null) return {};
            const textPart = content?.find(part => part.type === "text");
            return { query: textPart?.content ?? "", inputResetNonce: state.inputResetNonce + 1 };
          });
        },
        steeringChange: ({ queued }) => {
          if (!isCurrent()) return;
          set({ queuedSteering: queued });
        },
        startResponse: event => {
          if (!isCurrent()) return;
          throttle.flush();
          responseByteCount = 0;
          set(state => ({
            inflightResponse: updateInflightResponse(event, state, {
              type: "inflight-response",
              content: "",
            }),
            byteCount: 0,
          }));
        },
        interrupted: ({ droppedSteering }) => {
          if (!isCurrent()) return;
          set(state =>
            state.sessionMode.mode !== "live"
              ? {}
              : {
                  sessionMode: {
                    ...state.sessionMode,
                    liveMode: {
                      ...state.sessionMode.liveMode,
                      turnState: "interrupted",
                    },
                  },
                },
          );
          const { messageEdit, query, attachedImages } = get();
          // Latch the rewind veto at the moment of interruption; the rewind fires when the
          // loop parks, and nothing later can re-arm it. Salvaged steering lands in the
          // draft below, which keeps the interrupted turn instead of rolling it back.
          rewindInterruptedTurn =
            editInterruption == null &&
            messageEdit == null &&
            droppedSteering.length === 0 &&
            query.trim() === "" &&
            attachedImages.length === 0;
          if (droppedSteering.length === 0) return;
          set(state => {
            const texts: string[] = [];
            const images: ImageInfo[] = [];
            for (const content of droppedSteering) {
              for (const part of content) {
                if (part.type === "text") texts.push(part.content);
                else images.push(part.image);
              }
            }
            // The salvaged queue precedes any in-progress draft, so the draft is appended
            // to it rather than clobbered.
            const draft = state.messageEdit?.previousDraft ?? state;
            const restoredDraft = {
              query: [texts.join("\n"), draft.query].filter(part => part !== "").join("\n"),
              attachedImages: [...images, ...draft.attachedImages],
            };
            return state.messageEdit == null
              ? restoredDraft
              : { messageEdit: { ...state.messageEdit, previousDraft: restoredDraft } };
          });
        },
        responseProgress: ({ root, payload: event }) => {
          if (!isCurrent()) return;
          responseByteCount += event.delta.value.length;
          if (!root) {
            throttle.emit({ byteCount: responseByteCount });
            return;
          }
          throttle.emit({
            inflightResponse: {
              type: "inflight-response",
              reasoningContent: event.buffer.reasoning,
              content: event.buffer.content || "",
            },
            byteCount: responseByteCount,
          });
        },
        startCompaction: event => {
          if (!isCurrent()) return;
          throttle.flush();
          compactionByteCount = 0;
          set(state => ({
            inflightResponse: updateInflightResponse(event, state, {
              type: "inflight-response",
              content: "",
            }),
            byteCount: 0,
          }));
        },
        compactionProgress: ({ root, payload: event }) => {
          if (!isCurrent()) return;
          compactionByteCount += event.delta.value.length;
          if (!root) {
            throttle.emit({ byteCount: compactionByteCount });
            return;
          }
          throttle.emit({
            inflightResponse: {
              type: "inflight-response",
              reasoningContent: event.buffer.reasoning,
              content: event.buffer.content || "",
            },
            byteCount: compactionByteCount,
          });
        },
        onResponseHeaders: ({ payload: headers }) => {
          if (!isCurrent()) return;
          const raw = headers.get("x-synthetic-quotas");
          if (raw == null) return;
          const quota = parseQuotaJson(raw);
          if (quota != null) set({ quotaData: quota });
        },
      },
    });

    return {
      instance,
      exitController,
      replaceUserMessage: async (targetNodeId, replacement) => {
        const { control } = instance.mode;
        if (control.running) {
          if (!get().history.some(node => node.nodeId === targetNodeId)) {
            return err(MISSING_EDIT_TARGET);
          }
          const stopped = editInterruption ?? Promise.withResolvers<void>();
          if (editInterruption == null) {
            editInterruption = stopped;
            void control.interrupt();
          }
          await stopped.promise;
        }
        const { sessionMode: current, messageEdit, history } = get();
        if (
          messageEdit?.replacement !== replacement ||
          current.mode !== "live" ||
          current.trajectory.instance !== instance ||
          exitController.signal.aborted
        )
          return ok("cancelled");
        const firstDiscardedIndex = history.findIndex(node => node.nodeId === targetNodeId);
        if (firstDiscardedIndex < 0 || current.session.metadata.sessionId == null) {
          return err(MISSING_EDIT_TARGET);
        }
        let edited;
        try {
          edited = updateActiveHistoryPath({
            session: current.session,
            history,
            firstDiscardedIndex,
            itemsToInsert: [{ type: "llm-ir", ir: replacement }],
            modelJson: serializeModelJson(currentModel()),
          });
        } catch (error) {
          return err(`Could not save the edit: ${errorToString(error)}`);
        }
        const { session, history: editedHistory } = edited;
        exitController.abort();
        const trajectory = createTrajectory({
          history: editedHistory,
          config: current.config,
          transport,
          protocol,
          start: { reason: "edit", previousRun: current.trajectory.finished },
        });
        set(state => ({
          sessionMode: {
            ...current,
            session,
            trajectory,
            liveMode: {
              trajectoryMode: trajectory.instance.mode,
              permissionUi: { type: "idle" },
              turnState: "initial",
            },
          },
          history: editedHistory,
          inflightResponse: null,
          queuedSteering: [],
          byteCount: 0,
          ...messageEdit.previousDraft,
          messageEdit: null,
          inputResetNonce: state.inputResetNonce + 1,
        }));
        return ok("sent");
      },
      finished: (async () => {
        try {
          if (start.reason === "edit") await start.previousRun;
          else {
            const control = instance.mode.control;
            if (control.running) await control.interrupt();
          }
          await instance.run();
        } catch (e) {
          logger.log.error(e);
          drain();
          process.exit(1);
        }
      })(),
    };
  };

  const swapInto = async (
    args: BootEnv & {
      session: Session;
      history: readonly HistoryNode[];
      modelOverride: string | null;
    },
  ): Promise<void> => {
    const current = get().sessionMode;
    if (current.mode !== "booting") {
      current.trajectory.exitController.abort();
      await current.trajectory.finished;
    }
    // This is for past broken histories loaded from the db
    const repairedHistory = repairOrphanedToolOutputs(args.history);
    // Canary builds fail loudly on any remaining pairing violation: after repair, any dangling
    // tool output is an unknown bug we want to hear about rather than resume around.
    if (process.env["CANARY_OCTO"] === "1") assertToolCallPairing(repairedHistory);
    const trajectory = createTrajectory({
      history: repairedHistory,
      config: args.config,
      transport: args.transport,
      protocol: args.protocol ?? (run as protocols.Protocol<Backend>),
      start: { reason: "open" },
    });
    set(state => ({
      sessionMode: makeLive({
        session: args.session,
        config: args.config,
        transport: args.transport,
        trajectory,
        liveMode: {
          trajectoryMode: trajectory.instance.mode,
          permissionUi: { type: "idle" },
          turnState: "initial",
        },
      }),
      history: repairedHistory,
      modelOverride: args.modelOverride,
      inflightResponse: null,
      queuedSteering: [],
      byteCount: 0,
      ...state.messageEdit?.previousDraft,
      messageEdit: null,
      inputResetNonce: state.inputResetNonce + 1,
      sessionHydrationNonce: state.sessionHydrationNonce + 1,
      sessionAutoNotify: false,
    }));
  };

  const hydrate: SessionControls["hydrate"] = args => {
    return swapInto({ ...args, modelOverride: endpointModelJson(args.history) });
  };

  const newConversation = async (
    cwd: string,
    cliArgs: ParsedCliArgs,
    env: BootEnv,
  ): Promise<Session> => {
    const session = createSession(cwd, cliArgs);
    const modelOverride = get().modelOverride;
    await swapInto({ session, history: [], modelOverride, ...env });
    set({ isMenuOpen: false });
    return session;
  };

  const makeLive = (args: {
    session: Session;
    config: Config;
    transport: Transport;
    trajectory: LiveTrajectory;
    liveMode: LiveMirror;
  }): LiveSessionMode => ({
    mode: "live",
    ...args,
    control: {
      hydrate,
      newConversation,
      updateConfig: config => {
        set(state =>
          state.sessionMode.mode !== "live"
            ? {}
            : { sessionMode: { ...state.sessionMode, config } },
        );
      },
    },
  });

  return {
    isMenuOpen: false,
    _notifyTimer: null,
    sessionAutoNotify: false,
    notifyOnce: false,
    sessionMode: {
      mode: "booting",
      control: { hydrate, newConversation },
    },
    inflightResponse: null,
    queuedSteering: [],
    history: [],
    modelOverride: null,
    quotaData: null,
    byteCount: 0,
    query: "",
    attachedImages: [],
    messageEdit: null,
    inputResetNonce: 0,
    sessionHydrationNonce: 0,
    whitelistState: new Set<string>(),
    unchained: false,

    setNotifyOnce: notifyOnce => {
      set({ notifyOnce });
    },

    setNotifySession: sessionAutoNotify => {
      set({ sessionAutoNotify });
    },

    notifyReadyForInput: config => {
      const { sessionAutoNotify, notifyOnce } = get();

      if (notifyOnce) {
        set({ notifyOnce: false });
        // fall through to schedule notification
      } else if (config.notifications?.alwaysNotify || sessionAutoNotify) {
        // fall through to schedule notification
      } else {
        return;
      }

      const notifyTimeout = (() => {
        if (notifyOnce) return 0;
        return config.notifications?.notifyTimeoutMs ?? 10_000;
      })();

      const timer = setTimeout(async () => {
        const result = await runNotifyCommand(config);
        if (!result.success) logger.log.error(`Notification failed: ${result.error}`);
      }, notifyTimeout);

      set({ _notifyTimer: timer });
    },

    cancelNotifyReadyForInput: () => {
      const { _notifyTimer } = get();
      if (_notifyTimer) {
        clearTimeout(_notifyTimer);
        set({ _notifyTimer: null });
      }
    },

    toggleMenu: () => {
      if (get().isMenuOpen) {
        set({ isMenuOpen: false });
        return;
      }
      const { sessionMode } = get();
      if (
        sessionMode.mode === "live" &&
        sessionMode.liveMode.trajectoryMode.mode === "ready-for-request"
      ) {
        set({ isMenuOpen: true });
      }
    },
    closeMenu: () => {
      set({ isMenuOpen: false });
    },
    openMenu: () => {
      set({ isMenuOpen: true });
    },

    setQuery: query => {
      set({ query });
    },

    beginMessageEdit: target => {
      const state = get();
      if (state.sessionMode.mode !== "live") return err("This conversation cannot be edited.");
      if (state.messageEdit != null) return err("Another message is already being edited.");
      const { trajectory } = state.sessionMode;
      if (trajectory.exitController.signal.aborted) return err("This conversation has stopped.");
      if (!state.history.some(node => node.nodeId === target.nodeId)) {
        return err(MISSING_EDIT_TARGET);
      }
      set({
        messageEdit: {
          targetNodeId: target.nodeId,
          replacement: null,
          previousDraft: { query: state.query, attachedImages: state.attachedImages },
        },
        ...messageDraft(target.ir.content),
        inputResetNonce: state.inputResetNonce + 1,
      });
      return ok(undefined);
    },

    cancelMessageEdit: () => {
      const { messageEdit, inputResetNonce, history, sessionMode } = get();
      if (messageEdit == null) return ok(undefined);
      if (
        sessionMode.mode !== "live" ||
        !history.some(node => node.nodeId === messageEdit.targetNodeId)
      ) {
        set({ messageEdit: null, inputResetNonce: inputResetNonce + 1 });
        return err(`${MISSING_EDIT_TARGET} Your draft has been kept.`);
      }
      set({
        messageEdit: null,
        ...messageEdit.previousDraft,
        inputResetNonce: inputResetNonce + 1,
      });
      return ok(undefined);
    },

    sendMessageEdit: async (query, images) => {
      const { messageEdit, sessionMode } = get();
      if (messageEdit == null || sessionMode.mode !== "live") {
        return err("The message edit is no longer active. Your draft has been kept.");
      }
      if (messageEdit.replacement != null) return err("This message edit is already being sent.");
      const trajectory = sessionMode.trajectory;
      const replacement: UserMessage = { role: "user", content: userMessageContent(query, images) };
      set({ messageEdit: { ...messageEdit, replacement } });
      const result = await trajectory.replaceUserMessage(messageEdit.targetNodeId, replacement);
      if (!result.success) {
        set(state =>
          state.messageEdit?.replacement === replacement
            ? { messageEdit: { ...state.messageEdit, replacement: null } }
            : state,
        );
      }
      return result;
    },

    addAttachedImage: (image, expectedInputResetNonce) => {
      set(state =>
        state.inputResetNonce === expectedInputResetNonce
          ? { attachedImages: [...state.attachedImages, image] }
          : state,
      );
    },

    removeLastAttachedImage: () => {
      set(state => ({ attachedImages: state.attachedImages.slice(0, -1) }));
    },

    clearAttachedImages: () => {
      set({ attachedImages: [] });
    },

    setModelOverride: model => {
      set({ modelOverride: serializeModelJson(model) });
    },

    notify: notif => {
      const { sessionMode, history: previous } = get();
      if (sessionMode.mode !== "live") return;
      const { session, history } = updateActiveHistoryPath({
        session: sessionMode.session,
        history: previous,
        firstDiscardedIndex: previous.length,
        itemsToInsert: [{ type: "notification", content: notif }],
        modelJson: serializeModelJson(currentModel()),
      });
      set({ sessionMode: { ...sessionMode, session }, history });
    },

    setUnchained: unchained => {
      set({ unchained });
      const { sessionMode } = get();
      if (!unchained || sessionMode.mode !== "live") return;
      const { permissionUi } = sessionMode.liveMode;
      if (permissionUi.type === "prompt") permissionUi.control.allow();
    },
  };
});

export function useModel() {
  const { modelOverride } = useAppStore(
    useShallow(state => ({
      modelOverride: state.modelOverride,
    })),
  );
  const config = useConfig();

  return getModelFromConfig(config, modelOverride);
}
