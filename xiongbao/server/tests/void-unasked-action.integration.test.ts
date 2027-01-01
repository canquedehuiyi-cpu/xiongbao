/**
 * 不用问本人就做了的动作：默认放行的普通改动，或者本人存过「总是允许」的。做了以后员工接着说到一半，整个账号停用又恢复。
 * 这种动作没有审批记录，看板卡和群里那一行也不能只说「请重新交代」：照做就会再做一遍。
 *
 * 真的：数据库、审批的闸门、对话运行器、看板、群、停用和恢复。假的：动作（只数次数）和员工说的话。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { Observable, of } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalRequests, approvalRules, tasks } from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
} from "../src/tenant/voided";
import { asPersonChat } from "../src/threads/unattended-card";
import { groupWorld } from "./support/group-world";
import {
  board,
  database,
  runner,
  SaysHalf,
  setUp,
  talks,
  tearDown,
  type World,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

beforeAll(setUp);
afterAll(tearDown);

const MOMENTS = ["停用又马上恢复", "停下以后才恢复"] as const;
const { maybe } = VOIDED_ACTION_REASONS;
const DONE = [{ status: "failed" as const, why: maybe }];
const NOT_DONE = [{ status: "failed" as const, why: VOIDED_REASON }];

/** 头一段用一样工具，工具答了以后说到一半。 */
class UsesThenSays extends SaysHalf {
  constructor(
    agentId: string,
    private readonly tool: string,
  ) {
    super({ agentId });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    if (this.ran > 0) return super.run(input);
    this.ran += 1;
    const { threadId, runId } = input;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      ...callOf(this.tool, undefined, runId),
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}

/** 员工手上的那样工具：先过审批的闸门，再做。 */
function toolOf(
  w: World,
  {
    name = "calendar_create",
    answer = "建好了",
    botId = () => w.bot,
  }: { name?: string; answer?: string; botId?: () => string } = {},
) {
  const store = createApprovalStore(database, board);
  const service = createApprovalService(store, undefined, undefined, {
    settlement: "database",
  });
  const done = { times: 0 };
  const tools = async () =>
    [
      {
        definition: { name, description: "", parameters: {} },
        execute: async () => {
          const permit = await service.gate({
            actorId: w.id,
            botId: botId(),
            toolRef: "mcp/calendar/create_event",
            effect: "write",
            scope: "project",
            args: { title: "客户会" },
            target: {},
          } as never);
          done.times += 1;
          await permit?.complete(answer);
          return answer;
        },
      },
    ] as never[];
  return { store, done, tools };
}
const asked = (w: World) =>
  runAsTenant(w.id, () =>
    database
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, w.id)),
  );
const ends = (over: Promise<unknown>) =>
  Promise.race([over.catch(() => undefined), Bun.sleep(3_000)]);

for (const when of MOMENTS)
  for (const always of [false, true])
    test(`单聊：${always ? "本人「总是允许」的" : "默认放行的"}改动做了，员工说到一半，${when}：卡上说前面的动作可能做了`, async () => {
      const w = await world();
      await talks(w);
      const agent = new UsesThenSays(w.bot, "calendar_create");
      const { store, done, tools } = toolOf(w);
      if (always)
        await runAsTenant(w.id, async () => {
          await store.setEnabled(w.id, true);
          await database.insert(approvalRules).values({
            id: `rule-${w.id}`,
            ownerUserId: w.id,
            botId: w.bot,
            toolRef: "mcp/calendar/create_event",
            effect: "write",
            scope: "project",
            behaviour: "allow",
          } as never);
        });
      const turn = createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: tools,
      });
      const over = runAsTenant(w.id, () =>
        turn({
          ownerUserId: w.id,
          routineId: "x",
          agentId: w.bot,
          threadId: `thread-${w.id}`,
          instruction: "建一个客户会，再把名单整理出来",
          initiator: { kind: "person" },
        }),
      );
      await agent.half;
      expect([done.times, await asked(w)]).toEqual([1, []]);
      await w.ban();
      if (when === MOMENTS[0]) await w.back();
      await checkRunningTurnsForTests();
      await ends(over);
      if (when === MOMENTS[1]) await w.back();
      agent.goOn();
      await Bun.sleep(300);
      expect(await w.cards()).toEqual(DONE);
    }, 30_000);

for (const shared of [true, false])
  test(`${shared ? "有同事的群" : "自己的多员工对话"}：默认放行的改动做了，员工说到一半停用又恢复：不请人再说一遍`, async () => {
    const w = await world();
    const agent = new UsesThenSays(w.bot, "calendar_create");
    const ids: string[] = [];
    const { done, tools } = toolOf(w, { botId: () => ids[0] as string });
    const group = await groupWorld(w, { shared, agent, tools });
    ids.push(...group.bots);
    if (shared) {
      const colleague = await world();
      await runAsTenant(w.id, () =>
        group.groups.addMember(w.id, group.channel.id, {
          email: `${colleague.id}@example.test`,
        }),
      );
    }
    const key = await group.say("@Ada 建一个客户会，再把名单整理出来");
    const drained = group.drain();
    await agent.half;
    expect([done.times, await asked(w)]).toEqual([1, []]);
    await w.ban();
    await w.back();
    await checkRunningTurnsForTests();
    await ends(drained);
    agent.goOn();
    await Bun.sleep(300);
    const [line] = await group.lines(key);
    expect(line).toMatchObject({ status: "failed", text: GROUP_WAITING_ENDED });
    expect(await w.cards()).toEqual(DONE);
  }, 30_000);

