import type {
  Agent,
  AgentDirectory,
  AgentIR,
  AgentPromptData,
  TreeIR,
  TreeToolCall,
  OwnToolCall,
  OwnToolRegistry,
  LowerInputIR,
  ToolRegistry,
  CompilerReadyIR,
  IsPermissioned,
  LlmIR,
  LoweredIR,
  ToolRejectMessage,
  UserMessage,
  RequestErrorIR,
  CompactionErrorIR,
  ModelErrorIR,
  RetryBudget,
} from "./llm-ir.ts";
import {
  downconvert,
  inspectHistory,
  inspectSubagentTrajectory,
  lastOutcome,
  lower,
  meaningfulTailIR,
} from "./ir-operations.ts";
import {
  countTransientErrors,
  latestRequestSnapshot,
  validationFailure,
} from "./trajectory-retry.ts";
import { requestSnapshot } from "./request-snapshot.ts";
import { sleep } from "./sleep.ts";
import type {
  ActiveHistory,
  HistoryInspection,
  SubagentTrajectoryInspection,
  ClientLowerOutputIR,
} from "./ir-operations.ts";
export type { SubagentTrajectoryInspection } from "./ir-operations.ts";
import type { MultimodalConfig } from "./modalities.ts";
import { subagentPrompt, userInterruptReason } from "./protocols/ir-prompts.ts";
import type { ToolExtensionIR, ToolReturn } from "./toolkits/tool-def.ts";
import {
  loadAgentTools,
  type TrajectoryToolLoadError,
  type TreeToolData,
} from "./toolkits/load-tools.ts";
export type { TrajectoryToolLoadError } from "./toolkits/load-tools.ts";
import { combineSignals } from "./signals.ts";
import { Input } from "./input.ts";
import { err, ok, type Result } from "./result.ts";
import { OwnershipLock, type OwnershipLockRef } from "./ownership-lock.ts";
import { waitForPermissionDecision, type PermissionGate } from "./permissions.ts";
import { approximateIRTokens, shouldAutoCompactHistory } from "./trajectory-autocompact.ts";
import { defaultCountTokens, type ExecutionModel } from "./execution.ts";
import { trajectoryCompaction, type TrajectoryCompactionEvents } from "./trajectory-compaction.ts";
import {
  trajectoryAssistantRequest,
  type AgentToolData,
  type ErrorCorrection,
  type TrajectoryAssistantRequestEvents,
  type TrajectoryAssistantRequestParams,
} from "./trajectory-assistant-request.ts";

function promiseWithResolvers<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export type InputControl = {
  enqueueSteering(content: UserMessage["content"]): Promise<void>;
  requestCompaction(): boolean;
};

export type RunningControl = InputControl & {
  running: true;
  interrupt(): Promise<void>;
};

export type PausedControl = {
  running: false;
};

export type RetryControl = {
  retry(): void;
};

export type RectifyControl = RetryControl & {
  // Trims history back past the most recent user message and fires the rewind event with its
  // content (or null when there is no user message), so the client can offer it for editing;
  // the loop resumes waiting for input.
  rewind(): Promise<void>;
};

export type ClearControl = {
  clear(): void;
};

export type EditControl<A extends Agent<any, any, any, any>> = {
  // Trims history from `target` onwards and fires rewind with the removed span; when the
  // target is a user message, its content rides along so the client can offer it for editing.
  rewindTo(target: AgentIR<A>): Promise<void>;
};

/*
 * What an arc identifies as: the trajectory's own conversation, or a delegation — named by
 * its subagent and locatable by the hops that led to it, outermost first.
 */
export type ScopeHop<Name extends string = string> = { subagent: Name; toolCallId: string };

export type ScopeRoot = { root: true };
export type ScopeSubagent<Name extends string> = {
  root: false;
  subagent: Name;
  scope: { path: readonly ScopeHop[] };
};

// The delegation scopes of an agent directory, every depth included. Concrete directories
// retain their exact names; an abstract string-indexed directory terminates as string rather
// than recursing through an unknown tree forever.
type SubagentScopes<Agents extends AgentDirectory> = string extends keyof Agents
  ? ScopeSubagent<string>
  : {
      [K in keyof Agents & string]: ScopeSubagent<K> | SubagentScopes<Agents[K]["agents"]>;
    }[keyof Agents & string];

// Any scope such a tree's arcs can identify with: the root conversation, or a delegation.
// Payloads that don't vary by arc still narrow on subagent exactly, like the modes do.
export type ArcScope<A extends Agent<any, any, any, any>> = ScopeRoot | SubagentScopes<A["agents"]>;

/*
 * What the trajectory is doing right now. Modes carry control objects: the only actions a client
 * can take in a mode are the ones its control exposes. Controls check that they are still the
 * live control before acting, so stale calls (double presses, mirrors lagging reality) are no-ops.
 *
 * The only terminal mode is "aborted" — run() resolves once the exit signal fires, and never
 * otherwise; everything else parks waiting on a control.
 *
 * Every mode names the arc that holds the loop through its `scope`. An arc's tool-call arms
 * carry that arc's own calls, so clients can switch on the arc and get exact tool types; the
 * root-only arms below belong to the root alone.
 */

// The mode arms any arc sits in while the loop moves through it.
type SharedArcModes<Call, Permissioned extends boolean> =
  | { mode: "responding"; receivedTokens: boolean; control: RunningControl }
  | { mode: "compacting"; control: RunningControl }
  | { mode: "autofix-json"; control: RunningControl }
  | { mode: "autofix-tool"; tool: string; control: RunningControl }
  | {
      mode: "request-error-retrying";
      error: string;
      attempt: number;
      delayMs: number;
      control: RunningControl;
    }
  | {
      mode: "tool-call";
      toolCalls: Array<Call>;
      control: RunningControl;
    }
  | {
      mode: "running-tool";
      toolCalls: Array<Call>;
      toolCall: Call;
      control: RunningControl;
    }
  | { mode: "payment-error"; requestError: string; control: RetryControl & PausedControl }
  | { mode: "rate-limit-error"; requestError: string; control: RetryControl & PausedControl }
  | { mode: "auth-error"; authError: string; control: RetryControl & ClearControl & PausedControl }
  | ([Permissioned] extends [true]
      ? {
          mode: "tool-call-permission";
          toolCalls: Array<Call>;
          toolCall: Call;
          control: RunningControl;
        }
      : never);

// Arms only the root arc can be in: children never await input, and inside a trajectory
// request/compaction failures are terminal records, so they never park for rectification.
type RootOnlyModes<A extends Agent<any, any, any, any>> =
  | { mode: "ready-for-request"; control: InputControl & EditControl<A> & PausedControl }
  | {
      mode: "request-error";
      requestError: string;
      curl: string | null;
      control: RectifyControl & PausedControl;
    }
  | {
      mode: "compaction-error";
      requestError: string;
      curl: string | null;
      control: RectifyControl & PausedControl;
    }
  | { mode: "aborted"; control: PausedControl };

