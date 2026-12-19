import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { describe, expect, it, mock, spyOn } from "bun:test";
import type { PaintCannon } from "paintcannon";
import { AppContext } from "paintcannon-react/dist/src/hooks/use-app.js";
import { useApp } from "paintcannon-react";
import { logger, type TrajectoryMode } from "libocto";
import type { octoAgent } from "./ir/octo-ir.ts";
import type { PermissionUiState, SessionMode, TurnState } from "./state.ts";
import {
  ProgramStatusProvider,
  ProgramStatusSync,
  programStatusForSession,
} from "./program-status.tsx";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

type OctoTrajectoryMode = TrajectoryMode<typeof octoAgent>;

function trajectoryMode(mode: OctoTrajectoryMode["mode"]): OctoTrajectoryMode {
  return { mode } as OctoTrajectoryMode;
}

function liveSession({
  mode,
  permissionUi = { type: "idle" },
  turnState = "initial",
}: {
  mode: OctoTrajectoryMode["mode"];
  permissionUi?: PermissionUiState;
  turnState?: TurnState;
}): SessionMode {
  return {
    mode: "live",
    liveMode: { trajectoryMode: trajectoryMode(mode), permissionUi, turnState },
  } as SessionMode;
}

describe("programStatusForSession", () => {
  it("reports startup and lost sessions", () => {
    expect(programStatusForSession({ mode: "booting" } as SessionMode)).toEqual({
      state: "working",
      message: "Loading session",
    });
    expect(programStatusForSession({ mode: "lost" } as SessionMode)).toEqual({
      state: "error",
      message: "Session lost; Octo needs your attention",
    });
  });

  it("distinguishes initial, completed, and interrupted readiness", () => {
    expect(programStatusForSession(liveSession({ mode: "ready-for-request" }))).toEqual({
      state: "idle",
      message: "Ready for input",
    });
    expect(
      programStatusForSession(liveSession({ mode: "ready-for-request", turnState: "active" })),
    ).toEqual({ state: "done", message: "Turn complete; ready for input" });
    expect(
      programStatusForSession(liveSession({ mode: "ready-for-request", turnState: "interrupted" })),
    ).toEqual({ state: "idle", message: "Turn interrupted; ready for input" });
  });

  it.each([
    ["responding", "Model response in progress"],
    ["compacting", "Compacting history"],
    ["autofix-json", "Auto-fixing JSON"],
    ["autofix-tool", "Auto-fixing tool call"],
    ["request-error-retrying", "Retrying request"],
    ["tool-call", "Running tools"],
    ["running-tool", "Running tools"],
    ["tool-call-permission", "Preparing tool call"],
  ] as const)("reports %s as working without fabricated progress", (mode, message) => {
    expect(programStatusForSession(liveSession({ mode }))).toEqual({
      state: "working",
      message,
    });
  });

  it("reports permission prompts but not rejection steering as attention states", () => {
    expect(
      programStatusForSession(
        liveSession({
          mode: "tool-call-permission",
          permissionUi: { type: "prompt" } as PermissionUiState,
          turnState: "active",
        }),
      ),
    ).toEqual({ state: "blocked", kind: "permission", message: "Tool approval required" });
    expect(
      programStatusForSession(
        liveSession({
          mode: "tool-call-permission",
          permissionUi: { type: "awaiting-steering" } as PermissionUiState,
          turnState: "active",
        }),
      ),
    ).toEqual({ state: "idle", message: "Ready for rejection feedback" });
  });

  it("reports authentication as blocked on credentials", () => {
    expect(programStatusForSession(liveSession({ mode: "auth-error" }))).toEqual({
      state: "blocked",
      kind: "auth",
      message: "Authentication required",
    });
  });

  it.each(["payment-error", "rate-limit-error", "request-error", "compaction-error"] as const)(
    "reports %s as an error only in its intervention-required mode",
    mode => {
      expect(programStatusForSession(liveSession({ mode })).state).toBe("error");
    },
  );

  it("reports aborted trajectories as idle", () => {
    expect(programStatusForSession(liveSession({ mode: "aborted" }))).toEqual({
      state: "idle",
      message: "Octo stopped",
    });
  });
});

