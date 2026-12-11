import type { AgentToolkit } from "../../llm-ir.ts";
import { t } from "structural";
import { unionAll } from "../../types.ts";
import { TOOL_BUILDER } from "../tool-def.ts";
import { discoverSkills } from "./skills.ts";
import { ok } from "../../result.ts";

export { discoverSkills } from "./skills.ts";

export type SkillToolData = {
  skillPaths?: readonly string[];
};

export const skillTool = TOOL_BUILDER.withData<SkillToolData>().dynamicDefineTool(async function ({
  signal,
  transport,
  data,
}) {
  const skills = await discoverSkills(transport, signal, data.skillPaths);
  if (skills.length === 0) return null;

  const skillDescriptions = JSON.stringify(
    skills.map(s => ({ name: s.name, description: s.description })),
  );

  const skillNameSchemas = skills.map(s => t.value(s.name));
  const description = `Loads and displays the instructions for a skill. Available skills: ${skillDescriptions}`;

  return TOOL_BUILDER.withData<SkillToolData>()
    .declare({
      name: "skill",
      description,
      ArgumentsSchema: t.subtype({
        skillName: skillNameSchemas.length === 0 ? t.never : unionAll(skillNameSchemas),
      }),
    })
    .define(async () => ({
      async run({ toolCall }) {
        const { skillName } = toolCall.parsed.arguments;
        const skill = skills.find(s => s.name === skillName)!;

        const content = `
Skill name: ${skill.name}
Skill directory: ${skill.path}
Description: ${skill.description}

A skill has been set up for you to use. Skills are:

1. A SKILL.md file containing instructions for you, in a directory.
2. Optional scripts or assets stored in subdirectories of the skill's directory.

If there are scripts or assets stored in directories or subdirectories, typically they will be
referenced in the SKILL.md instructions. If there are no instructions relating to scripts or assets,
it's likely that they don't exist for this skill.

Here are the contents of the SKILL.md file stored at ${skill.skillFilePath}:
---
${skill.instructions}
`.trim();

        return ok({
          type: "output",
          content: [{ type: "text", content }],
        });
      },
    }));
});

export const toolkit = {
  tools: { skill: skillTool },
} satisfies AgentToolkit;
