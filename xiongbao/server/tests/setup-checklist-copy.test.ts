import { describe, expect, test } from "bun:test";
import {
  type ModelVerdict,
  type SetupFacts,
  type SetupRow,
  setupRows,
} from "../src/setup/checklist";

/*
 * 部署设置（设置 › 团队管理 › 部署设置）把服务器给的每一行原样画出：标题、一句说明、修法里的页面名。
 * 界面是中文，所以这些字也得是中文（反重力审计 P1-5：「AI model」「Lets 熊宝 answer you.」夹在中文里）。
 *
 * 能留英文的只有专有名词（OpenAI、Anthropic、Slack、Microsoft Teams）、模型的名字，以及管理员要设置的
 * 环境变量名：变量名只在修法的 `names` 里，从不写进句子。
 */

const PRODUCT = "熊宝";
const MODEL = "gpt-5.6-terra";
const PROPER = /OpenAI|Anthropic|Slack|Microsoft|Teams/g;
const HAN = /\p{Script=Han}/u;

const verdicts: ModelVerdict[] = [
  "available",
  "refused_key",
  "refused_model",
  "not_checked",
  "cannot_check",
];

function everyRow(): SetupRow[] {
  const rows: SetupRow[] = [];
  for (const provider of ["openai", "anthropic"] as const)
    for (const source of [null, "plan", "credential", "environment"] as const)
      for (const verdict of verdicts)
        for (const computer of [false, true])
          for (const computerStatus of [
            "ready",
            "needs_setup",
            "not_checked",
          ] as const)
            for (const configured of [false, true])
              for (const chat of [false, true])
                for (const audience of ["admin", "member"] as const)
                  for (const edition of ["team", "personal"] as const) {
                    const facts: SetupFacts = {
                      model: { provider, source, verdict, model: MODEL },
                      computer,
                      computerStatus,
                      apps: { configured },
                      chat,
                    };
                    rows.push(
                      ...setupRows(facts, {
                        productName: PRODUCT,
                        audience,
                        edition,
                      }),
                    );
                  }
  return rows;
}

/** What is left of a sentence once the words allowed to stay English are taken out. */
const latinLeft = (text: string) =>
  text.replaceAll(PRODUCT, "").replaceAll(MODEL, "").replace(PROPER, "");

describe("部署设置的每一行都是中文", () => {
  const rows = everyRow();

  test("标题、说明和修法里的页面名都写成中文", () => {
    const shown = new Set<string>();
    for (const row of rows) {
      shown.add(row.title);
      shown.add(row.detail);
      if (row.fix?.kind === "page") shown.add(row.fix.label);
      if (row.fix?.kind === "env" && row.fix.page)
        shown.add(row.fix.page.label);
    }
    for (const text of shown) {
      expect(text, text).toMatch(HAN);
      expect(latinLeft(text), text).not.toMatch(/[A-Za-z]{2,}/);
    }
  });

  test("管理员仍然拿到要设置的变量名，句子里不夹变量名", () => {
    const chat = setupRows(
      {
        model: {
          provider: "openai",
          source: "environment",
          verdict: "available",
          model: MODEL,
        },
        computer: false,
        apps: { configured: false },
        chat: false,
      },
      { productName: PRODUCT, audience: "admin" },
    ).find((row) => row.id === "chat");
    expect(chat?.title).toBe("Slack 和 Teams");
    expect(chat?.fix).toMatchObject({
      kind: "env",
      names: ["OPENTAG_SHARED_SECRET", "OPENTAG_URL"],
    });
    for (const row of rows) expect(row.detail).not.toMatch(/[A-Z]+_[A-Z_]+/);
  });

  test("成员只读到一句由管理员设置", () => {
    const member = rows.filter(
      (row) => row.status === "needs_setup" && row.fix === null,
    );
    expect(member.length).toBeGreaterThan(0);
    expect(new Set(member.map((row) => row.detail))).toEqual(
      new Set(["由管理员设置。"]),
    );
  });
});
