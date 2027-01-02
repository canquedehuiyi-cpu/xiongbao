import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { claimInLine } from "../src/approvals/lines";
import { takeBackUndone } from "../src/approvals/reopen";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  ApprovalRefusedError,
  approvalAction,
  currentApprovalContext,
} from "../src/approvals/types";
import type { ChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalPreferences,
  approvalRequests,
  flowRunEvents,
  groupTaskRuns,
  groupTaskTemplates,
  tasks,
  users,
  wakerFlowRequests,
  wakerFlows,
  wakerGroups,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createActionStepRunner } from "../src/pipeline/action-step";
import { createDecisionReview } from "../src/pipeline/decision-review";
import { createPipelineStore } from "../src/pipeline/store";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import {
  createWakerFlowStore,
  flowRunEventWriter,
} from "../src/wakerflows/store";
import { createWorkQueue } from "../src/work/queue";
import {
  pauseAccountWork,
  type SignedInWith,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 只在组合验证分支：#166 把批准后的活排成队（同一台电脑、同一个对话一次一件），#163 在断开熊宝账号时把还没执行的
 * 批准退回重批、删掉队列里的那一项。两边合在一起，批过的不能自己执行，重新批准的只执行一次，仍按队来。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createApprovalStore(database);
const queue = createWorkQueue(database);
const owner = `combo-${randomUUID()}`;
await runAsTenant("platform", () =>
  database.insert(users).values({ id: owner, email: `${owner}@example.test` }),
);
afterAll(async () => {
  await runAsTenant(owner, async () => {
    for (const table of [
      flowRunEvents,
      tasks,
      groupTaskRuns,
      groupTaskTemplates,
      wakerFlowRequests,
      wakerFlows,
      wakerGroups,
      agents,
    ])
      await database.delete(table).where(eq(table.tenantId, owner));
    await database
      .delete(approvalPreferences)
      .where(eq(approvalPreferences.ownerUserId, owner));
    await database
      .delete(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, owner));
    await database
      .delete(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, owner));
    await database.delete(workItems).where(eq(workItems.tenantId, owner));
  });
  await runAsTenant("platform", () =>
    database.delete(users).where(eq(users.id, owner)),
  );
  await database.$client.close();
});

const ask = (toolRef: string, threadId: string) => {
  const args = { x: 1 };
  return runAsTenant(owner, () =>
    store.open(
      approvalAction({
        actorId: owner,
        botId: `avatar-${owner}`,
        toolRef,
        effect: "write",
        scope: "project",
        args,
        target: {},
        continuation: {
          runId: randomUUID(),
          threadId,
          toolCallId: randomUUID(),
          toolName: toolRef,
          args,
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
        },
      }),
    ),
  );
};
const signedIn = <T>(via: SignedInWith, work: () => Promise<T>) =>
  withSignInFrame(
    async () => ({ userId: owner, via }),
    () => runAsTenant(owner, work),
  );
/** 本人在网页上用原来的登录批准。 */
const approve = (id: string) =>
  signedIn("own", () => store.decide(owner, id, "allow_once", "web"));
const cut = () =>
  runAsTenant(owner, () =>
    database.transaction((tx) => takeBackUndone(tx, owner)),
  );
const take = async (by: string): Promise<string | undefined> => {
  const [item] = await runAsTenant("platform", () =>
    queue.claim({
      ...claimInLine("approval.resume"),
      owner: by,
      leaseMs: 900_000,
    }),
  );
  if (!item || item.payload.ownerUserId === owner) return item?.key;
  // 别的测试中断后留在这个库里的：放到一边再问。
  await runAsTenant("platform", () =>
    queue.release({
      kind: "approval.resume",
      key: item.key,
      owner: by,
      delayMs: 600_000,
      uncounted: true,
    }),
  );
  return take(by);
};
const finish = (key: string, by: string) =>
  runAsTenant("platform", () =>
    queue.finish({ kind: "approval.resume", key, owner: by }),
  );
