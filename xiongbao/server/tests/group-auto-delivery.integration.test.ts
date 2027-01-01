import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, asc, eq, inArray, like } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channels,
  groupMessages,
  intelligenceChannelMappings,
  tasks,
  threadRunEvents,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { WORDS_ONLY } from "../src/tasks/answer-only";
import { createDelivery } from "../src/tasks/delivery";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 群里 @ 员工派的活，员工做完没调用 `deliver_task` 时，这一轮结束卡自动进等验收，和看板派活（`channels/dispatch.ts`）
 * 用同一套收尾（`tasks/auto-delivery.ts`）：带上这件活写过的工作区文件，并先等这一轮最后一批事件写进库。
 * 真实 PostgreSQL、真实的群会话、看板和证据门；模型是假的，一轮「做什么」由测试写进这一轮的事件里。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const projector = createTaskProjector(database);
const delivery = createDelivery(database);
const gate = createEvidenceGate(database);
const suite = randomUUID().slice(0, 8);
const prefix = `gad-${suite}`;
const profileStore = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const threadIdentity = createThreadIdentity("test-deployment");
const channelStore = createChannelStore(database, profileStore, threadIdentity);
const createdAgents: string[] = [];
const createdChannels: string[] = [];
const tenants: string[] = [];
let counter = 0;

function write(path: string): BaseEvent[] {
  counter += 1;
  const toolCallId = `gad-call-${suite}-${counter}`;
  return [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName: "computer_write_file",
    },
    {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId,
      delta: JSON.stringify({ path, contents: "x" }),
    },
    { type: EventType.TOOL_CALL_END, toolCallId },
    {
      type: EventType.TOOL_CALL_RESULT,
      messageId: `gad-result-${suite}-${counter}`,
      toolCallId,
      role: "tool",
      content: JSON.stringify({ ok: true, path }),
    },
  ] as unknown as BaseEvent[];
}

async function storeEvents(
  ownerId: string,
  threadId: string,
  agentId: string,
  runId: string,
  events: BaseEvent[],
  after = 0,
) {
  await runAsTenant(ownerId, async () => {
    await database
      .insert(threads)
      .values({ id: threadId, tenantId: ownerId, agentId })
      .onConflictDoNothing();
    await database
      .insert(threadRunEvents)
      .values(
        events.map((event, seq) => ({
          tenantId: ownerId,
          threadId,
          runId,
          seq: after + seq,
          event: event as unknown as Record<string, unknown>,
        })),
      )
      .onConflictDoNothing();
  });
}

async function setup(label: string) {
  const ownerId = `${prefix}-${label}`;
  const owner: AgentActor = { id: ownerId, role: "user" };
  tenants.push(ownerId);
  await runAsTenant(ownerId, () =>
    database
      .insert(users)
      .values({ id: ownerId, email: `${ownerId}@example.test` }),
  );
  return runAsTenant(ownerId, async () => {
    const make = async (name: string) => {
      const profile = await profileStore.create(owner, {
        name,
        title: "Tester",
        roleDescription: "Answer briefly.",
        visibility: "private",
      });
      createdAgents.push(profile.id);
      return profile.id;
    };
    const ada = await make("Ada");
    const grace = await make("Grace");
    const channel = await channelStore.create(owner, [ada, grace]);
    createdChannels.push(channel.id);
    return { ownerId, owner, ada, grace, channel };
  });
}

/** A group whose Bots do `work` in their turn, and whose last events land `landsAfterMs` after it ends. */
function conversations(
  who: Awaited<ReturnType<typeof setup>>,
  work: (input: Parameters<TurnRunner>[0]) => Promise<unknown>,
  options: {
    wait?: boolean;
    /** 员工这一轮说的话；默认谁也不叫。 */
    reply?: string;
    /** 群里的员工可以互相叫。 */
    relays?: boolean;
  } = {},
) {
  let landed: Promise<void> = Promise.resolve();
  const service = createGroupConversations({
    store: createGroupStore(database, () => threadIdentity.mint()),
    queue: createWorkQueue(database),
    owner: `${prefix}-replica-${who.ownerId}`,
    roster: async () => [
      { id: who.ada, name: "Ada" },
      { id: who.grace, name: "Grace" },
    ],
    runTurn: async (input) => {
      return (await work(input)) === "stopped"
        ? { replyText: options.reply ?? "先看了", stopped: true }
        : { replyText: options.reply ?? "好了。" };
    },
    caps: { maxDepth: options.relays ? 1 : 0, maxPerRun: 2 },
    mayAddress: async () => options.relays === true,
    auditStore: { insert: async () => undefined },
    progressEveryMs: 0,
    board: projector,
    delivery,
    workspaceFilesOf: (tenantId, runRef) =>
      gate.workspaceFilesOf({ tenantId, runRef }),
    ...(options.wait
      ? {
          eventsPersisted: async () => {
            await landed;
            return true;
          },
        }
      : {}),
  });
  return {
    service,
    /** Called by a turn that leaves its last events for later. */
    later: (write: () => Promise<void>) => {
      landed = new Promise<void>((resolve) =>
        setTimeout(() => void write().then(resolve), 150),
      );
    },
    drain: async () => {
      for (let i = 0; i < 10 && (await service.sweep()); i++) {}
      await landed;
    },
  };
}