test("群里员工只看了看、没有改过什么，说到一半停用又恢复：照旧请人再说一遍", async () => {
  const w = await world();
  const agent = new UsesThenSays(w.bot, "web_fetch");
  const { tools } = toolOf(w, { name: "web_fetch", answer: "页面上写着" });
  const group = await groupWorld(w, { shared: true, agent, tools });
  const key = await group.say("@Ada 看一眼首页");
  const drained = group.drain();
  await agent.half;
  await w.ban();
  await w.back();
  await checkRunningTurnsForTests();
  await ends(drained);
  agent.goOn();
  await Bun.sleep(300);
  const [line] = await group.lines(key);
  expect(line).toMatchObject({ status: "failed", text: VOIDED_IN_GROUP });
  expect(await w.cards()).toEqual(NOT_DONE);
}, 30_000);

/** 网页对话里的一轮：工具在里头就答了，再说到一半。 */
class StepThenHalf extends SaysHalf {
  constructor(
    agentId: string,
    private readonly steps: readonly BaseEvent[],
  ) {
    super({ agentId });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    const said = super.run(input);
    return new Observable((out) =>
      said.subscribe({
        next: (event) => {
          out.next(event);
          if (event.type === EventType.RUN_STARTED)
            for (const step of this.steps) out.next(step);
        },
        complete: () => out.complete(),
        error: (error) => out.error(error),
      }),
    );
  }
}

for (const when of MOMENTS)
  for (const [name, steps, left] of [
    ["建了日程", callOf("calendar_create", "建好了"), DONE],
    ["日程正在建、还没答", callOf("calendar_create"), DONE],
    [
      "日程没让建",
      callOf("calendar_create", "Refused. 员工没有这个工具的权限"),
      NOT_DONE,
    ],
    [
      "日程自己说没建成",
      callOf("calendar_create", '{"ok":false,"error":"没有写权限"}'),
      DONE,
    ],
    ["只看了网页", callOf("web_fetch", "页面上写着"), NOT_DONE],
    ["什么工具都没用", [], NOT_DONE],
  ] as const)
    test(`网页上交代的一句，${name}，说到一半，${when}`, async () => {
      const w = await world();
      await talks(w);
      const threadId = `thread-${w.id}`;
      const runId = randomUUID();
      const agent = new StepThenHalf(w.bot, steps);
      const input = {
        threadId,
        runId,
        messages: [{ id: randomUUID(), role: "user", content: "建一个客户会" }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      } as RunAgentInput;
      agent.threadId = threadId;
      agent.messages = input.messages;
      runAsTenant(w.id, () =>
        asPersonChat(() =>
          runner
            .run({ threadId, agent, input } as never)
            .subscribe({ error: () => undefined }),
        ),
      );
      await agent.half;
      await Bun.sleep(200);
      await w.ban();
      if (when === MOMENTS[0]) await w.back();
      await checkRunningTurnsForTests();
      await runner.stopTenant(w.id, { keepOwn: false });
      await Bun.sleep(300);
      if (when === MOMENTS[1]) await w.back();
      agent.goOn();
      await Bun.sleep(300);
      expect(await w.cards()).toEqual([...left]);
    }, 30_000);

for (const [name, steps, left] of [
  ["建了日程", callOf("calendar_create", "建好了"), DONE],
  ["日程正在建、还没答", callOf("calendar_create"), DONE],
  ["有一步读不出来", ['{"type":"TOOL_CALL_START", 断在这里'], DONE],
  [
    "停下来等一样东西、没有做",
    [
      ...callOf("calendar_create"),
      { type: EventType.RUN_FINISHED } as BaseEvent,
    ],
    NOT_DONE,
  ],
  ["只看了网页", callOf("web_fetch", "页面上写着"), NOT_DONE],
] as const)
  test(`服务器没了，库里留着这一轮走过的步骤，${name}：停用又恢复`, async () => {
    const w = await world();
    const runId = randomUUID();
    await storeSteps(database, {
      person: w.id,
      bot: w.bot,
      threadId: `thread-${w.id}`,
      runId,
      steps,
    });
    await runAsTenant(w.id, () =>
      database.insert(tasks).values({
        title: "建一个客户会",
        status: "running",
        source: "chat",
        runRef: runId,
        threadRef: `thread-${w.id}`,
        executorAgentId: w.bot,
        quotaUnits: 1,
      } as never),
    );
    await w.ban();
    await w.back();
    expect(await w.cards()).toEqual([...left]);
  }, 30_000);
