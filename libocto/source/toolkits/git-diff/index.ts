import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { err } from "../../result.ts";
import { gitPatchOptions, gitPaths, isGitRevision, runGit } from "../git.ts";
import { TOOL_BUILDER } from "../tool-def.ts";

const diffArgs = [
  "diff",
  "--patch", // Show added and removed lines with nearby context.
  ...gitPatchOptions,
] as const;

export const gitDiffWorkingTreeTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-diff-working-tree",
    description:
      "Read unstaged changes to tracked files relative to the index. For all uncommitted tracked changes, also use git-diff-staged.",
    ArgumentsSchema: t.subtype({ pathFilters: gitPaths }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      return runGit(signal, transport, diffArgs, toolCall.parsed.arguments.pathFilters);
    },
  }));

export const gitDiffStagedTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-diff-staged",
    description: "Read changes staged for the next commit by comparing the index to HEAD.",
    ArgumentsSchema: t.subtype({ pathFilters: gitPaths }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      return runGit(
        signal,
        transport,
        [
          ...diffArgs,
          "--cached", // Show changes marked for committing, not unstaged edits.
        ],
        toolCall.parsed.arguments.pathFilters,
      );
    },
  }));

export const gitDiffRevisionsTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-diff-revisions",
    description:
      'Read changes between two Git revisions. To review the latest commit, use base "HEAD^" and head "HEAD".',
    ArgumentsSchema: t.subtype({
      base: t.str.comment("Starting revision, such as a commit ID, branch, or tag."),
      head: t.str.comment("Ending revision to compare against base."),
      pathFilters: gitPaths,
    }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      const { base, head, pathFilters } = toolCall.parsed.arguments;
      if (!isGitRevision(base) || !isGitRevision(head)) {
        return err("Use a single Git revision for each of base and head.");
      }
      return runGit(
        signal,
        transport,
        [...diffArgs, `${base}^{commit}`, `${head}^{commit}`],
        pathFilters,
      );
    },
  }));

export const toolkit = {
  tools: {
    "git-diff-working-tree": gitDiffWorkingTreeTool,
    "git-diff-staged": gitDiffStagedTool,
    "git-diff-revisions": gitDiffRevisionsTool,
  },
} satisfies AgentToolkit;
