import React, { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from "react";
import type { DivElement } from "paintcannon";
import clipboardy from "clipboardy";
import { t } from "structural";
import {
  Auth,
  AuthError,
  Config,
  Metadata,
  ConfigContext,
  ConfigPathContext,
  SetConfigContext,
  matchModelFromConfig,
  mergeEnvVar,
  readAuthForModel,
  useConfig,
  useSetConfig,
} from "./config.ts";
import Loading from "./components/loading.tsx";
import RetryCountdown from "./components/retry-countdown.tsx";
import { Header } from "./header.tsx";
import {
  BACKGROUND_COLOR,
  DIMMED_BACKGROUND_COLOR,
  DIMMED_SCROLLBAR_COLOR,
  MODAL_BACKGROUND_COLOR,
  SUBAGENT_SHIMMER_HIGHLIGHT_COLOR,
  MARKDOWN_INLINE_CODE_BACKGROUND_COLOR,
  MARKDOWN_INLINE_CODE_FOREGROUND_COLOR,
  SCROLLBAR_COLOR,
  SHIMMER_HIGHLIGHT_COLOR,
  SUBAGENT_ACTIVITY_COLOR,
  SUBTLE_SCROLLBAR_COLOR,
  THOUGHTBOX_COLOR,
  USER_MESSAGE_ACTION_BACKGROUND_COLOR,
  USER_MESSAGE_ACTION_HOVER_BACKGROUND_COLOR,
  USER_MESSAGE_HOVER_BACKGROUND_COLOR,
  useColor,
  useUnchained,
} from "./theme.ts";
import { DiffRenderer } from "./components/diff-renderer.tsx";
import { FileRenderer } from "./components/file-renderer.tsx";
import { ALWAYS_REQUEST_PERMISSION_TOOLS } from "./tools/index.ts";
import {
  ImageInfo,
  Transport,
  toolkits,
  type ClearControl,
  type Content,
  type MalformedToolRequest,
  type OwnToolCall,
  type RectifyControl,
  type RetryControl,
  type SubagentIR,
  type SubagentTrajectoryInspection,
  type TrajectoryMode,
  type UserMessage,
} from "libocto";
import { useShallow } from "zustand/react/shallow";
import { KbShortcutPanel } from "./components/kb-select/kb-shortcut-panel.tsx";
import { Item, ShortcutArray } from "./components/kb-select/kb-shortcut-select.tsx";
import {
  useAppStore,
  useModel,
  InflightResponseType,
  LiveMirror,
  LiveTrajectory,
  PermissionUiState,
  inputFieldAvailable,
  isActiveMode,
  userMessageContent,
  MAX_RETRY_COUNT,
} from "./state.ts";
import type { octoAgent, OctoIR } from "./ir/octo-ir.ts";
import {
  MISSING_EDIT_TARGET,
  type HistoryNode,
  type UserMessageNode,
} from "./session-history/index.ts";
import { tryDeserializeModelJson } from "./session-history/model-json.ts";
import { Octo } from "./components/octo.tsx";
import Spinner from "./components/spinner.tsx";
import PausableLineSpinner from "./components/pausable-line-spinner.tsx";
import Shimmer from "./components/shimmer.tsx";
import { Menu } from "./menu.tsx";
import { type SyntheticModel } from "./synthetic-models.ts";
import { Modal } from "./components/modal.tsx";
import { MessageActionModal } from "./components/message-action-modal.tsx";
import SelectInput from "./components/selection/select-input.tsx";
import { IndicatorComponent } from "./components/select.tsx";
import { displayLog } from "./logger.ts";
import { CenteredBox } from "./components/centered-box.tsx";
import { Hud, useHudTextOffset, useHudLayout } from "./components/hud.tsx";
import { EnvironmentProvider } from "./environment.tsx";
import { TransportContext } from "./transport-context.ts";
import { SessionContext } from "./session-context.ts";
import { markUpdatesSeen } from "./update-notifs/update-notifs.ts";
import {
  useCtrlC,
  ExitOnDoubleCtrlC,
  useCtrlCPressed,
} from "./components/exit-on-double-ctrl-c.tsx";
import { InputHistory } from "./input-history/index.ts";
import { MultimediaInput } from "./components/multimedia-input.tsx";
import { Markdown } from "./markdown/index.tsx";
import { LINE_SPLIT_REGEX, excerpt } from "./str.ts";
import { VimModeIndicator } from "./components/vim-mode.tsx";
import { DEFAULT_INPUT_MODE, type InputMode, type VimMode } from "./components/input-mode.ts";
import { type OctoPermissionControl } from "./octo-permissions.ts";
import {
  InputPriorityProvider,
  usePriorityInput,
  UNCHAINED_PRIORITY,
} from "./hooks/use-priority-input.tsx";
import { writeFileSync } from "fs";
import os from "os";
import path from "path";
import { CwdContext, useCwd } from "./hooks/use-cwd.tsx";
import { useTerminalFocus } from "./hooks/use-terminal-focus.ts";
import { LspToolRenderer } from "./components/lsp-tool-renderer.tsx";
import { CustomAuthFlow } from "./components/add-model-flow.tsx";
import { Button, Span, useAnimation, useApp } from "paintcannon-react";
import { useKeyboard } from "./hooks/use-keyboard.ts";
import { useShimmerlock } from "./hooks/use-shimmerlock.ts";
import { InputDisabledProvider } from "./hooks/use-input-disabled.tsx";
import { TerminalFlex } from "./components/terminal-flex.tsx";
import { VirtualizedItems } from "./components/virtualized-items.tsx";
import { AppShell } from "./components/app-shell.tsx";
import { ToolCallRow } from "./components/tool-call-row.tsx";
import { useToast } from "./components/toast.tsx";
import { ReactDevelopmentBuildToast } from "./components/react-development-build-toast.tsx";
import {
  ScrollTranscriptToBottomContext,
  useScrollTranscriptToBottom,
} from "./transcript-scroll.ts";
type LoadedToolFrom<T extends (...args: any) => any> = Exclude<Awaited<ReturnType<T>>, null>;
type ParsedToolSchemaFrom<T extends (...args: any) => any> = {
  name: LoadedToolFrom<T>["name"];
  arguments: t.GetType<LoadedToolFrom<T>["ParsedSchema"]>;
};
type RootToolCallRequest = OwnToolCall<typeof octoAgent>;
type AssistantDisplayItem = {
  content: string;
  reasoningContent?: string | null;
};
type Props = {
  config: Config;
  configPath: string;
  cwd: string;
  metadata: Metadata;
  updates: string | null;
  transport: Transport;
  inputHistory: InputHistory;
  bootSkills: string[];
  syntheticModels: SyntheticModel[];
};
type TranscriptItem =
  | {
      type: "header";
    }
  | {
      type: "version";
      metadata: Metadata;
    }
  | {
      type: "updates";
      updates: string;
    }
  | {
      type: "slogan";
    }
  | {
      type: "boot-notification";
      content: string;
    };
const UNCHAINED_NOTIF = "Octo runs edits and shell commands automatically";
const CHAINED_NOTIF = "Octo asks permission before running edits or shell commands";
const KEYBOARD_SCROLL_DURATION_MS = 80;
function UnchainedShiftTabHandler({
  setTempNotification,
}: {
  setTempNotification: (notif: string | null) => void;
}) {
  const unchained = useAppStore(state => state.unchained);
  const setUnchained = useAppStore(state => state.setUnchained);
  usePriorityInput(UNCHAINED_PRIORITY, event => {
    if (event.shiftKey && event.key === "Tab") {
      event.preventDefault();
      setUnchained(!unchained);
      setTempNotification(unchained ? CHAINED_NOTIF : UNCHAINED_NOTIF);
    }
  });
  return null;
}
export default function App(props: Props) {
  return (
    <EnvironmentProvider transport={props.transport}>
      <AppContent {...props} />
    </EnvironmentProvider>
  );
}

function AppContent({
  config,
  configPath,
  cwd,
  metadata,
  transport,
  updates,
  inputHistory,
  bootSkills,
  syntheticModels,
}: Props) {
  const { paintCannon } = useApp();
  const showToast = useToast();
  const hasFocus = useTerminalFocus();
  const transcriptRef = useRef<DivElement>(null);
  const followTranscriptRef = useRef(true);
  const keyboardScrollActiveRef = useRef(false);
  const keyboardScrollStartRef = useRef(0);
  const [isKeyboardScrollActive, setIsKeyboardScrollActive] = useState(false);
  const { time: keyboardScrollTime } = useAnimation({
    isActive: isKeyboardScrollActive,
  });
  useEffect(() => {
    const handleClipboardWrite = () => showToast("Copied to clipboard");
    paintCannon.addEventListener("clipboardWrite", handleClipboardWrite);
    return () => {
      paintCannon.removeEventListener("clipboardWrite", handleClipboardWrite);
    };
  }, [paintCannon]);
  const scrollTranscriptToBottom = useCallback(() => {
    if (followTranscriptRef.current) scrollToBottom(transcriptRef.current);
  }, []);
  const scrollTranscriptToBottomIfNeeded = useCallback(() => {
    const transcript = transcriptRef.current;
    if (!transcript) return false;
    if (keyboardScrollActiveRef.current) return true;
    if (
      isScrolledToBottom(transcript.scrollTop, transcript.scrollHeight, transcript.clientHeight)
    ) {
      return false;
    }

    followTranscriptRef.current = false;
    keyboardScrollActiveRef.current = true;
    keyboardScrollStartRef.current = transcript.scrollTop;
    setIsKeyboardScrollActive(true);
    return true;
  }, []);
  useLayoutEffect(() => {
    if (!isKeyboardScrollActive) return;
    const transcript = transcriptRef.current;
    if (!transcript) {
      keyboardScrollActiveRef.current = false;
      setIsKeyboardScrollActive(false);
      return;
    }

    const progress = Math.min(1, keyboardScrollTime / KEYBOARD_SCROLL_DURATION_MS);
    const easedProgress = 1 - Math.pow(1 - progress, 3);
    const targetScrollTop = Math.max(0, transcript.scrollHeight - transcript.clientHeight);
    transcript.scrollTop =
      keyboardScrollStartRef.current +
      (targetScrollTop - keyboardScrollStartRef.current) * easedProgress;

    if (progress === 1) {
      keyboardScrollActiveRef.current = false;
      followTranscriptRef.current = true;
      transcript.scrollTop = targetScrollTop;
      setIsKeyboardScrollActive(false);
    }
  }, [isKeyboardScrollActive, keyboardScrollTime]);
  const [currConfig, setCurrConfig] = useState(config);
  const [messageActionsTarget, setMessageActionsTarget] = useState<UserMessageNode | null>(null);
  const closeMessageActions = useCallback(() => setMessageActionsTarget(null), []);
  const {
    history,
    sessionMode,
    inflightResponse,
    isMenuOpen,
    inputResetNonce,
    sessionHydrationNonce,
    modelOverride,
    cancelNotifyReadyForInput,
    closeMenu,
    query,
    queuedSteering,
    unchained,
    isEditingMessage,
    editTargetNodeId,
  } = useAppStore(
    useShallow(state => ({
      history: state.history,
      sessionMode: state.sessionMode,
      inflightResponse: state.inflightResponse,
      isMenuOpen: state.isMenuOpen,
      inputResetNonce: state.inputResetNonce,
      sessionHydrationNonce: state.sessionHydrationNonce,
      modelOverride: state.modelOverride,
      cancelNotifyReadyForInput: state.cancelNotifyReadyForInput,
      closeMenu: state.closeMenu,
      query: state.query,
      queuedSteering: state.queuedSteering,
      unchained: state.unchained,
      isEditingMessage: state.messageEdit != null,
      editTargetNodeId: state.messageEdit?.targetNodeId ?? null,
    })),
  );
  const [tempNotification, setTempNotification] = useState<string | null>(
    unchained ? UNCHAINED_NOTIF : CHAINED_NOTIF,
  );
  const updateConfig = sessionMode.mode === "live" ? sessionMode.control.updateConfig : null;
  useEffect(() => {
    updateConfig?.(currConfig);
  }, [updateConfig, currConfig]);
  useKeyboard(() => {
    cancelNotifyReadyForInput();
  });
  useEffect(() => {
    if (updates != null) markUpdatesSeen();
  }, []);
  const matchedModel =
    modelOverride == null ? null : matchModelFromConfig(currConfig, modelOverride);
  const matchedModelRef = useRef(matchedModel);
  matchedModelRef.current = matchedModel;
  useEffect(() => {
    if (modelOverride == null) return;
    if (matchedModelRef.current != null) return;
    const sessionModel = tryDeserializeModelJson(modelOverride);
    const modelDescription = sessionModel ? `"${sessionModel.nickname},"` : "a model";
    showToast(
      <Span style={{ color: "red" }}>
        {`This session used ${modelDescription} which is no longer in your config. Falling back to the default model.`}
      </Span>,
    );
  }, [matchedModelRef, sessionHydrationNonce, showToast]);
  const skillNotifs: string[] = [];
  if (bootSkills.length > 0) {
    skillNotifs.push(" ");
    skillNotifs.push("Configured skills:");
    skillNotifs.push(...bootSkills.map(s => `- ${s}`));
  }
  const bootItems: TranscriptItem[] = useMemo(() => {
    const items = [
      {
        type: "header" as const,
      },
      {
        type: "version" as const,
        metadata,
      },
      ...skillNotifs.map(s => ({
        type: "boot-notification" as const,
        content: s,
      })),
      ...(updates
        ? [
            {
              type: "updates" as const,
              updates,
            },
          ]
        : []),
    ];
    return items;
  }, [metadata, skillNotifs, updates]);
  const liveMirror = sessionMode.mode === "live" ? sessionMode.liveMode : null;
  const trajectoryMode = liveMirror?.trajectoryMode ?? null;
  const permissionUiType = liveMirror?.permissionUi.type ?? null;
  const canEditMessage =
    trajectoryMode != null && trajectoryMode.mode !== "aborted" && !isEditingMessage && !isMenuOpen;
  const openMessageActions = canEditMessage ? setMessageActionsTarget : null;
  useEffect(closeMessageActions, [closeMessageActions, sessionHydrationNonce, canEditMessage]);
  useLayoutEffect(() => {
    scrollTranscriptToBottom();
  }, [
    inputResetNonce,
    history,
    inflightResponse?.content,
    inflightResponse?.reasoningContent,
    trajectoryMode?.mode,
    permissionUiType,
    bootItems.length,
    query,
    queuedSteering,
    scrollTranscriptToBottom,
  ]);
  useEffect(() => {
    let resizeFrame: number | undefined;
    const handleResize = () => {
      if (!followTranscriptRef.current) return;
      if (resizeFrame !== undefined) paintCannon.cancelAnimationFrame(resizeFrame);
      resizeFrame = paintCannon.requestAnimationFrame(() => {
        resizeFrame = undefined;
        scrollTranscriptToBottom();
      });
    };

    paintCannon.addEventListener("resize", handleResize);
    return () => {
      paintCannon.removeEventListener("resize", handleResize);
      if (resizeFrame !== undefined) paintCannon.cancelAnimationFrame(resizeFrame);
    };
  }, [paintCannon, scrollTranscriptToBottom]);
  const appScrollbarColor = hasFocus ? SCROLLBAR_COLOR : DIMMED_SCROLLBAR_COLOR;
  if (sessionMode.mode === "booting") return null;
  return (
    <ScrollTranscriptToBottomContext.Provider value={scrollTranscriptToBottomIfNeeded}>
      <ReactDevelopmentBuildToast />
      <SetConfigContext.Provider value={setCurrConfig}>
        <ConfigPathContext.Provider value={configPath}>
          <ConfigContext.Provider value={currConfig}>
            <TransportContext.Provider value={transport}>
              <CwdContext.Provider value={cwd}>
                <InputDisabledProvider disabled={isMenuOpen || messageActionsTarget != null}>
                  <ExitOnDoubleCtrlC>
                    <InputPriorityProvider>
                      <UnchainedShiftTabHandler setTempNotification={setTempNotification} />
                      <AppShell>
                        <TerminalFlex
                          ref={transcriptRef}
                          onScroll={event => {
                            followTranscriptRef.current = isScrolledToBottom(
                              event.scrollTop,
                              event.scrollHeight,
                              transcriptRef.current?.clientHeight ?? 1,
                            );
                          }}
                          style={{
                            flexDirection: "column",
                            flexGrow: 1,
                            flexShrink: 1,
                            flexBasis: 0,
                            minWidth: 0,
                            minHeight: 0,
                            overflowY: "scroll",
                            scrollbarGutter: "stable",
                            scrollbarColor: appScrollbarColor,
                          }}
                        >
                          <TerminalFlex
                            style={{
                              flexDirection: "column",
                              minHeight: "100%",
                              flexShrink: 0,
                              overflowWrap: "anywhere",
                            }}
                          >
                            <TerminalFlex
                              style={{
                                flexDirection: "column",
                                alignItems: "center",
                                justifyContent: "center",
                                width: "100%",
                                flexGrow: 1,
                                flexShrink: 1,
                                marginTop: 1,
                                marginBottom: 1,
                              }}
                            >
                              {bootItems.map((item, index) => (
                                <TranscriptItemRenderer item={item} key={`boot-${index}`} />
                              ))}
                            </TerminalFlex>
                            <TranscriptItemRenderer item={{ type: "slogan" }} />
                            <TerminalFlex
                              // Rewinds only remove a suffix, so retain the virtualizer and its
                              // measurements. A replacement session gets a fresh transcript.
                              key={sessionHydrationNonce}
                              style={{
                                flexDirection: "column",
                              }}
                            >
                              <TranscriptHistory
                                rootRef={transcriptRef}
                                history={history}
                                editTargetNodeId={editTargetNodeId}
                                trajectory={sessionMode.trajectory.instance}
                                trajectoryMode={trajectoryMode}
                                onMessageActions={openMessageActions}
                              />
                              {!isEditingMessage &&
                                (trajectoryMode?.mode === "responding" ||
                                  trajectoryMode?.mode === "compacting") &&
                                inflightResponse != null &&
                                (inflightResponse.reasoningContent || inflightResponse.content) && (
                                  <MessageDisplay
                                    item={inflightResponse}
                                    trajectory={sessionMode.trajectory.instance}
                                    onMessageActions={null}
                                  />
                                )}
                              {!isEditingMessage &&
                                liveMirror != null &&
                                liveMirror.trajectoryMode.root &&
                                isToolTrajectoryMode(liveMirror.trajectoryMode) && (
                                  <ToolRequestsRenderer
                                    trajectoryMode={liveMirror.trajectoryMode}
                                    permissionUi={liveMirror.permissionUi}
                                    onContentLayout={scrollTranscriptToBottom}
                                  />
                                )}
                            </TerminalFlex>
                            {/* Match the overlay's wrapped queue height, plus its status row. */}
                            <TerminalFlex
                              style={{
                                flexDirection: "column",
                                flexShrink: 0,
                                visibility: "hidden",
                              }}
                            >
                              <QueuedSteeringPreview
                                queued={queuedSteering}
                                hudCollapsed={isHudCollapsed(liveMirror)}
                              />
                              <TerminalFlex style={{ height: 1, flexShrink: 0 }} />
                            </TerminalFlex>
                          </TerminalFlex>
                        </TerminalFlex>
                        {editTargetNodeId != null &&
                          !history.some(node => node.nodeId === editTargetNodeId) && (
                            <Span style={{ color: "red" }}>{MISSING_EDIT_TARGET}</Span>
                          )}
                        {sessionMode.mode === "lost" ? (
                          <SessionLostScreen
                            sessionId={sessionMode.sessionId}
                            error={sessionMode.sessionLostError}
                          />
                        ) : (
                          <BottomBar
                            inputHistory={inputHistory}
                            metadata={metadata}
                            tempNotification={tempNotification}
                            liveMode={sessionMode.liveMode}
                            updateConfig={sessionMode.control.updateConfig}
                            syntheticModels={syntheticModels}
                          />
                        )}
                      </AppShell>
                    </InputPriorityProvider>
                  </ExitOnDoubleCtrlC>
                </InputDisabledProvider>
                {sessionMode.mode === "live" && isMenuOpen && (
                  <Modal minWidth={50} onClose={closeMenu}>
                    <SessionContext.Provider value={sessionMode.session}>
                      <Menu syntheticModels={syntheticModels} />
                    </SessionContext.Provider>
                  </Modal>
                )}
                {canEditMessage && messageActionsTarget != null && (
                  <MessageActionModal
                    message={messageActionsTarget}
                    onClose={closeMessageActions}
                  />
                )}
              </CwdContext.Provider>
            </TransportContext.Provider>
          </ConfigContext.Provider>
        </ConfigPathContext.Provider>
      </SetConfigContext.Provider>
    </ScrollTranscriptToBottomContext.Provider>
  );
}

function TranscriptHistory({
  rootRef,
  history,
  editTargetNodeId,
  trajectory,
  trajectoryMode,
  onMessageActions,
}: {
  rootRef: React.RefObject<DivElement | null>;
  history: readonly HistoryNode[];
  editTargetNodeId: number | null;
  trajectory: LiveTrajectory["instance"];
  trajectoryMode: TrajectoryMode<typeof octoAgent> | null;
  onMessageActions: ((message: UserMessageNode) => void) | null;
}) {
  const { staticHistory, liveHistory } = useMemo(() => {
    const editTargetIndex =
      editTargetNodeId == null ? -1 : history.findIndex(node => node.nodeId === editTargetNodeId);
    const visibleHistory = editTargetIndex < 0 ? history : history.slice(0, editTargetIndex);
    // An active subagent is already in history, and notifications can follow it. Leave
    // that entire suffix outside the fixed-height virtualizer without reordering it.
    const firstDynamic = visibleHistory.findIndex(
      item =>
        item.type === "llm-ir" &&
        item.ir.role === "subagent-trajectory" &&
        trajectory.inspectSubagentTrajectory(item.ir).type === "in-progress",
    );
    const split = firstDynamic < 0 ? visibleHistory.length : firstDynamic;
    return {
      staticHistory: visibleHistory.slice(0, split),
      liveHistory: visibleHistory.slice(split),
    };
  }, [history, editTargetNodeId, trajectory, trajectoryMode]);

  return (
    <>
      <VirtualizedItems items={staticHistory} getKey={historyItemKey} rootRef={rootRef}>
        {item => (
          <MessageDisplay item={item} trajectory={trajectory} onMessageActions={onMessageActions} />
        )}
      </VirtualizedItems>
      {liveHistory.map(item => (
        <MessageDisplay
          item={item}
          trajectory={trajectory}
          onMessageActions={onMessageActions}
          key={item.nodeId}
        />
      ))}
    </>
  );
}

function SessionLostScreen({ sessionId, error }: { sessionId: string | null; error: string }) {
  const { exit } = useApp();
  useKeyboard(() => {
    exit();
  });
  return (
    <CenteredBox>
      <Span style={{ color: "red" }}>
        Session{sessionId ? ` ${sessionId} ` : " "}lost — was it deleted?
      </Span>
      <Span>{error}</Span>
      <Span style={{ color: "gray" }}>Press any key to quit Octo.</Span>
    </CenteredBox>
  );
}
function BottomBar({
  inputHistory,
  metadata,
  tempNotification,
  liveMode,
  updateConfig,
  syntheticModels,
}: {
  inputHistory: InputHistory;
  metadata: Metadata;
  tempNotification: string | null;
  liveMode: LiveMirror;
  updateConfig: (config: Config) => void;
  syntheticModels: SyntheticModel[];
}) {
  const TEMP_NOTIFICATION_DURATION = 5000;
  const [versionCheck, setVersionCheck] = useState("Checking for updates...");
  const [displayedTempNotification, setDisplayedTempNotification] =
    useState<React.ReactNode | null>(null);
  const themeColor = useColor();
  const hasFocus = useTerminalFocus();
  const backgroundColor = hasFocus ? BACKGROUND_COLOR : DIMMED_BACKGROUND_COLOR;
  const ctrlCPressed = useCtrlCPressed();
  useEffect(() => {
    getLatestVersion().then(latestVersion => {
      if (latestVersion && metadata.version < latestVersion) {
        setVersionCheck(
          "New version released! Run `npm install -g --omit=dev octofriend` to update.",
        );
        return;
      }
      setVersionCheck("Octo is up-to-date.");
      setTimeout(() => {
        setVersionCheck("");
      }, 5000).unref();
    });
  }, [metadata]);
  useEffect(() => {
    if (tempNotification) {
      setDisplayedTempNotification(tempNotification);
      const timer = setTimeout(() => {
        setDisplayedTempNotification(null);
      }, TEMP_NOTIFICATION_DURATION);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [tempNotification]);
  const unchained = useUnchained();
  const queuedSteering = useAppStore(state => state.queuedSteering);
  const isEditingMessage = useAppStore(state => state.messageEdit != null);
  const showMenuHint = !isWorkingMode(liveMode.trajectoryMode, liveMode.permissionUi);
  const hudCollapsed = isHudCollapsed(liveMode);
  const hudLayout = useHudLayout(syntheticModels);
  return (
    <TerminalFlex style={{ flexDirection: "column", width: "100%" }}>
      <TerminalFlex
        style={{
          width: "100%",
          position: "relative",
        }}
      >
        <TerminalFlex
          style={{
            position: "absolute",
            bottom: "100%",
            left: 0,
            right: 1,
            flexDirection: "column",
            backgroundColor,
          }}
        >
          <QueuedSteeringPreview queued={queuedSteering} hudCollapsed={hudCollapsed} />
          <WorkingBanner
            liveMode={liveMode}
            hudCollapsed={hudCollapsed}
            editing={isEditingMessage}
          />
        </TerminalFlex>
        <Hud layout={hudLayout} collapsed={hudCollapsed} />
        <TerminalFlex
          style={{
            flexGrow: 1,
            minHeight: 1,
            backgroundColor: MODAL_BACKGROUND_COLOR,
            borderRight: hudCollapsed ? "pill" : "none",
            borderColor: MODAL_BACKGROUND_COLOR,
            paddingRight: hudCollapsed ? 0 : 1,
            justifyContent: "flex-end",
          }}
        >
          {(isEditingMessage || showMenuHint) && (
            <Span style={{ color: "gray" }}>
              {isEditingMessage ? "Press ESC to cancel edit." : "(Ctrl+p to enter the menu)"}
            </Span>
          )}
        </TerminalFlex>
      </TerminalFlex>
      <BottomBarContent
        inputHistory={inputHistory}
        liveMode={liveMode}
        updateConfig={updateConfig}
      />
      <TerminalFlex
        style={{
          width: "100%",
          justifyContent: "space-between",
          paddingLeft: 1,
          paddingRight: 1,
          height: 1,
          flexShrink: 0,
          flexGrow: 1,
        }}
      >
        <TerminalFlex style={{ height: 1 }}>
          <Span style={{ color: themeColor }}>{ctrlCPressed && "Press Ctrl+C again to exit."}</Span>
          {!ctrlCPressed && (
            <Span>
              <Span style={{ color: themeColor }}>
                {unchained ? "⚡ Unchained mode" : "Collaboration mode"}
              </Span>{" "}
              <Span style={{ color: "gray" }}>(Shift+Tab to toggle)</Span>
            </Span>
          )}
        </TerminalFlex>
        <Span
          style={{
            color: themeColor,
            visibility: versionCheck === "" ? "hidden" : "visible",
          }}
        >
          {versionCheck}
        </Span>
      </TerminalFlex>

      <TerminalFlex style={{ minHeight: 1, paddingLeft: 1, paddingRight: 1 }}>
        {displayedTempNotification && (
          <TerminalFlex style={{ width: "100%", flexShrink: 0 }}>
            <Span style={{ color: "gray", whiteSpace: "pre-wrap" }}>
              {displayedTempNotification}
            </Span>
          </TerminalFlex>
        )}
      </TerminalFlex>
    </TerminalFlex>
  );
}
const PackageSchema = t.subtype({
  "dist-tags": t.subtype({
    latest: t.str,
  }),
});
async function getLatestVersion() {
  try {
    const response = await fetch("https://registry.npmjs.com/octofriend");
    const contents = await response.json();
    const packageInfo = PackageSchema.slice(contents);
    return packageInfo["dist-tags"].latest;
  } catch {
    return null;
  }
}
function isHudCollapsed(liveMode: LiveMirror | null): boolean {
  return (
    liveMode?.trajectoryMode.mode === "tool-call-permission" &&
    liveMode.permissionUi.type !== "awaiting-steering"
  );
}

function QueuedSteeringPreview({
  queued,
  hudCollapsed,
}: {
  queued: readonly UserMessage["content"][];
  hudCollapsed: boolean;
}) {
  const textOffset = useHudTextOffset(hudCollapsed);
  if (queued.length === 0) return null;
  const preview = excerpt(
    queued
      .map(content => {
        const textPart = content.find(part => part.type === "text");
        return textPart?.type === "text" ? textPart.content.split("\n")[0] : "";
      })
      .join(" · "),
  );
  return (
    <TerminalFlex style={{ paddingLeft: textOffset }}>
      <Span style={{ color: "gray" }}>
        Queued ({queued.length}): {preview}
      </Span>
    </TerminalFlex>
  );
}

function useInputMode({
  vimEnabled,
  inputAvailable,
  inputResetNonce,
}: {
  vimEnabled: boolean;
  inputAvailable: boolean;
  inputResetNonce: number;
}) {
  const [vimMode, setVimMode] = useState<VimMode>("INSERT");

  useEffect(() => {
    if (!vimEnabled) return;
    if (inputAvailable) setVimMode("INSERT");
  }, [inputResetNonce, inputAvailable, vimEnabled]);

  const inputMode: InputMode = vimEnabled
    ? { kind: "vim", mode: inputAvailable ? vimMode : "NORMAL" }
    : DEFAULT_INPUT_MODE;
  const inputSubmitted = useCallback(() => {
    if (vimEnabled) setVimMode("INSERT");
  }, [vimEnabled]);

  return { inputMode, setVimMode, inputSubmitted };
}

function isWorkingMode(
  trajectoryMode: TrajectoryMode<typeof octoAgent>,
  permissionUi: PermissionUiState,
): boolean {
  return (
    isActiveMode(trajectoryMode.mode) ||
    (trajectoryMode.mode === "tool-call-permission" && permissionUi.type === "idle")
  );
}

function WorkingBanner({
  liveMode,
  hudCollapsed,
  editing,
}: {
  liveMode: LiveMirror;
  hudCollapsed: boolean;
  editing: boolean;
}) {
  const textOffset = useHudTextOffset(hudCollapsed);
  const { trajectoryMode, permissionUi } = liveMode;
  const byteCount = useAppStore(state => state.byteCount);
  const color = useColor();
  // Keep the overlay populated when idle so its layout remains stable.
  if (!isWorkingMode(trajectoryMode, permissionUi)) return <Span> </Span>;
  const overrideStrings = (() => {
    // Subagent compaction stays inside the subagent renderer: the main UI only narrates
    // the root arc, so a child compacting must not look like the session itself compacting.
    if (trajectoryMode.root && trajectoryMode.mode === "compacting") {
      return ["Compacting history to save context tokens"];
    }
    if (trajectoryMode.mode === "autofix-tool") return ["Auto-fixing diff"];
    if (trajectoryMode.mode === "autofix-json") return ["Auto-fixing JSON"];
    return undefined;
  })();
  return (
    <TerminalFlex
      style={{
        width: "100%",
        justifyContent: "space-between",
        paddingLeft: textOffset,
      }}
    >
      {trajectoryMode.mode === "request-error-retrying" ? (
        <RetryCountdown
          key={trajectoryMode.attempt}
          error={trajectoryMode.error}
          attempt={trajectoryMode.attempt}
          max={MAX_RETRY_COUNT}
          delayMs={trajectoryMode.delayMs}
        />
      ) : (
        <Loading overrideStrings={overrideStrings} />
      )}
      <TerminalFlex>
        {byteCount === 0 ? null : (
          <Span
            style={{
              color: color,
            }}
          >
            ⇩ {byteCount} bytes
          </Span>
        )}
        {!editing && <Span style={{ color: "gray" }}> (Press ESC to interrupt)</Span>}
      </TerminalFlex>
    </TerminalFlex>
  );
}

function BottomBarContent({
  inputHistory,
  liveMode,
  updateConfig,
}: {
  inputHistory: InputHistory;
  liveMode: LiveMirror;
  updateConfig: (config: Config) => void;
}) {
  const config = useConfig();
  const model = useModel();
  const showToast = useToast();
  const { trajectoryMode, permissionUi } = liveMode;
  const {
    inputResetNonce,
    openMenu,
    query,
    setQuery,
    attachedImages,
    addAttachedImage,
    removeLastAttachedImage,
    clearAttachedImages,
    messageEdit,
    cancelMessageEdit,
    sendMessageEdit,
  } = useAppStore(
    useShallow(state => ({
      inputResetNonce: state.inputResetNonce,
      openMenu: state.openMenu,
      query: state.query,
      setQuery: state.setQuery,
      attachedImages: state.attachedImages,
      addAttachedImage: state.addAttachedImage,
      removeLastAttachedImage: state.removeLastAttachedImage,
      clearAttachedImages: state.clearAttachedImages,
      messageEdit: state.messageEdit,
      cancelMessageEdit: state.cancelMessageEdit,
      sendMessageEdit: state.sendMessageEdit,
    })),
  );

  const { inputMode, setVimMode, inputSubmitted } = useInputMode({
    vimEnabled: !!config.vimEmulation?.enabled,
    inputAvailable: messageEdit != null || inputFieldAvailable(trajectoryMode, permissionUi),
    inputResetNonce,
  });
  const handleImageAttach = useCallback(
    (image: ImageInfo) => addAttachedImage(image, inputResetNonce),
    [addAttachedImage, inputResetNonce],
  );
  useCtrlC(() => {
    if (inputMode.kind === "vim" || messageEdit?.replacement != null) return;
    setQuery("");
  });
  useKeyboard(event => {
    if (event.key === "Escape") {
      if (event.defaultPrevented) return;
      // Vim INSERT mode: Esc ONLY returns to NORMAL (no menu, no abort)
      if (inputMode.kind === "vim" && inputMode.mode === "INSERT") {
        setVimMode("NORMAL");
        return;
      }
      if (messageEdit != null) {
        event.preventDefault();
        const result = cancelMessageEdit();
        if (!result.success) showToast(<Span style={{ color: "red" }}>{result.error}</Span>);
        return;
      }
      // Never interrupt at a permission prompt: ESC only navigates the prompt itself;
      // abandoning the turn out from under an awaiting decision would strand the batch.
      if (
        trajectoryMode.mode === "responding" ||
        trajectoryMode.mode === "compacting" ||
        trajectoryMode.mode === "autofix-json" ||
        trajectoryMode.mode === "autofix-tool" ||
        trajectoryMode.mode === "request-error-retrying" ||
        trajectoryMode.mode === "tool-call" ||
        trajectoryMode.mode === "running-tool"
      ) {
        void trajectoryMode.control.interrupt();
      } else {
        const _:
          | "ready-for-request"
          | "tool-call-permission"
          | "request-error"
          | "compaction-error"
          | "payment-error"
          | "rate-limit-error"
          | "auth-error"
          | "aborted" = trajectoryMode.mode;
      }
    }
    if (event.ctrlKey && event.key === "p") {
      openMenu();
    }
  });
  const onSubmit = useCallback(
    async (submittedQuery: string, images: ImageInfo[]) => {
      if (messageEdit != null) {
        inputSubmitted();
        const result = await sendMessageEdit(submittedQuery, images);
        if (!result.success) showToast(<Span style={{ color: "red" }}>{result.error}</Span>);
        return;
      }
      if (permissionUi.type === "awaiting-steering") {
        permissionUi.rejectionTx.commitRejection(userMessageContent(submittedQuery, images));
      } else if (
        trajectoryMode.mode === "ready-for-request" ||
        trajectoryMode.mode === "responding" ||
        trajectoryMode.mode === "compacting" ||
        trajectoryMode.mode === "autofix-json" ||
        trajectoryMode.mode === "autofix-tool" ||
        trajectoryMode.mode === "request-error-retrying" ||
        trajectoryMode.mode === "tool-call" ||
        trajectoryMode.mode === "running-tool"
      ) {
        void trajectoryMode.control.enqueueSteering(userMessageContent(submittedQuery, images));
      } else {
        const _:
          | "tool-call-permission"
          | "request-error"
          | "compaction-error"
          | "payment-error"
          | "rate-limit-error"
          | "auth-error"
          | "aborted" = trajectoryMode.mode;
        return;
      }
      inputSubmitted();
      setQuery("");
      clearAttachedImages();
    },
    [
      permissionUi,
      trajectoryMode,
      setQuery,
      clearAttachedImages,
      inputSubmitted,
      messageEdit,
      sendMessageEdit,
      showToast,
    ],
  );
  const editor = (
    <TerminalFlex style={{ flexDirection: "column" }}>
      <InputDisabledProvider disabled={messageEdit?.replacement != null}>
        <MultimediaInput
          key={inputResetNonce}
          inputHistory={inputHistory}
          value={query}
          onChange={setQuery}
          attachedImages={attachedImages}
          addAttachedImage={handleImageAttach}
          removeLastAttachedImage={removeLastAttachedImage}
          clearAttachedImages={clearAttachedImages}
          onSubmit={onSubmit}
          inputMode={inputMode}
          setVimMode={setVimMode}
          modalities={model.modalities}
        />
      </InputDisabledProvider>
      <VimModeIndicator inputMode={inputMode} />
    </TerminalFlex>
  );
  if (
    messageEdit != null ||
    isActiveMode(trajectoryMode.mode) ||
    (trajectoryMode.mode === "tool-call-permission" && permissionUi.type === "idle")
  ) {
    return editor;
  }
  if (trajectoryMode.mode === "payment-error") {
    return (
      <PaymentErrorScreen error={trajectoryMode.requestError} control={trajectoryMode.control} />
    );
  }
  if (trajectoryMode.mode === "rate-limit-error") {
    return (
      <RateLimitErrorScreen error={trajectoryMode.requestError} control={trajectoryMode.control} />
    );
  }
  if (trajectoryMode.mode === "auth-error") {
    return (
      <AuthErrorScreen
        model={model}
        error={{ type: "invalid", message: trajectoryMode.authError }}
        config={config}
        control={trajectoryMode.control}
        updateConfig={updateConfig}
      />
    );
  }
  if (trajectoryMode.mode === "request-error" || trajectoryMode.mode === "compaction-error") {
    return (
      <RequestErrorScreen
        contextualMessage={
          trajectoryMode.mode === "request-error"
            ? "It looks like you've hit a request error!"
            : "History compaction failed due to a request error!"
        }
        error={trajectoryMode.requestError}
        curlCommand={trajectoryMode.curl}
        control={trajectoryMode.control}
      />
    );
  }
  if (trajectoryMode.mode === "tool-call-permission" && permissionUi.type !== "awaiting-steering") {
    return null;
  }
  const _: "ready-for-request" | "tool-call-permission" | "aborted" = trajectoryMode.mode;
  return editor;
}
function AuthErrorScreen({
  model,
  error,
  config,
  control,
  updateConfig,
}: {
  model: Config["models"][number];
  error: AuthError;
  config: Config;
  control: RetryControl & ClearControl;
  updateConfig: (config: Config) => void;
}) {
  const setConfig = useSetConfig();
  const [authError, setAuthError] = useState<AuthError | null>(error);
  const resolveModelIndex = useCallback(
    (models: Config["models"]) => {
      return models.findIndex(candidate => {
        if (model.type === "codex") {
          return (
            candidate.type === "codex" &&
            candidate.nickname === model.nickname &&
            candidate.model === model.model
          );
        }
        if (candidate.type === "codex") return false;
        return (
          candidate.nickname === model.nickname &&
          candidate.baseUrl === model.baseUrl &&
          candidate.model === model.model
        );
      });
    },
    [model],
  );
  const onComplete = useCallback(
    async (auth?: Auth) => {
      let updatedConfig = config;
      let updatedModel = model;
      const index = resolveModelIndex(config.models);
      if (index >= 0) {
        updatedModel = config.models[index];
      }
      if (auth && index >= 0) {
        if (updatedModel.type === "codex") {
          if (auth.type !== "codex") {
            setAuthError({
              type: "invalid",
              message: "Codex models can only use Codex OAuth auth.",
            });
            return;
          }
          const updatedModels = [...config.models];
          updatedModel = {
            ...updatedModel,
            auth,
          };
          updatedModels[index] = updatedModel;
          updatedConfig = {
            ...config,
            models: updatedModels,
          };
        } else {
          if (auth.type === "codex") {
            setAuthError({
              type: "invalid",
              message: "API-key models cannot use Codex OAuth auth.",
            });
            return;
          }
          if (auth.type === "env") {
            updatedConfig = mergeEnvVar(config, updatedModel, auth.name);
          } else {
            const updatedModels = [...config.models];
            updatedModel = {
              ...updatedModel,
              auth,
            };
            updatedModels[index] = updatedModel;
            updatedConfig = {
              ...config,
              models: updatedModels,
            };
          }
        }
        await setConfig(updatedConfig);
      }
      const updatedIndex = resolveModelIndex(updatedConfig.models);
      if (updatedIndex >= 0) {
        updatedModel = updatedConfig.models[updatedIndex];
      }
      const result = await readAuthForModel(updatedModel, updatedConfig);
      if (!result.ok) {
        setAuthError(result.error);
        return;
      }
      updateConfig(updatedConfig);
      control.retry();
    },
    [config, model, resolveModelIndex, setConfig, updateConfig, control],
  );
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
        gap: 1,
      }}
    >
      <CenteredBox>
        <TerminalFlex
          style={{
            flexDirection: "column",
            gap: 1,
          }}
        >
          <TerminalFlex
            style={{
              justifyContent: "center",
            }}
          >
            <Span
              style={{
                color: "red",
              }}
            >
              Auth is required for {model.nickname}
            </Span>
          </TerminalFlex>
          {authError && (
            <TerminalFlex
              style={{
                justifyContent: "center",
              }}
            >
              <Span
                style={{
                  color: "yellow",
                }}
              >
                {authError.message}
              </Span>
            </TerminalFlex>
          )}
        </TerminalFlex>
      </CenteredBox>
      <CustomAuthFlow
        config={config}
        authData={
          model.type === "codex"
            ? {
                modelType: "codex",
              }
            : {
                modelType: model.type,
                baseUrl: model.baseUrl,
              }
        }
        onComplete={onComplete}
        onCancel={() => control.clear()}
      />
    </TerminalFlex>
  );
}
function RequestErrorScreen({
  contextualMessage,
  error,
  curlCommand,
  control,
}: {
  contextualMessage: string;
  error: string;
  curlCommand: string | null;
  control: RectifyControl;
}) {
  const themeColor = useColor();
  const { exit } = useApp();
  const [viewError, setViewError] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [wroteCurl, setWroteCurl] = useState(false);
  const [curlFilePath, setCurlFilePath] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const mapping: Record<
    string,
    Item<"view" | "copy-curl" | "write-curl" | "retry" | "edit-retry" | "quit">
  > = {};
  if (!viewError) {
    mapping["v"] = {
      label: "View error",
      value: "view",
    };
  }
  if (curlCommand) {
    mapping["c"] = {
      label: copiedCurl ? "Copied cURL!" : "Copy failed request as cURL",
      value: "copy-curl",
    };
    mapping["w"] = {
      label: wroteCurl ? "Wrote cURL to file!" : "Write cURL to file",
      value: "write-curl",
    };
  }
  mapping["r"] = {
    label: "Retry",
    value: "retry",
  };
  mapping["e"] = {
    label: "Edit & retry",
    value: "edit-retry",
  };
  mapping["q"] = {
    label: "Quit Octo",
    value: "quit",
  };
  const shortcutItems: ShortcutArray<
    "view" | "copy-curl" | "write-curl" | "retry" | "edit-retry" | "quit"
  > = [
    {
      type: "key" as const,
      mapping,
    },
  ];
  const onSelect = useCallback(
    (item: Item<"view" | "copy-curl" | "write-curl" | "retry" | "edit-retry" | "quit">) => {
      if (item.value === "view") {
        setViewError(true);
      } else if (item.value === "copy-curl") {
        try {
          clipboardy.writeSync(curlCommand || "Failed to generate cURL command");
          setCopiedCurl(true);
        } catch (error) {
          setClipboardError(error instanceof Error ? error.message : "Failed to copy to clipboard");
        }
      } else if (item.value === "write-curl") {
        try {
          const filePath = path.join(os.tmpdir(), "octo-curl-request.sh");
          writeFileSync(filePath, curlCommand || "Failed to generate cURL command");
          setCurlFilePath(filePath);
          setWroteCurl(true);
        } catch (error) {
          setWriteError(error instanceof Error ? error.message : "Failed to write cURL to file");
        }
      } else if (item.value === "retry") {
        control.retry();
      } else if (item.value === "edit-retry") {
        void control.rewind();
      } else {
        const _: "quit" = item.value;
        exit();
      }
    },
    [curlCommand, control, exit],
  );
  return (
    <KbShortcutPanel header="" shortcutItems={shortcutItems} onSelect={onSelect}>
      <Span
        style={{
          color: "red",
        }}
      >
        {contextualMessage}
      </Span>
      {viewError && (
        <TerminalFlex
          style={{
            marginTop: 1,
            marginBottom: 1,
          }}
        >
          <Span>{error}</Span>
        </TerminalFlex>
      )}
      {copiedCurl && (
        <TerminalFlex
          style={{
            marginTop: 1,
            marginBottom: 1,
          }}
        >
          <Span>{curlCommand}</Span>
        </TerminalFlex>
      )}
      {clipboardError && (
        <TerminalFlex
          style={{
            marginTop: 1,
            marginBottom: 1,
          }}
        >
          <Span
            style={{
              color: "red",
            }}
          >
            {clipboardError}
          </Span>
        </TerminalFlex>
      )}
      {wroteCurl && curlFilePath && (
        <TerminalFlex
          style={{
            marginTop: 1,
            marginBottom: 1,
          }}
        >
          <Span>
            Wrote cURL to{" "}
            <Span
              style={{
                color: themeColor,
              }}
            >
              {curlFilePath}
            </Span>
          </Span>
        </TerminalFlex>
      )}
      {writeError && (
        <TerminalFlex
          style={{
            marginTop: 1,
            marginBottom: 1,
          }}
        >
          <Span
            style={{
              color: "red",
            }}
          >
            {writeError}
          </Span>
        </TerminalFlex>
      )}
    </KbShortcutPanel>
  );
}
function RateLimitErrorScreen({ error, control }: { error: string; control: RetryControl }) {
  useKeyboard(() => {
    control.retry();
  });
  return (
    <CenteredBox>
      <Span
        style={{
          color: "red",
        }}
      >
        It looks like you've hit a rate limit! Here's the error from the backend:
      </Span>
      <Span>{error}</Span>
      <Span
        style={{
          color: "gray",
        }}
      >
        Press any key when you're ready to retry.
      </Span>
    </CenteredBox>
  );
}
function PaymentErrorScreen({ error, control }: { error: string; control: RetryControl }) {
  useKeyboard(() => {
    control.retry();
  });
  return (
    <CenteredBox>
      <Span
        style={{
          color: "red",
        }}
      >
        Payment error:
      </Span>
      <Span>{error}</Span>
      <Span
        style={{
          color: "gray",
        }}
      >
        Once you've paid, press any key to continue.
      </Span>
    </CenteredBox>
  );
}
const ToolRequestItem = ({
  isSelected = false,
  label,
  whitelistAllowDescription,
}: {
  isSelected?: boolean;
  label: string;
  whitelistAllowDescription?: React.ReactNode;
}) => {
  const themeColor = useColor();
  return (
    <Span
      style={{
        color: isSelected ? themeColor : undefined,
      }}
    >
      {label}
      {whitelistAllowDescription}
    </Span>
  );
};
type ToolTrajectoryMode = Extract<
  TrajectoryMode<typeof octoAgent>,
  { root: true; mode: "tool-call" | "running-tool" | "tool-call-permission" }