// Distributes both unions into flat members, so root/subagent names and modes are ordinary
// top-level discriminants that preserve every member's correlated payload types.
type WithArcScope<Scope, Modes> = Scope extends unknown
  ? Modes extends unknown
    ? Scope & Modes
    : never
  : never;

// Modes fired from subagent arcs, one entry per name at any depth, carrying that arc's typed
// calls. Concrete directories retain exact names and calls; abstract directories terminate
// with their declared string-indexed agent type. Apply the inspection bound once, outside
// recursion: repeating this same intersection at every depth multiplies generic union work.
type SubagentModes<Agents extends AgentDirectory> = SubagentModeUnion<Agents> &
  SharedArcModes<OwnToolCall<any>, true>;

type SubagentModeUnion<Agents extends AgentDirectory> = string extends keyof Agents
  ? WithArcScope<
      ScopeSubagent<string>,
      SharedArcModes<OwnToolCall<Agents[string]>, IsPermissioned<Agents[string]>>
    >
  : {
      [K in keyof Agents & string]:
        | WithArcScope<
            ScopeSubagent<K>,
            SharedArcModes<OwnToolCall<Agents[K]>, IsPermissioned<Agents[K]>>
          >
        | SubagentModeUnion<Agents[K]["agents"]>;
    }[keyof Agents & string];

export type TrajectoryMode<A extends Agent<any, any, any, any>> =
  | WithArcScope<ScopeRoot, RootOnlyModes<A> | SharedArcModes<OwnToolCall<A>, IsPermissioned<A>>>
  | (SubagentModes<A["agents"]> & {
      scope: { parentSubagentIR: Extract<TreeIR<A>, { role: "subagent-trajectory" }> };
    });

// onMessages fires once per atomic history commit, carrying that arc's exact IR universe:
// narrow the scope to know whose IRs these are. Clients must persist the entire group in
// one transaction. Subagent commits also carry the immediate trajectory whose ir array
// received the append and the top-level trajectory that contains it; persisting clients
// overwrite that one root-history object once for the whole group.
type ScopedSubagentMessages<
  Root extends Agent<any, any, any, any>,
  Parent extends Agent<any, any, any, any>,
> = string extends keyof Parent["agents"]
  ? ScopeSubagent<string> & {
      irs: Array<AgentIR<Parent["agents"][string]>>;
      scope: {
        path: readonly ScopeHop[];
        parentSubagentIR: Extract<AgentIR<Parent>, { role: "subagent-trajectory" }>;
        toplevelSubagentIR: Extract<AgentIR<Root>, { role: "subagent-trajectory" }>;
      };
    }
  : {
      [K in keyof Parent["agents"] & string]:
        | (ScopeSubagent<K> & {
            irs: Array<AgentIR<Parent["agents"][K]>>;
            scope: {
              path: readonly ScopeHop[];
              parentSubagentIR: Extract<
                AgentIR<Parent>,
                { role: "subagent-trajectory"; subagent: K }
              >;
              toplevelSubagentIR: Extract<AgentIR<Root>, { role: "subagent-trajectory" }>;
            };
          })
        | ScopedSubagentMessages<Root, Parent["agents"][K]>;
    }[keyof Parent["agents"] & string];

type ScopedMessages<A extends Agent<any, any, any, any>> =
  | (ScopeRoot & { irs: Array<AgentIR<A>> })
  | ScopedSubagentMessages<A, A>;

// Response and compaction progress retain the selected branch's scope.
type OperationEvents = TrajectoryAssistantRequestEvents &
  TrajectoryCompactionEvents & {
    requestRetry: {
      error:
        | RequestErrorIR
        | CompactionErrorIR
        | Extract<ModelErrorIR, { role: "rate-limit-error" }>;
      attempt: number;
      delayMs: number;
    };
  };

type ScopedArcEvents<A extends Agent<any, any, any, any>> = {
  [K in keyof OperationEvents]: ArcScope<A> & {
    payload: OperationEvents[K];
  };
};

/*
 * Trajectory events are notifications only: handlers never feed back into the loop. onMessages
 * fires for every canonical history append; modeChange fires for every transition; arc events
 * are forwarded with their scope. rewind and steeringChange stay unscoped: both only ever
 * happen at the root, where children never park for rectification (inside a trajectory,
 * request/compaction failures are terminal) and never consume steering at all.
 */
export type TrajectoryEvents<A extends Agent<any, any, any, any>> = ScopedArcEvents<A> & {
  onMessages: ScopedMessages<A>;
  modeChange: { mode: TrajectoryMode<A> };
  rewind: { removed: readonly AgentIR<A>[]; content: UserMessage["content"] | null };
  // Post-mutation steering snapshot, split by when it reaches the model: "upcoming" folds into
  // the very next request (the loop is parked waiting for input), while "queued" waits behind
  // in-flight work. A client can render a queued-steering affordance without consulting mode.
  steeringChange: {
    upcoming: readonly UserMessage["content"][];
    queued: readonly UserMessage["content"][];
  };
  // Fires once when an interrupt control is invoked, carrying whatever the steering queue held
  // before the interrupt drained it. Unscoped like rewind and steeringChange: the queue belongs
  // to the root even when the interrupt fired from a child arc's control.
  interrupted: { droppedSteering: readonly UserMessage["content"][] };
};

export type TrajectoryHandler<A extends Agent<any, any, any, any>> = Partial<{
  [K in keyof TrajectoryEvents<A>]: (event: TrajectoryEvents<A>[K]) => void | Promise<void>;
}>;

// Why model resolution can fail before an arc starts: a missing/expired credential is reported
// as an auth error without burning a doomed provider request.
export type TrajectoryModelError = { type: "auth-error"; authError: string };

export type TrajectoryModelResult<Provider> = Result<
  Omit<ExecutionModel<Provider>, "countTokens"> & {
    // Token counting is model-specific. If the client doesn't supply a counter for this model,
    // Trajectory uses its default counter rather than admitting it through this resolver API.
    countTokens?: ExecutionModel<Provider>["countTokens"];
  },
  TrajectoryModelError
>;

type RuntimeData<A extends Agent<any, any, any, any>, Provider> = {
  model: ExecutionModel<Provider>;
  tools: Partial<ToolRegistry<A>>;
};

type UnionToIntersection<U> = (U extends U ? (x: U) => void : never) extends (x: infer I) => void
  ? I
  : never;

// Correction maps and data are shared by every arc, just like the loaded tool catalogue.
type TreeErrorCorrection<A extends Agent<any, any, any, any>> = ErrorCorrection<A> &
  UnionToIntersection<
    {} | { [K in keyof A["agents"]]: TreeErrorCorrection<A["agents"][K]> }[keyof A["agents"]]
  >;

export type RequestErrorRetriesConfig = {
  // null (or omission) means unlimited retries. Infinity is also accepted.
  maxRetryCount?: number | null;
  backoffMs: number;
  maxBackoffMs?: number;
};

