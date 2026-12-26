import { describe, expect, test } from "bun:test";
import { pairedComputerGuidance } from "../src/agents/slim-guidance";
import { builtInAgentConfiguration, type RuntimeModel } from "../src/copilot";

/*
 * 员工自己的浏览器和主人的桌面是两回事（真机验收 2026-12-23）：问「看一下我电脑上的画图窗口」，员工截了自己
 * 浏览器的空白页就说看不到。持有桌面工具的运行，提示词里说清先看哪边。
 */

const model: RuntimeModel = {
  provider: "openai",
  defaultModel: "gpt-5.6-terra",
};

function promptFor(runToolNames: readonly string[]): string {
  const configuration = builtInAgentConfiguration(
    { id: "aide", name: "跟班", type: "built_in", systemPrompt: "帮忙。" },
    model,
    "synthetic-key",
    [],
    undefined,
    [],
    undefined,
    undefined,
    new Set(),
    new Date("2026-12-23T00:00:00Z"),
    undefined,
    undefined,
    undefined,
    runToolNames,
  ) as { prompt?: unknown };
  return configuration.prompt as string;
}

describe("the <paired_computer> section", () => {
  test("a run that holds the desktop tools is told to look there and not in its own browser", () => {
    const prompt = promptFor([
      "computer_screenshot",
      "computer_desktop_windows",
      "computer_desktop_snapshot",
    ]);
    expect(prompt).toContain("<paired_computer>");
    expect(prompt).toContain("call computer_desktop_windows first");
    expect(prompt).toContain("screenshot: true");
    expect(prompt).toContain("only show your own browser");
    // 早先在同一个对话里说过看不到，升级或重新连上以后要再看一次，不照着旧结论答。
    expect(prompt).toContain("an earlier reply that you could not may be out");
  });

  test("with none of the person's computers connected it is told to put the card in front of them", () => {
    const tools = ["computer_desktop_windows", "offer_connect_computer"];
    const said = pairedComputerGuidance(tools) ?? "";
    expect(said).toContain("call offer_connect_computer once instead");
    expect(said).toContain("which may be a new one");
    // Held only while none is connected, so a run that can reach one is not told this.
    expect(pairedComputerGuidance(tools.slice(0, 1))).not.toContain(
      "offer_connect_computer",
    );
  });

  test("a run without them is not told about a computer it cannot reach", () => {
    expect(pairedComputerGuidance(["computer_screenshot"])).toBeUndefined();
    expect(promptFor(["computer_screenshot"])).not.toContain(
      "<paired_computer>",
    );
  });
});