>;

function isToolTrajectoryMode(
  mode: Extract<TrajectoryMode<typeof octoAgent>, { root: true }>,
): mode is ToolTrajectoryMode {
  return (
    mode.mode === "tool-call" ||
    mode.mode === "running-tool" ||
    mode.mode === "tool-call-permission"
  );
}

function ToolRequestsRenderer({
  trajectoryMode,
  permissionUi,
  onContentLayout,
}: {
  trajectoryMode: ToolTrajectoryMode;
  permissionUi: PermissionUiState;
  onContentLayout: () => void;
}) {
  // Display-only: the trajectory drives the batch and knows exactly what's current. The
  // transient "tool-call" mode precedes the first gated/running call.
  const currentToolReq =
    trajectoryMode.mode === "tool-call" ? trajectoryMode.toolCalls[0] : trajectoryMode.toolCall;
  const actionKey = `${trajectoryMode.mode}:${currentToolReq.toolCallId}`;
  useLayoutEffect(() => {
    onContentLayout();
  }, [actionKey, onContentLayout]);
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <ToolMessageRenderer
        item={currentToolReq}
        animate={trajectoryMode.mode === "running-tool" ? true : false}
      />
      {permissionUi.type === "prompt" && (
        <ToolPermissionSelect control={permissionUi.control} onContentLayout={onContentLayout} />
      )}
    </TerminalFlex>
  );
}
function ToolPermissionSelect({
  control,
  onContentLayout,
}: {
  control: OctoPermissionControl;
  onContentLayout: () => void;
}) {
  const themeColor = useColor();
  const scrollTranscriptToBottomIfNeeded = useScrollTranscriptToBottom();
  const toolReq = control.toolCall;
  const toolName = toolReq.name;
  const prompt = (() => {
    const fn = parsedToolSchema(toolReq);
    switch (fn.name) {
      case "create":
        return (
          <TerminalFlex>
            <Span>Create file </Span>
            <Span
              style={{
                color: themeColor,
              }}
            >
              {fn.arguments.filePath}
            </Span>
            <Span>?</Span>
          </TerminalFlex>
        );
      case "rewrite":
      case "edit":
        return (
          <TerminalFlex>
            <Span>Make these changes to </Span>
            <Span
              style={{
                color: themeColor,
              }}
            >
              {fn.arguments.filePath}
            </Span>
            <Span>?</Span>
          </TerminalFlex>
        );
      case "skill":
      case "read":
      case "partial-read":
      case "shell":
      case "list":
      case "mcp":
      case "glob":
      case "grep":
      case "web-research":
      case "lsp-definition":
      case "lsp-references":
      case "lsp-hover":
      case "lsp-diagnostics":
      case "lsp-document-symbol":
      case "lsp-implementation":
      case "lsp-incoming-calls":
      case "lsp-outgoing-calls":
        return null;
    }
    return null;
  })();
  type SelectItem = {
    label: string;
    value: string;
    whitelistAllowDescription?: React.ReactNode;
  };
  const items: SelectItem[] = [
    {
      label: "Yes",
      value: "yes",
    },
    ...(!ALWAYS_REQUEST_PERMISSION_TOOLS.includes(toolName)
      ? [
          {
            label: "Yes, and always allow",
            value: "yes-whitelist",
            whitelistAllowDescription: <WhitelistAllowDescription toolCallRequest={toolReq} />,
          },
        ]
      : []),
    {
      label: "No, and tell Octo what to do differently",
      value: "no",
    },
  ];
  const onSelect = useCallback(
    (item: (typeof items)[number]) => {
      if (item.value === "no") {
        control.beginReject();
      } else if (item.value === "yes-whitelist") {
        control.allowAndWhitelist();
      } else {
        control.allow();
      }
    },
    [control],
  );
  useLayoutEffect(() => {
    onContentLayout();
  }, [onContentLayout]);
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
        gap: 1,
      }}
    >
      {prompt}
      <SelectInput
        items={items}
        onSelect={onSelect}
        onKeyDown={event => {
          // If you're scrolled offscreen during the permission prompt rendering, Enter should not
          // accept the permission request, and should instead scroll to the bottom
          if (event.key === "Enter" && scrollTranscriptToBottomIfNeeded()) {
            event.preventDefault();
          }
        }}
        indicatorComponent={IndicatorComponent}
        itemComponent={ToolRequestItem}
      />
    </TerminalFlex>
  );
}
const TranscriptItemRenderer = React.memo(({ item }: { item: TranscriptItem }) => {
  const themeColor = useColor();
  const unchained = useUnchained();
  if (item.type === "header") return <Header unchained={unchained} />;
  if (item.type === "version") {
    return (
      <TerminalFlex
        style={{
          marginTop: 1,
          flexDirection: "column",
          alignItems: "center",
        }}
      >
        <Span
          style={{
            color: "gray",
          }}
        >
          Version: {item.metadata.version}
        </Span>
      </TerminalFlex>
    );
  }
  if (item.type === "slogan") {
    return (
      <TerminalFlex
        style={{
          marginLeft: 1,
          marginTop: 1,
        }}
      >
        <Span>
          Octo is your friend. Tell Octo{" "}
          <Span
            style={{
              color: themeColor,
            }}
          >
            what you want to do.
          </Span>
        </Span>
      </TerminalFlex>
    );
  }
  if (item.type === "updates") {
    return (
      <TerminalFlex
        style={{
          marginTop: 1,
          flexDirection: "column",
          alignItems: "center",
        }}
      >
        <Span
          style={{
            fontWeight: "bold",
          }}
        >
          Updates:
        </Span>
        <TerminalFlex
          style={{
            marginTop: 1,
            alignSelf: "stretch",
            minWidth: 0,
          }}
        >
          <Markdown markdown={item.updates} />
        </TerminalFlex>
        <Span
          style={{
            color: "gray",
          }}
        >
          Thanks for updating!
        </Span>
        <Span
          style={{
            color: "gray",
          }}
        >
          See the full changelog by running: `octo changelog`
        </Span>
      </TerminalFlex>
    );
  }
  if (item.type === "boot-notification") {
    return (
      <TerminalFlex>
        <Span
          style={{
            color: "gray",
          }}
        >
          {item.content}
        </Span>
      </TerminalFlex>
    );
  }
  const _: never = item;
  return null;
});

