import { randomUUID } from "node:crypto";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  not,
  sql,
} from "drizzle-orm";
import { createBotLifecycleStore } from "../agents/lifecycle";
import type { Database } from "../db/client";
import { deliveryInbox } from "../db/schema/delivery";
import { workItems } from "../db/schema/work";
import { WAIT_AT_MOST_MS } from "../threads/one-at-a-time";
import { DEFAULT_MAX_ATTEMPTS } from "../work/queue";
import type { BindingTransport, DeliveryScope } from "./types";

/**
 * 一段对话里，本人从聊天软件、短信、手机 App 说的话排的那个队：先说的先做，不分从哪里说的、哪个进程收的。
 *
 * 就是工作队列里的 `delivery.inbound`。一句话一到就排进去（`created_at` 是说的先后），它那一轮真的开始了才出队；从那时起由
 * 运行器看着（`PostgresAgentRunner.ownWork`）。短信和手机 App 的由 `router.ts` 的 `sweep` 领来做。聊天软件的那边有人
 * 等着回话，由收到它的那个进程自己等、自己做：写着自己的名字（`claimed_by`），把到点的时刻（`run_at`）一直往后推，别处就领
 * 不走。进程没了，没有人再推，到点以后谁都领得到。
 *
 * 不用租约（`lease_until`）占着：队列把有租约的当成正在做，排在它前面的就领不走了，它又在等前面的，谁也动不了。
 */
const KIND = "delivery.inbound";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const unfinished = (threadId: string) =>
  and(
    eq(workItems.kind, KIND),
    isNull(workItems.finishedAt),
    sql`${workItems.payload}->>'threadId' = ${threadId}`,
  );

/** 叫停的时候它正要开工：开工了也停下。 */
const STOPPED = "stopped";
/** 它那一轮已经开始了，队里这一项要等做完才了结（`sweep` 领来做的）。 */
const BEGAN = "began";
const marked = (what: string) => sql<boolean>`${workItems.payload} ? ${what}`;

/**
 * 还排着的。已经开始了的由运行器看着。试满了次数的已经过去了；两个小时没人碰过的是卡死的旧记录，不能把后面的话一直堵住。
 */
const waiting = (threadId: string) =>
  and(
    unfinished(threadId),
    not(marked(BEGAN)),
    lt(workItems.attempts, DEFAULT_MAX_ATTEMPTS),
    gt(
      workItems.updatedAt,
      sql`now() - make_interval(secs => ${WAIT_AT_MOST_MS / 1000})`,
    ),
  );

/** 这段对话里，`id` 以前说的还有没开始的吗。`id` 不在队里的（网页上说的一句），队里的都算在它前面。 */
export async function saidBefore(
  database: Database,
  threadId: string,
  id: string,
): Promise<boolean> {
  const [one] = await database
    .select({ id: workItems.key })
    .from(workItems)
    .where(
      and(
        waiting(threadId),
        ne(workItems.key, id),
        sql`${workItems.createdAt} < coalesce((select own."created_at" from "work_items" own where own."kind" = ${KIND} and own."key" = ${id}), 'infinity')`,
      ),
    )
    .limit(1);
  return one !== undefined;
}

/** 排着的一项带着哪几句：等着的时候并进来的也在里面，照先后。 */
export function batchOf(item: {
  key: string;
  payload: Record<string, unknown>;
}): string[] {
  const { batch } = item.payload;
  return Array.isArray(batch) && batch.includes(item.key)
    ? batch.map(String)
    : [item.key];
}

export type Said = { id: string; text: string };

