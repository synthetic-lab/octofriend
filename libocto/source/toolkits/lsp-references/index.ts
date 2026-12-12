import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { TOOL_BUILDER } from "../tool-def.ts";
import type { LspToolData } from "../../lsp/detect.ts";
import { ok } from "../../result.ts";
import { formatLocations } from "../../lsp/client.ts";
import {
  runLspPositionQuery,
  getLspExtensionsComment,
  LineSchema,
  CharSchema,
} from "../../lsp/lsp-common.ts";
import { getUsableLspExtensions } from "../../lsp/detect.ts";

export const lspReferencesTool = TOOL_BUILDER.withData<LspToolData>().dynamicDefineTool(
  async function ({ signal, transport, data }) {
    const extensions = await getUsableLspExtensions(signal, transport.cwd, data, transport);
    if (extensions.size === 0) return null;

    const description = `Find all references to a symbol at the given position. ${getLspExtensionsComment(extensions)}`;

    return TOOL_BUILDER.withData<LspToolData>()
      .declare({
        name: "lsp-references",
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
            "references",
            (client, filePath, line, character) => client.getReferences(filePath, line, character),
            (refs, filePath, line, character) =>
              `References for symbol at ${filePath}:${line}:${character}:\n${formatLocations(refs)}`,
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
  tools: { "lsp-references": lspReferencesTool },
} satisfies AgentToolkit;