function historyItemKey(item: HistoryNode): number {
  return item.nodeId;
}

function isUserMessageNode(item: HistoryNode | InflightResponseType): item is UserMessageNode {
  return item.type === "llm-ir" && item.ir.role === "user";
}

const MessageDisplay = React.memo(
  ({
    item,
    trajectory,
    onMessageActions,
  }: {
    item: HistoryNode | InflightResponseType;
    trajectory: LiveTrajectory["instance"];
    onMessageActions: ((message: UserMessageNode) => void) | null;
  }) => {
    const message = isUserMessageNode(item) ? item : null;
    const content = <MessageDisplayInner item={item} trajectory={trajectory} />;
    if (message != null && onMessageActions != null) {
      return (
        <UserMessageRow message={message} onMessageActions={onMessageActions}>
          {content}
        </UserMessageRow>
      );
    }
    return (
      <TerminalFlex
        style={{
          flexDirection: "column",
          paddingRight: 4,
          marginTop: message != null ? 1 : undefined,
          marginBottom: message != null ? 1 : undefined,
        }}
      >
        {content}
      </TerminalFlex>
    );
  },
);
function UserMessageRow({
  message,
  onMessageActions,
  children,
}: {
  message: UserMessageNode;
  onMessageActions: (message: UserMessageNode) => void;
  children: React.ReactNode;
}) {
  const [hoverTarget, setHoverTarget] = useState<"message" | "actions" | null>(null);
  const hoverMessage = useCallback(() => setHoverTarget("message"), []);
  const hoverActions = useCallback(() => setHoverTarget("actions"), []);
  const leaveMessage = useCallback(() => setHoverTarget(null), []);
  const openActions = useCallback(() => onMessageActions(message), [message, onMessageActions]);
  const actionBackgroundColor =
    hoverTarget === "actions"
      ? USER_MESSAGE_ACTION_HOVER_BACKGROUND_COLOR
      : USER_MESSAGE_ACTION_BACKGROUND_COLOR;
  const visibility = hoverTarget == null ? "hidden" : "visible";
  return (
    <TerminalFlex
      onMouseEnter={hoverMessage}
      onMouseLeave={leaveMessage}
      style={{ position: "relative", flexDirection: "column", paddingRight: 3 }}
    >
      <TerminalFlex
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 0,
          right: 3,
          border: "chunky-rounded",
          borderColor: USER_MESSAGE_HOVER_BACKGROUND_COLOR,
          backgroundColor: USER_MESSAGE_HOVER_BACKGROUND_COLOR,
          visibility,
        }}
      />
      <TerminalFlex
        style={{
          position: "relative",
          flexDirection: "column",
          paddingRight: 7,
          marginTop: 1,
          marginBottom: 1,
          backgroundColor: hoverTarget == null ? undefined : USER_MESSAGE_HOVER_BACKGROUND_COLOR,
        }}
      >
        {children}
      </TerminalFlex>
      <TerminalFlex
        style={{ position: "absolute", right: 2, top: 0, width: 9, height: 1, visibility }}
      >
        <TerminalFlex
          style={{
            width: 3,
            height: 1,
            flexShrink: 0,
            backgroundColor: actionBackgroundColor,
            transition: "background-color 120ms ease-out",
          }}
        >
          <TerminalFlex
            style={{
              flexGrow: 1,
              borderRight: "pill",
              borderColor: USER_MESSAGE_HOVER_BACKGROUND_COLOR,
              backgroundColor: USER_MESSAGE_HOVER_BACKGROUND_COLOR,
            }}
          />
        </TerminalFlex>
        <Button
          type="button"
          onClick={openActions}
          onMouseEnter={hoverActions}
          onMouseLeave={hoverMessage}
          style={{
            display: "flex",
            flexGrow: 1,
            height: 1,
            alignItems: "center",
            justifyContent: "center",
            borderRight: "pill",
            borderColor: actionBackgroundColor,
            backgroundColor: actionBackgroundColor,
            transition: "background-color 120ms ease-out, border-color 120ms ease-out",
            color: "white",
            cursor: "pointer",
          }}
        >
          •••
        </Button>
      </TerminalFlex>
    </TerminalFlex>
  );
}

