/**
 * 在跟的卡，停用一下又马上恢复。恢复的那一刻卡都停在那里等本人；停用前的那一轮还要几秒才被停下，它在这几秒里接下的活、
 * 正赶上恢复时写的收尾，都不能让卡又变成「照常催」：系统随后自己去催，作废的活就接着做下去了。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { eq, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  pushDevices,
  taskEvents,
  tasks,
} from "../src/db/schema";
import { withModelRun } from "../src/models/token-metering";
import { createTurnRunner } from "../src/routines/run-turn";
import { ACCOUNT_CUT, heldSinceCut } from "../src/tasks/account-cut";
import { createBoardCards } from "../src/tasks/claim";
import { createDelivery } from "../src/tasks/delivery";
import { runDeliveryCheck } from "../src/tasks/delivery-checker";
import { deliveryTools } from "../src/tasks/delivery-tools";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import { testDatabaseUrl } from "./support/database";
import { untilBlockedBy } from "./support/locks";
import {
  board,
  COMPUTER,
  database,
  SaysAll,
  setUp,
  talks,
  tearDown,
  until,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

const delivery = createDelivery(database);
/** 另一个服务进程自己的连接。 */
const elsewhere = createDatabase(testDatabaseUrl(), { max: 2 });
afterAll(() => elsewhere.$client.end({ timeout: 5 }));

type Call = [tool: string, args: Record<string, unknown>];
const takeOn = (title?: string): Call => [
  "accept_task",
  { ...(title ? { title } : {}), due_at: "1 小时", criteria: "都核对" },
];
const handIn: Call = [
  "deliver_task",
  {
    items: [{ kind: "note", ref: "报价 3 万", title: "报价" }],
    checks: ["看过一遍"],
  },
];

/** 停用以前调 `early`，放开以后（那时已经恢复）才调 `late`，都是真的看板工具；然后停着，直到有人停它。 */
class TakesOnLate extends SaysAll {
  readonly half = Promise.withResolvers<void>();
  /** 看板工具每一次的答复。 */
  readonly answers: string[] = [];
  readonly #go = Promise.withResolvers<void>();
  readonly #acted = Promise.withResolvers<void>();
  #stop: () => void = () => {};
  constructor(
    private readonly w: World,
    private readonly late: Call[],
    private readonly early: Call[] = [],
    private readonly gate = createEvidenceGate(database),
  ) {
    super({ agentId: w.bot });
  }
  override abortRun = () => this.#stop();
  goOn = () => {
    this.#go.resolve();
    return this.#acted.promise;
  };
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const tools = deliveryTools({
      copies: undefined,
      delivery,
      gate: this.gate,
      board,
      ownerUserId: this.w.id,
      agentId: this.w.bot,
      timeZone: () => "Asia/Shanghai",
    });
    // 和内置员工一样，在这一轮的帧里调。
    const call = (calls: Call[]) =>
      new Promise<void>((resolve, reject) => {
        withModelRun(
          { runId, threadId },
          new Observable<BaseEvent>((inner) => {
            runAsTenant(this.w.id, async () => {
              for (const [name, args] of calls)
                this.answers.push(
                  String(
                    await tools
                      .find((tool) => tool.name === name)
                      ?.execute(args),
                  ),
                );
            })
              .then(resolve, reject)
              .finally(() => inner.complete());
          }) as never,
        ).subscribe();
      });
    return new Observable<BaseEvent>((out) => {
      out.next({ type: EventType.RUN_STARTED, threadId, runId } as BaseEvent);
      this.#stop = () => out.complete();
      call(this.early)
        .then(() => {
          this.half.resolve();
          return this.#go.promise;
        })
        .then(() => call(this.late))
        .then(this.#acted.resolve, this.#acted.reject);
    });
  }
}

const cardsOf = (w: World) =>
  runAsTenant(w.id, async () => {
    const rows = await database
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.tenantId, w.id));
    return Promise.all(rows.map(({ id }) => heldSinceCut(database, w.id, id)));
  });

/** 几个小时以后检查交付的走一遍，它自己催了哪几张卡。 */
const nudgedLater = async (w: World) => {
  const nudged: string[] = [];
  await runDeliveryCheck(
    {
      database,
      workHours: async () =>
        ({
          start: "00:00",
          end: "24:00",
          weekends: true,
          timeZone: "UTC",
        }) as never,
      notify: async () => "sent",
      nudge: async (_tenant, taskId) => {
        nudged.push(taskId);
        return "started";
      },
      turnRunning: async () => false,
      onlyTenants: [w.id],
    },
    new Date(Date.now() + 5 * 3_600_000),
  );
  return nudged;
};

