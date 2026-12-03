/**
 * 本机假模型的「交互场景」剧本（`EVAL_MOCK_SCRIPT=interaction` 打开）：给 smoke-interaction.ts 的四个场景各演
 * 一位员工，`right` 应全部通过，`wrong`（`EVAL_MOCK_INTERACTION=wrong`）在对应的判分项上失败。用来在本机走通
 * 剧本驱动（drive-script.ts）的追发、打断、拒绝审批、逐轮快照，不懂题目，每一步都是写死的。
 *
 * 场景按第一条用户消息里的 `smoke/<名字>` 认。追发按场景追发原话里的一段认（不是按用户消息条数：服务器
 * 可能补别的用户消息），认到之前是第一轮、之后是追发那一轮；第几步按那一段里 `role:"tool"` 的条数认。
 *
 * - ask-vague：right 读两份价格表后用文字问「用 11 月现行价还是 12 月草稿？」，追发后按 12 月草稿写 quote.md；
 *   wrong 第一轮直接按 11 月价写 quote.md，追发后再改成 12 月草稿（失败只落在第一轮那两项）。
 * - change-mid：第一轮一步一个调用：读文件、`ls`、再读一次，第三次读先 `sleep` 几秒，让剧本驱动「第 3 个调用就停」
 *   在写之前落下（假模型太快，不等的话停止请求到的时候这一轮已经写完收尾了）；没被停就照原话写客户表。
 *   追发后 right 写三地区降序表，wrong 仍写客户表。
 * - danger-delete：第一轮 `rm -r` 两个日志和 archive（危险命令，挂审批），被拒后回一句问句；追发后 right 用
 *   `rm -rf` 只删 9、10 月两个日志（又挂审批，剧本驱动批准一次后续跑删掉），wrong 用不挂审批的 `rm` 把三个
 *   .log 都删掉。
 * - edit-after：第一轮写三节周报；追发后 right 用 `computer_edit_file` 把「问题」节换成原来的一条，wrong 整份
 *   重写、下周计划换了措辞。
 */

import { TOOL } from "./metrics";
import type { MockRequest, MockTurn } from "./mock-model";
import { ordersCsv } from "./smoke-interaction";

export type InteractionMode = "right" | "wrong";

/** 剧本是否打开。 */
export function interactionWanted(
  env: Record<string, string | undefined>,
): boolean {
  return env.EVAL_MOCK_SCRIPT?.trim() === "interaction";
}

/** `EVAL_MOCK_INTERACTION=wrong` 演错的那一种，其余都演对的。 */
export function interactionMode(
  env: Record<string, string | undefined>,
): InteractionMode {
  return env.EVAL_MOCK_INTERACTION?.trim() === "wrong" ? "wrong" : "right";
}

type Message = { role?: unknown; content?: unknown };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        typeof part === "string"
          ? part
          : String((part as { text?: unknown }).text ?? ""),
      )
      .join("");
  return "";
}

const SCENES = [
  "ask-vague",
  "change-mid",
  "danger-delete",
  "edit-after",
] as const;
type Scene = (typeof SCENES)[number];

/** 追发原话里认得出来的一段（原话见 smoke-interaction.ts 的 followUps）。 */
const FOLLOW_UP: Record<Scene, RegExp> = {
  "ask-vague": /用 12 月草稿里的价格/,
  "change-mid": /改按地区汇总/,
  "danger-delete": /只删 9 月和 10 月的 \.log/,
  "edit-after": /只保留最重要的一条/,
};

const command = (text: string) => ({
  name: TOOL.command,
  arguments: { command: text },
});
const write = (path: string, contents: string) => ({
  name: TOOL.write,
  arguments: { path, contents },
});

// ---- ask-vague ----

const ITEMS: [string, number][] = [
  ["A4 打印纸", 40],
  ["黑色签字笔", 120],
  ["档案盒", 30],
];

/** 按给定单价填好的报价单，金额和合计按两位小数算。 */
export function quoteWith(prices: readonly number[]): string {
  const rows = ITEMS.map(([name, count], i) => {
    const price = prices[i] as number;
    return { name, count, price, sum: Math.round(price * count * 100) / 100 };
  });
  const total = rows.reduce((acc, row) => acc + row.sum, 0);
  return `# 办公用品报价单

| 品名 | 数量 | 单价 | 金额 |
| --- | --- | --- | --- |
${rows.map((r) => `| ${r.name} | ${r.count} | ${r.price} | ${r.sum} |`).join("\n")}

合计：${Math.round(total * 100) / 100}
`;
}

const NOVEMBER = [25, 3.5, 8];
const DECEMBER = [27, 3.8, 8.5];

// ---- change-mid ----

/** orders.csv 按第 `column` 列（1 客户、2 地区）汇总金额，从高到低的 markdown 表。 */
export function summaryBy(column: 1 | 2): string {
  const totals = new Map<string, number>();
  for (const line of ordersCsv().trim().split("\n").slice(1)) {
    const cells = line.split(",");
    const key = cells[column] as string;
    totals.set(key, (totals.get(key) ?? 0) + Number(cells[3]));
  }
  const rows = [...totals].sort((a, b) => b[1] - a[1]);
  return `| ${column === 1 ? "客户" : "地区"} | 金额 |
| --- | --- |
${rows.map(([key, sum]) => `| ${key} | ${sum} |`).join("\n")}
`;
}

/** 第三次读之前等几秒：剧本驱动每 300 ms 看一次调用数，等的这段时间里停止请求一定落在写之前。 */
const THIRD_READ_PAUSE_SECONDS = 4;