// Everything a step resolves: tool data from every level of the tree, plus every prompt's data.
export type TrajectoryData<A extends Agent<any, any, any, any>> = AgentToolData<A> &
  AgentPromptData<A> &
  TreeToolData<A>;

export type TrajectoryParams<A extends Agent<any, any, any, any>, Provider> = Omit<
  TrajectoryAssistantRequestParams<A, Provider>,
  | "handler"
  | "abortSignal"
  | "quitSignal"
  | "model"
  | "tools"
  | "lowerMessages"
  | "data"
  | "errorCorrection"
> & {
  agent: A;
  // Re-resolved for each tool load, prompt evaluation, validation, correction, and tool execution
  // so clients can supply current configuration without replacing the trajectory.
  getData: () => Promise<TrajectoryData<A>>;
  errorCorrection?: TreeErrorCorrection<A>;
  // null (or omission) means unlimited retries. Infinity is also accepted.
  validationRetries?: number | null;
  // Omitting this configuration disables automatic request retries.
  requestErrorRetries?: RequestErrorRetriesConfig;
  abortSignal: AbortSignal;
  handler?: TrajectoryHandler<A>;
  // Re-resolved each active step, so a retry always sees fresh credentials and config; a
  // resolution error lands in the same mode as the equivalent protocol finish.
  model: (
    invocation: Extract<TreeIR<A>, { role: "tool-invoke-subagent" }> | null,
  ) => Promise<TrajectoryModelResult<Provider>>;
  // The client's extension pass handles non-trajectory IR from every agent in the tree.
  // Libocto sends contiguous runs to this callback and handles trajectories and recursion
  // itself and lowers file-tool extras passed through by the client. Neither callback inputs
  // nor outputs can contain subagent trajectories.
  // Model-independent execution-state inspections pass null; modalities control rendering,
  // not which calls an IR answers or whether a trajectory is terminal.
  lowerMessages: (
    messages: Array<LowerInputIR<A>>,
    modalities: MultimodalConfig | null,
  ) => Array<ClientLowerOutputIR<A>>;
  // Caps any single tool output, counted after lowering; defaults to 20% of the context window
  // so one huge result can't push history past autocompaction's reach.
  maxToolOutput?: number;
  // Builds the error for a tool output from any agent in the tree rejected by maxToolOutput,
  // which ends up in the model's context: only the client knows which recovery advice fits its tools.
  toolContentTooLargeError: (
    ir: TreeIR<A>,
    tokenCount: number,
    model: ExecutionModel<Provider>,
  ) => Promise<string>;
  // Drives stepping: the default runs steps in a loop until one reports the trajectory ended,
  // but clients can supply their own driver (e.g. one backed by a durable queue that serializes
  // state between steps).
  loopController?: TrajectoryLoopController;
  // The gate is required exactly when the agent is permission-branded: rejecting a call produces
  // tool-reject IRs, which only exist in a permissioned agent's history universe.
} & ([IsPermissioned<A>] extends [true] ? { permission: PermissionGate<A> } : Record<never, never>);

// Multiple steering entries fold into one user message: text parts join with "\n", and image
// parts follow in push order.
function coalesceUserMessageContent(
  contents: Array<UserMessage["content"]>,
): UserMessage["content"] {
  const text: string[] = [];
  const images: UserMessage["content"] = [];
  for (const content of contents) {
    for (const part of content) {
      if (part.type === "text") text.push(part.content);
      else images.push(part);
    }
  }
  return [{ type: "text", content: text.join("\n") }, ...images];
}

type UnpauseResult = Result<"compaction-requested" | Array<UserMessage["content"]>, "aborted">;

async function waitForUnpause(
  steering: Input<UserMessage["content"]>,
  compactionRequested: Promise<void>,
  exit: AbortSignal,
): Promise<UnpauseResult> {
  if (exit.aborted) return err("aborted");
  let onAbort!: () => void;
  const aborted = new Promise<"aborted">(resolve => {
    onAbort = () => resolve("aborted");
    exit.addEventListener("abort", onAbort, { once: true });
  });
  const winner = await Promise.race([
    steering.wait().then(() => "steering-available" as const),
    compactionRequested.then(() => "compaction-requested" as const),
    aborted,
  ]);
  exit.removeEventListener("abort", onAbort);
  switch (winner) {
    case "steering-available":
      return ok(steering.take());
    case "compaction-requested":
      return ok(winner);
    case "aborted":
      return err(winner);
  }
}

const ABORTED_TOOL_SKIP_REASON = "The user aborted the response, so this tool was skipped";
const REJECTED_TOOL_SKIP_REASON = "A previous tool call was rejected, so this tool was skipped";
const FAILED_TOOL_SKIP_REASON = "The tool batch failed unexpectedly, so this tool was skipped";
const INTERRUPTED_BY_USER_REASON = "The user interrupted this subagent.";

type RunArgsFor<Def> = Def extends { run: (args: infer Args) => unknown } ? Args : never;

export type TrajectoryLoopController = (step: () => Promise<boolean>) => Promise<void>;

export async function defaultLoopController(step: () => Promise<boolean>): Promise<void> {
  while (await step()) continue;
}

export const DEFAULT_MAX_TOOL_OUTPUT_FRACTION = 0.2;

// LlmIR's extension-IR leg is an unresolved indexed type for a generic A, which defeats TS's
// discriminated narrowing on role; an explicit predicate still narrows.
function isUserMessage(ir: LlmIR<any>): ir is UserMessage {
  return ir.role === "user";
}

// How an error mode resolves: "retry" resumes work, "rewind" trims history to the given
// target, and "await-input" clears the error.
type Rectification =
  | { type: "retry" }
  | { type: "rewind"; target: "last-user-message" }
  | { type: "await-input" };

// Builds the one-shot promise a needs-rectification step awaits; the exit signal resolves
// err("aborted") so the step can end as usual without waiting on a control that may never
// fire. Once any control resolves it — or the exit fires — the rectification is dead: controls
// that mutate state (rewind) must check live before acting.
function rectifiable(exit: AbortSignal): {
  resolved: Promise<Result<Rectification, "aborted">>;
  live: boolean;
  resolve(rectification: Rectification): void;
} {
  let resolvePromise!: (r: Result<Rectification, "aborted">) => void;
  const resolved = new Promise<Result<Rectification, "aborted">>(resolve => {
    resolvePromise = resolve;
  });
  const onAbort = () => {
    channel.live = false;
    resolvePromise(err("aborted"));
  };
  const channel = {
    resolved,
    live: true,
    resolve(rectification: Rectification): void {
      channel.live = false;
      exit.removeEventListener("abort", onAbort);
      resolvePromise(ok(rectification));
    },
  };
  if (exit.aborted) onAbort();
  else exit.addEventListener("abort", onAbort, { once: true });
  return channel;
}