const opened = (w: World, runRef?: string) =>
  board.opened({
    tenantId: w.id,
    title: "发报价",
    source: "chat",
    executorAgentId: w.bot,
    channelRef: `thread-${w.id}`,
    ...(runRef ? { runRef } : {}),
  } as never) as Promise<string>;

/** 一张在跟的卡，头一轮已经收了尾。 */
async function followed(w: World) {
  const runId = randomUUID();
  const card = await opened(w, runId);
  await delivery.accept(w.id, card, {
    runId,
    threadRef: `thread-${w.id}`,
    dueAt: null,
    actor: `agent:${w.bot}`,
  } as never);
  await delivery.runEnded(w.id, card, { runId, failed: false });
  return card;
}

for (const [what, before, calls, early, cards] of [
  ["在跟的卡上的一轮，恢复以后才接下另一件", followed, [takeOn("核对发票")]],
  [
    "普通对话的一轮，恢复以后才接下一件",
    undefined,
    [takeOn("核对发票")],
    [],
    // 接不下：活照旧是作废的那一件。
    1,
  ],
  [
    "一轮里接下两件，恢复以后才替第一件申请延期",
    undefined,
    [["request_extension", { due_at: "2 小时", reason: "还差两张" }]],
    [takeOn("发报价"), takeOn("核对发票")],
    2,
  ],
  [
    "派给它的卡，恢复以后才接下",
    async (w: World) =>
      delivery.markTracked(w.id, await opened(w), `user:${w.id}`, {
        threadRef: `thread-${w.id}`,
      }),
    [takeOn()],
  ],
  [
    "派给它的卡，恢复以后才接下并交付",
    async (w: World) =>
      delivery.markTracked(w.id, await opened(w), `user:${w.id}`, {
        threadRef: `thread-${w.id}`,
      }),
    [takeOn(), handIn],
  ],
] as [
  string,
  ((w: World) => Promise<unknown>) | undefined,
  Call[],
  Call[]?,
  number?,
][])
  test(`停用又马上恢复，${what}：不多开卡，也不自己接着做`, async () => {
    const w = await world("mail");
    await talks(w);
    await before?.(w);
    const agent = new TakesOnLate(w, calls, early);
    const turn = createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
      toolsForTurn: async () => [COMPUTER],
    });
    const ran = runAsTenant(w.id, () =>
      turn({
        ownerUserId: w.id,
        routineId: "follow-up",
        agentId: w.bot,
        threadId: `thread-${w.id}`,
        instruction: "把这件事办了",
        initiator: { kind: "person" },
      } as never),
    ).catch(() => undefined);
    await agent.half.promise;
    // 开卡在这一轮开始以后才写完。
    await Bun.sleep(200);
    await w.ban();
    await w.back();
    await agent.goOn();
    await checkRunningTurnsForTests();
    await ran;
    await Bun.sleep(200);
    expect(await cardsOf(w)).toHaveLength(cards ?? 1);
    expect(await nudgedLater(w)).toEqual([]);
  }, 40_000);

for (const [what, calls] of [
  ["接下以后交的", [takeOn(), handIn]],
  ["没接下就交的", [handIn]],
] as [string, Call[]][])
  test(`${what}活，正在核对时停用：不收，卡不算交了，恢复以后也不自己接着做`, async () => {
    const w = await world("mail");
    const checking = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const gate = createEvidenceGate(database);
    const agent = new TakesOnLate(w, calls, [], {
      ...gate,
      checkEvidence: async (input) => {
        checking.resolve();
        await checked.promise;
        return gate.checkEvidence(input);
      },
    });
    const turn = createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
      toolsForTurn: async () => [COMPUTER],
    });
    const ran = runAsTenant(w.id, () =>
      turn({
        ownerUserId: w.id,
        routineId: "follow-up",
        agentId: w.bot,
        threadId: `thread-${w.id}`,
        instruction: "把这件事办了",
        initiator: { kind: "person" },
      } as never),
    ).catch(() => undefined);
    await agent.half.promise;
    await until(w.cards, (cards) => cards.length > 0);
    const acted = agent.goOn();
    await checking.promise;
    await w.ban();
    checked.resolve();
    await acted;
    expect(agent.answers).toHaveLength(calls.length);
    expect(agent.answers.at(-1)).toContain("账号停用过");
    await checkRunningTurnsForTests();
    await ran;
    await w.back();
    expect(await w.cards()).toEqual([
      { status: "running", why: VOIDED_REASON },
    ]);
    expect(await cardsOf(w)).toEqual([true]);
    expect(await nudgedLater(w)).toEqual([]);
  }, 30_000);

