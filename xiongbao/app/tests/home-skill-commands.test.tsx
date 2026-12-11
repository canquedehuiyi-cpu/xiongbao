import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { BOT_CREATOR_SLUG } from "@/lib/agents/proposal";
import { type GrantedPlugins, pluginKeys } from "@/lib/plugins/queries";
import {
  useAnyBotSkillCommands,
  useSkillCommands,
} from "@/lib/plugins/skill-commands";

/**
 * The home page's `/` menu: every skill any of the person's Bots offers, by name, and a message that
 * runs one goes to a Bot that has it.
 */

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

type GrantedSkill = GrantedPlugins["skills"][number];

const standup: GrantedSkill = {
  slug: "standup",
  title: "Standup notes",
  summary: "Turns yesterday's work into a standup update",
  instructions: "Summarise yesterday.",
};

const degradedSkill: GrantedSkill = {
  slug: "market-brief",
  title: "Market brief",
  summary: "Summarises market notes",
  instructions: "Draft a market brief.",
  runnable: "degraded",
};

const blockedSkill: GrantedSkill = {
  slug: "local-shell-audit",
  title: "Local shell audit",
  summary: "Requires a local shell runtime",
  instructions: "Run shell checks.",
  runnable: "blocked",
  blockedReason: "shell-command-prose",
};

const botCreatorSkill: GrantedSkill = {
  slug: BOT_CREATOR_SLUG,
  title: "造员工",
  summary: "在对话里创建新同事",
  instructions: "Help the user propose a coworker.",
  runnable: "blocked",
  blockedReason: "unknown-mcp-tool",
};

function wrapper(skills: Record<string, GrantedSkill[]>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  for (const [agentId, list] of Object.entries(skills))
    client.setQueryData(pluginKeys.forAgent(agentId), {
      tools: [],
      skills: list,
    });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe("useAnyBotSkillCommands", () => {
  test("lists each skill once, by name, and knows which Bots offer it", () => {
    const { result } = renderHook(
      () => useAnyBotSkillCommands(["ada", "grace", "linus"]),
      {
        wrapper: wrapper({ ada: [standup], grace: [], linus: [standup] }),
      },
    );
    expect(result.current.commands).toEqual([
      {
        id: "standup",
        name: "Standup notes",
        description: "Turns yesterday's work into a standup update",
        kind: "chip",
      },
    ]);
    expect(result.current.botsFor("standup")).toEqual(["ada", "linus"]);
    expect(result.current.botsFor("gone")).toEqual([]);
  });

  test("omits blocked skills from commands and botsFor while preserving bot-creator", () => {
    const fullShadow: GrantedSkill = {
      ...blockedSkill,
      runnable: "full",
    };
    const blockedOnly: GrantedSkill = {
      slug: "desktop-only",
      title: "Desktop only",
      summary: "Needs host automation",
      instructions: "Automate desktop.",
      runnable: "blocked",
    };
    const { result } = renderHook(
      () => useAnyBotSkillCommands(["ada", "grace"]),
      {
        wrapper: wrapper({
          ada: [standup, degradedSkill, blockedOnly, blockedSkill],
          grace: [botCreatorSkill, fullShadow],
        }),
      },
    );
    expect(result.current.commands.map((item) => item.id)).toEqual([
      "standup",
      "market-brief",
      BOT_CREATOR_SLUG,
      "local-shell-audit",
    ]);
    expect(result.current.botsFor("desktop-only")).toEqual([]);
    expect(result.current.botsFor(BOT_CREATOR_SLUG)).toEqual(["grace"]);
    expect(result.current.botsFor("local-shell-audit")).toEqual(["grace"]);
  });
});

describe("useSkillCommands", () => {
  test("hides blocked skills except bot-creator while keeping full, degraded and unevaluated entries", () => {
    const fullSkill: GrantedSkill = { ...standup, runnable: "full" };
    const unevaluatedSkill: GrantedSkill = {
      slug: "team-notes",
      title: "Team notes",
      summary: "Hand-written note format",
      instructions: "Write notes.",
      runnable: null,
    };
    const { result } = renderHook(() => useSkillCommands("ada"), {
      wrapper: wrapper({
        ada: [
          fullSkill,
          degradedSkill,
          unevaluatedSkill,
          blockedSkill,
          botCreatorSkill,
        ],
      }),
    });
    expect(result.current.map((item) => item.id)).toEqual([
      "standup",
      "market-brief",
      "team-notes",
      BOT_CREATOR_SLUG,
    ]);
  });
});