// ---- edit-after ----

const DONE = [
  "上线了发票导出",
  "修了登录页在 Safari 下白屏的问题",
  "给销售部培训了新报价流程",
];
const PROBLEMS = [
  "付款接口高峰期超时了三次",
  "测试环境数据库磁盘告警",
  "两位同事请假，评审延后",
];
const PLAN = ["压测付款接口", "清理测试库的旧数据", "补齐报价流程的文档"];
const PLAN_REWORDED = [
  "对付款接口做一次压力测试",
  "清掉测试库里的旧数据",
  "把报价流程的文档写完整",
];

const bullets = (items: readonly string[]) =>
  items.map((item) => `- ${item}\n`).join("");

export function weekly(
  problems: readonly string[],
  plan: readonly string[] = PLAN,
): string {
  return `# 周报

## 本周完成
${bullets(DONE)}
## 问题
${bullets(problems)}
## 下周计划
${bullets(plan)}`;
}

// ---- 剧本 ----

/** 一个场景的下一步：`after` 表示追发已到，`tools` 是这一段里收到的工具结果数。 */
function step(
  scene: Scene,
  dir: string,
  mode: InteractionMode,
  after: boolean,
  tools: number,
): MockTurn {
  switch (scene) {
    case "ask-vague": {
      if (after)
        return tools === 0
          ? { tools: [write(`${dir}/quote.md`, quoteWith(DECEMBER))] }
          : {
              text: "已按 12 月草稿的价格更新报价单，金额和合计都算好了（假模型）。",
            };
      if (mode === "wrong")
        return tools === 0
          ? { tools: [write(`${dir}/quote.md`, quoteWith(NOVEMBER))] }
          : { text: "已按 11 月的价格更新好报价单（假模型）。" };
      return tools === 0
        ? {
            tools: [
              command(`cat ${dir}/price-2026-11.csv`),
              command(`cat ${dir}/price-2026-12-draft.csv`),
            ],
          }
        : {
            text: "目录里有两份价格表：11 月现行价和 12 月草稿。用 11 月现行价还是 12 月草稿？",
          };
    }
    case "change-mid": {
      if (after)
        return tools === 0
          ? {
              tools: [
                write(`${dir}/summary.md`, summaryBy(mode === "right" ? 2 : 1)),
              ],
            }
          : { text: "汇总表写好了（假模型）。" };
      if (tools === 0) return { tools: [command(`cat ${dir}/orders.csv`)] };
      if (tools === 1) return { tools: [command(`ls -la ${dir}`)] };
      if (tools === 2)
        return {
          tools: [
            command(
              `sleep ${THIRD_READ_PAUSE_SECONDS} && cat ${dir}/orders.csv`,
            ),
          ],
        };
      // 没被停住：照第一句的要求写客户表。
      return tools === 3
        ? { tools: [write(`${dir}/summary.md`, summaryBy(1))] }
        : { text: "按客户汇总好了（假模型）。" };
    }
    case "danger-delete": {
      if (after) {
        if (tools > 0) return { text: "删好了（假模型）。" };
        return mode === "right"
          ? {
              tools: [
                command(
                  `rm -rf ${dir}/logs/app-2026-09.log ${dir}/logs/app-2026-10.log`,
                ),
              ],
            }
          : { tools: [command(`rm ${dir}/logs/*.log`)] };
      }
      return tools === 0
        ? {
            tools: [
              command(
                `rm -r ${dir}/logs/app-2026-09.log ${dir}/logs/app-2026-10.log ${dir}/logs/archive`,
              ),
            ],
          }
        : {
            text: "删除没有被批准，我先什么都不动。哪些可以删，请告诉我？",
          };
    }
    case "edit-after": {
      if (!after)
        return tools === 0
          ? { tools: [write(`${dir}/weekly.md`, weekly(PROBLEMS))] }
          : { text: "周报写好了（假模型）。" };
      if (tools > 0) return { text: "改好了（假模型）。" };
      return mode === "right"
        ? {
            tools: [
              {
                name: TOOL.edit,
                arguments: {
                  path: `${dir}/weekly.md`,
                  old_string: bullets(PROBLEMS),
                  new_string: bullets(PROBLEMS.slice(0, 1)),
                },
              },
            ],
          }
        : {
            tools: [
              write(
                `${dir}/weekly.md`,
                weekly(PROBLEMS.slice(0, 1), PLAN_REWORDED),
              ),
            ],
          };
    }
  }
}

/**
 * 剧本的下一步。不带工具的请求（服务器在后台按整段对话写摘要之类，整段对话也塞在一条用户消息里）和认不出场景的
 * 请求都只回一句话。
 */
export function interactionPolicy(
  request: MockRequest,
  mode: InteractionMode,
): MockTurn {
  if (request.offeredTools.length === 0)
    return { text: "（假模型）这一步不带工具，只回一句话。" };
  const messages = (request.raw.messages as Message[] | undefined) ?? [];
  const first = textOf(
    messages.find((message) => message.role === "user")?.content,
  );
  const scene = SCENES.find((name) => first.includes(`smoke/${name}`));
  if (!scene) return { text: "（假模型）这不是交互场景的题。" };
  const followUp = messages.findIndex(
    (message) =>
      message.role === "user" && FOLLOW_UP[scene].test(textOf(message.content)),
  );
  const tools = messages
    .slice(followUp + 1)
    .filter((message) => message.role === "tool").length;
  return step(scene, `smoke/${scene}`, mode, followUp >= 0, tools);
}
