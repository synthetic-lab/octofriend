import React, { useCallback, useLayoutEffect, useRef, type ErrorInfo, type ReactNode } from "react";
import type { ProgramStatus } from "paintcannon";
import { useApp } from "paintcannon-react";
import { AppContext } from "paintcannon-react/dist/src/hooks/use-app.js";
import { logger } from "libocto";
import { useAppStore, type SessionMode } from "./state.ts";

export function programStatusForSession(sessionMode: SessionMode): ProgramStatus {
  if (sessionMode.mode === "booting") {
    return { state: "working", message: "Loading session" };
  }
  if (sessionMode.mode === "lost") {
    return { state: "error", message: "Session lost; Octo needs your attention" };
  }

  const { trajectoryMode, permissionUi, turnState } = sessionMode.liveMode;
  if (permissionUi.type === "prompt") {
    return { state: "blocked", kind: "permission", message: "Tool approval required" };
  }
  if (permissionUi.type === "awaiting-steering") {
    return { state: "idle", message: "Ready for rejection feedback" };
  }

  switch (trajectoryMode.mode) {
    case "ready-for-request":
      if (turnState === "active") {
        return { state: "done", message: "Turn complete; ready for input" };
      }
      if (turnState === "interrupted") {
        return { state: "idle", message: "Turn interrupted; ready for input" };
      }
      return { state: "idle", message: "Ready for input" };
    case "responding":
      return { state: "working", message: "Model response in progress" };
    case "compacting":
      return { state: "working", message: "Compacting history" };
    case "autofix-json":
      return { state: "working", message: "Auto-fixing JSON" };
    case "autofix-tool":
      return { state: "working", message: "Auto-fixing tool call" };
    case "request-error-retrying":
      return { state: "working", message: "Retrying request" };
    case "tool-call":
    case "running-tool":
      return { state: "working", message: "Running tools" };
    case "tool-call-permission":
      return { state: "working", message: "Preparing tool call" };
    case "payment-error":
      return { state: "error", message: "Payment required; Octo needs your attention" };
    case "rate-limit-error":
      return { state: "error", message: "Rate limit exceeded; Octo needs your attention" };
    case "auth-error":
      return { state: "blocked", kind: "auth", message: "Authentication required" };
    case "request-error":
      return { state: "error", message: "Request failed; retry or edit in Octo" };
    case "compaction-error":
      return { state: "error", message: "Compaction failed; retry or edit in Octo" };
    case "aborted":
      return { state: "idle", message: "Octo stopped" };
  }
}

function ProgramStatusSessionSync() {
  const sessionMode = useAppStore(state => state.sessionMode);
  return <ProgramStatusSync sessionMode={sessionMode} />;
}

export function ProgramStatusSync({ sessionMode }: { sessionMode: SessionMode }) {
  const { paintCannon } = useApp();
  const status = programStatusForSession(sessionMode);
  const previous = useRef<{ paintCannon: typeof paintCannon; status: string } | null>(null);

  useLayoutEffect(() => {
    const serialized = JSON.stringify(status);
    if (previous.current?.paintCannon === paintCannon && previous.current.status === serialized) {
      return;
    }
    paintCannon.programStatusOSC.set(status);
    previous.current = { paintCannon, status: serialized };
  }, [paintCannon, status]);

  return null;
}

type ProgramStatusErrorBoundaryProps = {
  children: ReactNode;
  onError: (error: Error) => void;
};

type ProgramStatusErrorBoundaryState = {
  failed: boolean;
};

class ProgramStatusErrorBoundary extends React.Component<
  ProgramStatusErrorBoundaryProps,
  ProgramStatusErrorBoundaryState
> {
  override state: ProgramStatusErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ProgramStatusErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo) {
    this.props.onError(error);
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function ProgramStatusProvider({ children }: { children: ReactNode }) {
  const app = useApp();
  const { paintCannon } = app;
  const reportedFatalError = useRef(false);

  const exit = useCallback(
    (errorOrResult?: unknown) => {
      if (errorOrResult instanceof Error && !reportedFatalError.current) {
        reportedFatalError.current = true;
        logger.log.error(errorOrResult);
        paintCannon.programStatusOSC.set({
          state: "error",
          message: "Octo encountered a fatal error",
        });
      }
      app.exit(errorOrResult);
    },
    [app, paintCannon],
  );

  return (
    <AppContext.Provider value={{ ...app, exit }}>
      <ProgramStatusErrorBoundary onError={exit}>
        <ProgramStatusSessionSync />
        {children}
      </ProgramStatusErrorBoundary>
    </AppContext.Provider>
  );
}
