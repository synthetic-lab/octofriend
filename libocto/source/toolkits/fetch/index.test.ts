import { describe, expect, it } from "bun:test";
import { MockTransport } from "libocto/testing";
import { defaultCountTokens } from "../../execution.ts";
import { fetchTool, type FetchToolData } from "./index.ts";

describe("fetch tool", () => {
  it("uses the injected URL fetcher with the URL and signal", async () => {
    let receivedUrl: string | null = null;
    let receivedSignal: AbortSignal | null = null;
    const controller = new AbortController();
    const data: FetchToolData = {
      fetchUrl: async (url, signal) => {
        receivedUrl = url;
        receivedSignal = signal;
        return new Response("<h1>Example</h1>");
      },
    };
    const toolArgs = {
      signal: controller.signal,
      transport: new MockTransport({}),
      model: {
        provider: null,
        model: "test-model",
        contextWindow: 100_000,
        modalities: null,
        countTokens: defaultCountTokens,
      },
      data,
    };
    const tool = await fetchTool(toolArgs);
    if (!tool) throw new Error("fetch tool did not load");

    const result = await tool.run({
      ...toolArgs,
      toolCall: {
        toolCallId: "test-call",
        original: {
          name: "fetch" as const,
          arguments: { url: "https://example.com", includeMarkup: true },
        },
        parsed: {
          name: "fetch" as const,
          arguments: { url: "https://example.com", includeMarkup: true },
        },
      },
    });

    expect(receivedUrl).toBe("https://example.com");
    expect(receivedSignal).toBe(controller.signal);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.type).toBe("output");
    if (result.data.type !== "output") return;
    expect(result.data.content).toEqual([{ type: "text", content: "<h1>Example</h1>" }]);
  });
});
