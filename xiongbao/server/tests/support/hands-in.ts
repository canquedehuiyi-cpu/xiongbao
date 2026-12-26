/** 把成果真的交到看板上、交完还在说客套话（或者不再说话）的员工。 */
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { Observable } from "rxjs";
import { createDelivery } from "../../src/tasks/delivery";
import { DELIVER_TASK } from "../../src/tasks/delivery-tools";
import { entryCardRefOf, roundOnCard } from "../../src/tasks/turn-cards";
import { runAsTenant } from "../../src/tenant/context";
import { database, SaysAll, type World } from "./parked-world";

const delivery = createDelivery(database);

/** 交完以后：再说一句客套话，说到一半；一句话也不说；或者交了没被收下，也不说话。 */
type Ends = "说客套话" | "不说话" | "没收下";

/** 真的把活交到看板上，然后停在那里（{@link Ends}），放开或被停下才收尾。 */
export class HandsIn extends SaysAll {
  readonly handedIn = Promise.withResolvers<void>();
  readonly #go = Promise.withResolvers<void>();
  #cut = () => {};
  constructor(
    readonly w: World,
    readonly ends: Ends = "说客套话",
  ) {
    super({ agentId: w.bot });
  }
  finish = () => this.#go.resolve();
  override abortRun = () => this.#cut();
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const { w, ends } = this;
    const speaks = ends === "说客套话";
    return new Observable<BaseEvent>((out) => {
      const say = (...events: object[]) => {
        for (const event of events) out.next(event as BaseEvent);
      };
      this.#cut = () => out.complete();
      say({ type: EventType.RUN_STARTED, threadId, runId });
      void (async () => {
        await runAsTenant(w.id, async () => {
          const entryRef = entryCardRefOf(runId);
          let card = null as Awaited<ReturnType<typeof delivery.cardOfRun>>;
          for (let n = 0; n < 40 && !card; n += 1) {
            card = await delivery.cardOfRun(w.id, {
              runId,
              agentId: w.bot,
              ...(entryRef ? { entryRef } : {}),
            });
            if (!card) await Bun.sleep(25);
          }
          if (!card) throw new Error("没有这一轮的卡");
          await delivery.accept(w.id, card.id, {
            runId,
            threadRef: threadId,
            actor: `agent:${w.bot}`,
            dueAt: null,
          });
          roundOnCard(runId, w.id, card.id);
          if (ends === "没收下") return;
          const merged = await delivery.delivered(w.id, card.id, {
            runId,
            agentId: w.bot,
            actor: `agent:${w.bot}`,
            deliverable: { notes: ["订单都提交了"] } as never,
          });
          if (!merged) throw new Error("没交上");
        });
        const toolCallId = `deliver-${runId}`;
        const messageId = `reply-${runId}`;
        say(
          {
            type: EventType.TOOL_CALL_START,
            toolCallId,
            toolCallName: DELIVER_TASK,
          },
          { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" },
          { type: EventType.TOOL_CALL_END, toolCallId },
          {
            type: EventType.TOOL_CALL_RESULT,
            messageId: `result-${runId}`,
            toolCallId,
            content: JSON.stringify(
              ends === "没收下" ? { bounced: true } : { delivered: true },
            ),
          },
        );
        if (speaks)
          say(
            {
              type: EventType.TEXT_MESSAGE_START,
              messageId,
              role: "assistant",
            },
            {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId,
              delta: "订单都提交了，成果在上面",
            },
          );
        await Bun.sleep(50);
        this.handedIn.resolve();
        await this.#go.promise;
        if (speaks)
          say(
            {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId,
              delta: "，请验收。",
            },
            { type: EventType.TEXT_MESSAGE_END, messageId },
          );
        say({ type: EventType.RUN_FINISHED, threadId, runId });
        out.complete();
      })().catch((error) => {
        this.handedIn.reject(error);
        out.error(error);
      });
    });
  }
}