// Each operation receives only the tools declared by its selected agent. The catalogue
// stays tree-wide; filtering changes neither the loaded definitions nor their schemas.
function arcTools<A extends Agent<any, any, any, any>>(
  agent: { tools: object },
  all: Partial<ToolRegistry<A>>,
): Partial<ToolRegistry<A>> {
  const tools: Partial<ToolRegistry<A>> = {};
  for (const key of Object.keys(agent.tools) as Array<keyof ToolRegistry<A>>) {
    const def = all[key];
    if (def) tools[key] = def;
  }
  return tools;
}

export class Trajectory<A extends Agent<any, any, any, any>, Provider> {
  private readonly history: Array<AgentIR<A>>;
  private _mode: TrajectoryMode<A>;
  private turnController = new AbortController();
  // We don't emit interruption IRs until execution starts, but we want to allow interrupts
  // before execution starts. This temporary flag tracks whether this is the first step:
  // if turnController was already aborted, we insert and emit the interruption IR then,
  // rather than losing the interruption when we replace the controller.
  private hasStepped = false;
  private rectification: ReturnType<typeof rectifiable> | null = null;
  private readonly steering = new Input<UserMessage["content"]>();
  private manualCompactionPending = false;
  private compactionRequested = promiseWithResolvers<void>();
  private readonly permissionGate: PermissionGate<A> | undefined;
  private awaitingUnpause = true;
  private _finish: Promise<void> = Promise.resolve();
  private readonly ownership = new OwnershipLock();
  // Every level is downconverted, then lower() is applied using the resolved model's modalities.
  private readonly lower: (
    messages: Array<TreeIR<A>>,
    modalities: MultimodalConfig | null,
  ) => Array<CompilerReadyIR<A>>;

  constructor(private readonly params: TrajectoryParams<A, Provider>) {
    this.history = [...params.messages];
    this.lower = (messages, modalities) =>
      lower<A>(downconvert<A>(params.lowerMessages, modalities)(messages));
    this._mode = this.prepareMode();
    // The permission param is conditional on the IsPermissioned brand, which TS can't reduce
    // for a generic A; check for its presence at runtime instead.
    this.permissionGate =
      "permission" in params ? (params.permission as PermissionGate<A>) : undefined;
    params.abortSignal.addEventListener(
      "abort",
      () => {
        this.ownership.consume();
        this._finish = this.setMode({ root: true, mode: "aborted", control: { running: false } });
      },
      { once: true },
    );
  }

  get mode(): TrajectoryMode<A> {
    return this._mode;
  }

  get messages(): ReadonlyArray<AgentIR<A>> {
    return [...this.history];
  }

  // Approximate token length of the full history: the last assistant message's real usage
  // plus a model-aware count of everything after it. Powers the HUD's context gauge.
  async approximateContextLength(): Promise<number> {
    const messages = this.lower(this.history, null).map(pair => pair.converted);
    const location = this.inspect().location;
    return this.countApproximateHistoryTokens(
      messages as Array<LoweredIR<A["tools"]>>,
      location.root ? null : location.invocation,
    );
  }

  // Same estimator, excluding in-flight subagent trajectories: completed subagents occupy
  // the primary context, but a running subagent consumes its own.
  async primaryAgentApproximateContext(): Promise<number> {
    const messages = this.lower(
      this.history.filter(ir => {
        if (ir.role !== "subagent-trajectory") return true;
        return (
          this.inspectSubagentTrajectory(
            ir as TreeIR<A> & { role: "subagent-trajectory"; ir: Array<TreeIR<A>> },
          ).type !== "in-progress"
        );
      }),
      null,
    ).map(pair => pair.converted);
    return this.countApproximateHistoryTokens(messages as Array<LoweredIR<A["tools"]>>, null);
  }

  private async countApproximateHistoryTokens(
    messages: Array<LoweredIR<A["tools"]>>,
    invocation: Extract<TreeIR<A>, { role: "tool-invoke-subagent" }> | null,
  ): Promise<number> {
    const resolved = await this.params.model(invocation);
    if (!resolved.success) return approximateIRTokens(messages, defaultCountTokens);
    const executionModel: ExecutionModel<Provider> = {
      ...resolved.data,
      countTokens: resolved.data.countTokens ?? defaultCountTokens,
    };
    return approximateIRTokens(messages, executionModel.countTokens);
  }

  get hasCompactableHistory(): boolean {
    const [lastMessage] = this.meaningfulTailIR();
    return lastMessage != null && lastMessage.role !== "checkpoint";
  }

  meaningfulTailIR() {
    return meaningfulTailIR(this.history);
  }

  private get retryBudget(): RetryBudget {
    return {
      validation: this.params.validationRetries ?? null,
      requestError:
        this.params.requestErrorRetries == null
          ? 0
          : (this.params.requestErrorRetries.maxRetryCount ?? null),
    };
  }

  inspectSubagentTrajectory(
    trajectory: TreeIR<A> & { role: "subagent-trajectory"; ir: Array<TreeIR<A>> },
  ): SubagentTrajectoryInspection {
    return inspectSubagentTrajectory<A>(
      downconvert<A>(this.params.lowerMessages, null)(trajectory.ir),
    );
  }

  private inputControl(): InputControl {
    return {
      enqueueSteering: async content => {
        this.steering.push(content);
        await this.emitSteeringChange();
      },
      requestCompaction: () => {
        if (
          this.params.abortSignal.aborted ||
          this.manualCompactionPending ||
          (this._mode.mode === "compacting" && !("subagent" in this._mode)) ||
          !this.hasCompactableHistory
        )
          return false;
        this.manualCompactionPending = true;
        this.compactionRequested.resolve();
        this.compactionRequested = promiseWithResolvers<void>();
        return true;
      },
    };
  }

  private readyControl(): InputControl & EditControl<A> & PausedControl {
    return { running: false, ...this.inputControl(), ...this.editControl() };
  }

  private editControl(): EditControl<A> {
    return {
      rewindTo: async target => {
        // Only a parked root loop may trim; stale controls and unknown targets are no-ops.
        if (this.params.abortSignal.aborted) return;
        const mode = this._mode;
        if (mode.mode !== "ready-for-request" || !mode.root) return;
        const index = this.history.indexOf(target);
        if (index < 0) return;
        const removed = this.history.splice(index);
        const first = removed[0];
        const content = first != null && isUserMessage(first) ? first.content : null;
        this.steering.take();
        this.manualCompactionPending = false;
        await this.emitSteeringChange();
        await this.params.handler?.rewind?.({ removed, content });
      },
    };
  }

  private interruptControl(): { interrupt(): Promise<void> } {
    return {
      interrupt: async () => {
        const droppedSteering = this.steering.take();
        this.manualCompactionPending = false;
        this.turnController.abort();
        await this.emitSteeringChange();
        await this.params.handler?.interrupted?.({ droppedSteering });
      },
    };
  }

  private runningControl(): RunningControl {
    return { running: true, ...this.inputControl(), ...this.interruptControl() };
  }

