import { expect, test } from "bun:test";
import { latestDirectChannel } from "@/components/app-sidebar/roster";
import type { ChannelSummary } from "@/lib/channels/queries";
import { latestChannelWith } from "@/skins/opendots/sidebar";
import { mainChannel } from "@/skins/openmuse/model";

/*
 * Clicking an employee in the 员工 list opens its most recent 单聊, picked in the browser from the
 * loaded conversations. An automation's own conversation is one Bot alone too, and after a firing it
 * is the most recent: picking it put the person's manual work back into the automation transcript,
 * where the next firing collided with it (online audit P1, Codex on canquedehuiyi-cpu/xiongbao#73).
 * The server's `direct` already leaves these out; the browser's pick does the same.
 */

function conversation(
  id: string,
  lastMessageAt: string,
  extra: Partial<ChannelSummary> = {},
): ChannelSummary {
  return {
    id,
    name: "巡检熊宝",
    agentIds: ["bot-1"],
    threadId: `thread-${id}`,
    lastMessageAt,
    summary: null,
    lastMessage: null,
    lastMessageAgentId: null,
    createdAt: "2026-12-01T00:00:00Z",
    pinned: false,
    lastReadAt: null,
    ...extra,
  } as ChannelSummary;
}

test("the newest one-to-one conversation is the one a click opens", () => {
  const older = conversation("older", "2026-12-10T08:00:00Z");
  const newer = conversation("newer", "2026-12-11T08:00:00Z");
  expect(latestDirectChannel([older, newer], "bot-1")?.id).toBe("newer");
});

test("an automation's own conversation is never picked, even when it moved last", () => {
  const manual = conversation("manual", "2026-12-10T08:00:00Z");
  const automation = conversation("automation", "2026-12-11T08:00:00Z", {
    automation: true,
  });
  expect(latestDirectChannel([manual, automation], "bot-1")?.id).toBe("manual");
  // With only the automation's, there is no direct conversation: the caller starts a new one.
  expect(latestDirectChannel([automation], "bot-1")).toBeUndefined();
});

test("the other skins' own picks leave it out too", () => {
  const manual = conversation("manual", "2026-12-10T08:00:00Z");
  const automation = conversation("automation", "2026-12-11T08:00:00Z", {
    automation: true,
  });
  // OpenDots reopens the most recent; OpenMuse takes the first the roster lists (newest first).
  expect(latestChannelWith([manual, automation], "bot-1")?.id).toBe("manual");
  expect(mainChannel("bot-1", [automation, manual])?.id).toBe("manual");
});

test("a chat app group thread's own conversation is never picked either, in any skin", () => {
  // Its replies go back to that Feishu group: manual work typed into it would be read there next time.
  const manual = conversation("manual", "2026-12-10T08:00:00Z");
  const group = conversation("group", "2026-12-11T08:00:00Z", {
    imThread: true,
  });
  expect(latestDirectChannel([manual, group], "bot-1")?.id).toBe("manual");
  expect(latestDirectChannel([group], "bot-1")).toBeUndefined();
  expect(latestChannelWith([manual, group], "bot-1")?.id).toBe("manual");
  expect(mainChannel("bot-1", [group, manual])?.id).toBe("manual");
});
