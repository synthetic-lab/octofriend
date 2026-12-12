import type { Agent } from "../source/llm-ir.ts";
import type { shellTool } from "../source/toolkits/shell/index.ts";

export type ShellAgent = Agent<never, {}, { shell: typeof shellTool }, {}>;
