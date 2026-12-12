import { t } from "structural";
import type { Content } from "../llm-ir.ts";
import { err, ok, type Result } from "../result.ts";
import type { Transport } from "../transport.ts";
import { USER_ABORTED_ERROR_MESSAGE } from "./common.ts";

export const gitPaths = t.optional(
  t
    .array(t.str)
    .comment("Limit output to these literal file or directory paths relative to the workspace."),
);

export const gitPatchOptions = [
  "--no-color", // Return plain text without terminal color codes.
  "--no-ext-diff", // Use Git's built-in comparison instead of a custom program.
  "--no-textconv", // Compare original contents without running conversion programs.
] as const;

export function isGitRevision(ref: string) {
  return ref.length > 0 && !ref.startsWith("-") && !ref.includes(":") && !ref.includes("..");
}

export async function runGit(
  signal: AbortSignal,
  transport: Transport,
  args: ["status" | "diff" | "log" | "show", ...string[]],
  paths: string[] | undefined,
): Promise<Result<Content & { type: "output" }, string>> {
  if (signal.aborted) return err(USER_ABORTED_ERROR_MESSAGE);
  const argv = [
    "--no-pager", // Print directly instead of opening an interactive viewer.
    "--no-optional-locks", // Avoid blocking other Git commands with optional file locks.
    "--literal-pathspecs", // Treat path filters as exact names, not wildcard patterns.
    "-c", // Apply a one-time configuration setting.
    "core.fsmonitor=false", // Do not use a filesystem watcher for this command.
    ...args,
    "--", // Read subsequent arguments as paths, not options or revisions.
    ...(paths ?? []),
  ];
  if (argv.some(arg => arg.includes("\0")))
    return err("Git arguments cannot contain NUL characters.");

  return new Promise(resolve => {
    transport.execFile(
      "git",
      argv,
      { signal, timeout: 30_000, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          resolve(err(USER_ABORTED_ERROR_MESSAGE));
        } else if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve(
            err(
              "Git output exceeded 64 KiB. Narrow the paths or history range, or use a path-scoped git-diff for a large commit.",
            ),
          );
        } else if (error) {
          resolve(err((stderr.trim() || error.message).slice(0, 4096)));
        } else if (stdout.includes("\0")) {
          resolve(err("Git returned binary content. Request a text file or a patch instead."));
        } else {
          const empty = args[0] === "log" ? "No matching commits." : "No changes.";
          const content = args[0] === "show" ? stdout : stdout || empty;
          resolve(ok({ type: "output", content: [{ type: "text", content }] }));
        }
      },
    );
  });
}