/** 群里看到的，这个员工说的那一行。 */
const saidBy = async (
  { ownerId, channel }: Awaited<ReturnType<typeof setup>>,
  agentId: string,
) => {
  const [row] = await runAsTenant(ownerId, () =>
    database
      .select({ text: groupMessages.text, status: groupMessages.status })
      .from(groupMessages)
      .where(
        and(
          eq(groupMessages.channelId, channel.id),
          eq(groupMessages.agentId, agentId),
        ),
      ),
  );
  return row;
};

const cardsOf = (ownerId: string, executor: string) =>
  runAsTenant(ownerId, () =>
    database
      .select()
      .from(tasks)
      .where(
        and(eq(tasks.tenantId, ownerId), eq(tasks.executorAgentId, executor)),
      )
      .orderBy(asc(tasks.createdAt)),
  );

afterAll(async () => {
  try {
    await runAsTenant("platform", async () => {
      await database.delete(workItems).where(like(workItems.key, `${prefix}%`));
      for (const id of createdChannels) {
        await database
          .delete(intelligenceChannelMappings)
          .where(eq(intelligenceChannelMappings.channelId, id));
        await database.delete(channels).where(eq(channels.id, id));
      }
      if (createdAgents.length) {
        await database
          .delete(agentProfiles)
          .where(inArray(agentProfiles.agentId, createdAgents));
        await database.delete(agents).where(inArray(agents.id, createdAgents));
      }
    });
    for (const id of tenants)
      await runAsTenant(id, async () => {
        await database
          .delete(threadRunEvents)
          .where(eq(threadRunEvents.tenantId, id));
        await database.delete(threads).where(eq(threads.tenantId, id));
        await database.delete(tasks).where(eq(tasks.tenantId, id));
        await database.delete(users).where(eq(users.id, id));
      });
  } catch {
    // A leftover row is another suite's noise, not this suite's failure.
  }
  await database.$client.close();
});

