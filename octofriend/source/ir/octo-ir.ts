import { agent, toolkits, type AgentIR } from "libocto";
import { systemPrompt } from "../prompts/system-prompt.ts";

export const octoAgent = agent
  .use(toolkits.explore.toolkit)
  .use(toolkits.webResearch.toolkit)
  .use(toolkits.read.toolkit)
  .use(toolkits.partialRead.toolkit)
  .use(toolkits.list.toolkit)
  .use(toolkits.gitDiff.toolkit)
  .use(toolkits.gitLog.toolkit)
  .use(toolkits.gitShow.toolkit)
  .use(toolkits.gitStatus.toolkit)
  .use(toolkits.shell.toolkit)
  .use(toolkits.edit.toolkit)
  .use(toolkits.fetch.toolkit)
  .use(toolkits.create.toolkit)
  .use(toolkits.mcp.toolkit)
  .use(toolkits.rewrite.toolkit)
  .use(toolkits.skill.toolkit)
  .use(toolkits.backgroundProcess.toolkit)
  .use(toolkits.manageBackgroundProcess.toolkit)
  .use(toolkits.glob.toolkit)
  .use(toolkits.grep.toolkit)
  .use(toolkits.lspDefinition.toolkit)
  .use(toolkits.lspReferences.toolkit)
  .use(toolkits.lspHover.toolkit)
  .use(toolkits.lspDiagnostics.toolkit)
  .use(toolkits.lspDocumentSymbol.toolkit)
  .use(toolkits.lspImplementation.toolkit)
  .use(toolkits.lspIncomingCalls.toolkit)
  .use(toolkits.lspOutgoingCalls.toolkit)
  .definePermissioned({
    systemPrompt,
    tools: {},
    agents: {},
  });

export type OctoIR = AgentIR<typeof octoAgent>;
