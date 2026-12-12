import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { toJSONSchema } from "structural";
import * as read from "./index.ts";
import { err, unwrap } from "../../result.ts";
import { MockTransport } from "libocto/testing";
import type { Transport } from "../../transport.ts";
import { defaultCountTokens } from "../../execution.ts";

const model = {
  provider: null,
  model: "test-model",
  contextWindow: 100_000,
  modalities: null,
  countTokens: defaultCountTokens,
};

const IMAGE_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

function createTransport(files: Record<string, string>): Transport {
  return new MockTransport({ cwd: "/repo", files });
}

async function createReadTool(transport: Transport) {
  const tool = await read.readTool({
    signal: new AbortController().signal,
    transport,
    model,
    data: {},
  });
  if (!tool) throw new Error("read tool did not load");
  return tool;
}

function readToolCall(args: { filePath: string }) {
  return {
    toolCallId: "test-call",
    original: { name: "read" as const, arguments: args },
    parsed: { name: "read" as const, arguments: args },
  };
}

async function runRead(transport: Transport, filePath: string) {
  const tool = await createReadTool(transport);
  return tool.run({
    signal: new AbortController().signal,
    transport,
    model,
    toolCall: readToolCall({ filePath }),
    data: {},
  });
}

type ObjectJsonSchema = {
  properties?: Record<string, unknown>;
  required?: string[];
};

describe("read tool", () => {
  it.each(["resolvePath", "readFile", "modTime"] as const)(
    "propagates a FileTracker error when %s fails",
    async stage => {
      const transport = new MockTransport({ files: { "read-error.txt": "contents" } });
      if (stage === "resolvePath") {
        transport.resolvePath = async () =>
          err("Could not resolve path read-error.txt: Filesystem failure");
      } else {
        transport[stage] = async () => err("Filesystem failure");
      }
      const tool = await createReadTool(transport);
      expect(
        await tool.run({
          signal: new AbortController().signal,
          transport,
          model,
          toolCall: readToolCall({ filePath: "read-error.txt" }),
          data: {},
        }),
      ).toEqual(
        stage === "resolvePath"
          ? err("Could not resolve path read-error.txt: Filesystem failure")
          : err("Filesystem failure"),
      );
    },
  );

  it("reads image bytes through the transport instead of the host filesystem", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "octo-read-image-"));
    const filePath = path.join(directory, "image.png");
    try {
      await writeFile(filePath, "host bytes that must not be read");
      const transport = new MockTransport({ files: { [filePath]: IMAGE_BYTES } });
      const result = unwrap(await runRead(transport, filePath));

      expect(result.type).toBe("custom-ir");
      if (result.type !== "custom-ir") return;
      expect(result.data).toMatchObject({
        role: "file-read",
        content: `Image file: ${filePath}`,
        image: {
          mimeType: "image/png",
          base64Data: IMAGE_BYTES.toString("base64"),
          dataUrl: `data:image/png;base64,${IMAGE_BYTES.toString("base64")}`,
          filePath,
          sizeBytes: IMAGE_BYTES.byteLength,
        },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not fall back to a host image when the transport read fails", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "octo-read-image-"));
    const filePath = path.join(directory, "image.png");
    try {
      await writeFile(filePath, "host bytes that must not be read");
      const transport = new MockTransport({});

      expect(await runRead(transport, filePath)).toEqual(err(`No such file: ${filePath}`));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("propagates an image timestamp failure instead of reporting a successful read", async () => {
    const filePath = "/repo/image.png";
    const transport = new MockTransport({ files: { [filePath]: IMAGE_BYTES } });
    transport.modTime = async () => err("Could not get modified time: EIO");

    expect(await runRead(transport, filePath)).toEqual(err("Could not get modified time: EIO"));
  });

  it("only exposes filePath in its arguments", async () => {
    const transport = createTransport({ "/repo/full.txt": "contents" });
    const tool = await createReadTool(transport);
    const schema = toJSONSchema("ignore", tool.ArgumentsSchema) as ObjectJsonSchema;

    expect(Object.keys(schema.properties ?? {})).toEqual(["filePath"]);
    expect(schema.required).toEqual(["filePath"]);
  });

  it("returns full reads as file-read IR", async () => {
    const signal = new AbortController().signal;
    const transport = createTransport({
      "/repo/full.txt": "one\ntwo\nthree",
    });
    const tool = await createReadTool(transport);
    const toolResult = await tool.run({
      signal,
      transport,
      model,
      toolCall: readToolCall({ filePath: "full.txt" }),
      data: {},
    });

    const result = unwrap(toolResult);

    expect(result.type).toBe("custom-ir");
    if (result.type !== "custom-ir") return;
    expect(result.data).toMatchObject({
      role: "file-read",
      content: "1: one\n2: two\n3: three",
      path: "full.txt",
    });
  });
});
