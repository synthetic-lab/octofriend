import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { TOOL_BUILDER } from "../tool-def.ts";
import type { LspToolData } from "../../lsp/detect.ts";
import { ok } from "../../result.ts";
import { formatCallHierarchy } from "../../lsp/client.ts";
import {
  runLspPositionQuery,
  getLspExtensionsComment,
  LineSchema,
  CharSchema,
} from "../../lsp/lsp-common.ts";
import { getUsableLspExtensions } from "../../lsp/detect.ts";

export const lspIncomingCallsTool = TOOL_BUILDER.withData<LspToolData>().dynamicDefineTool(
  async function ({ signal, transport, data }) {
    const extensions = await getUsableLspExtensions(signal, transport.cwd, data, transport);
    if (extensions.size === 0) return null;

    const description = `Find all callers of a symbol at the given position. ${getLspExtensionsComment(extensions)}`;

    return TOOL_BUILDER.withData<LspToolData>()
      .declare({
        name: "lsp-incoming-calls",
        description,
        ArgumentsSchema: t.subtype({
          filePath: t.str.comment("Path to the file to query"),
          line: LineSchema,
          character: CharSchema,
        }),
      })
      .define(async () => ({
        async run({ signal, toolCall }) {
          const output = await runLspPositionQuery(
            signal,
            transport,
            data,
            toolCall.parsed.arguments,
            "incoming calls",
            (client, filePath, line, character) =>
              client.getIncomingCalls(filePath, line, character),
            (calls, filePath, line, character) =>
              `Incoming calls to symbol at ${filePath}:${line}:${character}:\n${formatCallHierarchy(calls, "incoming")}`,
          );
          if (!output.success) return output;
          return ok({
            type: "output",
            content: [{ type: "text", content: output.data.content }],
          });
        },
      }));
  },
);

export const toolkit = {
  tools: { "lsp-incoming-calls": lspIncomingCallsTool },
} satisfies AgentToolkit;