const MessageDisplayInner = ({
  item,
  trajectory,
}: {
  item: HistoryNode | InflightResponseType;
  trajectory: LiveTrajectory["instance"];
}) => {
  if (item.type === "inflight-response") {
    return <InflightResponseRenderer item={item} trajectory={trajectory} />;
  }
  if (item.type === "notification") {
    return (
      <TerminalFlex
        style={{
          marginLeft: 1,
        }}
      >
        <Span
          style={{
            color: "gray",
          }}
        >
          {item.content}
        </Span>
      </TerminalFlex>
    );
  }
  if (item.type === "llm-ir") {
    return renderLlmIR(item, trajectory);
  }
  if (item.type === "request-failed") {
    return (
      <Span
        style={{
          color: "red",
        }}
      >
        Request failed.
      </Span>
    );
  }
  if (item.type === "compaction-failed") {
    return (
      <Span
        style={{
          color: "red",
        }}
      >
        Compaction failed.
      </Span>
    );
  }
  const _: never = item;
  return null;
};

function InflightResponseRenderer({
  item,
  trajectory,
}: {
  item: InflightResponseType;
  trajectory: LiveTrajectory["instance"];
}) {
  const compacting = useAppStore(state => {
    const session = state.sessionMode;
    if (session.mode !== "live" || session.trajectory.instance !== trajectory) return false;
    const mode = session.liveMode.trajectoryMode;
    return mode.root && mode.mode === "compacting";
  });
  return <ResponseMessageRenderer item={item} compacting={compacting} />;
}

