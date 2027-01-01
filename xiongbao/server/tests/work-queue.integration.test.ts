import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { revokedAccess, users, workItems } from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * The one mechanism suspending idle computers, running routines and handing work between Bots all
 * need, driven against a real PostgreSQL rather than a fake.
 *
 * A fake cannot answer the only question worth asking here. `for update skip locked` is a promise
 * the database makes about two transactions racing, and a stub that returns rows in order would pass
 * every test below while the real thing handed one item to two replicas.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createWorkQueue(database);
const kind = `test.${randomUUID().slice(0, 8)}`;
/**
 * The queue's own mechanics belong to no person: these items carry nobody's work, so they are
 * offered, claimed and read as the deployment (`platform`), the frame a sweep claims in.
 */
const asPlatform = <T>(fn: () => T) => runAsTenant("platform", fn);

afterAll(async () => {
  await asPlatform(() =>
    database.delete(workItems).where(eq(workItems.kind, kind)),
  );
  await database.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  await asPlatform(() =>
    database.delete(workItems).where(eq(workItems.kind, kind)),
  );
});

describe("claiming durable work", () => {
  test("one replica takes a due item, and it comes back with what it is about", async () => {
    await asPlatform(() =>
      queue.offer({ kind, key: "bot-a", payload: { botId: "bot-a" } }),
    );

    const claimed = await asPlatform(() =>
      queue.claim({
        kind,
        owner: "replica-1",
        leaseMs: 30_000,
      }),
    );

    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.key).toBe("bot-a");
    expect(claimed[0]?.payload).toEqual({ botId: "bot-a" });
    // First time out, so whatever runs this knows it has certainly not run before.
    expect(claimed[0]?.attempts).toBe(1);
  });

  test("a second replica does not get an item the first is holding", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));

    const first = await asPlatform(() =>
      queue.claim({
        kind,
        owner: "replica-1",
        leaseMs: 30_000,
      }),
    );
    const second = await asPlatform(() =>
      queue.claim({
        kind,
        owner: "replica-2",
        leaseMs: 30_000,
      }),
    );

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  /*
   * THE TEST THIS FILE EXISTS FOR.
   *
   * Ten replicas reaching for ten items at the same moment must between them take each item once.
   * Anything less than `skip locked` fails here: plain `for update` serialises and one transaction
   * waits behind another, and no locking at all hands the same row to several claimants, which for a
   * routine is the same run billed N times.
   */
  test("ten replicas racing for ten items take each of them exactly once", async () => {
    const keys = Array.from({ length: 10 }, (_, index) => `bot-${index}`);
    for (const key of keys) await asPlatform(() => queue.offer({ kind, key }));

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        asPlatform(() =>
          queue.claim({
            kind,
            owner: `replica-${index}`,
            leaseMs: 30_000,
            limit: 3,
          }),
        ),
      ),
    );

    const taken = results.flat().map((item) => item.key);
    expect(taken).toHaveLength(10);
    expect(new Set(taken).size).toBe(10);
  });

  test("a lease that stopped being renewed comes back to whoever asks next", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    // Claimed by a replica that then dies: nothing renews, and the lease is already in the past.
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: -1 }),
    );

    const recovered = await asPlatform(() =>
      queue.claim({
        kind,
        owner: "replica-2",
        leaseMs: 30_000,
      }),
    );

    expect(recovered).toHaveLength(1);
    /*
     * Second time out, which is the number that matters. Whatever picks this up has to be able to
     * tell "this never started" from "this started and we lost the process", because the second may
     * already have called a tool and spent money.
     */
    expect(recovered[0]?.attempts).toBe(2);
  });

  test("renewing keeps a claim, and cannot steal one back after it was lost", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: -1 }),
    );
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-2", leaseMs: 30_000 }),
    );

    // Replica 1 wakes up and tries to keep a claim that is no longer its own.
    const stale = await asPlatform(() =>
      queue.renew({
        kind,
        key: "bot-a",
        owner: "replica-1",
        leaseMs: 30_000,
      }),
    );
    const current = await asPlatform(() =>
      queue.renew({
        kind,
        key: "bot-a",
        owner: "replica-2",
        leaseMs: 30_000,
      }),
    );

    expect(stale).toBe(false);
    expect(current).toBe(true);
  });

  test("offering the same work twice leaves one item", async () => {
    /*
     * Idempotence, which is where every recovery path stops being a duplicate-run path. A routine
     * due at 07:00 is offered by every replica that wakes; the key carries the minute, so they are
     * all offering the same thing.
     */
    await asPlatform(() =>
      queue.offer({ kind, key: "routine:daily:2026-08-24T07:00" }),
    );
    await asPlatform(() =>
      queue.offer({ kind, key: "routine:daily:2026-08-24T07:00" }),
    );
    await asPlatform(() =>
      queue.offer({ kind, key: "routine:daily:2026-08-24T07:00" }),
    );

    const rows = await asPlatform(() =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(eq(workItems.kind, kind)),
    );
    expect(rows).toHaveLength(1);
  });

  test("an item that is not due yet is not claimed", async () => {
    await asPlatform(() =>
      queue.offer({
        kind,
        key: "later",
        runAt: new Date(Date.now() + 60_000),
      }),
    );

    expect(
      await asPlatform(() =>
        queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
      ),
    ).toHaveLength(0);
  });

  /*
   * The idempotence this table promises has to survive completion.
   *
   * Finishing used to delete the row, so the insert a re-offer was supposed to collide with had
   * nothing left to collide with: a routine due at 07:00 that had already run was handed straight
   * back to the next replica to wake late, and ran twice. Every recovery path was a duplicate-run
   * path.
   */
  test("a finished item stays, so re-offering the same key runs nothing", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
    );
    expect(
      await asPlatform(() =>
        queue.finish({ kind, key: "bot-a", owner: "replica-1" }),
      ),
    ).toBe(true);

    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));

    expect(
      await asPlatform(() =>
        queue.claim({ kind, owner: "replica-2", leaseMs: 30_000 }),
      ),
    ).toHaveLength(0);
  });

  test("finished rows that still carry what somebody waits for are kept", async () => {
    for (const [key, payload] of [
      ["said", {}],
      ["owing", { owes: "run-1" }],
    ] as const) {
      await asPlatform(() => queue.offer({ kind, key, payload }));
      await asPlatform(() =>
        queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
      );
      await asPlatform(() => queue.finish({ kind, key, owner: "replica-1" }));
    }
    const sweep = { kind, olderThanMs: 0 };
    expect(
      await asPlatform(() => queue.purge({ ...sweep, keepWith: "owes" })),
    ).toBe(1);
    const left = await asPlatform(() =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(eq(workItems.kind, kind)),
    );
    expect(left).toEqual([{ key: "owing" }]);
    expect(await asPlatform(() => queue.purge(sweep))).toBe(1);
  });

  test("finished rows are swept once they are past their retention", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
    );
    await asPlatform(() =>
      queue.finish({ kind, key: "bot-a", owner: "replica-1" }),
    );

    expect(
      await asPlatform(() => queue.purge({ kind, olderThanMs: 60_000 })),
    ).toBe(0);
    expect(await asPlatform(() => queue.purge({ kind, olderThanMs: 0 }))).toBe(
      1,
    );
  });

  test("releasing frees the item and holds it back for a while", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
    );
    await asPlatform(() =>
      queue.release({
        kind,
        key: "bot-a",
        owner: "replica-1",
        delayMs: 60_000,
      }),
    );

    // Free, but not yet due, so nobody picks it straight back up and spins on it.
    expect(
      await asPlatform(() =>
        queue.claim({ kind, owner: "replica-2", leaseMs: 30_000 }),
      ),
    ).toHaveLength(0);
  });

  /*
   * Both of these are the same bug from two ends: the lease says who may act on an item, and only
   * `renew` used to ask. A replica whose lease had quietly gone could delete or reschedule work
   * another replica was in the middle of doing.
   */
  test("a replica that lost its lease cannot finish somebody else's work", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 1 }),
    );
    await Bun.sleep(30);
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-2", leaseMs: 30_000 }),
    );

    expect(
      await asPlatform(() =>
        queue.finish({ kind, key: "bot-a", owner: "replica-1" }),
      ),
    ).toBe(false);

    const [row] = await asPlatform(() =>
      database
        .select({ by: workItems.claimedBy, done: workItems.finishedAt })
        .from(workItems)
        .where(and(eq(workItems.kind, kind), eq(workItems.key, "bot-a"))),
    );
    expect(row?.by).toBe("replica-2");
    expect(row?.done).toBeNull();
  });

  test("a replica that lost its lease cannot reschedule somebody else's work", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 1 }),
    );
    await Bun.sleep(30);
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-2", leaseMs: 30_000 }),
    );

    expect(
      await asPlatform(() =>
        queue.release({
          kind,
          key: "bot-a",
          owner: "replica-1",
          delayMs: 60_000,
        }),
      ),
    ).toBe(false);

    const [row] = await asPlatform(() =>
      database
        .select({ by: workItems.claimedBy })
        .from(workItems)
        .where(and(eq(workItems.kind, kind), eq(workItems.key, "bot-a"))),
    );
    expect(row?.by).toBe("replica-2");
  });

  /*
   * Two clocks pretending to be one.
   *
   * The lease was computed as `Date.now() + leaseMs` on the replica and compared against `now()` in
   * Postgres. A node behind the database wrote a live lease that arrived already expired, and the
   * next replica to look took the item out from under it. Both ran it. Every moment is named in SQL
   * now, so a wrong local clock cannot produce one.
   */
  test("a replica whose clock is behind still holds a real lease", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));

    const realNow = Date.now;
    Date.now = () => realNow() - 90_000;
    try {
      await asPlatform(() =>
        queue.claim({ kind, owner: "replica-1", leaseMs: 60_000 }),
      );
    } finally {
      Date.now = realNow;
    }

    expect(
      await asPlatform(() =>
        queue.claim({ kind, owner: "replica-2", leaseMs: 60_000 }),
      ),
    ).toHaveLength(0);
  });

  /*
   * A permanently failing item has to stop somewhere a person can see, rather than retrying until
   * somebody notices, which on a queue with no dashboard is never.
   */
  test("an item stops being offered once it runs out of attempts", async () => {
    await asPlatform(() => queue.offer({ kind, key: "bot-a" }));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [item] = await asPlatform(() =>
        queue.claim({
          kind,
          owner: "replica-1",
          leaseMs: 30_000,
          maxAttempts: 3,
        }),
      );
      expect(item?.attempts).toBe(attempt + 1);
      await asPlatform(() =>
        queue.release({
          kind,
          key: "bot-a",
          owner: "replica-1",
          delayMs: 0,
          reason: "the cluster said no",
        }),
      );
    }

    expect(
      await asPlatform(() =>
        queue.claim({
          kind,
          owner: "replica-1",
          leaseMs: 30_000,
          maxAttempts: 3,
        }),
      ),
    ).toHaveLength(0);

    // Still here, with its count and its reason, which is the terminal state rather than a silence.
    const [row] = await asPlatform(() =>
      database
        .select({ attempts: workItems.attempts, why: workItems.lastError })
        .from(workItems)
        .where(and(eq(workItems.kind, kind), eq(workItems.key, "bot-a"))),
    );
    expect(row?.attempts).toBe(3);
    expect(row?.why).toBe("the cluster said no");
  });

  /*
   * The two kinds of done, on their own clocks.
   *
   * They were one number, which a queue whose work repeats cannot afford: a finished row only has to
   * outlast a sweep, and a row that gave up is kept because that window is also the backoff before
   * anything tries the work again. Sharing it meant the culler either wedged its own key for a day
   * or retried a broken suspension every few minutes.
   */
  test("a finished row and one that gave up are swept on separate windows", async () => {
    await asPlatform(() => queue.offer({ kind, key: "done" }));
    await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
    );
    await asPlatform(() =>
      queue.finish({ kind, key: "done", owner: "replica-1" }),
    );

    await asPlatform(() => queue.offer({ kind, key: "gave-up" }));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await asPlatform(() =>
        queue.claim({
          kind,
          owner: "replica-1",
          leaseMs: 30_000,
          maxAttempts: 3,
        }),
      );
      await asPlatform(() =>
        queue.release({
          kind,
          key: "gave-up",
          owner: "replica-1",
          delayMs: 0,
          reason: "the cluster said no",
        }),
      );
    }

    // The finished one goes on its own short window; the one that gave up keeps its long one.
    expect(
      await asPlatform(() =>
        queue.purge({
          kind,
          olderThanMs: 60_000,
          finishedOlderThanMs: 0,
          maxAttempts: 3,
        }),
      ),
    ).toBe(1);
    const [left] = await asPlatform(() =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(eq(workItems.kind, kind)),
    );
    expect(left?.key).toBe("gave-up");

    // And omitting it leaves both halves on the one window, which is what every other caller does.
    expect(
      await asPlatform(() =>
        queue.purge({ kind, olderThanMs: 0, maxAttempts: 3 }),
      ),
    ).toBe(1);
  });
});

