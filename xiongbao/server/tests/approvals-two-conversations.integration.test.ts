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

describe("the person goes on with another of their computers while both wait", () => {
  /** The server started again at no time, before the press, or after it. */
  const restarts = ["never", "before", "after"] as const;
  async function movedTo(
    deviceId: "laptop" | "desktop",
    from: "first" | "second",
    restart: (typeof restarts)[number],
    shared = false,
  ) {
    const d = await world(["laptop", "desktop"], {}, { shared });
    const first = await d.conversation("one", "two");
    const second = await d.conversation("three", "four");
    expect(await asking(d)).toEqual(["laptop: one", "desktop: three"]);
    if (restart === "before") d.restartWithTheOtherComputerFirst();
    await d.goOnWith(from === "first" ? first : second, deviceId);
    if (restart === "after") d.restartWithTheOtherComputerFirst();
    return d;
  }

  test("the one they left does nothing it was asked for before: they are asked again, about the new one", async () => {
    for (const restart of restarts) {
      const d = await movedTo("desktop", "first", restart);
      const [older] = await d.asked();
      await d.answer(String(older?.id));
      expect(d.ran).toEqual([]);
      expect(await asking(d)).toEqual(["desktop: three", "desktop: one"]);
      const allowed = await allowAll(d, (requests) => requests.at(-1));
      // The other conversation was on the new one already, and is asked about nothing twice.
      expect(allowed).toEqual([
        "desktop: one",
        "desktop: two",
        "desktop: three",
        "desktop: four",
      ]);
      expect(d.ran).toEqual(allowed);
    }
  });

  test("also what the employee was doing in another conversation than the one they said it in", async () => {
    for (const restart of restarts) {
      const d = await movedTo("desktop", "second", restart);
      const allowed = await allowAll(d, (requests) => requests[0]);
      expect(allowed).toEqual([
        "laptop: one",
        "desktop: three",
        "desktop: one",
        "desktop: four",
        "desktop: two",
      ]);
      // All of it but the first answer, which was about the laptop.
      expect(d.ran).toEqual(allowed.slice(1));
    }
  });

  test("the same with an employee they share with their team, which is not kept among their own", async () => {
    const d = await movedTo("desktop", "first", "after", true);
    const [older] = await d.asked();
    await d.answer(String(older?.id));
    expect(d.ran).toEqual([]);
    expect(await asking(d)).toEqual(["desktop: three", "desktop: one"]);
    const allowed = await allowAll(d, (requests) => requests.at(-1));
    expect(allowed).toEqual([
      "desktop: one",
      "desktop: two",
      "desktop: three",
      "desktop: four",
    ]);
    expect(d.ran).toEqual(allowed);
  });

  test("moved back before they answer, what was asked about it is done there, and not asked again", async () => {
    for (const restart of restarts) {
      const d = await world(["laptop", "desktop"]);
      const only = await d.conversation("one", "two");
      await d.goOnWith(only, "desktop");
      if (restart === "before") d.restartWithTheOtherComputerFirst();
      await d.goOnWith(only, "laptop");
      if (restart === "after") d.restartWithTheOtherComputerFirst();
      const allowed = await allowAll(d, (requests) => requests[0]);
      expect(allowed).toEqual(["laptop: one", "laptop: two"]);
      expect(d.ran).toEqual(allowed);
    }
  });

  test("what the employee is given next goes to the computer they chose, and after a restart as well", async () => {
    for (const restart of restarts) {
      const d = await movedTo("desktop", "first", restart);
      await d.conversation("five");
      expect((await asking(d)).at(-1)).toBe("desktop: five");
    }
  });

  test("the computer they chose is taken away: the one they left still does nothing unasked", async () => {
    for (const restart of restarts) {
      const d = await movedTo("desktop", "first", restart);
      d.remove("desktop");
      const [older] = await d.asked();
      await d.answer(String(older?.id));
      expect(d.ran).toEqual([]);
      expect(await asking(d)).toContain("laptop: one");
      const again = (await d.asked()).at(-1);
      await d.answer(String(again?.id));
      expect(d.ran).toEqual(["laptop: one"]);
    }
  });
});