function ResponseMessageRenderer({
  item,
  compacting = false,
}: {
  item: AssistantDisplayItem;
  compacting?: boolean;
}) {
  return (
    <TerminalFlex style={{ marginBottom: 1 }}>
      {compacting ? <CompactionRenderer item={item} /> : <AssistantMessageRenderer item={item} />}
    </TerminalFlex>
  );
}

function renderLlmIR(
  node: Extract<HistoryNode, { type: "llm-ir" }>,
  trajectory: LiveTrajectory["instance"],
) {
  const item = node.ir;
  if (item.role === "subagent-trajectory") {
    const inspection = trajectory.inspectSubagentTrajectory(item);
    return (
      <SubagentTrajectoryRenderer
        inspection={inspection}
        history={[...item.ir]}
        subagent={item}
        trajectory={trajectory}
      />
    );
  }
  if (item.role === "assistant") {
    return <ResponseMessageRenderer item={item} />;
  }
  if (item.role === "tool-parse-error") {
    return (
      <Span
        style={{
          color: "red",
        }}
      >
        {displayLog({
          verbose: `Error: ${item.malformedRequest.error}`,
          info: "Malformed tool call. Retrying...",
        })}
      </Span>
    );
  }
  if (item.role === "tool-validation-error" || item.role === "tool-runtime-error") {
    return <ToolFailureRenderer item={item} />;
  }
  if (item.role === "tool-reject") {
    return (
      <TerminalFlex
        style={{
          flexDirection: "column",
        }}
      >
        <ToolMessageRenderer item={item.toolCall} animate={false} />
        <TerminalFlex
          style={{
            marginLeft: 2,
          }}
        >
          <Span>Tool rejected; tell Octo what to do instead:</Span>
        </TerminalFlex>
      </TerminalFlex>
    );
  }

  // Tool skips are tracked internally for explaining to LLMs, but are not shown to users
  if (item.role === "tool-skip-output") {
    return null;
  }
  if (item.role === "checkpoint") {
    return <CompactionSummaryRenderer content={item.content} />;
  }
  if (item.role === "tool-output") {
    return (
      <TerminalFlex
        style={{
          flexDirection: "column",
          marginBottom: 1,
        }}
      >
        <ToolMessageRenderer item={item.toolCall} animate={false} />
        <ToolOutputContentRenderer content={item.content} />
      </TerminalFlex>
    );
  }
  if (item.role === "file-read") {
    return (
      <TerminalFlex
        style={{
          flexDirection: "column",
          marginBottom: 1,
        }}
      >
        <ToolMessageRenderer item={item.toolCall} animate={false} />
        <ToolOutputContentRenderer
          content={[
            {
              type: "text",
              content: item.content,
            },
            ...(item.image
              ? [
                  {
                    type: "image" as const,
                    image: item.image,
                  },
                ]
              : []),
          ]}
        />
      </TerminalFlex>
    );
  }
  if (item.role === "file-mutate") {
    return (
      <TerminalFlex
        style={{
          flexDirection: "column",
          marginBottom: 1,
        }}
      >
        <ToolMessageRenderer item={item.toolCall} animate={false} />
        <ToolOutputContentRenderer
          content={[
            {
              type: "text",
              content: item.content,
            },
          ]}
        />
      </TerminalFlex>
    );
  }
  if (item.role === "tool-invoke-subagent") {
    // Subagent invocation annotations are bookkeeping: the trajectory everything pairs with
    // carries the rendered information instead. Drop it before the exhaustive user check.
    return null;
  }
  if (
    item.role === "request-error" ||
    item.role === "request-snapshot-begin" ||
    item.role === "request-snapshot-end" ||
    item.role === "compaction-error" ||
    item.role === "validation-retry-budget-exceeded" ||
    item.role === "interrupted-by-user" ||
    item.role === "auth-error" ||
    item.role === "payment-error" ||
    item.role === "rate-limit-error" ||
    item.role === "error-dismissed" ||
    item.role === "error-retry"
  ) {
    // Arc-level error records are bookkeeping for the parked error modes; drop them before
    // the exhaustive user check.
    return null;
  }
  const _: "user" = item.role;
  const textParts = item.content.filter(part => part.type === "text");
  const imageParts = item.content.filter(part => part.type === "image");
  const contentLines = textParts.flatMap(part => part.content.split(LINE_SPLIT_REGEX));
  return (
    <TerminalFlex style={{ flexDirection: "column" }}>
      <TerminalFlex
        style={{
          flexDirection: "row",
        }}
      >
        <TerminalFlex
          style={{
            marginRight: 1,
            flexShrink: 0,
          }}
        >
          <Span
            style={{
              color: "white",
            }}
          >
            ▶
          </Span>
        </TerminalFlex>
        <TerminalFlex
          style={{
            flexDirection: "column",
          }}
        >
          {imageParts.length > 0 && (
            <TerminalFlex
              style={{
                marginRight: 1,
              }}
            >
              <Span
                style={{
                  color: "#111827",
                  backgroundColor: "#e5e7eb",
                }}
              >
                ⟦ 📎 {imageParts.length} image{imageParts.length > 1 ? "s" : ""} attached ⟧
              </Span>
            </TerminalFlex>
          )}
          {contentLines.map((line, i) => (
            <TerminalFlex key={i} style={{ minHeight: 1 }}>
              <Span>{line}</Span>
            </TerminalFlex>
          ))}
        </TerminalFlex>
      </TerminalFlex>
    </TerminalFlex>
  );
}
type SubagentHistoryItem =
  | { type: "compaction" }
  | { type: "tool-call"; toolCallId: string; name: string; detail: string | null };

