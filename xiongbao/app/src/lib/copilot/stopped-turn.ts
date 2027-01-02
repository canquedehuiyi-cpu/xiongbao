import { type AbstractAgent, useAgent } from "@copilotkit/react-core/v2";
import {
  isBareRunStop,
  RUN_ENDED_EARLY,
  runStopReasonOf,
} from "@xiongbao/shared/run-stop";
import { useEffect, useState } from "react";
import { productName, shortName } from "@/lib/brand";
import { askConsentIfRunRefused } from "@/lib/legal/consent-watch";
import { reportIfQuotaRunError } from "@/lib/quota/guidance";

/**
 * Why the last turn ended without an answer, for a surface that has to say so itself.
 *
 * A run can end three ways. It finishes, which needs no explanation. It fails in the browser, which
 * arrives as an error. Or the Bot's own stream stops producing anything and this deployment ends the
 * turn for it, which arrives as a RUN_ERROR carrying the sentence the server wrote (see
 * server/src/channels/stall-guard.ts). The last two both leave the same hole on screen: the composer
 * unlocks, the spinner disappears, and nothing says what happened.
 *
 * The reason is kept as a sentence rather than a flag because the reasons are not interchangeable. A
 * Bot that refused, a Bot whose endpoint is down and a Bot that simply stopped talking are three
 * different things to be told, and only the thing that ended the turn knows which one it was.
 */

/**
 * The sentence to show, in the words of whatever ended the turn.
 *
 * Falls back only when there is genuinely nothing to pass on. Saying "the Bot stopped without saying
 * why" is honest about that; inventing a cause would not be, and this is the one moment a person has
 * no other way to find out what went wrong.
 */
export function stoppedReason(reported: unknown): string {
  if (connectionLost(reported)) return CONNECTION_LOST;
  const said =
    reported instanceof Error
      ? reported.message
      : typeof reported === "string"
        ? reported
        : "";
  const unreachable = backEndUnreachable(said);
  if (unreachable) return unreachable;
  // One sentence for a turn that broke off, whichever version wrote it: the older one said to try again.
  if (isBareRunStop(said) && runStopReasonOf(said)?.reason === "ended_early")
    return RUN_ENDED_EARLY;
  return said.trim() || "员工停下了，没有说原因。";
}

export const CONNECTION_LOST = "网络断了，没等到员工的回话。";

/** What each browser throws when a request or a stream is cut off: a `TypeError` in words of its own. */
function connectionLost(reported: unknown): boolean {
  return (
    reported instanceof Error &&
    reported.name === "TypeError" &&
    /failed to fetch|fetch failed|network|load failed|terminated/i.test(
      reported.message,
    )
  );
}

/**
 * The sentence for a turn's `RUN_ERROR`, in either chat surface.
 *
 * A turn refused for quota (story K4) opens the one guidance dialog — what ran out, and how to
 * upgrade or wait — and the chat's own line says the same in a sentence. One refused because the terms
 * changed takes the person to the page that asks. Every other run error is
 * passed on in the words of whatever ended the turn, as {@link stoppedReason} does.
 */
export function runErrorReason(event: unknown): string {
  askConsentIfRunRefused(event);
  const quota = reportIfQuotaRunError(event);
  if (quota) return `${quota.title}。${quota.sentence}。${quota.hint}`;
  return stoppedReason((event as { message?: unknown } | undefined)?.message);
}

/**
 * The one reason that is NOT passed on in its own words: the browser couldn't reach the runtime.
 *
 * The hosted back end's agent writes it as `REST <mode> request failed: <whatever came back>`,
 * and what came back is the server's raw body, JSON included (`{"error":"Failed to resolve Learning
 * Container"}`). Nothing in it is the person's to act on, so they are told what happened in their
 * terms and the original goes to the console for whoever is debugging.
 */
const REST_REQUEST_FAILED = /^REST (\w+) request failed\b/;

function backEndUnreachable(said: string): string | null {
  const match = REST_REQUEST_FAILED.exec(said.trim());
  if (!match) return null;
  console.warn(`${productName()}连不上后端。`, said);
  return match[1] === "run"
    ? `${shortName()}连不上后端，你的消息没有发出去。再试一次，或者退出后重新打开${shortName()}。`
    : `${shortName()}连不上后端。再试一次，或者退出后重新打开${shortName()}。`;
}