const mine = () =>
  runAsTenant(owner, () =>
    database
      .select({ key: workItems.key, payload: workItems.payload })
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          eq(workItems.tenantId, owner),
          isNull(workItems.finishedAt),
        ),
      ),
  );
const status = async (id: string) =>
  (await runAsTenant(owner, () => store.get(owner, id))).status;

test("一个工作进程刚领走、后面还有排队的：断开后都要重批，重批的仍按同一台电脑一次一件，各领一次", async () => {
  const click = await ask("computer_desktop_click", "one");
  const command = await ask("host/run_command", "two");
  await approve(click.id);
  await approve(command.id);
  expect(await take("first")).toBe(click.id);
  // 同一台电脑，后面的在等。
  expect(await take("second")).toBeUndefined();

  await cut();
  expect([await status(click.id), await status(command.id)]).toEqual([
    "pending",
    "pending",
  ]);
  expect(await mine()).toEqual([]);
  // 领走的那个进程这时才去开工：开不了，也收不了尾。
  expect(
    await runAsTenant(owner, () =>
      store.consume(owner, click.id, click.action.actionDigest),
    ),
  ).toBe(false);

  await approve(command.id);
  await approve(click.id);
  expect(await finish(click.id, "first")).toBe(false);
  expect((await mine()).map(({ payload }) => payload.computer)).toEqual([
    owner,
    owner,
  ]);
  expect(await take("second")).toBe(command.id);
  expect(await take("third")).toBeUndefined();
  expect(await finish(command.id, "second")).toBe(true);
  expect(await take("third")).toBe(click.id);
  expect(await finish(click.id, "third")).toBe(true);
  expect(await take("third")).toBeUndefined();
});

test("真的走一遍续跑：断开时排着队的不执行；重新批准后执行一次，接着说话一次", async () => {
  const request = await ask("mcp/mail/send", "three");
  await approve(request.id);
  let ran = 0;
  let spoke = 0;
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: "combo",
    approvalService: createApprovalService(store, undefined, undefined, {
      settlement: "database",
    }),
    executeApprovedAction: async () => {
      ran += 1;
      return "发出去了";
    },
    database,
    responsibilityStore: {} as ResponsibilityStore,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async (turn) => {
      turn.onStarted?.();
      spoke += 1;
      return { replyText: "" };
    },
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id: owner }) as never,
    notify: async () => undefined,
  });
  await cut();
  await runAsTenant("platform", tick);
  expect([ran, spoke, await status(request.id)]).toEqual([0, 0, "pending"]);
  // 退回来的，熊宝登录批不了，聊天软件里点的也不算。
  for (const [via, from] of [
    ["xiongbao", "web"],
    ["unknown", "wechat"],
  ] as const)
    expect(
      await signedIn(via, () =>
        store.decide(owner, request.id, "allow_once", from),
      ).catch((error) => error),
    ).toBeInstanceOf(ApprovalRefusedError);
  expect(await status(request.id)).toBe("pending");
  await approve(request.id);
  await runAsTenant("platform", tick);
  await runAsTenant("platform", tick);
  expect([ran, spoke]).toEqual([1, 1]);
});