export function createInboundLine(database: Database) {
  const lifecycle = createBotLifecycleStore(database);
  const ours = (id: string, owner: string) =>
    and(
      eq(workItems.kind, KIND),
      eq(workItems.key, id),
      eq(workItems.claimedBy, owner),
      isNull(workItems.finishedAt),
    );
  const ownPayload = async (tx: Transaction, id: string, owner: string) => {
    const [item] = await tx
      .select({ payload: workItems.payload })
      .from(workItems)
      .where(ours(id, owner))
      .for("update");
    return item && (item.payload as Record<string, unknown>);
  };
  /** 这段对话的整个队，照先后锁住，再看每一句到了哪一步。 */
  const locked = async (
    tx: Transaction,
    threadId: string,
    which: typeof waiting,
  ) => {
    const items = await tx
      .select({ key: workItems.key, payload: workItems.payload })
      .from(workItems)
      .where(which(threadId))
      .orderBy(workItems.createdAt, workItems.key)
      .for("update");
    const rows = items.length
      ? await tx
          .select({
            id: deliveryInbox.id,
            state: deliveryInbox.state,
            bindingId: deliveryInbox.bindingId,
            ownerUserId: deliveryInbox.ownerUserId,
            agentId: deliveryInbox.agentId,
            createdAt: deliveryInbox.createdAt,
          })
          .from(deliveryInbox)
          .where(
            inArray(
              deliveryInbox.id,
              items.map(({ key }) => key),
            ),
          )
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    return items.map(({ key, payload }) => ({
      key,
      payload: payload as Record<string, unknown>,
      bindingId: byId.get(key)?.bindingId,
      state: byId.get(key)?.state,
      said: byId.get(key),
    }));
  };
  const finish = (tx: Transaction, ids: string[], reason?: string) =>
    tx
      .update(workItems)
      .set({
        finishedAt: sql`now()`,
        claimedBy: null,
        leaseUntil: null,
        updatedAt: sql`now()`,
        ...(reason === undefined ? {} : { lastError: reason }),
      })
      .where(and(eq(workItems.kind, KIND), inArray(workItems.key, ids)));
  const add = (tx: Transaction, id: string, payload: Record<string, unknown>) =>
    tx
      .update(workItems)
      .set({
        payload: sql`${workItems.payload} || ${JSON.stringify(payload)}::text::jsonb`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(workItems.kind, KIND), eq(workItems.key, id)));
  const until = (holdMs: number) =>
    sql`now() + make_interval(secs => ${holdMs / 1000})`;

  return {
    /** 聊天软件里来的一句：记下来，同一笔里排进队，由 `owner` 等着。同一条消息来过的答 null。 */
    async record(
      input: DeliveryScope & {
        bindingId: string;
        source: BindingTransport;
        realm: string;
        externalId: string;
        text: string;
      },
      by: {
        owner: string;
        holdMs: number;
        audience?: "im_group";
        /** 它自己了结（一句「停下」）：后面的话不并进来，不然跟着它一起没了。 */
        alone?: boolean;
      },
    ) {
      return database.transaction(async (tx) => {
        const [row] = await tx
          .insert(deliveryInbox)
          .values({ ...input, id: randomUUID() })
          .onConflictDoNothing()
          .returning();
        if (!row) return null;
        await tx.insert(workItems).values({
          kind: KIND,
          key: row.id,
          claimedBy: by.owner,
          runAt: until(by.holdMs),
          payload: {
            threadId: row.threadId,
            ...(by.audience ? { audience: by.audience } : {}),
            ...(by.alone ? { alone: true } : {}),
          },
        });
        return row;
      });
    },
    /**
     * 连发的几句（`coalesce.ts`）收齐了，成为一批，答领头那句的编号（`lead`）。排在它们前面的正好是同一个会话里还没开工
     * 的，就并进那一批，不管是哪个进程在等：答 `into`，由那一批去做。两样都没有的，是等的这一小会儿里都被叫停了。没听到
     * 回音的再收一次，结果一样。
     */
    async gather(
      { threadId, bindingId }: { threadId: string; bindingId: string },
      ids: string[],
    ): Promise<{ lead?: string; into?: string }> {
      return database.transaction(async (tx) => {
        const line = await locked(tx, threadId, waiting);
        const mine = ids.filter((id) =>
          line.some(({ key, state }) => key === id && state === "queued"),
        );
        const first = line.findIndex(({ key }) => mine.includes(key));
        const lead = line[first];
        if (!lead) {
          const into = line.find(
            (item) =>
              item.state === "queued" &&
              batchOf(item).some((id) => ids.includes(id)),
          );
          return into ? { into: into.key } : {};
        }
        const before = line[first - 1];
        const into =
          before?.state === "queued" &&
          before.bindingId === bindingId &&
          !before.payload.audience &&
          !before.payload.alone &&
          // What waited when the person's 熊宝 account was cut is not begun: what they said since is its own.
          "accountCut" in before.payload === "accountCut" in lead.payload &&
          // 它说完以后本人暂停过这位员工：轮到时它不开工（`pausedSince`），后来说的不能跟着一起没了，自己成一批。
          !(
            before.said &&
            (await lifecycle.pausedSince(
              before.said.ownerUserId,
              before.said.agentId,
              before.said.createdAt,
              tx,
            ))
          )
            ? before
            : lead;
        const already =
          into === lead && !lead.payload.batch ? [] : batchOf(into);
        // 自己这几句还没收齐的时候，别的服务器可能已经把它收到的一句并进了其中一句：一起带走，那一句没有别的地方记着。
        const brought = line
          .filter(({ key }) => mine.includes(key))
          .sort((a, b) => mine.indexOf(a.key) - mine.indexOf(b.key))
          .flatMap(batchOf);
        await add(tx, into.key, {
          batch: [...new Set([...already, ...brought])],
        });
        const others = mine.filter((id) => id !== into.key);
        if (others.length) await finish(tx, others);
        return into === lead ? { lead: lead.key } : { into: into.key };
      });
    },
    /** 还在等：接着占住。答 false 是它已经不归 `owner` 了。 */
    async hold(id: string, owner: string, holdMs: number): Promise<boolean> {
      const held = await database
        .update(workItems)
        .set({ runAt: until(holdMs), updatedAt: sql`now()` })
        .where(ours(id, owner))
        .returning({ id: workItems.key });
      return held.length > 0;
    },
    /**
     * 轮到它了，交给员工以前先记下。答这一批的几句，照先后；答 null 是不归 `owner` 做了：别处接过去了，或者叫停了、作废了。
     * 没听到回音的再问一次，答得一样。
     */
    async take(id: string, owner: string): Promise<Said[] | null> {
      return database.transaction(async (tx) => {
        const payload = await ownPayload(tx, id, owner);
        if (!payload) return null;
        const ids = batchOf({ key: id, payload });
        const taken = await tx
          .update(deliveryInbox)
          .set({ state: "running", error: null })
          .where(
            and(
              inArray(deliveryInbox.id, ids),
              inArray(deliveryInbox.state, ["queued", "running"]),
            ),
          )
          .returning({ id: deliveryInbox.id, text: deliveryInbox.text });
        const said = ids.flatMap((one) =>
          taken.filter((row) => row.id === one),
        );
        return said.some((row) => row.id === id) ? said : null;
      });
    },
    /** 对话又忙起来了，它没能开始：放回去接着等。答 false 是刚才叫停了，不等了。 */
    async putBack(id: string, owner: string, reason: string): Promise<boolean> {
      return database.transaction(async (tx) => {
        const payload = await ownPayload(tx, id, owner);
        if (!payload) return false;
        const stopped = STOPPED in payload;
        await tx
          .update(deliveryInbox)
          .set(
            stopped
              ? { state: "failed", error: reason }
              : { state: "queued", error: null },
          )
          .where(
            and(
              inArray(deliveryInbox.id, batchOf({ key: id, payload })),
              eq(deliveryInbox.state, "running"),
            ),
          );
        if (stopped) await finish(tx, [id], reason);
        return !stopped;
      });
    },
    /**
     * 本人说了 `id` 这句「停下」：在它以前说的、还没开工的都不做了。答放下了哪几句（`dropped`），和已经拿在手里的几句
     * （`starting`）：正要开工的在它身上记一笔，开工的那一边看见了就停（`began`）。`from`：只管从这个会话说的那几句。
     */
    async stop(
      threadId: string,
      id: string,
      reason: string,
      from?: string,
    ): Promise<{ dropped: string[]; starting: string[] }> {
      return database.transaction(async (tx) => {
        const line = await locked(tx, threadId, unfinished);
        const here = line.findIndex(({ key }) => key === id);
        const dropped: string[] = [];
        const starting: string[] = [];
        for (const item of here < 0 ? line : line.slice(0, here)) {
          if (from && item.bindingId !== from) continue;
          const ids = batchOf(item);
          const texts = async (
            rows: PromiseLike<{ id: string; text: string }[]>,
          ) => {
            const found = await rows;
            return ids.flatMap((one) =>
              found.filter((row) => row.id === one).map(({ text }) => text),
            );
          };
          const said = { id: deliveryInbox.id, text: deliveryInbox.text };
          if (item.state === "running") {
            await add(tx, item.key, { [STOPPED]: true });
            starting.push(
              ...(await texts(
                tx
                  .select(said)
                  .from(deliveryInbox)
                  .where(inArray(deliveryInbox.id, ids)),
              )),
            );
          } else if (item.state === "queued") {
            dropped.push(
              ...(await texts(
                tx
                  .update(deliveryInbox)
                  .set({ state: "failed", error: reason })
                  .where(
                    and(
                      inArray(deliveryInbox.id, ids),
                      eq(deliveryInbox.state, "queued"),
                    ),
                  )
                  .returning(said),
              )),
            );
            await finish(tx, [item.key], reason);
          }
        }
        return { dropped, starting };
      });
    },
    /**
     * 本人在这个会话里说的、还在等或者在做的，落在和这位员工的别的对话里的几句：等着的时候他在网页上用了另一段，会话就连到
     * 那段去了，先说的还在原来那段里。停下来等他批准过的（`accepted`）也算：批准以后可能正接着做。
     */
    async elsewhere(
      { agentId, threadId }: DeliveryScope,
      bindingId: string,
    ): Promise<(DeliveryScope & { id: string; begun: boolean })[]> {
      const rows = await database
        .select()
        .from(deliveryInbox)
        .where(
          and(
            eq(deliveryInbox.bindingId, bindingId),
            // 换连到别的员工的账号（Slack、Teams）编号不变：那边的活不归这声「停下」管。
            eq(deliveryInbox.agentId, agentId),
            ne(deliveryInbox.threadId, threadId),
            inArray(deliveryInbox.state, ["queued", "running", "accepted"]),
            gt(deliveryInbox.createdAt, sql`now() - interval '1 day'`),
          ),
        );
      return rows.map((row) => ({
        id: row.id,
        begun: row.state !== "queued",
        ownerUserId: row.ownerUserId,
        channelId: row.channelId,
        agentId: row.agentId,
        threadId: row.threadId,
      }));
    },
    /**
     * 这段对话里在做的、停下等本人的那一轮，是从哪个会话说的。会话后来连到了和这位员工的另一段对话，做到一半要问他的、要他批准的
     * 还是回到那里。
     */
    async saidFrom(threadId: string): Promise<string | undefined> {
      const [row] = await database
        .select({ bindingId: deliveryInbox.bindingId })
        .from(deliveryInbox)
        .where(
          and(
            eq(deliveryInbox.threadId, threadId),
            inArray(deliveryInbox.state, ["running", "accepted"]),
            gt(deliveryInbox.createdAt, sql`now() - interval '1 day'`),
          ),
        )
        .orderBy(
          desc(eq(deliveryInbox.state, "running")),
          desc(deliveryInbox.createdAt),
        )
        .limit(1);
      return row?.bindingId ?? undefined;
    },
    /**
     * `id` 那一轮真的开始了，以后由运行器看着。`over`：出队；不然留到它做完，由做它的那一边了结。答它正要开始的时候本人
     * 叫停了没有（{@link stop}）。没听到回音的再写一次，答得一样。
     */
    async began(id: string, over: boolean): Promise<boolean> {
      const [item] = await database
        .update(workItems)
        .set({
          payload: sql`${workItems.payload} || ${JSON.stringify({ [BEGAN]: true })}::text::jsonb`,
          updatedAt: sql`now()`,
          ...(over
            ? { finishedAt: sql`now()`, claimedBy: null, leaseUntil: null }
            : {}),
        })
        .where(and(eq(workItems.kind, KIND), eq(workItems.key, id)))
        .returning({ stopped: marked(STOPPED) });
      return item?.stopped === true;
    },
    /** 这一轮带着哪几句。过去了的也查得到。 */
    async batch(id: string): Promise<string[]> {
      const [item] = await database
        .select({ key: workItems.key, payload: workItems.payload })
        .from(workItems)
        .where(and(eq(workItems.kind, KIND), eq(workItems.key, id)));
      return item
        ? batchOf({
            key: item.key,
            payload: item.payload as Record<string, unknown>,
          })
        : [id];
    },
  };
}
export type InboundLine = ReturnType<typeof createInboundLine>;
