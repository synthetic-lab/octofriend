import type { ChildProcess, ExecFileException, StdioOptions } from "child_process";
import { EventEmitter } from "events";
import type { Readable, Writable } from "stream";
import { quote } from "shell-quote";
import { type Result, ok, err, errorToString } from "./result.ts";
import type { BackgroundProcess, BackgroundProcessManager } from "./background-process.ts";

export type ProcessSpawnOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  detached?: boolean;
  timeout?: number;
  surviveAfterOctoExit?: boolean;
};

export type ProcessExecFileOptions = {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeout?: number;
  maxBuffer?: number;
};
export type ProcessExecFileCallback = (
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
) => void;

export type TransportProcessEvents = {
  error: [error: Error];
  spawn: [];
  exit: [code: number | null, signal: NodeJS.Signals | null];
  close: [code: number | null, signal: NodeJS.Signals | null];
};

export type TransportProcessOptions = {
  detached?: boolean;
  surviveAfterOctoExit?: boolean;
};

export class TransportProcess extends EventEmitter<TransportProcessEvents> {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly surviveAfterOctoExit: boolean;
  // Unlike the close event, this also waits for any pending process-group escalation.
  readonly processClosedPromise: Promise<void>;
  private readonly processClosed: Promise<void>;
  private finished = false;
  private termination?: Promise<void>;
  private escalationTimer?: ReturnType<typeof setTimeout>;
  private finishEscalation?: () => void;

  constructor(
    private readonly childProcess: ChildProcess,
    private readonly options: TransportProcessOptions,
  ) {
    super();
    this.stdin = childProcess.stdin;
    this.stdout = childProcess.stdout;
    this.stderr = childProcess.stderr;
    this.surviveAfterOctoExit = options.surviveAfterOctoExit === true;
    this.processClosed = new Promise(resolve => {
      childProcess.once("close", () => {
        this.finished = true;
        resolve();
      });
    });
    this.processClosedPromise = this.processClosed.then(async () => {
      let termination: Promise<void> | undefined;
      do {
        termination = this.termination;
        await termination;
      } while (termination !== this.termination);
    });
    childProcess.on("error", error => this.emit("error", error));
    childProcess.on("spawn", () => this.emit("spawn"));
    childProcess.on("exit", (code, signal) => this.emit("exit", code, signal));
    childProcess.on("close", (code, signal) => this.emit("close", code, signal));
  }

  get pid(): number | undefined {
    return this.childProcess.pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.options.detached && this.pid != null) {
      try {
        return process.kill(-this.pid, signal);
      } catch {}
    }
    if (this.finished) return false;
    try {
      return this.childProcess.kill(signal);
    } catch {
      return false;
    }
  }

  unref(): void {
    this.childProcess.unref();
  }

  terminate(options: { graceMs?: number } = {}): Promise<void> {
    if (this.finished && !this.termination) return this.processClosedPromise;
    if (options.graceMs === 0) {
      clearTimeout(this.escalationTimer);
      this.finishEscalation?.();
      this.kill("SIGKILL");
      this.termination = this.processClosed;
      return this.termination;
    }
    if (this.termination) return this.termination;
    this.kill("SIGTERM");
    const escalated = new Promise<void>(resolve => {
      this.finishEscalation = resolve;
      this.escalationTimer = setTimeout(() => {
        this.kill("SIGKILL");
        resolve();
      }, options.graceMs ?? 1000);
      // A detached group's descendants can outlive its leader and its stdio streams.
      if (!this.options.detached) this.escalationTimer.unref();
    });
    this.termination = Promise.all([
      this.processClosed,
      this.options.detached ? escalated : Promise.resolve(),
    ]).then(() => {
      clearTimeout(this.escalationTimer);
      this.finishEscalation?.();
    });
    return this.termination;
  }
}

// Memory bound for a process's captured output: past this, the process is killed and its
// output discarded. This is NOT an LLM-context cap — anything embedded in an error payload
// is truncated to MAX_COMMAND_FAILURE_OUTPUT_LENGTH instead.
export const MAX_SHELL_OUTPUT_MEMORY_LIMIT = 100_000_000;

