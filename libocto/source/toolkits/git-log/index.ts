import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { err } from "../../result.ts";
import { gitPaths, isGitRevision, runGit } from "../git.ts";
import { TOOL_BUILDER } from "../tool-def.ts";

export const gitLogTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "git-log",
    description:
      "List recent commits with short IDs, dates and subjects. Use git-show to inspect a commit.",
    ArgumentsSchema: t.subtype({
      head: t.optional(t.str.comment("Start history at this revision. Defaults to HEAD.")),
      base: t.optional(
        t.str.comment("Exclude commits reachable from this revision, as in base..head."),
      ),
      limit: t.optional(t.num.comment("Maximum commits to return, from 1 to 100. Defaults to 20.")),
      pathFilters: gitPaths,
    }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      const { head = "HEAD", base, limit = 20, pathFilters } = toolCall.parsed.arguments;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return err("Choose a commit limit between 1 and 100.");
      }
      if (!isGitRevision(head) || (base !== undefined && !isGitRevision(base))) {
        return err("Supply individual Git revisions in base and head.");
      }
      const range = base === undefined ? `${head}^{commit}` : `${base}^{commit}..${head}^{commit}`;
      return runGit(
        signal,
        transport,
        [
          "log",
          "--no-color", // Return plain text without terminal color codes.
          "--no-show-signature", // Hide digital-signature verification details.
          "--no-notes", // Hide extra notes attached to commits.
          "--format=%h %as %s", // Show each commit as short ID, author date, and title.
          `--max-count=${limit}`, // Return at most the requested number of commits.
          range,
        ],
        pathFilters,
      );
    },
  }));

export const toolkit = {
  tools: { "git-log": gitLogTool },
} satisfies AgentToolkit;
