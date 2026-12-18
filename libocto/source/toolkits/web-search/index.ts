import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { TOOL_BUILDER } from "../tool-def.ts";
import { ok, attempt } from "../../result.ts";

export type SearchResult = {
  url: string;
  title?: string | null;
  highlights: string[];
  published?: string | null;
};

export type WebSearch = (query: string, signal: AbortSignal) => Promise<SearchResult[]>;

export type WebSearchData = {
  search: WebSearch | null;
};

export const webSearchTool = TOOL_BUILDER.withData<WebSearchData>()
  .declare({
    name: "web-search",
    description: `
Searches the web. Use this to find information you're not sure about, to look up documentation,
or to find data that was created after your training knowledge date cutoff.
`.trim(),
    ArgumentsSchema: t.subtype({
      query: t.str.comment("The search query"),
    }),
  })
  .define(async ({ data }) => {
    const search = data.search;
    if (search == null) return null;

    return {
      async run({ signal, toolCall }) {
        const query = toolCall.parsed.arguments.query;
        return attempt(`Web search failed: ${query}`, async () => {
          const results = await search(query, signal);
          const content = results.map(entry => JSON.stringify(entry)).join("\n");
          return ok({
            type: "output",
            content: [{ type: "text", content }],
          });
        });
      },
    };
  });

export const toolkit = {
  tools: { "web-search": webSearchTool },
} satisfies AgentToolkit;