// The widest a single UTF-8 character can be, in bytes. Failure payloads cap captured output
// at 100k of the widest possible characters, so a failing command can't blow model context
// with unbounded output (the memory bound above would otherwise allow ~100MB into an error).
export const MAX_UTF8_CHAR_SIZE = 4;
export const MAX_COMMAND_FAILURE_OUTPUT_LENGTH = MAX_UTF8_CHAR_SIZE * 100_000;

export function truncateCommandFailureOutput(output: string): string {
  if (output.length <= MAX_COMMAND_FAILURE_OUTPUT_LENGTH) return output;
  const truncated = output.length - MAX_COMMAND_FAILURE_OUTPUT_LENGTH;
  return `${output.slice(0, MAX_COMMAND_FAILURE_OUTPUT_LENGTH)}\n[...truncated ${truncated} characters]`;
}

export class ShellOutput {
  private readonly chunks: string[] = [];
  private length = 0;
  private exceededLimit = false;
  private drainedChunkCount = 0;

  constructor(maxLength = MAX_SHELL_OUTPUT_MEMORY_LIMIT) {
    if (!Number.isSafeInteger(maxLength) || maxLength < 1) {
      throw new RangeError("maxLength must be a positive safe integer");
    }
    this.maxLength = maxLength;
  }

  private readonly maxLength: number;

  append(chunk: string | Buffer): boolean {
    if (this.exceededLimit) return false;
    const value = chunk.toString();
    if (value.length > this.maxLength - this.length) {
      this.exceededLimit = true;
      this.chunks.length = 0;
      this.length = 0;
      this.drainedChunkCount = 0;
      return false;
    }
    this.chunks.push(value);
    this.length += value.length;
    return true;
  }

  getOutput(): string | null {
    if (this.exceededLimit) return null;
    return this.chunks.join("");
  }

  hasUndrainedOutput(): boolean {
    return !this.exceededLimit && this.drainedChunkCount < this.chunks.length;
  }

  drainNewOutput(): string {
    if (this.exceededLimit || this.drainedChunkCount >= this.chunks.length) return "";
    const output = this.chunks.slice(this.drainedChunkCount).join("");
    this.drainedChunkCount = this.chunks.length;
    return output;
  }
}

export type BackgroundShellOptions = {
  command: string;
  label: string;
  signal: AbortSignal;
  backgroundProcessManager: BackgroundProcessManager;
};

export type FsWatcher = {
  close(): Promise<void>;
};

export interface Transport {
  readonly cwd: string;
  readonly commandShell: string;
  backgroundShell(options: BackgroundShellOptions): Result<BackgroundProcess, TransportError>;
  watchFile(
    signal: AbortSignal,
    path: string,
    onEvent: () => void,
  ): Promise<Result<FsWatcher, string>>;
  spawn(command: string, args: readonly string[], options: ProcessSpawnOptions): TransportProcess;
  execFile(
    file: string,
    args: readonly string[],
    options: ProcessExecFileOptions,
    callback: ProcessExecFileCallback | undefined,
  ): TransportProcess;
  writeFile: (signal: AbortSignal, file: string, contents: string) => Promise<Result<null, string>>;
  readFile(signal: AbortSignal, file: string, encoding: "utf8"): Promise<Result<string, string>>;
  readFile(
    signal: AbortSignal,
    file: string,
    encoding: "buffer",
  ): Promise<Result<Uint8Array, string>>;
  // Returns ok(false) only when the file genuinely doesn't exist; permission errors and
  // transport failures come back as errors rather than being silently treated as "missing".
  pathExists: (signal: AbortSignal, file: string) => Promise<Result<boolean, string>>;
  isDirectory: (signal: AbortSignal, file: string) => Promise<Result<boolean, string>>;
  mkdir: (signal: AbortSignal, dirpath: string) => Promise<Result<null, string>>;
  readdir: (
    signal: AbortSignal,
    dirpath: string,
  ) => Promise<
    Result<
      Array<{
        entry: string;
        isDirectory: boolean;
      }>,
      string
    >
  >;
  modTime: (signal: AbortSignal, file: string) => Promise<Result<number, string>>;
  resolvePath: (signal: AbortSignal, path: string) => Promise<Result<string, string>>;
  shell: (
    signal: AbortSignal,
    command: string,
    timeout: number,
  ) => Promise<Result<string, TransportError>>;
  close: () => Promise<void>;
}