describe("群聊：漏交付时自动进等验收，带上这一轮写过的工作区文件", () => {
  test("写过文件、没调用 deliver_task：进等验收，带上文件，包括流结束后才写进库的最后一个", async () => {
    const who = await setup("files");
    const group = conversations(
      who,
      async (input) => {
        const runId = input.runId ?? "";
        const thread = input.threadId ?? "";
        await storeEvents(who.ownerId, thread, input.agentId, runId, [
          ...write("actions.csv"),
          ...write("../escape.md"),
        ]);
        group.later(() =>
          storeEvents(
            who.ownerId,
            thread,
            input.agentId,
            runId,
            write("drafts/last.md"),
            1000,
          ),
        );
      },
      { wait: true },
    );
    await runAsTenant(who.ownerId, () =>
      group.service.send(who.ownerId, who.channel.id, {
        id: `${prefix}-m1`,
        text: "@Ada 整理会议纪要",
      }),
    );
    await runAsTenant("platform", () => group.drain());
    const [card] = await cardsOf(who.ownerId, who.ada);
    expect(card?.status).toBe("awaiting_review");
    expect(card?.tracked).toBe(false);
    expect(card?.deliverableRef).toEqual({
      kind: "deliverable",
      workspaceFiles: ["actions.csv", "drafts/last.md"],
    });
  });

  test("没写过文件：照旧，没有交付物", async () => {
    const who = await setup("nothing");
    const group = conversations(who, async () => {});
    await runAsTenant(who.ownerId, () =>
      group.service.send(who.ownerId, who.channel.id, {
        id: `${prefix}-m2`,
        text: "@Ada 你好",
      }),
    );
    await runAsTenant("platform", () => group.drain());
    const [card] = await cardsOf(who.ownerId, who.ada);
    expect(card?.status).toBe("awaiting_review");
    expect(card?.deliverableRef).toBeNull();
  });

  test("本人在它说到一半时点了停止：写过文件也不进等验收", async () => {
    const who = await setup("stopped");
    const group = conversations(who, async (input) => {
      await storeEvents(
        who.ownerId,
        input.threadId ?? "",
        input.agentId,
        input.runId ?? "",
        write("half.md"),
      );
      return "stopped";
    });
    await runAsTenant(who.ownerId, () =>
      group.service.send(who.ownerId, who.channel.id, {
        id: `${prefix}-m-stopped`,
        text: "@Ada 整理会议纪要",
      }),
    );
    await runAsTenant("platform", () => group.drain());
    const [card] = await cardsOf(who.ownerId, who.ada);
    expect(card?.status).toBe("failed");
    expect(card?.deliverableRef).toBeNull();
  });

  test("等批准的一轮，批准后接着做，说到一半本人点了停止：也不进等验收", async () => {
    for (const stopped of [true, false]) {
      const who = await setup(`carried-${stopped}`);
      const approvalId = `${prefix}-approval-${stopped}`;
      const group = conversations(who, async () => {
        throw new HeadlessToolSuspension("等你批准", {
          kind: "approval",
          approvalId,
        });
      });
      await runAsTenant(who.ownerId, () =>
        group.service.send(who.ownerId, who.channel.id, {
          id: `${prefix}-m-carried-${stopped}`,
          text: "@Ada 整理会议纪要",
        }),
      );
      await runAsTenant("platform", () => group.drain());
      await runAsTenant(who.ownerId, () =>
        group.service.continueWaiting(approvalId, async () => ({
          replyText: "批准了，我先看看",
          ...(stopped ? { stopped: true as const } : {}),
        })),
      );
      const [card] = await cardsOf(who.ownerId, who.ada);
      expect(card?.status).toBe(stopped ? "failed" : "awaiting_review");
    }
  });

  test("等批准的一轮，批准后只答了一段话：群里再收一次卡，卡上写的「只答了一段话」还在", async () => {
    const who = await setup("carried-words");
    const approvalId = `${prefix}-approval-words`;
    let runRef = "";
    const group = conversations(who, async ({ runId }) => {
      runRef = runId ?? "";
      throw new HeadlessToolSuspension("等你批准", {
        kind: "approval",
        approvalId,
      });
    });
    await runAsTenant(who.ownerId, () =>
      group.service.send(who.ownerId, who.channel.id, {
        id: `${prefix}-m-carried-words`,
        text: "@Ada 查一下报价",
      }),
    );
    await runAsTenant("platform", () => group.drain());
    const words = {
      kind: "deliverable" as const,
      notes: [WORDS_ONLY, "三家的报价都在这里。"],
      wordsOnly: true as const,
    };
    await runAsTenant(who.ownerId, () =>
      group.service.continueWaiting(approvalId, async () => {
        // 接着做的那一轮说完时，自己先收了卡（`threads/postgres-runner.ts`）。
        await projector.finished({
          tenantId: who.ownerId,
          runRef,
          deliverableRef: words,
        });
        return { replyText: "三家的报价都在这里。" };
      }),
    );
    const [card] = await cardsOf(who.ownerId, who.ada);
    expect(card?.status).toBe("awaiting_review");
    expect(card?.deliverableRef).toEqual(words);
  });

  test.each([true, false])(
    "说到一半、已经叫了别的员工时本人点了停止（%p）：停下的不再叫别人开工，群里写明没说完",
    async (stopped) => {
      const who = await setup(`relay-${stopped}`);
      const ran: string[] = [];
      const group = conversations(
        who,
        async ({ agentId }) => {
          ran.push(agentId);
          return stopped ? "stopped" : undefined;
        },
        { reply: "提纲拟好了。@Grace 你来核对数字。", relays: true },
      );
      await runAsTenant(who.ownerId, () =>
        group.service.send(who.ownerId, who.channel.id, {
          id: `${prefix}-m-relay-${stopped}`,
          text: "@Ada 整理会议纪要",
        }),
      );
      await runAsTenant("platform", () => group.drain());
      expect(ran.slice(0, 2)).toEqual(
        stopped ? [who.ada] : [who.ada, who.grace],
      );
      expect(await saidBy(who, who.ada)).toEqual(
        stopped
          ? { text: RUN_ENDED_EARLY, status: "failed" }
          : { text: "提纲拟好了。@Grace 你来核对数字。", status: "completed" },
      );
    },
  );

  test.each([true, false])(
    "等批准的一轮，批准后说到一半、已经叫了别的员工时本人点了停止（%p）：也一样，也不当成出错再来一次",
    async (stopped) => {
      const who = await setup(`carried-relay-${stopped}`);
      const approvalId = `${prefix}-approval-relay-${stopped}`;
      const ran: string[] = [];
      const group = conversations(
        who,
        async ({ agentId }) => {
          ran.push(agentId);
          if (agentId === who.ada)
            throw new HeadlessToolSuspension("等你批准", {
              kind: "approval",
              approvalId,
            });
        },
        { relays: true },
      );
      await runAsTenant(who.ownerId, () =>
        group.service.send(who.ownerId, who.channel.id, {
          id: `${prefix}-m-carried-relay-${stopped}`,
          text: "@Ada 整理会议纪要",
        }),
      );
      await runAsTenant("platform", () => group.drain());
      const replyText = "提纲拟好了。@Grace 你来核对数字。";
      expect(
        await runAsTenant(who.ownerId, () =>
          group.service.continueWaiting(approvalId, async () => ({
            replyText,
            ...(stopped ? { stopped: true as const } : {}),
          })),
        ),
      ).toEqual(stopped ? { replyText: "", stopped } : { replyText });
      await runAsTenant("platform", () => group.drain());
      expect(ran).toEqual(stopped ? [who.ada] : [who.ada, who.grace]);
      expect(await saidBy(who, who.ada)).toEqual(
        stopped
          ? { text: RUN_ENDED_EARLY, status: "failed" }
          : { text: replyText, status: "completed" },
      );
    },
  );

  test("在跟的卡，本人在它说到一半时点了停止：这一轮记没做完", async () => {
    const who = await setup("stopped-tracked");
    const group = conversations(who, async (input) => {
      const [card] = await runAsTenant(who.ownerId, () =>
        database
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.runRef, input.runId ?? "")),
      );
      if (!card) throw new Error("the turn opened no card");
      await delivery.markTracked(
        who.ownerId,
        card.id,
        `agent:${input.agentId}`,
      );
      await runAsTenant(who.ownerId, () =>
        database
          .update(tasks)
          .set({ acceptedAt: new Date(), activeRunRef: input.runId })
          .where(eq(tasks.id, card.id)),
      );
      return "stopped";
    });
    await runAsTenant(who.ownerId, () =>
      group.service.send(who.ownerId, who.channel.id, {
        id: `${prefix}-m-stopped-tracked`,
        text: "@Ada 整理会议纪要",
      }),
    );
    await runAsTenant("platform", () => group.drain());
    const [card] = await cardsOf(who.ownerId, who.ada);
    expect(card?.status).toBe("running");
    expect(card?.lastError).toBe(RUN_ENDED_EARLY);
  });

  test("在跟的卡（已接下、已交付）：交付物原样不动", async () => {
    const who = await setup("tracked");
    const handed = {
      kind: "deliverable" as const,
      notes: ["结论：三条风险"],
      checks: ["核对了合同"],
    };
    const group = conversations(who, async (input) => {
      const runId = input.runId ?? "";
      await storeEvents(
        who.ownerId,
        input.threadId ?? "",
        input.agentId,
        runId,
        write("extra/not-listed.md"),
      );
      const [card] = await runAsTenant(who.ownerId, () =>
        database
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.tenantId, who.ownerId), eq(tasks.runRef, runId))),
      );
      if (!card) throw new Error("the turn opened no card");
      // `accept_task` then `deliver_task`, in the turn.
      await delivery.markTracked(
        who.ownerId,
        card.id,
        `agent:${input.agentId}`,
      );
      await runAsTenant(who.ownerId, () =>
        database
          .update(tasks)
          .set({ acceptedAt: new Date(), activeRunRef: runId })
          .where(eq(tasks.id, card.id)),
      );
      await delivery.delivered(who.ownerId, card.id, {
        runId,
        agentId: input.agentId,
        actor: `agent:${input.agentId}`,
        deliverable: handed,
      });
    });
    await runAsTenant(who.ownerId, () =>
      group.service.send(who.ownerId, who.channel.id, {
        id: `${prefix}-m3`,
        text: "@Ada 审合同",
      }),
    );
    await runAsTenant("platform", () => group.drain());
    const [card] = await cardsOf(who.ownerId, who.ada);
    expect(card?.tracked).toBe(true);
    expect(card?.status).toBe("awaiting_review");
    expect(card?.deliverableRef).toEqual(handed);
  });
});
