import { afterAll, describe, expect, test } from "bun:test";
import { withApprovalContext } from "../src/approvals/types";
import { peopleWithComputers } from "./support/own-computers";

/**
 * Two conversations with the same coworker, each waiting for the person at the same time, each about a
 * different one of the person's computers.
 *
 * Which computer the coworker uses was one answer for all its work: whatever it had started last. So
 * allowing what the first conversation asked found the coworker on the other computer, did nothing and
 * asked again, and that in turn moved it off the computer the second conversation had asked about. Always
 * answering the older request, the person was asked for ever. What a person allowed on one computer is
 * done there, whichever other conversation is under way, and each conversation stays on its computer.
 *
 * What is real here and what is not: `support/own-computers.ts`.
 */
const { world, leaveNothingBehind } = peopleWithComputers();
afterAll(leaveNothingBehind);

type World = Awaited<ReturnType<typeof world>>;

/** What the person is being asked, as they would say it: the command and the computer. */
const asking = async (d: World) =>
  (await d.asked()).map(
    ({ action }) =>
      `${action.machine}: ${(action.args as { command: string }).command}`,
  );

/** Two conversations of two commands each, both waiting: one on the laptop, one on the desktop. */
async function bothWaiting() {
  const d = await world(["laptop", "desktop"]);
  await d.conversation("one", "two");
  await d.conversation("three", "four");
  expect(await asking(d)).toEqual(["laptop: one", "desktop: three"]);
  return d;
}

/** The person allows everything they are asked, picking which next, until there is nothing left. */
async function allowAll(
  d: World,
  next: <T>(requests: T[]) => T | undefined,
): Promise<string[]> {
  const allowed: string[] = [];
  for (;;) {
    const request = next(await d.asked());
    if (!request) return allowed;
    // Asked about four things, they answer four times; more is the coworker asking over again.
    if (allowed.length === 8) throw new Error(`Asked on and on: ${allowed}`);
    allowed.push(
      `${request.action.machine}: ${(request.action.args as { command: string }).command}`,
    );
    await d.answer(request.id);
  }
}

describe("two conversations waiting for the person, on two computers", () => {
  test("always answering the older request: each thing is asked once and done where it was asked", async () => {
    const d = await bothWaiting();
    const allowed = await allowAll(d, (requests) => requests[0]);
    expect(allowed).toEqual([
      "laptop: one",
      "desktop: three",
      "laptop: two",
      "desktop: four",
    ]);
    expect(d.ran).toEqual(allowed);
  });

  test("always answering the newer request: the same", async () => {
    const d = await bothWaiting();
    const allowed = await allowAll(d, (requests) => requests.at(-1));
    expect(allowed).toEqual([
      "desktop: three",
      "desktop: four",
      "laptop: one",
      "laptop: two",
    ]);
    expect(d.ran).toEqual(allowed);
  });

  test("one is cancelled: it is not done and not asked again, and the other goes on", async () => {
    for (const cancelled of [0, 1]) {
      const d = await bothWaiting();
      const request = (await d.asked())[cancelled];
      await d.answer(String(request?.id), "deny");
      const rest = cancelled
        ? ["laptop: one", "laptop: two"]
        : ["desktop: three", "desktop: four"];
      expect(await asking(d)).toEqual(rest.slice(0, 1));
      expect(await allowAll(d, (requests) => requests[0])).toEqual(rest);
      expect(d.ran).toEqual(rest);
    }
  });

  test("the page, the device app and the server are opened again while both wait: nothing is asked again", async () => {
    const d = await bothWaiting();
    const before = await d.page();
    d.reopenTheAppOn("laptop");
    d.reopenTheAppOn("desktop");
    d.restartWithTheOtherComputerFirst();
    expect(await d.page()).toEqual(before);

    const [older] = await d.asked();
    await d.answer(String(older?.id));
    expect(d.ran).toEqual(["laptop: one"]);
    // The page left open elsewhere still shows it: answering it there does nothing a second time.
    await expect(d.answer(String(older?.id))).rejects.toThrow("already");
    expect(d.ran).toEqual(["laptop: one"]);

    expect(await allowAll(d, (requests) => requests[0])).toEqual([
      "desktop: three",
      "laptop: two",
      "desktop: four",
    ]);
    expect(d.ran).toEqual([
      "laptop: one",
      "desktop: three",
      "laptop: two",
      "desktop: four",
    ]);
  });

  test("the computer one was allowed for is gone: nothing is done until the person allows it on the other", async () => {
    const d = await bothWaiting();
    d.remove("laptop");
    const [older] = await d.asked();
    await d.answer(String(older?.id));
    expect(d.ran).toEqual([]);
    expect(await asking(d)).toEqual(["desktop: three", "desktop: one"]);
    const allowed = await allowAll(d, (requests) => requests[0]);
    expect(allowed).toEqual([
      "desktop: three",
      "desktop: one",
      "desktop: four",
      "desktop: two",
    ]);
    expect(d.ran).toEqual(allowed);
  });

  test("each request names its computer, and two of the same name are told apart", async () => {
    const named = async (names: Record<string, string>) => {
      const d = await world(["pc-4f9a21", "pc-00c4d2"], names);
      await d.conversation("one");
      await d.conversation("three");
      return (await d.page()).map(({ action }) => action.computer).toSorted();
    };
    expect(await named({ "pc-4f9a21": "办公室", "pc-00c4d2": "家里" })).toEqual(
      ["「办公室」", "「家里」"],
    );
    expect(
      await named({ "pc-4f9a21": "我的电脑", "pc-00c4d2": "我的电脑" }),
    ).toEqual(["「我的电脑」（尾号 00c4d2）", "「我的电脑」（尾号 4f9a21）"]);
  });

  test("a part the coworker hands to itself is done on the computer of the conversation it is for", async () => {
    const d = await world(["laptop", "desktop"]);
    await d.conversation("one");
    const { action } = await d.onlyAsked();
    // The turn of its own a subagent gets, started from a call of the conversation's turn.
    if (!action.continuation) throw new Error("It was not asked in a turn.");
    await withApprovalContext(action.continuation, () =>
      d.conversation("part"),
    );
    expect(await asking(d)).toEqual(["laptop: one", "laptop: part"]);
    const allowed = await allowAll(d, (requests) => requests[0]);
    expect(allowed).toEqual(["laptop: one", "laptop: part"]);
    expect(d.ran).toEqual(allowed);
  });

  test("a conversation and a crew: each goes on where it was asked", async () => {
    const d = await world(["laptop", "desktop"]);
    const run = await d.crew("one", "two");
    await d.conversation("three", "four");
    const [ofTheCrew, ofTheConversation] = await asking(d);
    const [crewOn, conversationOn] = [ofTheCrew, ofTheConversation].map(
      (each) => String(each).split(":")[0],
    );
    const allowed = await allowAll(d, (requests) => requests[0]);
    expect(allowed).toEqual([
      `${crewOn}: one`,
      `${conversationOn}: three`,
      `${crewOn}: two`,
      `${conversationOn}: four`,
    ]);
    expect(d.ran).toEqual(allowed);
    expect(await run.ended()).toMatchObject({ status: "done" });
  });
});
