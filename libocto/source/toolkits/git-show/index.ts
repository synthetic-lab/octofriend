import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { err } from "../../result.ts";
import { gitPatchOptions, gitPaths, isGitRevision, runGit } from "../git.ts";
import { TOOL_BUILDER } from "../tool-def.ts";

export const gitShowTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-show",
    description:
      "Read a commit message and patch, or read one file as it existed at that revision. Use this for a single commit review.",
    ArgumentsSchema: t.subtype({
      revision: t.optional(t.str.comment("Commit ID, branch or tag. Defaults to HEAD.")),
      pathFilters: gitPaths,
      filePath: t.optional(
        t.str.comment(
          "Show the file contents at this repository-relative path instead of a patch. Omit pathFilters.",
        ),
      ),
    }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      const { revision = "HEAD", filePath, pathFilters } = toolCall.parsed.arguments;
      if (!isGitRevision(revision)) return err("Supply a single Git revision.");
      if (filePath !== undefined && (!filePath || pathFilters !== undefined)) {
        return err("Supply one filePath for file contents or pathFilters for a scoped patch.");
      }
      const commit = `${revision}^{commit}`;
      return runGit(
        signal,
        transport,
        [
          "show",
          ...gitPatchOptions,
          "--no-show-signature", // Hide digital-signature verification details.
          "--no-notes", // Hide extra notes attached to commits.
          "--format=medium", // Use Git's standard author, date, and message format.
          filePath === undefined ? commit : `${commit}:${filePath}`,
        ],
        pathFilters,
      );
    },
  }));

export const toolkit = {
  tools: { "git-show": gitShowTool },
} satisfies AgentToolkit;