/**
 * How the last run in a thread's history ended, heard while the history is replayed.
 *
 * THE FAILURE IS NOT IN THE MESSAGES. A run that fails ends with a RUN_ERROR, which is an event, and
 * a thread's stored messages are only what was said. So a reload, or coming back later, showed the
 * person's message with nothing under it and no sign the run had failed.
 *
 * THE EVENT IS KEPT, THOUGH. The runtime stores every run's events, its terminal one included, and
 * joining the thread replays them to this browser run after run: the Intelligence gateway from its
 * event store, the in-memory runner from its own. That replay is the record of how each run ended,
 * in the words that ended it, so it is read here rather than kept a second time somewhere else.
 *
 * ONLY THE LAST RUN COUNTS. A run that started after a failure supersedes it, whatever came of it:
 * one that answered makes the failure old news, and one still going is not over yet.
 *
 * A STOP IS NOT A FAILURE, and needs nothing special: a run the person stopped ends with
 * RUN_FINISHED, outcome cancelled, as the runtime records it.
 *
 * NOTHING WHEN THE REPLAY BROKE. A connect that failed part way may have stopped after an old failure
 * and before the run that answered it, and a stale failure is worse than none. The caller drops the
 * answer the same way when the join ran out of time.
 *
 * STILL GOING IS HEARD TOO. A run the replay started and has not ended is a turn the Bot is answering
 * now, and the join is what carries the rest of it to this screen (see `joinWithin`).
 *
 * AND A STREAM THAT WENT UNDER IT. Once the connect is over, a run still `open` is one this screen stopped
 * hearing, broken off or closed without a word, and not one that ended: the server goes on with it.
 *
 * Subscribe before the connect starts: the agent hands a connect the subscribers it has then.
 */
export function followLastRun(agent: Pick<AbstractAgent, "subscribe">): {
  /** The last run's failure, in its own words, or null when it did not fail. */
  failure: () => string | null;
  /** Whether the last run the join has heard of started and has not ended yet. */
  running: () => boolean;
  /** The same, whether or not the connect has broken since. */
  open: () => boolean;
  /** Whether the connect broke: what was heard may stop anywhere. */
  broken: () => boolean;
  stop: () => void;
} {
  let failure: string | null = null;
  let broken = false;
  let open = false;
  const subscription = agent.subscribe({
    onRunStartedEvent: () => {
      failure = null;
      open = true;
    },
    onRunFinishedEvent: () => {
      failure = null;
      open = false;
    },
    onRunErrorEvent: ({ event }) => {
      failure = stoppedReason(event?.message);
      open = false;
    },
    onRunFailed: () => {
      broken = true;
    },
  });
  return {
    failure: () => (broken ? null : failure),
    running: () => !broken && open,
    open: () => open,
    broken: () => broken,
    stop: () => subscription.unsubscribe(),
  };
}

/**
 * Watch one Bot's runs and hold on to the reason the last one ended, if it ended badly.
 *
 * Bound by agent id rather than handed an agent, so a caller that only renders the packaged chat
 * does not have to reach for one: `useAgent` returns the same shared instance the chat itself binds
 * to, so this watches exactly the runs that chat starts.
 *
 * Cleared when the next run begins rather than on a timer. A sentence about a turn that is over
 * should stay until there is something newer to look at, and the person deciding when that is is the
 * one who sends the next message.
 */
export function useStoppedTurn(agentId: string): string | null {
  const { agent } = useAgent({ agentId });
  const [stopped, setStopped] = useState<string | null>(null);

  useEffect(() => {
    const subscription = agent.subscribe?.({
      onRunInitialized: () => setStopped(null),
      onRunErrorEvent: ({ event }) => setStopped(runErrorReason(event)),
      onRunFailed: ({ error }) => setStopped(stoppedReason(error)),
    });
    return () => subscription?.unsubscribe();
  }, [agent]);

  return stopped;
}
