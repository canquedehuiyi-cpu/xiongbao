import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { createAgentProfileStore } from "../../src/agents/profile-store";
import type { AgentActor } from "../../src/agents/profile-types";
import {
  createChannelDispatch,
  dispatchStillWanted,
} from "../../src/channels/dispatch";
import { createChannelStore } from "../../src/channels/routes";
import { createThreadIdentity } from "../../src/channels/thread-identity";
import { createDatabase, type Database } from "../../src/db/client";
import { createTurnRunner } from "../../src/routines/run-turn";
import { createRoutineRunner } from "../../src/routines/runner";
import { createRoutineStore } from "../../src/routines/store";
import { createWaitingFirings } from "../../src/routines/waiting";
import { createTaskProjector } from "../../src/tasks/projector";
import { runAsTenant } from "../../src/tenant/context";
import { createLocalThreadPlatform } from "../../src/threads/local-platform";
import { PostgresAgentRunner } from "../../src/threads/postgres-runner";
import { createWorkQueue } from "../../src/work/queue";
import { testDatabaseUrl } from "./database";

/**
 * 服务器自己开工的那一套，接法和生产一样：真的运行器、轮次、派活和例行任务，只有模型是假的——一个按吩咐
 * 说完话的员工。给 `conversation-turns.integration.test.ts` 用；单独运行本文件就是另一个进程里的一台服务器。
 */

/** 一轮在员工那里的经过。 */
export type Told = {
  text: string;
  threadId: string;
  runId: string;
  state: "running" | "done" | "aborted";
  /** 它开始时，同一段对话里还有几轮没做完（本进程里的）。 */
  beside: number;
  /** 员工这一轮读到的、对话里先前的话。 */
  read: string[];
  startedAt: number;
  endedAt?: number;
  finish(): void;
  /** 停在请本人到电脑前帮忙上。 */
  askForHelp(): void;
};

export type Workplace = {
  told: Told[];
  said: string[];
  /** 不用等放行，过这么久自己做完；null 是等人调用 `finish`。 */
  doneAfterMs: number | null;
  /** 叫停了也听不见，照样干，像一个不理会停止的工具。 */
  deaf?: boolean;
  onEnd?: (turn: Told) => void;
};