describe("work kept until its person agrees to the terms in force", () => {
  const publish = () => {
    const legal = createLegalConsent(database, {
      version: `work-queue-${randomUUID()}`,
      contentDigest: "digest",
    });
    configureConsentGate(legal);
    return legal;
  };
  afterEach(() => configureConsentGate(undefined));
  const past = (ms: number) => new Date(Date.now() - ms);
  const claim = (options: { keepUntilAgreed?: boolean } = {}) =>
    asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 30_000, ...options }),
    );

  test("theirs is passed over with its tries unspent, what is behind it is taken, and it goes on once they agree", async () => {
    const waiting = `waiting-${randomUUID()}`;
    const agreed = `agreed-${randomUUID()}`;
    // What they agreed to before the text changed does not count for the one in force.
    await publish().accept(waiting);
    const legal = publish();
    await legal.accept(agreed);
    await runAsTenant(waiting, () =>
      queue.offer({ kind, key: "waiting", runAt: past(3_000) }),
    );
    await runAsTenant(agreed, () =>
      queue.offer({ kind, key: "agreed", runAt: past(2_000) }),
    );
    // The deployment's own work has nobody who could agree.
    await asPlatform(() =>
      queue.offer({ kind, key: "nobody", runAt: past(1_000) }),
    );
    const take = async () =>
      (await claim({ keepUntilAgreed: true })).map(({ key, attempts }) => ({
        key,
        attempts,
      }));

    expect(await take()).toEqual([{ key: "agreed", attempts: 1 }]);
    expect(await take()).toEqual([{ key: "nobody", attempts: 1 }]);
    expect(await take()).toEqual([]);
    const [held] = await asPlatform(() =>
      database
        .select({
          attempts: workItems.attempts,
          by: workItems.claimedBy,
          done: workItems.finishedAt,
        })
        .from(workItems)
        .where(and(eq(workItems.kind, kind), eq(workItems.key, "waiting"))),
    );
    expect(held).toEqual({ attempts: 0, by: null, done: null });

    await legal.accept(waiting);
    expect(await take()).toEqual([{ key: "waiting", attempts: 1 }]);
  });

  test("a disabled person's is handed out all the same, for its loop to end what waits on it", async () => {
    const removed = `removed-${randomUUID()}`;
    const email = `${removed}@example.test`;
    publish();
    await runAsTenant(removed, async () => {
      await database.insert(users).values({ id: removed, name: "", email });
      await queue.offer({ kind, key: "removed" });
    });
    expect(await claim({ keepUntilAgreed: true })).toEqual([]);
    await asPlatform(() =>
      database.insert(revokedAccess).values({ email, revokedBy: "an-admin" }),
    );
    expect(
      (await claim({ keepUntilAgreed: true })).map(({ key }) => key),
    ).toEqual(["removed"]);
    await asPlatform(async () => {
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, email));
      await database.delete(users).where(eq(users.id, removed));
    });
  });

  test("a claim that does not ask for it hands out everybody's work", async () => {
    publish();
    await runAsTenant(`waiting-${randomUUID()}`, () =>
      queue.offer({ kind, key: "waiting" }),
    );
    expect((await claim()).map((item) => item.key)).toEqual(["waiting"]);
  });
});