const SUBAGENT_STATUS_TEXT = {
  thinking: "Subagent is thinking...",
  waiting: "Subagent is waiting for an API response...",
  runningTools: "Subagent is running tools...",
  errorWaiting: "Subagent encountered an error, waiting for resolution...",
  error: "Subagent encountered an error",
  compacting: "Compacting history...",
} as const;

function SubagentTrajectoryRenderer({
  inspection,
  history,
  subagent,
  trajectory,
}: {
  inspection: SubagentTrajectoryInspection;
  history: readonly SubagentIR<typeof octoAgent>[];
  subagent: Extract<OctoIR, { role: "subagent-trajectory" }>;
  trajectory: LiveTrajectory["instance"];
}) {
  const cwd = useCwd();
  const items = history.flatMap((ir): Array<SubagentHistoryItem> => {
    if (ir.role === "checkpoint") return [{ type: "compaction" }];
    if (ir.role !== "assistant") return [];
    return (ir.toolCalls ?? [])
      .filter(call => call.type === "tool-call")
      .map((call): SubagentHistoryItem => {
        // Exhaustive over the subagent's tools on purpose: adding a new tool without a case
        // makes this map return undefined, which fails to compile.
        const base = { type: "tool-call" as const, toolCallId: call.toolCallId, name: call.name };
        switch (call.name) {
          case "read":
            return { ...base, detail: call.parsed.filePath };
          case "partial-read":
            return {
              ...base,
              detail: `${call.parsed.filePath}:${call.parsed.offset}-${call.parsed.offset + call.parsed.limit - 1}`,
            };
          case "list":
            return { ...base, detail: call.parsed.dirPath || cwd };
          case "git-diff-working-tree":
          case "git-diff-staged":
          case "git-diff-revisions":
          case "git-log":
          case "git-status":
          case "git-show":
            return { ...base, detail: gitToolDetails(call) || null };
          case "grep":
          case "glob":
          case "web-search":
            return { ...base, detail: null };
          case "fetch":
            return { ...base, detail: call.parsed.url };
        }
      });
  });
  return (
    <TerminalFlex style={{ flexDirection: "column", marginBottom: 1 }}>
      <SubagentHeading inspection={inspection} subagent={subagent.subagent} />
      {inspection.type === "in-progress" && (
        <SubagentProgressRenderer items={items} subagent={subagent} trajectory={trajectory} />
      )}
    </TerminalFlex>
  );
}

function SubagentProgressRenderer({
  items,
  subagent,
  trajectory,
}: {
  items: Array<SubagentHistoryItem>;
  subagent: Extract<OctoIR, { role: "subagent-trajectory" }>;
  trajectory: LiveTrajectory["instance"];
}) {
  const { statusText, inProgressState, runningToolCallId } = useAppStore(
    useShallow(state => {
      const session = state.sessionMode;
      if (session.mode === "lost") {
        return {
          statusText: SUBAGENT_STATUS_TEXT.error,
          inProgressState: null,
          runningToolCallId: null,
        };
      }
      if (session.mode !== "live" || session.trajectory.instance !== trajectory) {
        return {
          statusText: SUBAGENT_STATUS_TEXT.waiting,
          inProgressState: null,
          runningToolCallId: null,
        };
      }
      const mode = session.liveMode.trajectoryMode;
      if (mode.root || mode.scope.parentSubagentIR !== subagent) {
        return {
          statusText: SUBAGENT_STATUS_TEXT.waiting,
          inProgressState: null,
          runningToolCallId: null,
        };
      }
      const statusText = ((): string => {
        switch (mode.mode) {
          case "responding":
            return mode.receivedTokens
              ? SUBAGENT_STATUS_TEXT.thinking
              : SUBAGENT_STATUS_TEXT.waiting;
          case "request-error-retrying":
          case "autofix-json":
          case "autofix-tool":
            return SUBAGENT_STATUS_TEXT.thinking;
          case "tool-call":
          case "tool-call-permission":
          case "running-tool":
            return SUBAGENT_STATUS_TEXT.runningTools;
          case "payment-error":
          case "auth-error":
          case "rate-limit-error":
            return SUBAGENT_STATUS_TEXT.errorWaiting;
          case "compacting":
            return SUBAGENT_STATUS_TEXT.compacting;
        }
      })();
      return {
        statusText,
        inProgressState: mode.mode,
        runningToolCallId: mode.mode === "running-tool" ? mode.toolCall.toolCallId : null,
      };
    }),
  );
  const color = useColor();
  const shimmerlock = useShimmerlock("subagent-loading");
  return (
    <TerminalFlex style={{ flexDirection: "column", marginLeft: 2 }}>
      {items.map((item, index) => {
        if (item.type === "compaction") {
          return (
            <Span key={index}>
              <Span style={{ color: "gray" }}>- </Span>
              <Span style={{ color: "gray" }}>Compacted history</Span>
            </Span>
          );
        }
        // The trajectory runs a batch's calls in order, so the running call may be any of them:
        // match by ID instead of assuming it's the last.
        const running = inProgressState === "running-tool" && item.toolCallId === runningToolCallId;
        return (
          <Span key={index}>
            <PausableLineSpinner running={running} />{" "}
            {running && item.name === "grep" ? (
              <SubagentToolShimmer name={item.name} />
            ) : (
              <Span style={{ color }}>{item.name === "web-search" ? "web search" : item.name}</Span>
            )}
            {item.detail != null && <Span style={{ color: "gray" }}>: {item.detail}</Span>}
          </Span>
        );
      })}
      <Span style={{ color: "gray" }}>
        {items.length === 0 ? " " : ""}
        <Spinner type="line" />{" "}
        <Shimmer
          segments={[
            {
              text: statusText,
              from: SUBAGENT_ACTIVITY_COLOR,
              to: SUBAGENT_SHIMMER_HIGHLIGHT_COLOR,
            },
          ]}
          lock={shimmerlock}
          running
        />
      </Span>
    </TerminalFlex>
  );
}

function SubagentToolShimmer({ name }: { name: string }) {
  const color = useColor();
  const shimmerlock = useShimmerlock("subagent-tool");
  return (
    <Shimmer
      segments={[{ text: name, from: color, to: SHIMMER_HIGHLIGHT_COLOR }]}
      lock={shimmerlock}
      running
    />
  );
}