const EXCLUDED_DIRS = [
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  "dist",
  "build",
  "out",
  ".next",
  "target",
  "bin",
  "obj",
  ".turbo",
  ".output",
  "__pycache__",
  ".pytest_cache",
  ".cache",
  "bower_components",
  ".pnpm-store",
  "vendor",
  ".npm",
  ".sst",
  ".webkit-cache",
  "mypy_cache",
  ".history",
  ".gradle",
];

export async function findFiles(
  signal: AbortSignal,
  transport: Transport,
  options: {
    path?: string; // The directory to search from (defaults to transport.cwd)
    includeName?: string; // -name pattern (e.g. "*.js")
    includePath?: string; // -path pattern (e.g. "*/test/*")
    excludeName?: string; // ! -name pattern
    excludePath?: string; // ! -path pattern
    caseInsensitive?: boolean; // use -iname instead of -name
    type?: "f" | "d"; // -type f or -type d
    maxDepth?: number; // -maxdepth N
    maxResults?: number; // cap output count
  } = {},
): Promise<Result<string[], TransportError>> {
  const cwd = options.path || transport.cwd;

  // Build find command with directory pruning
  const pruneArgs = EXCLUDED_DIRS.map(d => `-name ${quote([d])} -prune`).join(" -o ");

  // Build safe find predicates with proper shell escaping
  const predicates: string[] = [];

  if (
    options.maxDepth !== undefined &&
    Number.isInteger(options.maxDepth) &&
    options.maxDepth >= 0
  ) {
    predicates.push(`-maxdepth ${options.maxDepth}`);
  }

  if (options.includeName !== undefined) {
    const nameFlag = options.caseInsensitive ? "-iname" : "-name";
    predicates.push(`${nameFlag} ${quote([options.includeName])}`);
  }

  if (options.includePath !== undefined) {
    predicates.push(`-path ${quote([options.includePath])}`);
  }

  if (options.excludeName !== undefined) {
    predicates.push(`! -name ${quote([options.excludeName])}`);
  }

  if (options.excludePath !== undefined) {
    predicates.push(`! -path ${quote([options.excludePath])}`);
  }

  if (options.type === "f" || options.type === "d") {
    predicates.push(`-type ${options.type}`);
  } else {
    // Default to -type f if no type specified
    predicates.push("-type f");
  }

  const findCmd = `find ${quote([cwd])} ${pruneArgs} -o ${predicates.join(" ")} -print`;

  const output = await transport.shell(signal, findCmd, 30000);
  if (!output.success) return output;

  // Parse output and make paths relative to cwd
  let results = output.data
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(fullPath => {
      if (fullPath.startsWith(cwd + "/")) {
        return fullPath.slice(cwd.length + 1);
      }
      if (fullPath === cwd) {
        return ".";
      }
      return fullPath;
    });

  if (options.maxResults !== undefined && options.maxResults > 0) {
    results = results.slice(0, options.maxResults);
  }

  return ok(results);
}

export class TransportError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = this.constructor.name;
  }
}
export class CommandFailedError extends TransportError {
  exitCode?: number;
  constructor(msg: string, exitCode?: number) {
    super(msg);
    this.exitCode = exitCode;
  }
}
export class AbortError extends TransportError {
  constructor() {
    super("Aborted");
  }
}

export async function getEnvVar(
  signal: AbortSignal,
  transport: Transport,
  envVarName: string,
  timeout: number,
): Promise<Result<string, TransportError>> {
  const output = await transport.shell(signal, "echo $" + envVarName, timeout);
  return output.map(o => o.replace(/\n$/, ""));
}

const KILL_GRACE_MS = 500;