function createPaintCannon() {
  const set = mock();
  const paintCannon = {
    programStatusOSC: { set, clear: mock() },
  } as unknown as PaintCannon;
  return { paintCannon, set };
}

describe("ProgramStatusSync", () => {
  it("publishes semantic changes without duplicates or shutdown reports", () => {
    const { paintCannon, set } = createPaintCannon();
    const app = { paintCannon, exit: mock(), waitUntilExit: async () => {} };
    const responding = liveSession({ mode: "responding" });
    const tree = (sessionMode: SessionMode) => (
      <AppContext.Provider value={app}>
        <ProgramStatusSync sessionMode={sessionMode} />
      </AppContext.Provider>
    );
    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(tree(responding));
    });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenLastCalledWith({
      state: "working",
      message: "Model response in progress",
    });

    act(() => renderer.update(tree(responding)));
    expect(set).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.update(tree(liveSession({ mode: "ready-for-request", turnState: "active" })));
    });
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith({
      state: "done",
      message: "Turn complete; ready for input",
    });

    act(() => renderer.unmount());
    expect(set).toHaveBeenCalledTimes(2);
  });
});

describe("ProgramStatusProvider", () => {
  it("logs and reports fatal exits before delegating to the renderer, and deduplicates them", () => {
    const { paintCannon, set } = createPaintCannon();
    const logError = spyOn(logger.log, "error").mockImplementation(() => {});
    const rendererExit = mock();
    const app = { paintCannon, exit: rendererExit, waitUntilExit: async () => {} };
    let exit: ReturnType<typeof useApp>["exit"] | null = null;
    function Consumer() {
      exit = useApp().exit;
      return null;
    }

    act(() => {
      TestRenderer.create(
        <AppContext.Provider value={app}>
          <ProgramStatusProvider>
            <Consumer />
          </ProgramStatusProvider>
        </AppContext.Provider>,
      );
    });
    set.mockClear();
    const error = new Error("fatal");
    act(() => exit?.(error));
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({
      state: "error",
      message: "Octo encountered a fatal error",
    });
    expect(logError).toHaveBeenCalledWith(error);
    expect(rendererExit).toHaveBeenCalledWith(error);
    expect(logError.mock.invocationCallOrder[0]).toBeLessThan(set.mock.invocationCallOrder[0]);
    expect(set.mock.invocationCallOrder[0]).toBeLessThan(rendererExit.mock.invocationCallOrder[0]);

    act(() => exit?.(error));
    expect(logError).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    logError.mockRestore();
  });

  it("does not report ordinary exits", () => {
    const { paintCannon, set } = createPaintCannon();
    const rendererExit = mock();
    const app = { paintCannon, exit: rendererExit, waitUntilExit: async () => {} };
    let exit: ReturnType<typeof useApp>["exit"] | null = null;
    function Consumer() {
      exit = useApp().exit;
      return null;
    }

    act(() => {
      TestRenderer.create(
        <AppContext.Provider value={app}>
          <ProgramStatusProvider>
            <Consumer />
          </ProgramStatusProvider>
        </AppContext.Provider>,
      );
    });
    set.mockClear();
    act(() => exit?.());
    expect(set).not.toHaveBeenCalled();
    expect(rendererExit).toHaveBeenCalledWith(undefined);
  });

  it("reports React exceptions through the fatal exit path", () => {
    const { paintCannon, set } = createPaintCannon();
    const logError = spyOn(logger.log, "error").mockImplementation(() => {});
    const rendererExit = mock();
    const app = { paintCannon, exit: rendererExit, waitUntilExit: async () => {} };
    const originalConsoleError = console.error;
    console.error = mock();
    const error = new Error("render failed");
    function ThrowingChild(): React.ReactNode {
      throw error;
    }

    try {
      act(() => {
        TestRenderer.create(
          <AppContext.Provider value={app}>
            <ProgramStatusProvider>
              <ThrowingChild />
            </ProgramStatusProvider>
          </AppContext.Provider>,
        );
      });
      expect(set).toHaveBeenCalledWith({
        state: "error",
        message: "Octo encountered a fatal error",
      });
      expect(logError).toHaveBeenCalledWith(error);
      expect(rendererExit).toHaveBeenCalledWith(error);
    } finally {
      logError.mockRestore();
      console.error = originalConsoleError;
    }
  });
});
