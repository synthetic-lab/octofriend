import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { gitPaths, runGit } from "../git.ts";
import { TOOL_BUILDER } from "../tool-def.ts";

export const gitStatusTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-status",
    description: `
Show the current branch and changed files in Git porcelain format. The first column shows
staged changes, the second shows unstaged changes, and ?? marks untracked files. Path filters are
relative to the repository root. Use git-diff to inspect tracked changes.
`.trim(),
    ArgumentsSchema: t.subtype({ pathFilters: gitPaths }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      return runGit(
        signal,
        transport,
        [
          "status",
          "--porcelain=v1", // Use a stable, machine-readable change list.
          "--branch", // Include the current branch name and tracking information.
          "--untracked-files=all", // List every untracked file, including inside new directories.
        ],
        toolCall.parsed.arguments.pathFilters,
      );
    },
  }));

export const toolkit = {
  tools: { "git-status": gitStatusTool },
} satisfies AgentToolkit;
