import { and, eq, isNull } from "drizzle-orm";
import { groupSourceForRun } from "../channels/group";
import type { Database } from "../db/client";
import {
  channelAgents,
  channelMemberships,
  channels,
  intelligenceChannelMappings,
} from "../db/schema";
import type { RunAssertion } from "./callback-token";

/** The conversation a run came from, and the Bot that conversation is with. */
export type RunSource = { channelId: string; botId: string };

/**
 * A run's source conversation: a channel's own thread, or a Bot's thread in a group conversation.
 * The group lookup applies the same live-membership and own-Bot checks. See channels/group.ts.
 */
export function runSources(database: Database) {
  const channelSourceForRun = async (
    run: RunAssertion,
  ): Promise<RunSource | null> => {
    if (!run.threadId) return null;
    const sources = await database
      .select({ channelId: channels.id, botId: channelAgents.agentId })
      .from(intelligenceChannelMappings)
      .innerJoin(
        channels,
        eq(channels.id, intelligenceChannelMappings.channelId),
      )
      .innerJoin(
        channelMemberships,
        and(
          eq(channelMemberships.channelId, channels.id),
          eq(channelMemberships.userId, run.actorId),
        ),
      )
      .innerJoin(channelAgents, eq(channelAgents.channelId, channels.id))
      .where(
        and(
          eq(intelligenceChannelMappings.threadId, run.threadId),
          eq(intelligenceChannelMappings.userId, run.actorId),
          isNull(channels.deletedAt),
        ),
      );
    return (
      sources.find((source) => source.botId === run.botId) ??
      (run.handoff ? (sources[0] ?? null) : null)
    );
  };
  return {
    channelSourceForRun,
    sourceForCoordinationRun: async (
      run: RunAssertion,
    ): Promise<RunSource | null> =>
      (await channelSourceForRun(run)) ?? groupSourceForRun(database, run),
  };
}
