import { expect, test } from "bun:test";
import { z } from "zod";
import { TOOL_BRIEFS } from "../src/agents/prompt-slim";
import { withinModelRun } from "../src/models/token-metering";
import { deliveryTools } from "../src/tasks/delivery-tools";

/**
 * 参数超长：AI SDK 在 execute 之前按工具的参数 schema 校验，超长会抛一长串 "Type validation failed"（还回显整段参数）。
 * 所以交给 SDK 的 schema 不带 checks、rerun 的单条上限，由 execute 里的严格 schema 报一行能照着改的中文。
 */
function deliver() {
  const [, tool] = deliveryTools({
    delivery: {
      cardOfRun: async () => ({
        id: "t1",
        tracked: true,
        acceptedAt: new Date(),
        status: "in_progress",
        threadRef: "thread-1",
        criteria: "写好",
      }),
      delivered: async () => ({}),
    } as never,
    gate: {
      checkEvidence: async () => ({
        ok: true,
        ref: { kind: "deliverable", workspaceFiles: ["a.md"] },
      }),
    } as never,
    board: {} as never,
    ownerUserId: "owner",
    agentId: "bot-1",
    copies: undefined,
    emit: () => {},
  });
  return tool as NonNullable<typeof tool>;
}

const item = { kind: "workspace_file", ref: "a.md" };
const call = (args: unknown) =>
  withinModelRun({ runId: "r1", threadId: "thread-1" }, () =>
    deliver().execute(args as never),
  );

test("交给 AI SDK 的参数 schema 放行 600 字的单条 rerun / check，条数上限仍在", () => {
  const { parameters } = deliver();
  const long = "x".repeat(600);
  expect(
    parameters.safeParse({ items: [item], rerun: [long], checks: [long] })
      .success,
  ).toBe(true);
});

test("条数、title 超限：SDK 参数 schema 放行，execute 报一行中文", async () => {
  const { parameters } = deliver();
  const many = (n: number) => Array.from({ length: n }, () => "a");
  const longTitle = "t".repeat(201);
  expect(
    parameters.safeParse({
      items: [item, { ...item, title: longTitle }],
      rerun: many(4),
      checks: many(21),
    }).success,
  ).toBe(true);
  const rerun = await call({ items: [item], rerun: many(4) });
  expect(rerun).toBe(
    "Refused. rerun 写了 4 条，最多 3 条：只留最能证明结果的几条。",
  );
  expect(await call({ items: [item], checks: many(21) })).toBe(
    "Refused. checks 写了 21 条，最多 20 条：合并相近的几条。",
  );
  expect(await call({ items: [item, { ...item, title: longTitle }] })).toBe(
    "Refused. 第 2 个交付物的 title 有 201 字，超过 200 字：写成一句短名称。",
  );
  for (const text of [rerun])
    expect(text).not.toContain("Type validation failed");
  expect(
    (
      await call({
        items: [{ ...item, title: "t".repeat(200) }],
        checks: many(20),
        rerun: many(3),
      })
    ).startsWith("Refused."),
  ).toBe(false);
});

test("600 字的 rerun 被拒，说清第几条、几字、怎么改，不带 Type validation failed", async () => {
  const text = await call({
    items: [item],
    rerun: ["bash ok.sh", "x".repeat(600)],
  });
  expect(text).toBe(
    "Refused. rerun 第 2 条有 600 字，超过 500 字：rerun 只写直接调用的核对命令（如「bun test 路径」）；长的核对逻辑复跑不了，改在 checks 写「无法复跑：原因」。",
  );
  expect(text).not.toContain("Type validation failed");
});

test("600 字的 check 被拒，说清第几条、几字、怎么改", async () => {
  const text = await call({ items: [item], checks: ["x".repeat(600)] });
  expect(text).toBe(
    "Refused. checks 第 1 条有 600 字，超过 500 字：拆成几条短的，每条一件事。",
  );
});

test("499 字的 rerun 照常进入证据门", async () => {
  const text = await call({ items: [item], rerun: ["x".repeat(499)] });
  expect(text.startsWith("Refused.")).toBe(false);
});

