import { fetcher, toolkits } from "libocto";
import { t } from "structural";

const SearchResultsSchema = t.subtype({
  results: t.array(
    t.subtype({
      url: t.str,
      title: t.optional(t.str.or(t.nil)),
      highlights: t.array(t.str),
      published: t.optional(t.str.or(t.nil)),
    }),
  ),
});

export function createWebSearch(config: {
  url: string;
  key: string;
}): toolkits.webSearch.WebSearch {
  return async (query, signal) => {
    const response = await fetcher.fetch(config.url, {
      headers: {
        authorization: `Bearer ${config.key}`,
      },
      method: "POST",
      body: JSON.stringify({ query }),
      signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const trimmed = body.trim();
      throw new Error(
        `Web search failed: status code ${response.status}` +
          (trimmed.length > 0 ? `\n${trimmed}` : ""),
      );
    }
    const json = await response.json();
    return SearchResultsSchema.slice(json).results;
  };
}