/**
 * The fan-out cap, under the only conditions that matter.
 *
 * A model asked to do several things emits several tool calls in one turn and they run at once. A
 * cap checked before the write holds only while nothing else is writing, so all of them pass it:
 * each reads a count taken before any of the others had committed. This needs no cluster and no
 * unusual timing, which is why it must be driven against a real database rather than a stub that
 * awaits one call at a time.
 */
describe("offering at most so many under one prefix", () => {
  test("five at once cannot get past a cap of three", async () => {
    const run = `${randomUUID()}:`;

    const results = await Promise.all(
      ["one", "two", "three", "four", "five"].map((word) =>
        asPlatform(() =>
          queue.offer({
            kind,
            key: `${run}${word}`,
            atMost: { keyPrefix: run, max: 3 },
          }),
        ),
      ),
    );

    expect(results.filter((result) => result === "queued")).toHaveLength(3);
    expect(results.filter((result) => result === "refused")).toHaveLength(2);
    const written = await asPlatform(() =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(eq(workItems.kind, kind)),
    );
    expect(written).toHaveLength(3);
  });

  /*
   * A retried offer of work that is already queued is not a new hop, and must not be reported as
   * refused by the cap: the caller asked for it to be on the queue and it is.
   */
  test("the same key again is not counted against the cap", async () => {
    const run = `${randomUUID()}:`;
    const cap = { keyPrefix: run, max: 1 };

    expect(
      await asPlatform(() =>
        queue.offer({ kind, key: `${run}a`, atMost: cap }),
      ),
    ).toBe("queued");
    // The same key again is work already queued, not a second piece of work — and not something the
    // cap should refuse either. A caller that reports it as new promises an answer nobody will give.
    expect(
      await asPlatform(() =>
        queue.offer({ kind, key: `${run}a`, atMost: cap }),
      ),
    ).toBe("already");
    expect(
      await asPlatform(() =>
        queue.offer({ kind, key: `${run}b`, atMost: cap }),
      ),
    ).toBe("refused");
  });

  test("without a cap nothing is refused", async () => {
    const run = `${randomUUID()}:`;
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        asPlatform(() => queue.offer({ kind, key: `${run}${n}` })),
      ),
    );
    expect(results.every((result) => result === "queued")).toBe(true);
  });
});

