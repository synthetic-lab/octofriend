import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { USER_ABORTED_ERROR_MESSAGE } from "../common.ts";
import { TOOL_BUILDER } from "../tool-def.ts";
import { AbortError } from "../../transport.ts";
import { ok, err } from "../../result.ts";

export const shellTool = TOOL_BUILDER.withData<{}>()
  .declare({
    name: "shell",
    description: `
Runs a shell command in the cwd. This tool uses /bin/sh. Do NOT use bash-isms; they won't work.
Only use POSIX-compliant shell.

The shell command is run as a subshell, not connected to a PTY, so don't run interactive commands:
only run commands that will work headless.

Do NOT attempt to pipe echo, printf, etc commands to work around this. If it's interactive, either
figure out a non-interactive variant to run instead, or if that's impossible, as a last resort you
can ask the user to run the command, explaining that it's interactive.

Often interactive commands provide flags to run them non-interactively. Prefer those flags.
`.trim(),
    ArgumentsSchema: t.subtype({
      timeout: t.num.comment(
        "A timeout for the command, in milliseconds. Be generous. You MUST specify this.",
      ),
      cmd: t.str.comment("The command to run"),
    }),
  })
  .define(async () => ({
    async run({ signal, transport, toolCall }) {
      const { cmd, timeout } = toolCall.parsed.arguments;
      const result = await transport.shell(signal, cmd, timeout);
      if (!result.success) {
        if (result.error instanceof AbortError) return err(USER_ABORTED_ERROR_MESSAGE);
        return err(result.error.message);
      }
      return ok({
        type: "output",
        content: [{ type: "text", content: result.data }],
      });
    },
  }));

export const toolkit = {
  tools: { shell: shellTool },
} satisfies AgentToolkit;
