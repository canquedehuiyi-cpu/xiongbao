import { useNavigate, useRouter } from "@tanstack/react-router";
import type { ComposerDraft } from "@/components/channels/composer";
import {
  beginPendingStart,
  endPendingStart,
  pendingStartPath,
  stashFailedStart,
} from "@/lib/channels/pending-start";
import {
  CoworkerRoutingRefusedError,
  routeMessage,
} from "@/lib/channels/route";
import { firstMessagePreview, useStartChannel } from "@/lib/channels/start";
import { newId } from "@/lib/new-id";

/**
 * Start a conversation from what the person wrote, picking the employee for them when they named
 * nobody. The home composer and an unaddressed `/channel/new` share it, so the same words sent from
 * either place reach the same employee: one of them asking 「先选一位员工」 while the other picks was
 * two answers to one question.
 *
 * The placeholder opens at once (`pending-start.ts`); the picking and the making of the channel run
 * behind it. `fallbackId` is who gets the message when routing cannot run.
 */
export function useStartFromWords(fallbackId: string | undefined) {
  const { start, startChosen, startGroup, pending } = useStartChannel();
  const router = useRouter();
  const navigate = useNavigate();

  /**
   * Pick the Bot and make the channel behind the placeholder `pendingId`.
   *
   * A channel is pinned to one coworker for the life of its thread, so the coworker is chosen now,
   * before it is created. An `@` is an explicit choice and is honoured as-is. With no `@`, the
   * message is routed to the coworker it is for; if that routing cannot run, it falls back to the
   * same default the composer used to always use.
   *
   * Runs on after the page it was sent from has unmounted, which is the point. A failure goes back
   * to the home composer with the words and the reason, and the person is taken there only if they
   * are still looking at the placeholder; otherwise the next home page they open shows it.
   */
  const startBehind = async (pendingId: string, draft: ComposerDraft) => {
    // A `/` skill stays at the start of the words, where the server finds it and gives the Bot its
    // instructions, only if the Bot holds it (server/src/plugins/picked-skill.ts).
    // 附件先放在输入框里（`deferUploads`），由开始对话的流程在建好对话之后上传。
    const files = draft.files ?? [];
    try {
      if (draft.agentId) {
        // Recorded and started as one sequence, shared with `/channel/new`: the person already
        // decided, and the trail has to say so wherever they decided it.
        await startChosen(
          draft.agentId,
          draft.text,
          undefined,
          pendingId,
          files,
        );
        return;
      }
      let agentId: string | undefined;
      try {
        agentId = (await routeMessage(draft.text, undefined, draft.commandIds))
          .agentId;
      } catch (caught) {
        if (
          draft.commandIds.length ||
          caught instanceof CoworkerRoutingRefusedError
        )
          throw caught;
        agentId = fallbackId;
      }
      if (!agentId) throw new Error("没有可以接收这条消息的员工，请刷新页面。");
      await start(agentId, draft.text, undefined, pendingId, files);
    } catch (caught) {
      // 附件和字一起回到首页的输入框（审计 F10）：没开始成的对话，选过的文件也不该丢。
      stashFailedStart({
        text: draft.text,
        error: caught instanceof Error ? caught.message : "对话没能开始。",
        ...(files.length > 0 ? { files } : {}),
        agentId: draft.agentId,
        startId: pendingId,
      });
      if (router.state.location.pathname === pendingStartPath(pendingId))
        await navigate({ replace: true, to: "/" });
    } finally {
      endPendingStart(pendingId);
    }
  };

  /**
   * The conversation opens NOW, as a placeholder showing the message, and the Bot is picked and the
   * channel made behind it. Waiting for both is what kept send looking dead for seconds.
   */
  const startFromWords = async (draft: ComposerDraft) => {
    const pendingId = newId();
    beginPendingStart(pendingId, {
      // 占位页画的那一条：带附件时说一句附件正在上传。
      text: firstMessagePreview(draft.text, draft.files ?? []),
      agentId: draft.agentId,
      words: draft,
    });
    await navigate({ params: { startId: pendingId }, to: "/start/$startId" });
    void startBehind(pendingId, draft);
  };

  return { startFromWords, startChosen, startGroup, pending };
}
