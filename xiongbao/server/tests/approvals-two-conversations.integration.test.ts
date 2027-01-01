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
    await d.remove("laptop");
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
  const each = (
    what: string,
    run: (restart: (typeof restarts)[number]) => Promise<void>,
  ) => {
    for (const restart of restarts)
      test(`${what} (the server starts again: ${restart})`, () => run(restart));
  };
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

  each(
    "the one they left does nothing it was asked for before: they are asked again, about the new one",
    async (restart) => {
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
    },
  );

  each(
    "the other conversation is not moved: what it was asked about is done where it is",
    async (restart) => {
      const d = await movedTo("desktop", "second", restart);
      const allowed = await allowAll(d, (requests) => requests[0]);
      expect(allowed).toEqual([
        "laptop: one",
        "desktop: three",
        "laptop: two",
        "desktop: four",
      ]);
      expect(d.ran).toEqual(allowed);
    },
  );

  each(
    "what the conversation had handed to a colleague goes with it, and nothing of the other's",
    async (restart) => {
      const d = await world(["laptop", "desktop"]);
      const first = await d.conversation("one");
      await d.handedOver(first, "part", "rest");
      // Handed over while nothing was said, it was on a computer of its own choosing.
      const before = await asking(d);
      expect(before[0]).toBe("laptop: one");
      expect(before[1]).toMatch(/: part$/);
      const [left, gone] = String(before[1]).startsWith("laptop")
        ? ["laptop", "desktop"]
        : ["desktop", "laptop"];
      if (restart === "before") d.restartWithTheOtherComputerFirst();
      await d.goOnWith(first, String(gone));
      if (restart === "after") d.restartWithTheOtherComputerFirst();
      const allowed = await allowAll(d, (requests) => requests.at(-1));
      expect(allowed.slice(0, 3)).toEqual([
        `${left}: part`,
        `${gone}: part`,
        `${gone}: rest`,
      ]);
      expect(d.ran.slice(0, 2)).toEqual([`${gone}: part`, `${gone}: rest`]);
      expect(d.ran.at(-1)).toBe(`${gone}: one`);
      // Handed over since, it goes there from the start.
      await d.handedOver(first, "more");
      expect(await asking(d)).toEqual([`${gone}: more`]);
    },
  );

  test("they switch while a colleague's step they allowed is being done: that one is done once, and the rest is asked about the new one", async () => {
    const d = await world(["laptop", "desktop"]);
    const first = await d.conversation("one");
    await d.handedOver(first, "part", "rest");
    const [, part] = await asking(d);
    const left = String(part).split(":")[0];
    const gone = left === "laptop" ? "desktop" : "laptop";
    d.during.set("part", () => d.goOnWith(first, gone));
    await d.answer(String((await d.asked())[1]?.id));
    expect(d.ran).toEqual([`${left}: part`]);
    expect(await asking(d)).toEqual(["laptop: one", `${gone}: rest`]);
    await d.answer(String((await d.asked())[1]?.id));
    expect(d.ran).toEqual([`${left}: part`, `${gone}: rest`]);
  });

  test("they switch after allowing a colleague's step and before it is done: the old one does nothing, and they are asked about the new one", async () => {
    const d = await world(["laptop", "desktop"]);
    const first = await d.conversation("one");
    await d.handedOver(first, "part", "rest");
    const part = (await asking(d))[1];
    const gone = String(part).startsWith("laptop") ? "desktop" : "laptop";
    await d.answer(String((await d.asked())[1]?.id), "allow_once", () =>
      d.goOnWith(first, gone),
    );
    expect(d.ran).toEqual([]);
    expect(await asking(d)).toEqual(["laptop: one", `${gone}: part`]);
    await d.answer(String((await d.asked())[1]?.id));
    expect(d.ran).toEqual([`${gone}: part`]);
    expect(await asking(d)).toEqual(["laptop: one", `${gone}: rest`]);
  });

  for (const then of ["", ", and on with the same computer after all"])
    test(`「暂不」 after allowing a colleague's step and before it is done${then}: it is not done, and the colleague goes on to say so`, async () => {
      const d = await world(["laptop"]);
      const first = await d.conversation("one");
      await d.handedOver(first, "part");
      expect(await asking(d)).toEqual(["laptop: one", "laptop: part"]);
      await d.answer(
        String((await d.asked())[1]?.id),
        "allow_once",
        async () => {
          await d.notNow(first);
          if (then) await d.goOnWith(first, "laptop");
        },
      );
      expect(d.ran).toEqual([]);
      // Told that it was not done, it asks for it once more, and only their word has it done.
      expect(await asking(d)).toEqual(["laptop: one", "laptop: part"]);
      await d.answer(String((await d.asked())[1]?.id));
      expect(d.ran).toEqual(["laptop: part"]);
    });

  test("handed to an employee somebody else shares: which of their own computers they go on with, or 「暂不」, does not have them asked about the other person's again", async () => {
    const d = await world(["theirs"], {}, { shared: true, colleague: true });
    await d.alsoHas("laptop", "desktop");
    const first = await d.conversation("one");
    await d.handedOver(first, "part", "rest");
    expect(await asking(d)).toEqual(["theirs: one", "theirs: part"]);
    await d.goOnWith(first, "desktop");
    await d.answer(String((await d.asked())[1]?.id), "allow_once", () =>
      d.notNow(first),
    );
    expect(d.ran).toEqual(["theirs: part"]);
    expect(await asking(d)).toEqual(["theirs: one", "theirs: rest"]);
  });

  test("allowed by somebody who uses a shared employee, and its owner takes that computer off the list and pairs it again: asked again", async () => {
    const d = await world(["theirs"], {}, { shared: true, colleague: true });
    await d.conversation("one");
    await d.answer((await d.onlyAsked()).id, "allow_once", async () => {
      await d.remove("theirs");
      d.pairAgain("theirs");
    });
    expect(d.ran).toEqual([]);
    expect(await asking(d)).toEqual(["theirs: one"]);
    await d.answer((await d.onlyAsked()).id);
    expect(d.ran).toEqual(["theirs: one"]);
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

  each(
    "moved back before they answer, what was asked about it is done there, and not asked again",
    async (restart) => {
      const d = await world(["laptop", "desktop"]);
      const only = await d.conversation("one", "two");
      await d.goOnWith(only, "desktop");
      if (restart === "before") d.restartWithTheOtherComputerFirst();
      await d.goOnWith(only, "laptop");
      if (restart === "after") d.restartWithTheOtherComputerFirst();
      // Kept to the millisecond, an answer in the very one of the press would read as from before it.
      await Bun.sleep(5);
      const allowed = await allowAll(d, (requests) => requests[0]);
      expect(allowed).toEqual(["laptop: one", "laptop: two"]);
      expect(d.ran).toEqual(allowed);
    },
  );

  each(
    "what is said next in that conversation goes to the computer they chose, and after a restart as well",
    async (restart) => {
      const d = await world(["laptop", "desktop"]);
      const first = await d.conversation("one");
      expect(await asking(d)).toEqual(["laptop: one"]);
      if (restart === "before") d.restartWithTheOtherComputerFirst();
      await d.goOnWith(first, "desktop");
      if (restart === "after") d.restartWithTheOtherComputerFirst();
      await allowAll(d, (requests) => requests[0]);
      expect(d.ran).toEqual(["desktop: one"]);
      await d.says(first, "five");
      expect(await asking(d)).toEqual(["desktop: five"]);
    },
  );

  each(
    "a question answered only after they went on with another one: that piece of work goes on there",
    async (restart) => {
      const d = await world(["laptop", "desktop"]);
      const question = await d.question();
      if (restart === "before") d.restartWithTheOtherComputerFirst();
      await d.goOnWith(question.threadId, "desktop");
      if (restart === "after") d.restartWithTheOtherComputerFirst();
      await question.answered("one", "two");
      const allowed = await allowAll(d, (requests) => requests[0]);
      expect(allowed).toEqual(["desktop: one", "desktop: two"]);
      expect(d.ran).toEqual(allowed);
    },
  );

  test("switched away and back: what they allow after coming back is done, and not asked twice", async () => {
    const d = await world(["laptop", "desktop"]);
    const only = await d.conversation("one", "two");
    await d.goOnWith(only, "desktop");
    await d.goOnWith(only, "laptop");
    await d.goOnWith(only, "laptop");
    await Bun.sleep(5);
    const allowed = await allowAll(d, (requests) => requests[0]);
    expect(allowed).toEqual(["laptop: one", "laptop: two"]);
    expect(d.ran).toEqual(allowed);
  });

  each(
    "the computer they chose is taken away: the one they left still does nothing unasked",
    async (restart) => {
      const d = await movedTo("desktop", "first", restart);
      await d.remove("desktop");
      const [older] = await d.asked();
      await d.answer(String(older?.id));
      expect(d.ran).toEqual([]);
      expect(await asking(d)).toContain("laptop: one");
      const again = (await d.asked()).at(-1);
      await d.answer(String(again?.id));
      expect(d.ran).toEqual(["laptop: one"]);
    },
  );
});