export async function runShell(
  transport: Transport,
  signal: AbortSignal,
  cmd: string,
  timeout: number,
): Promise<Result<string, TransportError>> {
  if (signal.aborted) return err(new AbortError());
  return new Promise<Result<string, TransportError>>(resolve => {
    let shellProcess: TransportProcess;
    try {
      shellProcess = transport.spawn(transport.commandShell, ["-c", cmd], {
        cwd: transport.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      resolve(err(new CommandFailedError(`Command failed: ${errorToString(e)}`)));
      return;
    }
    if (!shellProcess.stdout || !shellProcess.stderr) {
      resolve(err(new CommandFailedError("Failed to spawn shell process with piped stdio")));
      return;
    }

    const output = new ShellOutput();
    let aborted = false;
    let timedOut = false;
    let killed = false;

    function killGroup() {
      if (killed) return;
      killed = true;
      shellProcess.terminate({ graceMs: KILL_GRACE_MS });
    }

    function onAbort() {
      aborted = true;
      killGroup();
    }

    function cleanup() {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(timeoutHandler);
    }

    const timeoutHandler = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeout);

    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort);

    shellProcess.stdout.on("data", data => {
      if (!output.append(data)) killGroup();
    });

    shellProcess.stderr.on("data", data => {
      if (!output.append(data)) killGroup();
    });

    shellProcess.on("close", code => {
      cleanup();
      if (aborted) {
        resolve(err(new AbortError()));
        return;
      }
      const commandOutput = output.getOutput();
      if (commandOutput == null) {
        resolve(
          err(
            new CommandFailedError(
              `Command output exceeded the ${MAX_SHELL_OUTPUT_MEMORY_LIMIT} character memory limit and was terminated.`,
            ),
          ),
        );
        return;
      }
      if (timedOut) {
        resolve(
          err(
            new CommandFailedError(
              `Command timed out.
output: ${truncateCommandFailureOutput(commandOutput)}`,
            ),
          ),
        );
        return;
      }
      if (code === 0) {
        resolve(ok(commandOutput));
      } else {
        resolve(
          err(
            code == null
              ? new CommandFailedError(
                  `Command killed by signal.
output: ${truncateCommandFailureOutput(commandOutput)}`,
                )
              : new CommandFailedError(
                  `Command exited with code: ${code}
output: ${truncateCommandFailureOutput(commandOutput)}`,
                  code,
                ),
          ),
        );
      }
    });

    shellProcess.on("error", e => {
      cleanup();
      if (aborted) {
        resolve(err(new AbortError()));
        return;
      }
      resolve(err(new CommandFailedError(`Command failed: ${e.message}`)));
    });
  });
}

export function runBackgroundShell(
  transport: Transport,
  { command, label, signal, backgroundProcessManager }: BackgroundShellOptions,
): Result<BackgroundProcess, TransportError> {
  if (signal.aborted) return err(new AbortError());
  let process: TransportProcess;
  try {
    process = transport.spawn(transport.commandShell, ["-c", command], {
      cwd: transport.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
  } catch (error) {
    return err(
      new CommandFailedError(`Failed to spawn background process: ${errorToString(error)}`),
    );
  }
  return ok(backgroundProcessManager.track(process, label, command));
}

const WATCH_FILE_POLL_INTERVAL_MS = 5_000;

export function createPollingFileWatcher(
  transport: Transport,
  signal: AbortSignal,
  file: string,
  onEvent: () => void,
  intervalMs = WATCH_FILE_POLL_INTERVAL_MS,
): FsWatcher {
  let closed = false;
  let ticking = false;
  // Undefined means the baseline hasn't been established. The first observed state is treated
  // as the baseline — steady-state files don't fire an event at watcher creation, while every
  // transition afterwards (created, deleted, or mtime-changed) fires.
  let lastModified: number | null | undefined = undefined;
  const tick = () => {
    if (ticking) return;
    ticking = true;
    void transport
      .modTime(signal, file)
      .then(modified => {
        if (closed) return;
        const current = modified.success ? modified.data : null;
        if (lastModified !== undefined && current !== lastModified) onEvent();
        lastModified = current;
      })
      .finally(() => {
        ticking = false;
      });
  };
  const timer = setInterval(tick, intervalMs);
  // A polling watcher must not keep the process alive on its own.
  timer.unref();
  // Establish the baseline immediately so a file already present at watcher creation doesn't
  // fire a spurious event, and a file created right after still registers as a transition.
  tick();
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
  };
  if (signal.aborted) void close();
  else signal.addEventListener("abort", () => void close(), { once: true });
  return { close };
}
