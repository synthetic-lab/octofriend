import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { err } from "../../result.ts";
import { gitPatchOptions, gitPaths, isGitRevision, runGit } from "../git.ts";
import { TOOL_BUILDER } from "../tool-def.ts";

export const gitDiffTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-diff",
    description: `
Read a Git patch. For a commit review, supply base and head (for example, HEAD^ and HEAD).
For uncommitted work, omit both base and head to see unstaged edits, or set staged to true to
see the staged patch. Use git-status to find untracked files and read them separately.
`.trim(),
    ArgumentsSchema: t.subtype({
      base: t.optional(
        t.str.comment("Starting revision. Use HEAD alone for all tracked working-tree changes."),
      ),
      head: t.optional(t.str.comment("Ending revision to compare against base. Requires base.")),
      staged: t.optional(
        t.bool.comment("Compare the index against base or HEAD. Omit head in this mode."),
      ),
      pathFilters: gitPaths,
    }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      const { base, head, staged, pathFilters } = toolCall.parsed.arguments;
      if (head !== undefined && (base === undefined || staged)) {
        return err("Supply both base and head for a revision comparison and omit staged.");
      }
      const revisions: string[] = [];
      for (const ref of [base, head]) {
        if (ref === undefined) continue;
        if (!isGitRevision(ref)) return err("Expected a Git revision such as HEAD or a commit ID.");
        revisions.push(`${ref}^{commit}`);
      }
      return runGit(
        signal,
        transport,
        [
          "diff",
          "--patch", // Show added and removed lines with nearby context.
          ...gitPatchOptions,
          ...(staged ? ["--cached"] : []), // Show changes marked for committing, not unstaged edits.
          ...revisions,
        ],
        pathFilters,
      );
    },
  }));

export const toolkit = {
  tools: { "git-diff": gitDiffTool },
} satisfies AgentToolkit;