for (const failed of [true, false])
  test(`恢复那一笔还没写完，停用前的那一轮${failed ? "被停下" : "说完"}收尾：卡仍停着，不自己接着做`, async () => {
    const w = await world("mail");
    const { id } = w;
    const card = await followed(w);
    const round = randomUUID();
    expect(await delivery.attachRun(id, card, round)).toBe(true);
    await runAsTenant(id, () =>
      database.insert(pushDevices).values({
        id: `pd-${id}`,
        ownerUserId: id,
        tenantId: id,
        projectId: "p",
        platform: "ios",
        token: `t-${id}`,
      } as never),
    );
    await w.ban();
    const held = Promise.withResolvers<Parameters<typeof untilBlockedBy>[0]>();
    const release = Promise.withResolvers<void>();
    // 恢复最后要改手机登记那一行：有人正占着，它停在那里，卡已经改了、还没提交。
    const holding = asPlatform(() =>
      database.transaction(async (tx) => {
        await tx
          .select()
          .from(pushDevices)
          .where(eq(pushDevices.ownerUserId, id))
          .for("update");
        held.resolve(tx);
        await release.promise;
      }),
    );
    const holder = await held.promise;
    const back = w.back();
    await untilBlockedBy(holder);
    const ended = createDelivery(elsewhere).runEnded(id, card, {
      runId: round,
      failed,
      ...(failed ? { error: "这一轮没有做完。" } : { firstSentence: "看了。" }),
    });
    // 它也等着：恢复占着这张卡。
    await Bun.sleep(300);
    release.resolve();
    await Promise.all([holding, back, ended]);
    expect(await cardsOf(w)).toEqual([true]);
    expect(await nudgedLater(w)).toEqual([]);
  }, 30_000);

test("那一轮的收尾和停住这张卡记在同一毫秒里：先收的尾，卡仍算停着", async () => {
  const w = await world("mail");
  const card = await followed(w);
  const line = (at: string, detail: object) => ({
    tenantId: w.id,
    taskId: card,
    kind: "run_failed" as const,
    actor: "system" as const,
    detail: detail as Record<string, unknown>,
    createdAt: sql`date_trunc('second', now()) + ${at}::interval`,
  });
  const held = await runAsTenant(w.id, async () => {
    await database
      .insert(taskEvents)
      .values([
        line("5.0001 seconds", { runId: randomUUID(), error: "停下了" }),
        line("5.0002 seconds", { reason: ACCOUNT_CUT, round: null }),
      ]);
    return heldSinceCut(database, w.id, card);
  });
  expect(held).toBe(true);
});

test("停着的旧卡不占员工的名额：照着提示重新放一张，他就来领", async () => {
  const w = await world("mail");
  const role = `采购-${w.id}`;
  const cards = createBoardCards(database, { maxParallel: () => 1 });
  const mine = <T>(work: () => Promise<T>) =>
    withSignInFrame(
      async () => ({ userId: w.id, via: "own" as const }),
      () => runAsTenant(w.id, work),
    );
  await mine(() =>
    database.insert(agentProfiles).values({
      agentId: w.bot,
      ownerUserId: w.id,
      title: role,
      roleDescription: "",
      avatarSeed: w.bot,
      visibility: "private",
    }),
  );
  const post = (title: string) =>
    mine(() => cards.create({ title, role, createdBy: w.id }));
  const claim = () => mine(() => cards.claimNextCard(w.bot));
  await post("订纸");
  const first = await claim();
  expect(first?.title).toBe("订纸");
  const task = await followed(w);
  await mine(() => cards.markStarted(first?.id as string, task));
  await post("订笔");
  // 手上的一张还在做，满了。
  expect(await claim()).toBeNull();
  await w.ban();
  await w.back();
  await post("订纸（重新交代）");
  expect((await claim())?.title).toBe("订纸（重新交代）");
}, 30_000);