describe("items of one line, claimed one at a time", () => {
  const offerIn = (key: string, line: string, runAt?: Date) =>
    asPlatform(() =>
      queue.offer({
        kind,
        key,
        payload: { channelId: line },
        ...(runAt ? { runAt } : {}),
      }),
    );
  const claim = (owner: string) =>
    asPlatform(() =>
      queue.claim({
        kind,
        owner,
        leaseMs: 30_000,
        oneAtATimeBy: "channelId",
      }),
    );

  test("another line is handed out while the first is held, the held line's next item is not", async () => {
    const past = (ms: number) => new Date(Date.now() - ms);
    await offerIn("a-1", "line-a", past(3_000));
    await offerIn("a-2", "line-a", past(2_000));
    await offerIn("b-1", "line-b", past(1_000));

    expect((await claim("replica-1")).map((item) => item.key)).toEqual(["a-1"]);
    expect((await claim("replica-2")).map((item) => item.key)).toEqual(["b-1"]);
    expect(await claim("replica-3")).toEqual([]);

    await asPlatform(() =>
      queue.finish({ kind, key: "a-1", owner: "replica-1" }),
    );
    expect((await claim("replica-3")).map((item) => item.key)).toEqual(["a-2"]);
  });

  test("two claims made at the same moment do not take two items of one line", async () => {
    const past = (ms: number) => new Date(Date.now() - ms);
    await offerIn("c-1", "line-c", past(2_000));
    await offerIn("c-2", "line-c", past(1_000));
    const taken = await Promise.all([claim("replica-1"), claim("replica-2")]);
    expect(taken.flat()).toHaveLength(1);
  });

  test("an earlier item handed back for a retry keeps its line: the later one does not go first", async () => {
    const past = (ms: number) => new Date(Date.now() - ms);
    await offerIn("e-1", "line-e", past(2_000));
    await offerIn("e-2", "line-e", past(1_000));
    expect((await claim("replica-1")).map((item) => item.key)).toEqual(["e-1"]);
    // Handed back to be tried again later, which moves its time on past the other item's.
    await asPlatform(() =>
      queue.release({
        kind,
        key: "e-1",
        owner: "replica-1",
        delayMs: 10_000,
        reason: "failed",
      }),
    );
    expect(await claim("replica-2")).toEqual([]);
  });

  test("an item in two lines waits for both, and one that names a single line only for that", async () => {
    const past = (ms: number) => new Date(Date.now() - ms);
    const offer = (key: string, payload: Record<string, unknown>, ms: number) =>
      asPlatform(() => queue.offer({ kind, key, payload, runAt: past(ms) }));
    const take = (owner: string) =>
      asPlatform(() =>
        queue.claim({
          kind,
          owner,
          leaseMs: 30_000,
          oneAtATimeBy: ["threadId", "computer"],
        }),
      );
    await offer("f-1", { threadId: "f-one", computer: "f-pc" }, 4_000);
    await offer("f-2", { threadId: "f-two", computer: "f-pc" }, 3_000);
    await offer("f-3", { threadId: "f-one" }, 2_000);
    await offer("f-4", { threadId: "f-four" }, 1_000);

    expect((await take("one")).map((item) => item.key)).toEqual(["f-1"]);
    expect((await take("two")).map((item) => item.key)).toEqual(["f-4"]);
    expect(await take("three")).toEqual([]);
    await asPlatform(() => queue.finish({ kind, key: "f-1", owner: "one" }));
    expect((await take("three")).map((item) => item.key)).toEqual(["f-2"]);
    expect((await take("four")).map((item) => item.key)).toEqual(["f-3"]);
  });

  test("two kinds stand in one line, and an item of the other kind with no tries left holds nobody back", async () => {
    const other = `${kind}-other`;
    const past = (ms: number) => new Date(Date.now() - ms);
    const caps = { [kind]: 5, [other]: 1 };
    const take = (of: string, owner: string) =>
      asPlatform(() =>
        queue.claim({
          kind: of,
          owner,
          leaseMs: 30_000,
          maxAttempts: caps[of],
          oneAtATimeBy: "threadId",
          inLineWith: caps,
        }),
      );
    const offer = (of: string, key: string, ms: number) =>
      asPlatform(() =>
        queue.offer({
          kind: of,
          key,
          payload: { threadId: "g" },
          runAt: past(ms),
        }),
      );
    await offer(kind, "g-1", 2_000);
    await offer(other, "g-1", 1_000);
    try {
      expect((await take(kind, "one")).map((item) => item.key)).toEqual([
        "g-1",
      ]);
      expect(await take(other, "two")).toEqual([]);
      await asPlatform(() => queue.finish({ kind, key: "g-1", owner: "one" }));
      expect((await take(other, "two")).map((item) => item.key)).toEqual([
        "g-1",
      ]);

      // Its one try is over and its worker is gone: the line goes on.
      await offer(kind, "g-2", 500);
      expect(await take(kind, "three")).toEqual([]);
      await asPlatform(() =>
        queue.release({ kind: other, key: "g-1", owner: "two", delayMs: 0 }),
      );
      expect((await take(kind, "three")).map((item) => item.key)).toEqual([
        "g-2",
      ]);
    } finally {
      await asPlatform(() =>
        database.delete(workItems).where(eq(workItems.kind, other)),
      );
    }
  });

  test("without the option, a queue hands out items of one line side by side as before", async () => {
    await offerIn("d-1", "line-d");
    await offerIn("d-2", "line-d");
    const first = await asPlatform(() =>
      queue.claim({ kind, owner: "replica-1", leaseMs: 30_000 }),
    );
    const second = await asPlatform(() =>
      queue.claim({ kind, owner: "replica-2", leaseMs: 30_000 }),
    );
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
  });
});