const SUBAGENT_HEADINGS = {
  explore: {
    inProgress: "Exploring",
    complete: "Octo finished exploring!",
    error: "exploring",
    aborted: "Octo's exploration was aborted",
  },
  researcher: {
    inProgress: "Searching the web",
    complete: "Octo finished searching the web!",
    error: "searching the web",
    aborted: "Octo's web search was aborted",
  },
} as const;

function SubagentHeading({
  inspection,
  subagent,
}: {
  inspection: SubagentTrajectoryInspection;
  subagent: keyof typeof SUBAGENT_HEADINGS;
}) {
  const color = useColor();
  const headings = SUBAGENT_HEADINGS[subagent];
  const heading = (() => {
    switch (inspection.type) {
      case "in-progress":
        return <InProgressSubagentHeading task={headings.inProgress} />;
      case "complete":
        return headings.complete;
      case "error":
        return (
          <>
            Octo encountered an error while {headings.error}:{" "}
            <Span style={{ color: "red" }}>{inspection.error}</Span>
          </>
        );
      case "aborted":
        return headings.aborted;
    }
  })();
  return (
    <TerminalFlex>
      <Octo />
      <Span style={{ color }}> {heading}</Span>
    </TerminalFlex>
  );
}

function InProgressSubagentHeading({ task }: { task: string }) {
  const color = useColor();
  const shimmerlock = useShimmerlock("subagent-header");
  const { frame } = useAnimation({ interval: 300 });
  const dots = ["...", "", ".", ".."][frame % 4];
  return (
    <>
      <Shimmer
        segments={[{ text: task, from: color, to: SHIMMER_HIGHLIGHT_COLOR }]}
        lock={shimmerlock}
        running
      />
      {dots}
    </>
  );
}

function CompactionSummaryRenderer({ content }: { content: Content["content"] }) {
  const color = useColor();
  const displayContent = content.map(part => {
    if (part.type === "image") return part;
    return {
      ...part,
      content: part.content.replace(/^<summary>/, "").replace(/<\/summary>$/, ""),
    };
  });
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
        marginTop: 1,
        marginBottom: 1,
      }}
    >
      <Span
        style={{
          color: "gray",
        }}
      >
        History compacted! Summary:{" "}
      </Span>
      <ContentRenderer content={displayContent} textColor="gray" />
      <Span
        style={{
          color: color,
        }}
      >
        Summary complete!
      </Span>
    </TerminalFlex>
  );
}
type ToolFailureItem = Extract<OctoIR, { role: "tool-validation-error" | "tool-runtime-error" }>;

function ToolFailureRenderer({ item }: { item: ToolFailureItem }) {
  const themeColor = useColor();
  const { action, detail } = toolFailureAction(item.toolCall);
  const outcome = (() => {
    if (item.role === "tool-runtime-error") return "ran into an error";
    if (item.aborted) return "was aborted";
    const _: "tool-validation-error" = item.role;
    return "failed";
  })();
  // The underlying error is only useful for debugging, so it's verbose-only.
  const errorDetail = displayLog({ verbose: `Error: ${item.error}`, info: "" });
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <Span>
        <Span
          style={{
            color: "red",
          }}
        >
          Octo tried to {action}
        </Span>
        {detail != null && (
          <>
            {" "}
            <Span
              style={{
                color: themeColor,
              }}
            >
              {detail}
            </Span>
          </>
        )}
        <Span
          style={{
            color: "red",
          }}
        >
          , but it {outcome}!
        </Span>
      </Span>
      {errorDetail !== "" && (
        <TerminalFlex
          style={{
            marginLeft: 2,
          }}
        >
          <Span
            style={{
              color: "gray",
            }}
          >
            {errorDetail}
          </Span>
        </TerminalFlex>
      )}
    </TerminalFlex>
  );
}

function toolFailureAction(toolCall: ToolFailureItem["toolCall"]): {
  action: string;
  detail?: string;
} {
  const args = parsedToolSchema(toolCall).arguments;
  switch (toolCall.name) {
    case "edit":
      return { action: "edit", detail: args?.filePath };
    case "rewrite":
      return { action: "rewrite", detail: args?.filePath };
    case "create":
      return { action: "create", detail: args?.filePath };
    case "read":
    case "partial-read":
      return { action: "read", detail: args?.filePath };
    case "list":
      return { action: "list files in", detail: args?.dirPath || process.cwd() };
    case "shell":
      return { action: "run", detail: args?.cmd };
    case "background-process":
      return { action: "start a background process" };
    case "manage-background-process":
      return { action: "manage a background process" };
    case "web-research":
      return { action: "research the web" };
    case "skill":
      return args?.skillName
        ? { action: "read", detail: `the ${args.skillName} skill` }
        : { action: "read a skill" };
    case "glob":
      return { action: "search for files" };
    case "grep":
      return { action: "grep" };
    case "explore":
      return { action: "explore" };
    case "mcp":
      return args?.server && args?.tool
        ? { action: "use", detail: `the ${args.server} MCP tool ${args.tool}` }
        : { action: "use an MCP tool" };
    default:
      return { action: `use ${toolCall.name}` };
  }
}

function gitToolDetails(call: Extract<RootToolCallRequest, { name: `git-${string}` }>) {
  const pathFilters = call.parsed.pathFilters ?? [];
  switch (call.name) {
    case "git-diff-working-tree":
    case "git-diff-staged":
      return pathFilters.join(" ");
    case "git-diff-revisions":
      return [call.parsed.base, call.parsed.head, ...pathFilters].join(" ");
    case "git-log": {
      const { base, head = "HEAD", limit } = call.parsed;
      return [limit && `-${limit}`, base ? `${base}..${head}` : head, ...pathFilters]
        .filter(Boolean)
        .join(" ");
    }
    case "git-show": {
      const { revision = "HEAD", filePath } = call.parsed;
      return filePath ? `${revision}:${filePath}` : [revision, ...pathFilters].join(" ");
    }
    case "git-status":
      return pathFilters.join(" ");
  }
}

function ToolMessageRenderer({
  item,
  animate,
}: {
  item: RootToolCallRequest | MalformedToolRequest;
  animate: boolean;
}) {
  if (item.type === "malformed-tool-request") {
    return null;
  }
  switch (item.name) {
    case "explore":
    case "web-research":
      return null;
    case "read":
      return <ReadToolRenderer item={parsedToolSchema(item)} />;
    case "fetch":
      return <FetchToolRenderer item={parsedToolSchema(item)} animate={animate} />;
    case "partial-read":
      return <PartialReadToolRenderer item={parsedToolSchema(item)} />;
    case "list":
      return <ListToolRenderer item={parsedToolSchema(item)} />;
    case "git-diff-working-tree":
    case "git-diff-staged":
    case "git-diff-revisions":
    case "git-log":
    case "git-show":
    case "git-status":
      return (
        <ToolCallRow
          name={item.name}
          details={gitToolDetails(item) || undefined}
          animate={animate}
        />
      );
    case "shell":
      return <ShellToolRenderer item={parsedToolSchema(item)} animate={animate} />;
    case "background-process":
      return <BackgroundProcessToolRenderer item={parsedToolSchema(item)} />;
    case "manage-background-process":
      return (
        <ManageBackgroundProcessToolRenderer item={parsedToolSchema(item)} animate={animate} />
      );
    case "edit":
      return <EditToolRenderer item={parsedToolSchema(item)} />;
    case "create":
      return <CreateToolRenderer item={parsedToolSchema(item)} />;
    case "mcp":
      return <McpToolRenderer item={parsedToolSchema(item)} animate={animate} />;
    case "rewrite":
      return <RewriteToolRenderer item={parsedToolSchema(item)} />;
    case "skill":
      return <SkillToolRenderer item={parsedToolSchema(item)} />;
    case "glob":
      return <GlobRenderer item={parsedToolSchema(item)} animate={animate} />;
    case "grep":
      return <GrepRenderer item={parsedToolSchema(item)} animate={animate} />;
    case "lsp-definition":
    case "lsp-references":
    case "lsp-hover":
    case "lsp-diagnostics":
    case "lsp-document-symbol":
    case "lsp-implementation":
    case "lsp-incoming-calls":
    case "lsp-outgoing-calls":
      return <LspToolRenderer item={parsedToolSchema(item)} animate={animate} />;
  }
}
function parsedToolSchema(toolCall: OctoPermissionControl["toolCall"]): any {
  return {
    name: toolCall.name,
    arguments: toolCall.parsed,
  };
}
function GlobRenderer({
  item,
  animate,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.glob.globTool>;
  animate: boolean;
}) {
  return (
    <TerminalFlex style={{ flexDirection: "column" }}>
      <ToolCallRow name="Octo searched for files using a glob pattern:" animate={animate} />
      <TerminalFlex style={{ flexDirection: "column", marginLeft: 2 }}>
        <GlobArg name="Path" arg={item.arguments.path} />
        <GlobArg name="Filename pattern" arg={item.arguments.includeName} />
        <GlobArg name="Path pattern" arg={item.arguments.includePath} />
        <GlobArg name="Max depth" arg={item.arguments.maxDepth} />
      </TerminalFlex>
    </TerminalFlex>
  );
}
function GrepRenderer({
  item,
  animate,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.grep.grepTool>;
  animate: boolean;
}) {
  return (
    <TerminalFlex style={{ flexDirection: "column" }}>
      <ToolCallRow name="Octo searched file contents:" animate={animate} />
      <TerminalFlex style={{ flexDirection: "column", marginLeft: 2 }}>
        <GlobArg name="Pattern" arg={item.arguments.pattern} />
        <GlobArg name="Path" arg={item.arguments.path} />
        <GlobArg name="Case insensitive" arg={item.arguments.caseInsensitive} />
        <GlobArg name="Context lines" arg={item.arguments.context} />
        <GlobArg name="Max results" arg={item.arguments.maxResults} />
        <GlobArg name="Timeout" arg={item.arguments.timeout} />
      </TerminalFlex>
    </TerminalFlex>
  );
}
function GlobArg({ name, arg }: { name: string; arg: string | number | boolean | undefined }) {
  const color = useColor();
  if (arg == null) return null;
  return (
    <Span>
      <Span
        style={{
          color: "gray",
        }}
      >
        {name}:
      </Span>{" "}
      <Span
        style={{
          color: color,
        }}
      >
        {arg}
      </Span>
    </Span>
  );
}
function SkillToolRenderer({
  item,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.skill.skillTool>;
}) {
  return (
    <TerminalFlex>
      <Span
        style={{
          color: "gray",
        }}
      >
        Octo read the {item.arguments.skillName} skill
      </Span>
    </TerminalFlex>
  );
}
function ShellToolRenderer({
  item,
  animate,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.shell.shellTool>;
  animate: boolean;
}) {
  return (
    <TerminalFlex style={{ flexDirection: "column" }}>
      <ToolCallRow name={item.name} details={item.arguments.cmd} animate={animate} />
      <TerminalFlex style={{ marginLeft: 2 }}>
        <Span style={{ color: "gray" }}>timeout: {item.arguments.timeout}</Span>
      </TerminalFlex>
    </TerminalFlex>
  );
}

function BackgroundProcessToolRenderer({
  item,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.backgroundProcess.backgroundProcessTool>;
}) {
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <ToolCallRow
        name={item.name}
        details="Octo is starting a background process:"
        animate={false}
      />
      <TerminalFlex style={{ flexDirection: "column", marginLeft: 2 }}>
        <Span>
          <Span
            style={{
              color: "gray",
            }}
          >
            Label:
          </Span>{" "}
          <Span
            style={{
              fontWeight: "bold",
            }}
          >
            {item.arguments.label}
          </Span>
        </Span>
        <Span>
          <Span
            style={{
              color: "gray",
            }}
          >
            Command:
          </Span>{" "}
          <Span
            style={{
              color: MARKDOWN_INLINE_CODE_FOREGROUND_COLOR,
              backgroundColor: MARKDOWN_INLINE_CODE_BACKGROUND_COLOR,
            }}
          >
            {item.arguments.cmd}
          </Span>
        </Span>
      </TerminalFlex>
    </TerminalFlex>
  );
}