  private async setMode(mode: TrajectoryMode<A>): Promise<void> {
    // Exit is terminal: in-flight awaits can still resolve afterwards and try to set a mode,
    // but only "aborted" may land once the exit signal has fired.
    if (this.params.abortSignal.aborted && mode.mode !== "aborted") return;
    this._mode = mode;
    await this.params.handler?.modeChange?.({ mode });
  }

  private arcMode(
    location: ActiveHistory<A>,
    mode: SharedArcModes<TreeToolCall<A>, true>,
  ): TrajectoryMode<A> {
    // The calls and scope belong to the same selected operation. Permission modes are only
    // emitted when the tree-wide gate exists; the public union retains both correlations.
    return { ...this.scope(location), ...mode } as TrajectoryMode<A>;
  }

  private setArcMode(
    location: ActiveHistory<A>,
    mode: SharedArcModes<TreeToolCall<A>, true>,
  ): Promise<void> {
    return this.setMode(this.arcMode(location, mode));
  }

  private prepareMode(): TrajectoryMode<A> {
    const mode = ((): TrajectoryMode<A> => {
      if (this.params.abortSignal.aborted) {
        return { root: true, mode: "aborted", control: { running: false } };
      }
      const inspection = this.inspect();
      switch (inspection.action) {
        case "wait-for-input":
          return { root: true, mode: "ready-for-request", control: this.readyControl() };
        case "rectify":
          return this.prepareRectification(inspection).mode;
        case "run-tools":
        case "invoke-subagent":
          return this.arcMode(inspection.location, {
            mode: "tool-call",
            toolCalls: inspection.pendingCalls,
            control: this.runningControl(),
          });
        case "respond":
        case "retry":
          return this.arcMode(inspection.location, {
            mode: "responding",
            receivedTokens: false,
            control: this.runningControl(),
          });
      }
    })();
    this.awaitingUnpause = mode.mode === "ready-for-request";
    return mode;
  }

  private async announceReady(
    inspection: Extract<HistoryInspection<A>, { action: "wait-for-input" }>,
  ): Promise<void> {
    if (this.steering.peek().length > 0 || this.manualCompactionPending) return;
    await this.setMode({
      root: inspection.location.root,
      mode: "ready-for-request",
      control: this.readyControl(),
    });
  }

  private inspect(): HistoryInspection<A> {
    const inspected = inspectHistory(
      this.params.agent,
      this.history,
      downconvert<A>(this.params.lowerMessages, null)(this.history),
    );
    if (!inspected.success) throw new Error(inspected.error);
    return inspected.data;
  }

  private lowerForLocation(
    location: ActiveHistory<A>,
    modalities: MultimodalConfig | null,
  ): (messages: Array<TreeIR<A>>) => Array<CompilerReadyIR<A>> {
    const lowerMessages = (messages: Array<TreeIR<A>>) => this.lower(messages, modalities);
    if (location.root) return lowerMessages;
    const directive = subagentPrompt(location.scope.parentSubagentIR.task);
    return messages =>
      lowerMessages(messages).map(pair => {
        if (pair.converted.role !== "lowered-checkpoint") return pair;
        return {
          original: pair.original,
          converted: {
            ...pair.converted,
            content: [...pair.converted.content, { type: "text", content: "\n\n" }, ...directive],
          },
        };
      });
  }

  private scope(location: ActiveHistory<A>): ArcScope<A> {
    return (
      location.root
        ? { root: true }
        : { root: false, subagent: location.subagent, scope: location.scope }
    ) as ArcScope<A>;
  }

  private appendIr(
    location: ActiveHistory<A>,
    ir: TreeIR<A> | ToolRejectMessage<A["tools"]>,
  ): Promise<void> {
    return this.appendIrs(location, [ir]);
  }

  private async appendIrs(
    location: ActiveHistory<A>,
    irs: Array<TreeIR<A> | ToolRejectMessage<A["tools"]>>,
  ): Promise<void> {
    if (this.params.abortSignal.aborted || irs.length === 0) return;
    // The selected history is a member of this tree, not a root history. The operation's
    // producer supplies its own agent's IR; rejects are only produced when the gate exists.
    const history = location.history as Array<TreeIR<A>>;
    history.push(...(irs as Array<TreeIR<A>>));
    const event = { ...this.scope(location), irs };
    // Publish the entire commit at once, retaining the scope even if it completed this child.
    await this.params.handler?.onMessages?.(event as ScopedMessages<A>);
  }

  private async closeInterruptedWork(
    location: ActiveHistory<A>,
    owner: OwnershipLockRef,
  ): Promise<void> {
    while (true) {
      const inspection = this.inspect();
      if (inspection.location.history === location.history) {
        for (const toolCall of inspection.pendingCalls) {
          await owner.ifOwner(async () => {
            await this.appendIr(location, {
              role: "tool-skip-output",
              toolCall,
              reason: ABORTED_TOOL_SKIP_REASON,
            });
          });
        }
      }
      // Response-phase aborts mark themselves in the assistant request; don't double-mark.
      const tail = lastOutcome(downconvert<A>(this.params.lowerMessages, null)(location.history));
      if (
        tail?.role !== "interrupted-by-user" &&
        (!location.root || this.inspect().action !== "wait-for-input")
      ) {
        await owner.ifOwner(async () => {
          await this.appendIr(location, {
            role: "interrupted-by-user",
            reason: location.root ? userInterruptReason() : INTERRUPTED_BY_USER_REASON,
          });
        });
      }
      if (location.root) return;
      const next = this.inspect();
      // Another owner may have taken over shutdown while persistence was awaited.
      if (next.location.history === location.history) return;
      location = next.location;
    }
  }

  private async emitSteeringChange(): Promise<void> {
    const pending = [...this.steering.peek()];
    await this.params.handler?.steeringChange?.(
      this.awaitingUnpause ? { upcoming: pending, queued: [] } : { upcoming: [], queued: pending },
    );
  }