test("正好 500 字的 rerun、check 照常进入证据门，501 字被拒并报 501", async () => {
  const ok = "x".repeat(500);
  const over = "x".repeat(501);
  expect(
    (await call({ items: [item], rerun: [ok], checks: [ok] })).startsWith(
      "Refused.",
    ),
  ).toBe(false);
  expect(await call({ items: [item], rerun: [over] })).toBe(
    "Refused. rerun 第 1 条有 501 字，超过 500 字：rerun 只写直接调用的核对命令（如「bun test 路径」）；长的核对逻辑复跑不了，改在 checks 写「无法复跑：原因」。",
  );
  expect(await call({ items: [item], checks: [over] })).toBe(
    "Refused. checks 第 1 条有 501 字，超过 500 字：拆成几条短的，每条一件事。",
  );
});

test("recompute 的列数超限：execute 报一行中文，说清超了多少", async () => {
  const summary = (recompute: unknown) => ({
    items: [{ kind: "workspace_file", ref: "r.csv", recompute }],
  });
  const base = { source: "s.csv", group_by: ["省份"], sum: ["金额"] };
  expect(await call(summary({ ...base, group_by: ["a", "b", "c", "d"] }))).toBe(
    "Refused. 第 1 个交付物的 recompute.group_by 写了 4 列，最多 3 列。",
  );
  expect(await call(summary({ ...base, sum: [] }))).toBe(
    "Refused. 第 1 个交付物的 recompute.sum 至少写 1 列，要核对的金额列。",
  );
  expect(
    await call(summary({ ...base, sum: ["a", "b", "c", "d", "e", "f"] })),
  ).toBe("Refused. 第 1 个交付物的 recompute.sum 写了 6 列，最多 5 列。");
  expect(
    await call(
      summary({
        ...base,
        where: { a: "1", b: "1", c: "1", d: "1", e: "1", f: "1" },
      }),
    ),
  ).toBe("Refused. 第 1 个交付物的 recompute.where 写了 6 个条件，最多 5 个。");
  expect(await call(summary({ ...base, source: "" }))).toBe(
    "Refused. 第 1 个交付物的 recompute.source 要写来源文件的路径。",
  );
  expect((await call(summary(base))).startsWith("Refused.")).toBe(false);
});

test("每轮发给模型的 deliver_task 不带 recompute 的结构和说明：写法在接活回执里给", () => {
  const schema = z.toJSONSchema(deliver().parameters, {
    unrepresentable: "any",
    io: "input",
  }) as unknown as {
    properties: {
      items: { items: { properties: Record<string, unknown> } };
    };
  };
  expect(schema.properties.items.items.properties.recompute).toEqual({});
  expect(TOOL_BRIEFS.deliver_task?.description).not.toContain("recompute");
});

test("recompute 写错形状：execute 报一行中文，说清该怎么写", async () => {
  const reply = await call({
    items: [
      {
        kind: "workspace_file",
        ref: "r.csv",
        recompute: { source: "s.csv", group_by: "省份", sum: ["金额"] },
      },
    ],
  });
  expect(reply).toBe(
    "Refused. 第 1 个交付物的 recompute 写法不对：source 写来源文件路径，group_by、sum 写列名数组，where 写 {列: 值或值数组}，count_as 写笔数列名，decimals 写固定小数位，total 写 true 要求有合计行。",
  );
});

test("recompute.decimals 只收 0 到 6 的整数", async () => {
  const reply = (decimals: number) =>
    call({
      items: [
        {
          kind: "workspace_file",
          ref: "r.csv",
          recompute: { source: "s.csv", sum: ["金额"], decimals },
        },
      ],
    });
  expect(await reply(7)).toBe(
    "Refused. 第 1 个交付物的 recompute.decimals 写 0 到 6 的整数。",
  );
  expect(await reply(1.5)).toStartWith("Refused.");
  expect((await reply(2)).startsWith("Refused.")).toBe(false);
});
