import { describe, expect, it } from "bun:test";
import * as edit from "./index.ts";
import { FILE_OUTDATED_ERROR_MESSAGE } from "../common.ts";
import { fileTracker } from "../file-tracker.ts";
import { err, ok, unwrap } from "../../result.ts";
import { MockTransport } from "libocto/testing";
import { type Transport } from "../../transport.ts";
import { defaultCountTokens } from "../../execution.ts";

const model = {
  provider: null,
  model: "test-model",
  contextWindow: 100_000,
  modalities: null,
  countTokens: defaultCountTokens,
};

function createTransport(files: Record<string, string>): Transport {
  return new MockTransport({ cwd: "/repo", files });
}

async function createEditTool(transport: Transport) {
  const tool = await edit.editTool({
    signal: new AbortController().signal,
    transport,
    model,
    data: {},
  });
  if (!tool) {
    throw new Error("edit tool did not load");
  }
  return tool;
}

function editToolCall(args: { filePath: string; search: string; replace: string }) {
  return {
    toolCallId: "test-call",
    original: { name: "edit" as const, arguments: args },
    parsed: {
      name: "edit" as const,
      arguments: {
        ...args,
        originalFileContents: "",
      },
    },
  };
}

describe("edit tool", () => {
  it.each([
    { stage: "resolvePath", code: "ENOENT" },
    { stage: "mkdir", code: "EACCES" },
    { stage: "writeFile", code: "EROFS" },
    { stage: "writeFile", code: "ENOSPC" },
    { stage: "modTime", code: "EIO" },
  ] as const)("returns a tool error when $stage fails with $code", async ({ stage, code }) => {
    const signal = new AbortController().signal;
    const filePath = `edit-${stage}-${code}.txt`;
    const transport = new MockTransport({ files: { [filePath]: "old contents" } });
    const tool = await createEditTool(transport);
    unwrap(await fileTracker.read(transport, signal, filePath));
    const modTime = transport.modTime.bind(transport);
    if (stage === "resolvePath") {
      transport.resolvePath = async () =>
        err(`Could not resolve path ${filePath}: ${code}: filesystem operation failed`);
    } else {
      transport[stage] = async () => err(`${code}: filesystem operation failed`);
    }

    const result = await tool.run({
      signal,
      transport,
      toolCall: editToolCall({ filePath, search: "old", replace: "new" }),
      model,
      data: {},
    });
    expect(result).toEqual(
      stage === "resolvePath"
        ? err(`Could not resolve path ${filePath}: ${code}: filesystem operation failed`)
        : err(`${code}: filesystem operation failed`),
    );
    expect(await transport.readFile(signal, filePath, "utf8")).toEqual(
      ok(stage === "modTime" ? "new contents" : "old contents"),
    );
    if (stage === "modTime") {
      transport.modTime = modTime;
      expect(await fileTracker.isOutdated(transport, signal, filePath)).toEqual(ok(true));
    }
  });

  it.each(["validate", "run"] as const)(
    "returns a validation error from %s when the stale-file check cannot resolve the path",
    async operation => {
      const signal = new AbortController().signal;
      const transport = new MockTransport({ files: { "missing-search.txt": "current contents" } });
      const tool = await createEditTool(transport);
      transport.resolvePath = async () =>
        err("Could not resolve path missing-search.txt: Docker path resolution failed");
      const toolCall = editToolCall({
        filePath: "missing-search.txt",
        search: "not present",
        replace: "new",
      });
      const result =
        operation === "validate"
          ? await tool.validate(signal, transport, toolCall, {})
          : await tool.run({
              signal,
              transport,
              model,
              toolCall,
              data: {},
            });
      expect(result).toEqual(
        err("Could not resolve path missing-search.txt: Docker path resolution failed"),
      );
      expect(await transport.readFile(signal, "missing-search.txt", "utf8")).toEqual(
        ok("current contents"),
      );
    },
  );

  it("returns a tool error when an in-flight write is cancelled", async () => {
    const controller = new AbortController();
    const transport = new MockTransport({ files: { "cancel-edit.txt": "old" } });
    const tool = await createEditTool(transport);
    let entered!: () => void;
    const writing = new Promise<void>(resolve => {
      entered = resolve;
    });
    transport.writeFile = async signal => {
      return new Promise(resolve => {
        signal.addEventListener(
          "abort",
          () => resolve(err("Could not write file cancel-edit.txt: Aborted")),
          { once: true },
        );
        entered();
      });
    };
    const result = tool.run({
      signal: controller.signal,
      transport,
      toolCall: editToolCall({ filePath: "cancel-edit.txt", search: "old", replace: "new" }),
      model,
      data: {},
    });
    await writing;
    controller.abort();
    await expect(result).resolves.toEqual(err("Could not write file cancel-edit.txt: Aborted"));
    expect(
      await transport.readFile(new AbortController().signal, "cancel-edit.txt", "utf8"),
    ).toEqual(ok("old"));
  });

  it("edits stale files optimistically when the search string still matches", async () => {
    const signal = new AbortController().signal;
    const transport = createTransport({
      "/repo/optimistic.txt": "one\ntwo\nthree",
    });
    const tool = await createEditTool(transport);

    unwrap(await fileTracker.read(transport, signal, "optimistic.txt"));
    await transport.writeFile(signal, "optimistic.txt", "zero\none\ntwo\nthree");
    await expect(fileTracker.isOutdated(transport, signal, "optimistic.txt")).resolves.toEqual(
      ok(true),
    );

    const result = unwrap(
      await tool.run({
        signal,
        transport,
        toolCall: editToolCall({
          filePath: "optimistic.txt",
          search: "two",
          replace: "TWO",
        }),
        model,
        data: {},
      }),
    );

    expect(result).toMatchObject({
      type: "custom-ir",
      data: {
        role: "file-mutate",
        path: "optimistic.txt",
      },
    });
    await expect(transport.readFile(signal, "optimistic.txt", "utf8")).resolves.toEqual(
      ok("zero\none\nTWO\nthree"),
    );
  });

  it("matches a multi-line search against a CRLF file and keeps CRLF endings", async () => {
    // Windows checkouts of text files use CRLF, while models always emit LF in the search string
    const signal = new AbortController().signal;
    const transport = createTransport({
      "/repo/crlf.ts": "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n",
    });
    const tool = await createEditTool(transport);

    const result = await tool.run({
      signal,
      transport,
      toolCall: editToolCall({
        filePath: "crlf.ts",
        search: "const a = 1;\nconst b = 2;",
        replace: "const a = 10;\nconst b = 20;",
      }),
      model,
      data: {},
    });

    expect(result.success).toBe(true);
    await expect(transport.readFile(signal, "crlf.ts", "utf8")).resolves.toEqual(
      ok("const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n"),
    );
  });

  it("writes replacements containing $-patterns literally", async () => {
    const signal = new AbortController().signal;
    const transport = createTransport({ "/repo/dollar.txt": "old contents" });
    const tool = await createEditTool(transport);
    const backtick = String.fromCharCode(96);
    const replacement = "$& $1 $$ " + backtick + " $' patch";

    const result = unwrap(
      await tool.run({
        signal,
        transport,
        toolCall: editToolCall({
          filePath: "dollar.txt",
          search: "old",
          replace: replacement,
        }),
        model,
        data: {},
      }),
    );

    expect(result).toMatchObject({
      type: "custom-ir",
      data: {
        role: "file-mutate",
        path: "dollar.txt",
      },
    });
    await expect(transport.readFile(signal, "dollar.txt", "utf8")).resolves.toEqual(
      ok(replacement + " contents"),
    );
  });

  it("returns an outdated error only when a failed edit is stale", async () => {
    const signal = new AbortController().signal;
    const freshTransport = createTransport({
      "/repo/fresh-missing.txt": "current contents",
    });
    const staleTransport = createTransport({
      "/repo/stale-missing.txt": "before edit",
    });
    const freshTool = await createEditTool(freshTransport);
    const staleTool = await createEditTool(staleTransport);

    const freshResult = await freshTool.run({
      signal,
      transport: freshTransport,
      toolCall: editToolCall({
        filePath: "fresh-missing.txt",
        search: "missing text",
        replace: "replacement",
      }),
      model,
      data: {},
    });

    expect(freshResult.success).toBe(false);
    if (freshResult.success) return;
    expect(freshResult.error).toContain("Could not find search string");
    expect(freshResult.error).not.toBe(FILE_OUTDATED_ERROR_MESSAGE);

    unwrap(await fileTracker.read(staleTransport, signal, "stale-missing.txt"));
    await staleTransport.writeFile(signal, "stale-missing.txt", "after edit");

    const staleResult = await staleTool.run({
      signal,
      transport: staleTransport,
      toolCall: editToolCall({
        filePath: "stale-missing.txt",
        search: "before edit",
        replace: "replacement",
      }),
      model,
      data: {},
    });

    expect(staleResult.success).toBe(false);
    if (staleResult.success) return;
    expect(staleResult.error).toBe(FILE_OUTDATED_ERROR_MESSAGE);
    await expect(staleTransport.readFile(signal, "stale-missing.txt", "utf8")).resolves.toEqual(
      ok("after edit"),
    );
  });
});
