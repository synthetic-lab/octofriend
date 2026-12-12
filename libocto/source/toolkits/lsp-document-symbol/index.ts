import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { TOOL_BUILDER } from "../tool-def.ts";
import type { LspToolData } from "../../lsp/detect.ts";
import { ok } from "../../result.ts";
import { formatDocumentSymbols } from "../../lsp/client.ts";
import { runLspFileQuery, getLspExtensionsComment } from "../../lsp/lsp-common.ts";
import { getUsableLspExtensions } from "../../lsp/detect.ts";

export const lspDocumentSymbolTool = TOOL_BUILDER.withData<LspToolData>().dynamicDefineTool(
  async function ({ signal, transport, data }) {
    const extensions = await getUsableLspExtensions(signal, transport.cwd, data, transport);
    if (extensions.size === 0) return null;

    const description = `List all symbols (functions, classes, variables, etc.) in a file. ${getLspExtensionsComment(extensions)}`;

    return TOOL_BUILDER.withData<LspToolData>()
      .declare({
        name: "lsp-document-symbol",
        description,
        ArgumentsSchema: t.subtype({
          filePath: t.str.comment("Path to the file to query"),
        }),
      })
      .define(async () => ({
        async run({ signal, toolCall }) {
          const output = await runLspFileQuery(
            signal,
            transport,
            data,
            toolCall.parsed.arguments,
            "document symbol",
            (client, filePath) => client.getDocumentSymbols(filePath),
            (symbols, filePath) => `Symbols in ${filePath}:\n${formatDocumentSymbols(symbols)}`,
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
  tools: { "lsp-document-symbol": lspDocumentSymbolTool },
} satisfies AgentToolkit;