test("流程停在一个动作的批准上，批准后还没轮到就断开：退回重批，熊宝登录和聊天软件批不了；换绑以后也一样；本人用原来的登录批准，动作做一次，流程做完", async () => {
  const writer = `${owner}-writer`;
  await runAsTenant(owner, async () => {
    await database.insert(agents).values({
      id: writer,
      tenantId: owner,
      name: "小写",
      type: "built_in" as const,
      configuration: {},
    });
    await store.setEnabled(owner, true);
  });
  const service = createApprovalService(store, undefined, undefined, {
    settlement: "database",
    beforeDecision: (...asked) => createDecisionReview(pipeline)(...asked),
  });
  let sent = 0;
  const board = createTaskProjector(database);
  const canUse = async () => true;
  const pipeline = createPipelineStore({
    database,
    board,
    canUse,
    events: flowRunEventWriter,
    executeStep: async () => ({ status: "done" as const, output: "要点" }),
    actions: createActionStepRunner({
      guardTurn: async () => undefined,
      refusal: async () => null,
      granted: async () => true,
      audit: async () => undefined,
      callTool: async (input) => {
        const permit = await service.gate({
          actorId: input.actorId,
          botId: input.botId,
          toolRef: input.ref,
          effect: "write",
          scope: "crm",
          args: input.args,
          continuation: currentApprovalContext(),
        });
        if (permit && "replay" in permit)
          return permit.replay as { text: string; isError: boolean };
        sent += 1;
        const answer = { text: "已记录", isError: false };
        await permit?.complete(answer);
        return answer;
      },
    }),
  });
  const drives: Promise<unknown>[] = [];
  const flows = createWakerFlowStore({
    database,
    pipeline,
    board,
    canUse,
    drive: (run) => {
      drives.push(pipeline.advance(run));
    },
    actionTool: async () => null,
  });
  const bindTo = (accountId: string) =>
    runAsTenant(owner, async () => {
      await database
        .delete(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, owner));
      await database
        .insert(xiongbaoAccountLinks)
        .values({ userId: owner, accountId, userName: "熊宝用户" });
    });
  await bindTo(randomUUID());

  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: "combo-flow",
    approvalService: service,
    executeApprovedAction: async () => {
      throw new Error("流程的动作由流程自己做");
    },
    database,
    responsibilityStore: {} as ResponsibilityStore,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async () => ({ replyText: "" }),
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id: owner }) as never,
    notify: async () => undefined,
    pipeline,
  });
  const sweep = () => runAsTenant("platform", tick);

  const run = await signedIn("xiongbao", async () => {
    const created = await flows.create(owner, { idea: "客户纪要" });
    const flow = await flows.save(owner, owner, created.id, {
      revision: 0,
      plan: {
        name: "客户纪要",
        description: "",
        members: [{ agentId: writer, role: "记录员" }],
        inputs: [{ key: "customer", label: "客户", required: true }],
        steps: [
          {
            id: "record",
            kind: "action",
            agentId: writer,
            tool: "crm/create_note",
            args: { text: "{{customer}}" },
            inputKeys: ["customer"],
            outputKey: "note",
          },
        ],
      },
    });
    const { runId } = await flows.start(owner, owner, flow.id, {
      requestId: randomUUID(),
      revision: flow.revision,
      inputs: { customer: "甲公司" },
    });
    await Promise.all(drives);
    return { flowId: flow.id, runId: runId ?? "" };
  });
  const detail = () => flows.run(owner, run.flowId, run.runId);
  const id = (await detail()).steps[0]?.approvalId ?? "";
  const decide = (via: "web" | "wechat") => () =>
    service.decide(owner, id, "allow_once", via);

  await signedIn("xiongbao", decide("web"));
  expect((await mine()).map(({ key }) => key)).toEqual([id]);
  await runAsTenant(owner, () =>
    database
      .update(xiongbaoAccountLinks)
      .set({ disabled: true })
      .where(eq(xiongbaoAccountLinks.userId, owner)),
  );
  await cut();
  await pauseAccountWork({ database, abortRun: async () => undefined }, owner);
  await sweep();
  expect([sent, (await detail()).status, await status(id)]).toEqual([
    0,
    "awaiting_action",
    "pending",
  ]);

  const refused = async () => {
    for (const attempt of [
      () => signedIn("xiongbao", decide("web")),
      () => runAsTenant(owner, decide("wechat")),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(ApprovalRefusedError);
    expect([(await detail()).status, await status(id), await mine()]).toEqual([
      "awaiting_action",
      "pending",
      [],
    ]);
  };
  await refused();
  await bindTo(randomUUID());
  await refused();

  await signedIn("own", decide("web"));
  await sweep();
  await sweep();
  expect([sent, (await detail()).status]).toEqual([1, "done"]);
  expect((await detail()).steps[0]?.output).toBe("已记录");
});
