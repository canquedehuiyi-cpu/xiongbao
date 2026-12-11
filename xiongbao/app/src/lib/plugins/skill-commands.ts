import type { UseQueryResult } from "@tanstack/react-query";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { CommandOption } from "@/components/channels/composer";
import { BOT_CREATOR_SLUG } from "@/lib/agents/proposal";
import {
  agentPluginsQueryOptions,
  type GrantedPlugins,
} from "@/lib/plugins/queries";
import { useZh } from "@/lib/translations/queries";

/**
 * 移植审计标为 `blocked` 的技能默认从用户入口隐藏，避免 `/` 菜单与资源首屏铺满暂不可用项；
 * `bot-creator` 是例外——它驱动对话内「造员工」入口，依赖的是服务端内建工具而非 `connectors.yaml`。
 * 不改动 `skills.yaml` 与移植审计台账，显式调用 `/<slug>` 仍由服务端 `picked-skill.ts` 提示原因。
 */
export function isHiddenBlockedSkill(skill: {
  slug: string;
  runnable?: string | null;
}): boolean {
  return skill.runnable === "blocked" && skill.slug !== BOT_CREATOR_SLUG;
}

/** One granted skill as a `/` menu command. */
function toCommand(
  skill: GrantedPlugins["skills"][number],
  zh: (text: string) => string,
): CommandOption {
  return {
    id: skill.slug,
    // Its name, not its command: the menu and the chip read as what the skill is called.
    name: skill.title || skill.slug,
    // The menu line is for the person, so it is read in Chinese where the table has it.
    ...(skill.summary ? { description: zh(skill.summary) } : {}),
    /*
     * A CHIP, NOT AN EXPANSION. `prompt` used to paste the skill's whole instruction into the
     * box, which meant a person watched a paragraph they did not write appear over the message
     * they were typing, and had to scroll past it to reach their own words.
     *
     * The chip stays, one token wide, and is sent as `/<command>` at the start of the message (the
     * `/` menu only opens there, and `toDraft` flattens the chip to its command). The server finds
     * it there and gives the Bot the skill's stored instructions, only for a skill that Bot holds
     * (server/src/plugins/picked-skill.ts). The browser sends no instruction of its
     * own: a system row it wrote would not be read as one. Nothing is hidden by this that was not
     * already: the instruction is the skill's own text, visible on the skills page, and a skill is
     * an instruction rather than a capability — it can only ask for tools the Bot already holds.
     */
    kind: "chip",
  };
}

/**
 * Granted skills as `/` menu commands. Each one inserts a chip, not composer text.
 */
export function useSkillCommands(agentId: string): CommandOption[] {
  const { data } = useQuery(agentPluginsQueryOptions(agentId));
  const zh = useZh();

  return useMemo(
    () =>
      (data?.skills ?? [])
        .filter((skill) => !isHiddenBlockedSkill(skill))
        .map((skill) => toCommand(skill, zh)),
    [data, zh],
  );
}

/**
 * Every skill any of these Bots offers, for a composer that has not picked its Bot yet: the home
 * page, where the Bot is chosen with `@` or routed to after sending.
 *
 * `botsFor` says which of them offer a skill, so a message that runs one goes to a Bot that has it.
 */
export function useAnyBotSkillCommands(agentIds: readonly string[]): {
  commands: CommandOption[];
  botsFor: (slug: string) => string[];
} {
  /*
   * Combined inside `useQueries`, which reruns this only when a Bot's skills or this function
   * change, so the composer's triggers are not rebuilt on every render. Keyed on the ids' text, since
   * the roster array itself is new on each render.
   */
  const key = agentIds.join(",");
  const zh = useZh();
  const combine = useCallback(
    (results: UseQueryResult<GrantedPlugins>[]) => {
      const ids = key.split(",");
      const commands = new Map<string, CommandOption>();
      const bots = new Map<string, string[]>();
      results.forEach((result, index) => {
        const agentId = ids[index];
        if (!agentId) return;
        for (const skill of result.data?.skills ?? []) {
          if (isHiddenBlockedSkill(skill)) continue;
          if (!commands.has(skill.slug))
            commands.set(skill.slug, toCommand(skill, zh));
          bots.set(skill.slug, [...(bots.get(skill.slug) ?? []), agentId]);
        }
      });
      return {
        commands: [...commands.values()],
        botsFor: (slug: string) => bots.get(slug) ?? [],
      };
    },
    [key, zh],
  );
  return useQueries({
    queries: agentIds.map((id) => agentPluginsQueryOptions(id)),
    combine,
  });
}