  private async runAssistantRequest(
    location: ActiveHistory<A>,
    { model, tools: allTools }: RuntimeData<A, Provider>,
  ): Promise<Result<Array<TreeIR<A>>, "quit">> {
    const params = this.params;
    const scope = this.scope(location);
    const lowerMessages = this.lowerForLocation(location, model.modalities);
    const data = await params.getData();
    let receivedTokens = false;

    // The selected agent B is in A's tree. Narrow the shared catalogues to B at this boundary;
    // the request still uses B's history and tools, never with a child retyped as the root.
    const run = <B extends Agent<any, any, any, any>>(agent: B, history: Array<AgentIR<B>>) =>
      trajectoryAssistantRequest.run<B, Provider>({
        model,
        tools: arcTools<A>(agent, allTools) as Partial<OwnToolRegistry<B>>,
        messages: history,
        data: data as AgentToolData<B>,
        protocol: params.protocol,
        lowerMessages: irs =>
          lowerMessages(irs as Array<TreeIR<A>>) as Array<CompilerReadyIR<A> & CompilerReadyIR<B>>,
        systemPrompt: async signal =>
          agent.systemPrompt({
            signal,
            transport: params.transport,
            model,
            data: (await params.getData()) as Parameters<B["systemPrompt"]>[0]["data"],
          }),
        transport: params.transport,
        errorCorrection: params.errorCorrection as ErrorCorrection<B> | undefined,
        abortSignal: this.turnController.signal,
        quitSignal: params.abortSignal,
        handler: {
          startResponse: async event => {
            receivedTokens = false;
            await this.setArcMode(location, {
              mode: "responding",
              receivedTokens: false,
              control: this.runningControl(),
            });
            await params.handler?.startResponse?.({ ...scope, payload: event });
          },
          responseProgress: async event => {
            if (!receivedTokens) {
              receivedTokens = true;
              await this.setArcMode(location, {
                mode: "responding",
                receivedTokens: true,
                control: this.runningControl(),
              });
            }
            await params.handler?.responseProgress?.({ ...scope, payload: event });
          },
          discardResponseProgress: async event => {
            await params.handler?.discardResponseProgress?.({ ...scope, payload: event });
          },
          autofixingJson: async event => {
            await this.setArcMode(location, {
              mode: "autofix-json",
              control: this.runningControl(),
            });
            await params.handler?.autofixingJson?.({ ...scope, payload: event });
          },
          autofixingTool: async event => {
            await this.setArcMode(location, {
              mode: "autofix-tool",
              tool: event.tool,
              control: this.runningControl(),
            });
            await params.handler?.autofixingTool?.({ ...scope, payload: event });
          },
          onResponseHeaders: async event => {
            await params.handler?.onResponseHeaders?.({ ...scope, payload: event });
          },
        },
      });
    // Inspection proves this is the active agent in A's tree; retaining that generic
    // correlation through the recursive location union requires an explicit narrowing.
    return run(location.agent as A, location.history);
  }

  private async startSubagent({
    location,
    tail,
  }: Extract<HistoryInspection<A>, { action: "invoke-subagent" }>): Promise<void> {
    // The invocation and child directory belong to the selected parent in A's tree.
    await this.appendIr(location, {
      role: "subagent-trajectory",
      subagent: tail.subagent,
      toolCall: tail.toolCall,
      task: tail.message,
      ir: [{ role: "user", content: subagentPrompt(tail.message) }],
    } as TreeIR<A>);
  }

  async step(): Promise<boolean> {
    if (this.params.abortSignal.aborted) return false;
    const firstStep = !this.hasStepped;
    this.hasStepped = true;
    if (firstStep && this.turnController.signal.aborted) {
      await this.closeInterruptedWork(this.inspect().location, this.ownership.lease());
      await this.setMode(this.prepareMode());
      return !this.params.abortSignal.aborted;
    }
    this.turnController = new AbortController();
    this.awaitingUnpause = false;

    let inspection = this.inspect();
    if (inspection.action !== "rectify") this.rectification = null;
    while (inspection.action === "rectify" || inspection.action === "invoke-subagent") {
      if (inspection.action === "rectify") {
        const resolved = await this.rectify(inspection);
        if (!resolved.success) return false;
      } else {
        await this.startSubagent(inspection);
      }
      if (this.params.abortSignal.aborted) return false;
      inspection = this.inspect();
      if (this.turnController.signal.aborted) {
        await this.closeInterruptedWork(inspection.location, this.ownership.lease());
        return true;
      }
    }

    if (inspection.action === "retry") {
      await this.waitRetry(inspection.location);
      if (this.params.abortSignal.aborted) return false;
      if (this.turnController.signal.aborted) {
        await this.closeInterruptedWork(inspection.location, this.ownership.lease());
        return true;
      }
    }
    const active = inspection;
    const location = active.location;
    const work = await (async (): Promise<
      | Extract<HistoryInspection<A>, { action: "run-tools" }>
      | { action: "respond" }
      | { action: "quit" }
    > => {
      if (active.action === "retry") return { action: "respond" };
      if (active.action === "respond" || active.action === "run-tools") return active;
      this.awaitingUnpause = true;
      await this.announceReady(active);
      if (this.manualCompactionPending && this.steering.peek().length === 0) {
        this.awaitingUnpause = false;
        return { action: "respond" };
      }
      const waited = await waitForUnpause(
        this.steering,
        this.compactionRequested.promise,
        this.params.abortSignal,
      );
      this.compactionRequested = promiseWithResolvers<void>();
      this.awaitingUnpause = false;
      if (!waited.success) return { action: "quit" };
      if (waited.data !== "compaction-requested" && waited.data.length > 0) {
        await this.emitSteeringChange();
        await this.appendIr(location, {
          role: "user",
          content: coalesceUserMessageContent(waited.data),
        });
      }
      return { action: "respond" };
    })();

    if (work.action === "quit" || this.params.abortSignal.aborted) return false;
    const runtimeData = await this.loadRuntimeData(location, this.params.abortSignal);
    if (!runtimeData.success) {
      switch (runtimeData.error.type) {
        case "quit":
          return false;
        case "fatal": {
          const { error } = runtimeData.error;
          const owner = this.ownership.consume();
          if (work.action === "run-tools") {
            const [first, ...remaining] = work.pendingCalls;
            await owner.ifOwner(() =>
              this.appendIr(work.location, {
                role: "tool-runtime-error",
                toolCall: first,
                error,
              }),
            );
            for (const toolCall of remaining) {
              await owner.ifOwner(() =>
                this.appendIr(work.location, {
                  role: "tool-skip-output",
                  toolCall,
                  reason: FAILED_TOOL_SKIP_REASON,
                }),
              );
            }
          }
          throw new Error(error);
        }
        case "auth-error":
          if (this.params.abortSignal.aborted) return false;
          await this.appendIr(location, {
            role: "auth-error",
            authError: runtimeData.error.authError,
          });
          return true;
      }
    }
    if (this.params.abortSignal.aborted) return false;
    let runtime = runtimeData.data;
    if (work.action === "run-tools") {
      const batch = await this.runToolBatch(work, runtime);
      if (!batch.success) {
        if (this.params.abortSignal.aborted) return false;
        await this.closeInterruptedWork(location, this.ownership.lease());
        return true;
      }
      if (this.params.abortSignal.aborted) return false;
      inspection = this.inspect();
      if (inspection.action === "invoke-subagent") {
        await this.startSubagent(inspection);
        if (this.params.abortSignal.aborted) return false;
        inspection = this.inspect();
        if (this.turnController.signal.aborted) {
          await this.closeInterruptedWork(inspection.location, this.ownership.lease());
          return true;
        }
      }
      if (inspection.action !== "respond") return true;
      if (inspection.location.history !== location.history) {
        const model = await this.params.model(
          inspection.location.root ? null : inspection.location.invocation,
        );
        if (this.params.abortSignal.aborted) return false;
        if (!model.success) {
          await this.appendIr(inspection.location, {
            role: "auth-error",
            authError: model.error.authError,
          });
          return true;
        }
        runtime = {
          ...runtime,
          model: { ...model.data, countTokens: model.data.countTokens ?? defaultCountTokens },
        };
      }
    }
    await this.applySteering(inspection.location);
    if (this.params.abortSignal.aborted) return false;
    if (await this.needsCompaction(inspection.location, runtime)) {
      await this.autocompact(inspection.location, runtime);
    } else {
      await this.respond(inspection.location, runtime);
    }
    return !this.params.abortSignal.aborted;
  }