function ManageBackgroundProcessToolRenderer({
  item,
  animate,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.manageBackgroundProcess.manageBackgroundProcessTool>;
  animate: boolean;
}) {
  const rowAnimate = ((): boolean => {
    switch (item.arguments.action) {
      case "list":
        return false;
      case "poll":
        return (item.arguments.timeout ?? 0) > 0 ? animate : false;
      case "kill":
        return animate;
    }
  })();
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <ToolCallRow
        name={item.name}
        details="Octo is managing a background process:"
        animate={rowAnimate}
      />
      <TerminalFlex style={{ flexDirection: "column", marginLeft: 2 }}>
        <Span>
          <Span style={{ color: "gray" }}>Action:</Span>{" "}
          <Span style={{ fontWeight: "bold" }}>{item.arguments.action}</Span>
        </Span>
        {item.arguments.label != null && (
          <Span>
            <Span style={{ color: "gray" }}>Label:</Span>{" "}
            <Span style={{ fontWeight: "bold" }}>{item.arguments.label}</Span>
          </Span>
        )}
        {item.arguments.id != null && (
          <Span>
            <Span style={{ color: "gray" }}>ID:</Span>{" "}
            <Span
              style={{
                color: MARKDOWN_INLINE_CODE_FOREGROUND_COLOR,
                backgroundColor: MARKDOWN_INLINE_CODE_BACKGROUND_COLOR,
              }}
            >
              {item.arguments.id}
            </Span>
          </Span>
        )}
        {item.arguments.timeout != null && (
          <Span>
            <Span style={{ color: "gray" }}>Timeout:</Span> {item.arguments.timeout}ms
          </Span>
        )}
      </TerminalFlex>
    </TerminalFlex>
  );
}

function ReadToolRenderer({ item }: { item: ParsedToolSchemaFrom<typeof toolkits.read.readTool> }) {
  return <ToolCallRow name={item.name} details={item.arguments.filePath} animate={false} />;
}
function FetchToolRenderer({
  item,
  animate,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.fetch.fetchTool>;
  animate: boolean;
}) {
  return <ToolCallRow name={item.name} details={item.arguments.url} animate={animate} />;
}
function PartialReadToolRenderer({
  item,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.partialRead.partialReadTool>;
}) {
  return (
    <ToolCallRow
      name={item.name}
      details={`${item.arguments.filePath}:${item.arguments.offset}-${item.arguments.offset + item.arguments.limit - 1}`}
      animate={false}
    />
  );
}
function ListToolRenderer({ item }: { item: ParsedToolSchemaFrom<typeof toolkits.list.listTool> }) {
  return (
    <ToolCallRow
      name={item.name}
      details={item?.arguments?.dirPath || process.cwd()}
      animate={false}
    />
  );
}
function EditToolRenderer({ item }: { item: ParsedToolSchemaFrom<typeof toolkits.edit.editTool> }) {
  const themeColor = useColor();
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <TerminalFlex>
        <Span>Edit: </Span>
        <Span
          style={{
            color: themeColor,
          }}
        >
          {item.arguments.filePath}
        </Span>
      </TerminalFlex>
      <DiffEditRenderer filePath={item.arguments.filePath} item={item.arguments} />
    </TerminalFlex>
  );
}
function RewriteToolRenderer({
  item,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.rewrite.rewriteTool>;
}) {
  const { text, filePath, originalFileContents } = item.arguments;
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
        gap: 1,
      }}
    >
      <Span>Octo wants to rewrite the file:</Span>
      <DiffRenderer
        oldText={originalFileContents}
        newText={text}
        fileContents={originalFileContents}
        filepath={filePath}
      />
    </TerminalFlex>
  );
}
function DiffEditRenderer({
  item,
  filePath,
}: {
  item: t.GetType<typeof toolkits.edit.ParsedSchema>;
  filePath: string;
}) {
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <Span>Octo wants to make the following changes:</Span>
      <DiffRenderer
        oldText={item.search}
        newText={item.replace}
        fileContents={item.originalFileContents}
        filepath={filePath}
      />
    </TerminalFlex>
  );
}
function CreateToolRenderer({
  item,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.create.createTool>;
}) {
  const themeColor = useColor();
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
        gap: 1,
      }}
    >
      <TerminalFlex>
        <Span>Octo wants to create </Span>
        <Span
          style={{
            color: themeColor,
          }}
        >
          {item.arguments.filePath}
        </Span>
        <Span>:</Span>
      </TerminalFlex>
      <TerminalFlex>
        <FileRenderer contents={item.arguments.content} filePath={item.arguments.filePath} />
      </TerminalFlex>
    </TerminalFlex>
  );
}
function McpToolRenderer({
  item,
  animate,
}: {
  item: ParsedToolSchemaFrom<typeof toolkits.mcp.mcpTool>;
  animate: boolean;
}) {
  return (
    <TerminalFlex style={{ flexDirection: "column" }}>
      <ToolCallRow
        name={item.name}
        details={`Server: ${item.arguments.server}, Tool: ${item.arguments.tool}`}
        animate={animate}
      />
      <TerminalFlex style={{ marginLeft: 2 }}>
        <Span style={{ color: "gray" }}>Arguments: {JSON.stringify(item.arguments.arguments)}</Span>
      </TerminalFlex>
    </TerminalFlex>
  );
}
function ToolOutputContentRenderer({ content }: { content: Content["content"] }) {
  const textParts = content.filter(part => part.type === "text");
  const imageParts = content.filter(part => part.type === "image");
  const lines = textParts.reduce(
    (count, part) => count + part.content.split(LINE_SPLIT_REGEX).length,
    0,
  );
  return (
    <TerminalFlex
      style={{
        marginLeft: 2,
        flexDirection: "column",
      }}
    >
      <Span
        style={{
          color: "gray",
        }}
      >
        Got <Span>{lines}</Span> lines of output
      </Span>
      {imageParts.map((part, i) => (
        <ImageContentRenderer key={i} image={part.image} />
      ))}
    </TerminalFlex>
  );
}
function ContentRenderer({
  content,
  textColor,
}: {
  content: Content["content"];
  textColor?: string;
}) {
  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      {content.map((part, i) => {
        if (part.type === "image") {
          return <ImageContentRenderer key={i} image={part.image} />;
        }
        return part.content.split(LINE_SPLIT_REGEX).map((line, lineIndex) => (
          <Span
            key={`${i}-${lineIndex}`}
            style={{
              color: textColor,
            }}
          >
            {line}
          </Span>
        ));
      })}
    </TerminalFlex>
  );
}
function ImageContentRenderer({ image }: { image: ImageInfo }) {
  return (
    <Span
      style={{
        color: "#111827",
        backgroundColor: "#e5e7eb",
      }}
    >
      ⟦ 📎 {image.filePath} ({Math.ceil(image.sizeBytes / 1024)} KB) ⟧
    </Span>
  );
}
function WhitelistAllowDescription({
  toolCallRequest,
}: {
  toolCallRequest: OctoPermissionControl["toolCall"];
}) {
  const fn = parsedToolSchema(toolCallRequest);
  const cwd = useCwd();
  switch (fn.name) {
    case "glob":
      return <Span> local glob searches in this session.</Span>;
    case "grep":
      return <Span> local grep searches in this session.</Span>;
    case "shell": {
      return (
        <Span>
          <Span> commands starting with </Span>
          <Span
            style={{
              fontWeight: "bold",
            }}
          >
            {fn.arguments.cmd}
          </Span>
        </Span>
      );
    }
    case "web-research": {
      return <Span> web research during this session.</Span>;
    }
    case "list":
    case "read":
    case "partial-read": {
      return (
        <Span>
          <Span> file reads in </Span>
          <Span
            style={{
              fontWeight: "bold",
            }}
          >
            {cwd}
          </Span>
        </Span>
      );
    }
    case "edit":
    case "create":
    case "rewrite": {
      return (
        <Span>
          <Span> file changes in </Span>
          <Span
            style={{
              fontWeight: "bold",
            }}
          >
            {cwd}
          </Span>
        </Span>
      );
    }
    case "mcp": {
      return (
        <Span>
          {" "}
          MCP tools with Server:{" "}
          <Span
            style={{
              fontWeight: "bold",
            }}
          >
            {fn.arguments.server}
          </Span>{" "}
          using Tool:{" "}
          <Span
            style={{
              fontWeight: "bold",
            }}
          >
            {fn.arguments.tool}
          </Span>
        </Span>
      );
    }
    case "skill": {
      return <Span> {fn.arguments.skillName} skill executions</Span>;
    }
    case "lsp-definition":
    case "lsp-references":
    case "lsp-hover":
    case "lsp-diagnostics":
    case "lsp-document-symbol":
    case "lsp-implementation":
    case "lsp-incoming-calls":
    case "lsp-outgoing-calls":
      return <Span> LSP queries during this session.</Span>;
  }
  return <Span> this tool in this session.</Span>;
}
const OCTO_MARGIN = 1;
const OCTO_PADDING = 2;
function OctoMessageRenderer({ children }: { children?: React.ReactNode }) {
  return (
    <TerminalFlex>
      <TerminalFlex
        style={{
          marginRight: OCTO_MARGIN,
          width: OCTO_PADDING,
          flexShrink: 0,
          flexGrow: 0,
        }}
      >
        <Octo />
      </TerminalFlex>
      {children}
    </TerminalFlex>
  );
}
function CompactionRenderer({ item }: { item: AssistantDisplayItem }) {
  return (
    <OctoMessageRenderer>
      <TerminalFlex
        style={{
          flexDirection: "column",
          flexGrow: 1,
          minWidth: 0,
        }}
      >
        <Span
          style={{
            color: "gray",
          }}
        >
          {item.content}
        </Span>
      </TerminalFlex>
    </OctoMessageRenderer>
  );
}
function AssistantMessageRenderer({ item }: { item: AssistantDisplayItem }) {
  const thoughts = item.reasoningContent ? item.reasoningContent.trim() : item.reasoningContent;
  const content = item.content.trim();
  const showThoughts = thoughts && thoughts !== "";
  return (
    <OctoMessageRenderer>
      <TerminalFlex
        style={{
          flexDirection: "column",
          flexGrow: 1,
          minWidth: 0,
        }}
      >
        {showThoughts && <ThoughtBox thoughts={thoughts} />}
        <Markdown markdown={content} />
      </TerminalFlex>
    </OctoMessageRenderer>
  );
}
const MAX_THOUGHTBOX_HEIGHT = 8;
const MAX_THOUGHTBOX_WIDTH = 80;

function scrollToBottom(element: DivElement | null): void {
  if (!element) return;
  element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
}

function isScrolledToBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): boolean {
  return scrollTop >= Math.max(0, scrollHeight - clientHeight);
}

function ThoughtBox({ thoughts }: { thoughts: string }) {
  const viewportRef = useRef<DivElement>(null);
  const followThoughtsRef = useRef(true);

  useEffect(() => {
    if (followThoughtsRef.current) scrollToBottom(viewportRef.current);
  }, [thoughts]);

  return (
    <TerminalFlex
      style={{
        flexDirection: "column",
      }}
    >
      <TerminalFlex
        ref={viewportRef}
        onScroll={event => {
          followThoughtsRef.current = isScrolledToBottom(
            event.scrollTop,
            event.scrollHeight,
            viewportRef.current?.clientHeight ?? 1,
          );
        }}
        style={{
          flexGrow: 0,
          flexShrink: 1,
          minWidth: 0,
          maxWidth: MAX_THOUGHTBOX_WIDTH,
          maxHeight: MAX_THOUGHTBOX_HEIGHT,
          overflowY: "scroll",
          scrollbarGutter: "auto",
          scrollbarColor: SUBTLE_SCROLLBAR_COLOR,
          flexDirection: "column",
          borderColor: THOUGHTBOX_COLOR,
          border: "rounded",
        }}
      >
        <TerminalFlex
          style={{
            flexGrow: 0,
            flexShrink: 0,
            flexDirection: "column",
          }}
        >
          <Span
            style={{
              color: THOUGHTBOX_COLOR,
            }}
          >
            {thoughts}
          </Span>
        </TerminalFlex>
      </TerminalFlex>
    </TerminalFlex>
  );
}
