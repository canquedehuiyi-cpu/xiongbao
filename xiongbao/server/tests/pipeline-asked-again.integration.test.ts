import { afterAll, expect, test } from "bun:test";
import { peopleWithComputers } from "./support/own-computers";

/**
 * A crew's step whose turn asks the person more than once, on the person's own computers.
 *
 * The step waits on one request by its id. Once that is answered the coworker's turn goes on, and may
 * stop on another: it has a second command to run, or the first request no longer stood -- it was opened
 * by a server that did not write down which computer it was for, or that computer has been taken away
 * since -- and is asked for again. The step has to wait on the new request then. Left on the old one, which
 * nobody will answer a second time, the crew's run stood still for good and the steps after it never ran.
 *
 * What is real here and what is not: `support/own-computers.ts`.
 */
const { world, leaveNothingBehind } = peopleWithComputers();
afterAll(leaveNothingBehind);

/** Both cards wait for the person on this request. */
const waitingOn = (id: string) => {
  const card = { status: "needs_action", pendingApprovalId: id } as const;
  return { crew: card, step: card };
};
const DONE = {
  status: "done",
  steps: [
    { id: "work", state: "done", output: "做完了 1 条命令。" },
    { id: "sum-up", state: "done" },
  ],
};

test("a request left over from before the upgrade is asked again, and the crew goes on once that is allowed", async () => {
  const { crew, onlyAsked, asWrittenBeforeTheUpgrade, answer, asked, ran } =
    await world(["laptop"]);
  const run = await crew("tidy-up");
  const old = await onlyAsked();
  await asWrittenBeforeTheUpgrade(old.id);

  // Nobody can say which computer it was for, so nothing is done on it: the person is asked once more.
  await answer(old.id);
  expect(ran).toEqual([]);
  const again = await onlyAsked();
  expect(again.id).not.toBe(old.id);
  expect(again.action).toMatchObject({ machine: "laptop" });
  expect(await run.now()).toMatchObject({
    status: "awaiting_action",
    cursor: 0,
    steps: [{ state: "awaiting_action", approvalId: again.id }, {}],
  });
  expect(await run.cards()).toEqual(waitingOn(again.id));

  await answer(again.id);
  expect(await run.ended()).toMatchObject(DONE);
  expect(ran).toEqual(["laptop: tidy-up"]);
  expect(await asked()).toEqual([]);
  expect(await run.cards()).toMatchObject({
    crew: { pendingApprovalId: null },
    step: { pendingApprovalId: null },
  });
});

test("a crew left on its first request by a server before the upgrade goes on once the second is allowed", async () => {
  const {
    crew,
    onlyAsked,
    answer,
    asked,
    ran,
    leftOnTheFirst,
    asWrittenBeforeTheUpgrade,
  } = await world(["laptop"]);
  const run = await crew("one", "two");
  const first = await onlyAsked();
  await answer(first.id);
  // The person was already being asked the second thing when the server was upgraded.
  await leftOnTheFirst(run.id, first.id);
  const second = await onlyAsked();
  await asWrittenBeforeTheUpgrade(second.id);

  await answer(second.id);
  const third = await onlyAsked();
  expect(third.action).toMatchObject({ args: { command: "two" } });
  expect(await run.cards()).toEqual(waitingOn(third.id));
  await answer(third.id);
  expect(await run.ended()).toMatchObject({
    status: "done",
    steps: [{ state: "done", output: "做完了 2 条命令。" }, { state: "done" }],
  });
  expect(ran).toEqual(["laptop: one", "laptop: two"]);
  expect(await asked()).toEqual([]);
});

test("a crew's request allowed after its computer was taken away is asked again, and the crew goes on", async () => {
  const { crew, onlyAsked, remove, answer, asked, ran } = await world([
    "laptop",
    "desktop",
  ]);
  const run = await crew("tidy-up");
  const first = await onlyAsked();
  expect(first.action).toMatchObject({ machine: "laptop" });
  remove("laptop");

  await answer(first.id);
  expect(ran).toEqual([]);
  const second = await onlyAsked();
  expect(second.id).not.toBe(first.id);
  expect(second.action).toMatchObject({ machine: "desktop" });

  await answer(second.id);
  expect(await run.ended()).toMatchObject(DONE);
  expect(ran).toEqual(["desktop: tidy-up"]);
  expect(await asked()).toEqual([]);
});

test("a crew's request allowed after the server was started again is done where it was asked, once", async () => {
  const {
    crew,
    onlyAsked,
    restartWithTheOtherComputerFirst,
    answer,
    asked,
    ran,
  } = await world(["laptop", "desktop"]);
  const run = await crew("tidy-up");
  const request = await onlyAsked();
  expect(request.action).toMatchObject({ machine: "laptop" });
  restartWithTheOtherComputerFirst();

  await answer(request.id);
  expect(await run.ended()).toMatchObject(DONE);
  expect(ran).toEqual(["laptop: tidy-up"]);
  expect(await asked()).toEqual([]);
});

test("a crew's step that asks for three things one after the other gets through all of them", async () => {
  const { crew, onlyAsked, answer, asked, ran } = await world(["laptop"]);
  const run = await crew("one", "two", "three");
  for (const command of ["one", "two", "three"]) {
    const request = await onlyAsked();
    expect(request.action).toMatchObject({ args: { command } });
    expect(await run.now()).toMatchObject({
      status: "awaiting_action",
      steps: [{ approvalId: request.id }, {}],
    });
    expect(await run.cards()).toEqual(waitingOn(request.id));
    await answer(request.id);
  }
  expect(await run.ended()).toMatchObject({
    status: "done",
    steps: [{ state: "done", output: "做完了 3 条命令。" }, { state: "done" }],
  });
  expect(ran).toEqual(["laptop: one", "laptop: two", "laptop: three"]);
  expect(await asked()).toEqual([]);
});

test("a crew's second request that is declined is told to its step, and nothing is done", async () => {
  const { crew, onlyAsked, asWrittenBeforeTheUpgrade, answer, asked, ran } =
    await world(["laptop"]);
  const run = await crew("tidy-up");
  const old = await onlyAsked();
  await asWrittenBeforeTheUpgrade(old.id);
  await answer(old.id);
  await answer((await onlyAsked()).id, "deny");
  expect(await run.ended()).toMatchObject({
    status: "done",
    steps: [{ state: "done", output: "本人不同意，没有做。" }, {}],
  });
  expect(ran).toEqual([]);
  expect(await asked()).toEqual([]);
});