/** 说半句、等放行、说完；被停就半路收住，和内置员工一样只收流、不报错。 */
export class WaitingBot extends AbstractAgent {
  private stopNow: (() => void) | undefined;
  constructor(
    agentId: string,
    private readonly place: Workplace,
  ) {
    super({ agentId });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    const place = this.place;
    return new Observable<BaseEvent>((subscriber) => {
      const words = input.messages.map((message) =>
        String(message.content ?? ""),
      );
      const messageId = `answer-${input.runId}`;
      const say = (event: Record<string, unknown>) =>
        subscriber.next(event as unknown as BaseEvent);
      const end = (state: "done" | "aborted") => {
        turn.state = state;
        turn.endedAt = Date.now();
        place.onEnd?.(turn);
      };
      const asked = words.at(-1) ?? "";
      const turn: Told = {
        text: /〔(.+?)〕/.exec(asked)?.[1] ?? asked,
        threadId: input.threadId,
        runId: input.runId,
        state: "running",
        beside: place.told.filter(
          (other) =>
            other.threadId === input.threadId && other.state === "running",
        ).length,
        read: words.slice(0, -1),
        startedAt: Date.now(),
        finish: () => {
          if (turn.state !== "running") return;
          end("done");
          say({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: `${turn.text}做完了`,
          });
          say({ type: EventType.TEXT_MESSAGE_END, messageId });
          say({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        },
        askForHelp: () =>
          say({
            type: EventType.TOOL_CALL_START,
            toolCallId: `help-${input.runId}`,
            toolCallName: "computer_request_help",
          }),
      };
      this.stopNow = () => {
        if (turn.state !== "running" || place.deaf) return;
        end("aborted");
        subscriber.complete();
      };
      place.told.push(turn);
      say({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      });
      say({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" });
      say({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "好的，" });
      if (place.doneAfterMs !== null)
        setTimeout(turn.finish, place.doneAfterMs);
    });
  }
  override abortRun(): void {
    this.stopNow?.();
    super.abortRun();
  }
  override clone(): WaitingBot {
    return this;
  }
}

/** 一台服务器：自己的运行器、自己的轮次、自己的派活和例行任务。 */
export function conversationServer(input: {
  database: Database;
  name: string;
  place: Workplace;
  /** 这个人的权限是不是被收回了。 */
  revoked?: () => boolean;
  /** 一轮最多做多久，叫停以后又最多再占着对话多久；不说就照生产的。 */
  clock?: { turnTimeoutMs: number; windDownMs: number };
}) {
  const { database, name, place } = input;
  const queue = createWorkQueue(database);
  const board = createTaskProjector(database);
  const profiles = createAgentProfileStore(
    database,
    new URL("https://managed.example.test/ag-ui"),
  );
  const channelStore = createChannelStore(
    database,
    profiles,
    createThreadIdentity("test-deployment"),
  );
  const runner = new PostgresAgentRunner(
    database,
    board,
    undefined,
    undefined,
    input.clock,
  );
  const runTurn = createTurnRunner({
    intelligence: createLocalThreadPlatform(runner),
    runner,
    // 停不下来的一轮，叫停以后马上就不等它了。
    ...(input.clock
      ? { ...input.clock, abortGraceMs: 50, observeGraceMs: 0 }
      : {}),
    buildAgentFor: async ({ agentId }) => new WaitingBot(agentId, place),
    // 有工具的一轮才走无人值守那一层，和生产一样。
    toolsForTurn: async () => [
      {
        definition: {
          name: "look",
          description: "看一眼",
          parameters: { type: "object", properties: {} },
        },
        execute: async () => "看过了",
      },
    ],
  });
  const hold = (turn: { threadId: string; runId: string; agentId: string }) =>
    runner.hold(turn);
  const dispatch = createChannelDispatch({
    queue,
    owner: name,
    board,
    channel: (actor, channelId) => channelStore.get(actor, channelId),
    bot: async (actor, agentId) => {
      if (input.revoked?.()) return null;
      const profile = await profiles.get(actor, agentId);
      return profile ? { id: agentId, name: profile.name } : null;
    },
    actorFor: async (id): Promise<AgentActor> => ({ id, role: "user" }),
    runTurn,
    hold,
    stillWanted: dispatchStillWanted(database),
    activity: async ({ text }) => {
      place.said.push(text);
    },
  });
  const firings = createWaitingFirings({
    database,
    queue,
    owner: name,
    attempt: (firing, since) => routines.attempt(firing, since),
  });
  const routines = createRoutineRunner({
    routineStore: createRoutineStore(database),
    channelStore,
    board,
    runTurn,
    accessRevokedOf: async () => input.revoked?.() ?? false,
    conversation: { hold, keep: firings.keep },
  });
  return { runner, runTurn, dispatch, routines, firings };
}

/*
 * 另一个进程里的一台服务器：两条循环照生产的样子转，例行任务的触发从标准输入一行一个编号地来，每一轮的经过
 * 一行一个地写到标准输出。标准输入关上就收工。
 */
if (import.meta.main) {
  const place: Workplace = {
    told: [],
    said: [],
    doneAfterMs: Number(process.argv[3] ?? 200),
    onEnd: ({ finish: _, ...turn }) => console.log(JSON.stringify(turn)),
  };
  const here = conversationServer({
    database: createDatabase(testDatabaseUrl(), { max: 5 }),
    name: process.argv[2] ?? "elsewhere",
    place,
  });
  const loop = async (work: () => Promise<unknown>) => {
    for (;;) {
      await runAsTenant("platform", work).catch((error) =>
        console.error(error),
      );
      await Bun.sleep(100);
    }
  };
  void loop(async () => {
    while (await here.dispatch.sweep()) {}
  });
  void loop(() => here.firings.tick());
  console.log(JSON.stringify({ ready: true }));
  for await (const line of console)
    if (line.trim())
      void runAsTenant("platform", () => here.routines.run(line.trim()));
  process.exit(0);
}
