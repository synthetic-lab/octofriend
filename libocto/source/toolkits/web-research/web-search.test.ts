import { describe, expect, it } from "bun:test";
import { MockTransport } from "libocto/testing";
import * as webSearch from "../web-search/index.ts";
import webResearchTool from "./web-research-tool.ts";
import { defaultCountTokens } from "../../execution.ts";

function args(search: webSearch.WebSearch | null) {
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
    data: { search },
  };
}

describe("web tool search data", () => {
  it("disables both tools when search is null", async () => {
    expect(await webSearch.webSearchTool(args(null))).toBeNull();
    expect(await webResearchTool(args(null))).toBeNull();
  });

  it("enables both tools with an injected search runner", async () => {
    const search = async () => [];
    expect(await webSearch.webSearchTool(args(search))).not.toBeNull();
    expect(await webResearchTool(args(search))).not.toBeNull();
  });
});

describe("web-search tool", () => {
  it("runs the injected search with the query and signal and formats its results", async () => {
    let receivedQuery: string | null = null;
    let receivedSignal: AbortSignal | null = null;
    const entry = { url: "https://example.com", title: "Example", highlights: ["hello"] };
    const toolArgs = args(async (query, signal) => {
      receivedQuery = query;
      receivedSignal = signal;
      return [entry];
    });
    const tool = await webSearch.webSearchTool(toolArgs);
    if (!tool) throw new Error("web-search tool did not load");

    const result = await tool.run({
      ...toolArgs,
      toolCall: {
        toolCallId: "test-call",
        original: { name: "web-search" as const, arguments: { query: "test query" } },
        parsed: { name: "web-search" as const, arguments: { query: "test query" } },
      },
    });

    expect(receivedQuery).toBe("test query");
    expect(receivedSignal).toBe(toolArgs.signal);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.type).toBe("output");
    if (result.data.type !== "output") return;
    expect(result.data.content).toEqual([{ type: "text", content: JSON.stringify(entry) }]);
  });
});