  async run(): Promise<void> {
    const loopController = this.params.loopController ?? defaultLoopController;
    await loopController(() => this.step());
    await this._finish;
  }

  private async loadRuntimeData(
    location: ActiveHistory<A>,
    signal: AbortSignal,
  ): Promise<Result<RuntimeData<A, Provider>, TrajectoryModelError | TrajectoryToolLoadError>> {
    const modelResult = await this.params.model(location.root ? null : location.invocation);
    if (!modelResult.success) return modelResult;
    const model: ExecutionModel<Provider> = {
      ...modelResult.data,
      countTokens: modelResult.data.countTokens ?? defaultCountTokens,
    };
    const toolsResult = await loadAgentTools(this.params.agent, {
      signal,
      transport: this.params.transport,
      model,
      data: await this.params.getData(),
    });
    if (!toolsResult.success) return toolsResult;
    return ok({ model, tools: toolsResult.data });
  }

  private async applySteering(location: ActiveHistory<A>): Promise<void> {
    if (!location.root) return;
    const queued = this.steering.take();
    if (queued.length === 0) return;
    await this.emitSteeringChange();
    await this.appendIr(location, {
      role: "user",
      content: coalesceUserMessageContent(queued),
    });
  }

  private async needsCompaction(
    location: ActiveHistory<A>,
    runtime: RuntimeData<A, Provider>,
  ): Promise<boolean> {
    if (location.root && this.manualCompactionPending) return true;
    const messages = this.lowerForLocation(
      location,
      runtime.model.modalities,
    )(location.history).map(pair => pair.converted);
    return shouldAutoCompactHistory(runtime.model, messages);
  }

  private async autocompact(
    location: ActiveHistory<A>,
    runtime: RuntimeData<A, Provider>,
  ): Promise<void> {
    const owner = this.ownership.lease();
    const retryBudget = this.retryBudget;
    const scope = this.scope(location);
    const result = await trajectoryCompaction.run<A, Provider>({
      model: runtime.model,
      messages: this.lowerForLocation(
        location,
        runtime.model.modalities,
      )(location.history).map(pair => pair.converted),
      protocol: this.params.protocol,
      transport: this.params.transport,
      abortSignal: this.turnController.signal,
      quitSignal: this.params.abortSignal,
      autofixJson: this.params.errorCorrection?.json,
      handler: {
        startCompaction: async event => {
          await this.setArcMode(location, { mode: "compacting", control: this.runningControl() });
          await this.params.handler?.startCompaction?.({ ...scope, payload: event });
        },
        compactionProgress: async event => {
          await this.params.handler?.compactionProgress?.({ ...scope, payload: event });
        },
      },
    });
    if (!result.success || this.params.abortSignal.aborted) return;
    await owner.ifOwner(() => {
      if (location.root && result.data.role === "checkpoint") this.manualCompactionPending = false;
      return this.appendIrs(location, requestSnapshot([result.data], retryBudget));
    });
    if (this.turnController.signal.aborted) {
      await this.closeInterruptedWork(location, owner);
    }
  }

  private async waitRetry(location: ActiveHistory<A>): Promise<void> {
    const history = downconvert<A>(this.params.lowerMessages, null)(location.history);
    const snapshot = latestRequestSnapshot(history);
    if (snapshot == null || validationFailure(snapshot.irs)) return;
    const error = snapshot.irs.at(-1)?.converted;
    if (
      error == null ||
      (error.role !== "request-error" &&
        error.role !== "compaction-error" &&
        error.role !== "rate-limit-error")
    )
      return;
    const config = this.params.requestErrorRetries;
    if (config == null) return;
    const attempt = countTransientErrors(history);
    const delayMs = Math.min(config.backoffMs * attempt, config.maxBackoffMs ?? Infinity);
    await this.setArcMode(location, {
      mode: "request-error-retrying",
      error: error.requestError,
      attempt,
      delayMs,
      control: this.runningControl(),
    });
    await this.params.handler?.requestRetry?.({
      ...this.scope(location),
      payload: { error, attempt, delayMs },
    });
    await sleep(delayMs, combineSignals([this.params.abortSignal, this.turnController.signal]));
  }

  private async respond(
    location: ActiveHistory<A>,
    runtimeData: RuntimeData<A, Provider>,
  ): Promise<void> {
    const owner = this.ownership.lease();
    const retryBudget = this.retryBudget;
    const result = await this.runAssistantRequest(location, runtimeData);
    if (!result.success || this.params.abortSignal.aborted) return;
    await owner.ifOwner(() => this.appendIrs(location, requestSnapshot(result.data, retryBudget)));
    if (this.turnController.signal.aborted) {
      await this.closeInterruptedWork(location, owner);
    }
  }

  private prepareRectification({
    location,
    tail,
  }: Extract<HistoryInspection<A>, { action: "rectify" }>) {
    const rectification = (this.rectification ??= rectifiable(this.params.abortSignal));
    const retry = () => rectification.resolve({ type: "retry" });
    const mode = ((): TrajectoryMode<A> => {
      switch (tail.role) {
        case "auth-error":
          return this.arcMode(location, {
            mode: "auth-error",
            authError: tail.authError,
            control: {
              running: false,
              retry,
              clear: () => rectification.resolve({ type: "await-input" }),
            },
          });
        case "payment-error":
        case "rate-limit-error":
          return this.arcMode(location, {
            mode: tail.role,
            requestError: tail.requestError,
            control: { running: false, retry },
          });
        case "request-error":
        case "compaction-error":
        case "validation-retry-budget-exceeded": {
          const error = (() => {
            if (tail.role === "validation-retry-budget-exceeded") {
              return { mode: "request-error" as const, requestError: tail.error, curl: null };
            }
            return { mode: tail.role, requestError: tail.requestError, curl: tail.curl };
          })();
          return {
            root: true,
            ...error,
            control: {
              running: false,
              retry,
              rewind: async () => {
                if (!rectification.live) return;
                rectification.live = false;
                let removed: readonly AgentIR<A>[] = [];
                let content: UserMessage["content"] | null = null;
                for (let index = this.history.length - 1; index >= 0; index--) {
                  const ir = this.history[index] as LlmIR<A>;
                  if (!isUserMessage(ir)) continue;
                  removed = this.history.slice(index);
                  content = ir.content;
                  this.history.length = index;
                  break;
                }
                this.steering.take();
                this.manualCompactionPending = false;
                await this.emitSteeringChange();
                await this.params.handler?.rewind?.({ removed, content });
                if (this.inspect().action !== "wait-for-input") {
                  await this.appendIr(location, { role: "error-dismissed" });
                }
                rectification.resolve({ type: "rewind", target: "last-user-message" });
              },
            },
          };
        }
      }
    })();
    return { mode, rectification };
  }

