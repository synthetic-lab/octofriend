import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { fileTracker } from "../file-tracker.ts";
import { fileMutateIR } from "../file-ir.ts";
import { TOOL_BUILDER } from "../tool-def.ts";

export const ArgumentsSchema = t.subtype({
  filePath: t.str.comment("Path where the file should be created"),
  content: t.str.comment("Content to write to the file"),
});

const create = TOOL_BUILDER.withData<{}>().declare({
  name: "create",
  description: "Creates a new file with the specified content",
  ArgumentsSchema,
});

export const createTool = create.withCustomIR({ fileMutateIR }).define(async () => ({
  async validate(signal, transport, toolCall) {
    return fileTracker.assertCanCreate(transport, signal, toolCall.parsed.arguments.filePath);
  },
  async run({ signal, transport, toolCall, customIR }) {
    const { filePath, content } = toolCall.parsed.arguments;
    const validation = await fileTracker.assertCanCreate(transport, signal, filePath);
    if (!validation.success) return validation;
    const written = await fileTracker.write(transport, signal, filePath, content);
    if (!written.success) return written;
    return customIR.fileMutateIR({ content: "" });
  },
}));

export const toolkit = {
  tools: { create: createTool },
} satisfies AgentToolkit;
