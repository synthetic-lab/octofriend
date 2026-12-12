import { describe, expect, it } from "bun:test";
import { withMock } from "antipattern";
import { MockTransport } from "libocto/testing";
import * as webSearch from "../web-search/index.ts";
import webResearchTool from "./web-research-tool.ts";
import { defaultCountTokens } from "../../execution.ts";
import { fetcher } from "../../fetch.ts";

function args(searchConfig: { url: string; key: string } | null) {
  return {
    signal: new AbortController().signal,
    transport: new MockTransport({}),
    model: {
      provider: null,
      model: "test-model",
      contextWindow: 100_000,
      modalities: null,
      countTokens: defaultCountTokens,
    },
    data: { searchConfig },
  };
}

describe("web tool search data", () => {
  it("disables both tools when resolved search configuration is null", async () => {
    expect(await webSearch.webSearchTool(args(null))).toBeNull();
    expect(await webResearchTool(args(null))).toBeNull();
  });

  it("enables both tools from directly resolved search configuration", async () => {
    const searchConfig = { url: "https://search.example", key: "secret" };
    expect(await webSearch.webSearchTool(args(searchConfig))).not.toBeNull();
    expect(await webResearchTool(args(searchConfig))).not.toBeNull();
  });
});

describe("web-search tool", () => {
  it("returns an error with status and body for non-OK responses", async () => {
    const searchConfig = { url: "https://search.example", key: "secret" };
    const toolArgs = args(searchConfig);
    const tool = await webSearch.webSearchTool(toolArgs);
    if (!tool) throw new Error("web-search tool did not load");
    await withMock(
      fetcher,
      "fetch",
      async () => new Response("upstream unavailable\ntry again", { status: 503 }),
      async () => {
        const result = await tool.run({
          ...toolArgs,
          toolCall: {
            toolCallId: "test-call",
            original: { name: "web-search" as const, arguments: { query: "test query" } },
            parsed: { name: "web-search" as const, arguments: { query: "test query" } },
          },
        });
        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.error).toContain("503");
        expect(result.error).toContain("upstream unavailable");
      },
    );
  });

  it("returns output content for OK responses", async () => {
    const searchConfig = { url: "https://search.example", key: "secret" };
    const toolArgs = args(searchConfig);
    const tool = await webSearch.webSearchTool(toolArgs);
    if (!tool) throw new Error("web-search tool did not load");
    const entry = { url: "https://example.com", title: "Example", highlights: ["hello"] };
    await withMock(
      fetcher,
      "fetch",
      async () =>
        new Response(JSON.stringify({ results: [entry] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      async () => {
        const result = await tool.run({
          ...toolArgs,
          toolCall: {
            toolCallId: "test-call",
            original: { name: "web-search" as const, arguments: { query: "test query" } },
            parsed: { name: "web-search" as const, arguments: { query: "test query" } },
          },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.data.type).toBe("output");
        if (result.data.type !== "output") return;
        expect(result.data.content).toEqual([{ type: "text", content: JSON.stringify(entry) }]);
      },
    );
  });
});