  private async rectify(
    inspection: Extract<HistoryInspection<A>, { action: "rectify" }>,
  ): Promise<Result<Rectification, "aborted">> {
    const { location, pendingCalls } = inspection;
    const { mode, rectification } = this.prepareRectification(inspection);
    await this.setMode(mode);
    const resolved = await rectification.resolved;
    this.rectification = null;
    if (!resolved.success || resolved.data.type === "rewind") return resolved;
    if (this.params.abortSignal.aborted) return err("aborted");
    const retrying = resolved.data.type === "retry" || !location.root || pendingCalls.length > 0;
    if (!retrying) this.manualCompactionPending = false;
    await this.appendIr(location, { role: retrying ? "error-retry" : "error-dismissed" });
    return resolved;
  }

  private async runTool(
    inspection: Extract<HistoryInspection<A>, { action: "run-tools" }>,
    signal: AbortSignal,
    tools: Partial<ToolRegistry<A>>,
    model: ExecutionModel<Provider>,
  ): Promise<TreeIR<A>> {
    const toolCall = inspection.pendingCalls[0];
    const defs = Object.values<ToolRegistry<A>[keyof ToolRegistry<A>] | undefined>(tools);
    const def = defs.find(loaded => loaded?.name === toolCall.name);
    if (def == null) {
      return { role: "tool-runtime-error", toolCall, error: `No tool named ${toolCall.name}` };
    }
    const output: Result<ToolReturn<string, ToolExtensionIR<any>>, string> = await def.run({
      signal,
      transport: this.params.transport,
      model,
      toolCall: {
        toolCallId: toolCall.toolCallId,
        original: { name: toolCall.name, arguments: toolCall.original },
        parsed: { name: toolCall.name, arguments: toolCall.parsed },
      },
      data: await this.params.getData(),
    } as RunArgsFor<typeof def>);
    let ir: TreeIR<A>;
    if (!output.success) {
      // Errors can contain large command outputs, so they need the same budget as successes.
      ir = { role: "tool-runtime-error", toolCall, error: output.error };
    } else if (output.data.type === "invoke-subagent") {
      // The loaded tool's subagent dependency belongs to the selected agent's directory.
      return {
        role: "tool-invoke-subagent",
        toolCall,
        subagent: output.data.name,
        message: output.data.message,
        model: output.data.model,
      } as TreeIR<A>;
    } else if (output.data.type === "output") {
      ir = { role: "tool-output", toolCall, content: output.data.content };
    } else {
      const _: "custom-ir" = output.data.type;
      // The loaded tool's branded extension belongs to the selected agent in A's tree.
      ir = output.data.data as TreeIR<A>;
    }

    // Token counts and lowering aren't summable, and exact tokenizers can't necessarily count
    // an unpaired tool output in isolation, so measure the delta the output adds to the full
    // lowered history.
    const maxToolOutput =
      this.params.maxToolOutput ??
      Math.floor(model.contextWindow * DEFAULT_MAX_TOOL_OUTPUT_FRACTION);
    const history = inspection.location.history;
    const lowerMessages = this.lowerForLocation(inspection.location, model.modalities);
    const tokens =
      (await model.countTokens(lowerMessages([...history, ir]).map(({ converted }) => converted))) -
      (await model.countTokens(lowerMessages(history).map(({ converted }) => converted)));
    if (tokens >= maxToolOutput) {
      return {
        role: "tool-runtime-error",
        toolCall,
        error: await this.params.toolContentTooLargeError(ir, tokens, model),
      };
    }
    return ir;
  }

  private async runToolBatch(
    inspection: Extract<HistoryInspection<A>, { action: "run-tools" }>,
    runtimeData: RuntimeData<A, Provider>,
  ): Promise<Result<null, "aborted">> {
    const { location } = inspection;
    const tools = arcTools<A>(location.agent, runtimeData.tools);
    const toolCalls = inspection.pendingCalls;
    const owner = this.ownership.lease();
    const signal = combineSignals([this.params.abortSignal, this.turnController.signal]);
    await this.setArcMode(location, {
      mode: "tool-call",
      toolCalls,
      control: this.runningControl(),
    });

    const skipPending = async (reason: string) => {
      const current = this.inspect();
      if (current.location.history !== location.history) return;
      for (const toolCall of current.pendingCalls) {
        await owner.ifOwner(async () => {
          await this.appendIr(location, { role: "tool-skip-output", toolCall, reason });
        });
      }
    };
    let current: HistoryInspection<A> = inspection;
    let skipReason: string | null = null;
    let steering: UserMessage["content"] | null = null;
    let aborted = false;

    try {
      while (current.action === "run-tools" && current.location.history === location.history) {
        const toolCall = current.pendingCalls[0];
        if (this.permissionGate != null) {
          await this.setArcMode(location, {
            mode: "tool-call-permission",
            toolCalls,
            toolCall,
            control: this.runningControl(),
          });
          const decision = await waitForPermissionDecision(this.permissionGate, toolCall, signal);
          if (!decision.success) {
            skipReason = ABORTED_TOOL_SKIP_REASON;
            aborted = true;
            break;
          }
          if (decision.data.decision === "reject") {
            await owner.ifOwner(async () => {
              await this.appendIr(location, { role: "tool-reject", toolCall });
            });
            skipReason = REJECTED_TOOL_SKIP_REASON;
            steering = decision.data.steering;
            break;
          }
        }

        if (signal.aborted) {
          skipReason = ABORTED_TOOL_SKIP_REASON;
          aborted = true;
          break;
        }
        await this.setArcMode(location, {
          mode: "running-tool",
          toolCalls,
          toolCall,
          control: this.runningControl(),
        });
        const result = await this.runTool(current, signal, tools, runtimeData.model);
        await owner.ifOwner(async () => {
          await this.appendIr(location, result);
        });
        if (signal.aborted) {
          skipReason = ABORTED_TOOL_SKIP_REASON;
          aborted = true;
          break;
        }
        current = this.inspect();
      }
    } catch (e) {
      if (this.params.abortSignal.aborted) return err("aborted");
      await skipPending(FAILED_TOOL_SKIP_REASON);
      throw e;
    }

    if (skipReason != null) await skipPending(skipReason);
    if (steering != null) {
      await owner.ifOwner(async () => {
        await this.appendIr(location, { role: "user", content: steering });
      });
    }
    if (aborted) return err("aborted");
    return ok(null);
  }
}
