import { describe, expect, it } from "bun:test";
import { withMock } from "antipattern";
import { fetcher } from "libocto";
import { createWebSearch } from "./web-search.ts";

describe("createWebSearch", () => {
  it("makes an authenticated search request and returns validated results", async () => {
    const search = createWebSearch({ url: "https://search.example", key: "secret" });
    const controller = new AbortController();
    const entry = { url: "https://example.com", title: "Example", highlights: ["hello"] };
    let receivedUrl: unknown = null;
    let receivedInit: RequestInit | undefined;

    await withMock(
      fetcher,
      "fetch",
      async (url, init) => {
        receivedUrl = url;
        receivedInit = init;
        return Response.json({ results: [entry] });
      },
      async () => {
        expect(await search("test query", controller.signal)).toEqual([entry]);
      },
    );

    expect(receivedUrl).toBe("https://search.example");
    expect(receivedInit?.method).toBe("POST");
    expect(receivedInit?.headers).toEqual({ authorization: "Bearer secret" });
    expect(receivedInit?.body).toBe(JSON.stringify({ query: "test query" }));
    expect(receivedInit?.signal).toBe(controller.signal);
  });

  it("throws an error with the status and body for non-OK responses", async () => {
    const search = createWebSearch({ url: "https://search.example", key: "secret" });
    const controller = new AbortController();

    await withMock(
      fetcher,
      "fetch",
      async () => new Response("upstream unavailable\ntry again", { status: 503 }),
      async () => {
        await expect(search("test query", controller.signal)).rejects.toThrow(
          "Web search failed: status code 503\nupstream unavailable\ntry again",
        );
      },
    );
  });
});
