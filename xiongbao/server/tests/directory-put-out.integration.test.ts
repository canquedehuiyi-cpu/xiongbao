import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { takeBackUndone } from "../src/approvals/reopen";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import { openedBeforePutOut } from "../src/auth/put-out";
import { computerKeyText, personSeat } from "../src/computer/computer-key";
import { createContentAccess } from "../src/content/access";
import { createContentServer } from "../src/content/server";
import {
  type ContentGrant,
  issueOpenToken,
  OPEN_TOKEN_TTL_MS,
} from "../src/content/token";
import {
  accounts,
  groupTaskRuns,
  verifications,
  wakerGroups,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  NOBODY,
  type SignedInWith,
  type SignInFrame,
  stoppedInQueue,
  withQueuedSignIn,
  withSignInFrame,
} from "../src/tenant/sign-in-frame";
import { createWorkQueue } from "../src/work/queue";
import {
  accountCut,
  configureSignIn,
  endedAtCut,
  markedAtCut,
  noteRunEndsWithAccount,
  refusedAtCut,
  signInOfWork,
} from "../src/xiongbao-account/sign-in";
import { createUnboundCut } from "../src/xiongbao-account/unbound";
import {
  claimsOf,
  database,
  deployment,
  github,
  person,
  somebodyWaits,
  useDirectoryDeployments,
} from "./support/directory-deployment";
import { aWhileLater, colleague, office } from "./support/directory-office";
import { ways } from "./support/directory-ways";
import { beforeEach, test } from "./support/platform-frame";

/*
 * What was on its way, or open, while an administrator put somebody out of an account that is not theirs.
 * Their 熊宝 account's link is deleted with the rest, so nothing there says that it is cut.
 */
useDirectoryDeployments({ max: 8 });
beforeEach(() => configureSignIn({ database }));

type At = (userId: string) => Promise<unknown>;

/** Whose account it is came by GitHub. Somebody else has come by the company since, and linked 熊宝. */
async function shared({ linked = true } = {}) {
  const { app, arrive } = await ways.okta();
  const who = person("namesake");
  const { userId } = await app.social("github", github, claimsOf(who));
  if (!userId) throw new Error("no account");
  expect((await arrive(who)).userId).toBe(userId);
  // Before the directory's sign-in is named, so that theirs proves nothing yet.
  await deployment({}).directoryTries({ email: who.email, externalId: who.id });
  const [joined] = await database
    .select({ at: accounts.createdAt })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "okta")));
  if (linked) await links(userId, new Date((joined?.at.getTime() ?? 0) + 1));
  const admin = await colleague("admin");
  /** `inside`: before it is committed. `between`: after, and before what is running has been stopped. */
  const putOut = async (
    hooks: { inside?: At; between?: At; abortRun?: At } = {},
  ) => {
    const desk = office({
      onUnbound: createUnboundCut({
        takeBackUndone: async (transaction, of) => {
          const after = await takeBackUndone(transaction, of);
          await hooks.inside?.(of);
          return after;
        },
        abortRun: async ({ tenantId }) => hooks.abortRun?.(tenantId),
        stopRunning: async (of) => hooks.between?.(of),
      }),
    });
    const { status, body } = await desk.decide(
      admin,
      await desk.asked(admin, who),
      "different",
    );
    expect(status, body.error).toBe(200);
    return desk;
  };
  return { app, who, userId, admin, putOut };
}

const links = (userId: string, createdAt = new Date()) =>
  runAsTenant(userId, () =>
    database.insert(xiongbaoAccountLinks).values({
      tenantId: userId,
      userId,
      accountId: randomUUID(),
      userName: "熊宝账号",
      createdAt,
    }),
  );
const theLink = (userId: string) =>
  database
    .select()
    .from(xiongbaoAccountLinks)
    .where(eq(xiongbaoAccountLinks.userId, userId));

/** As if it had been this long ago. */
const agesAgo = (userId: string, minutes: number) =>
  database
    .update(verifications)
    .set({
      value: sql`(${verifications.value}::bigint - ${minutes * 60_000})::text`,
      expiresAt: sql`${verifications.expiresAt} - make_interval(mins => ${minutes})`,
    })
    .where(eq(verifications.id, `put-out:${userId}`));

/** Something done in a request by whoever `frame` says. */
const inRequest = <T>(
  userId: string,
  frame: Partial<SignInFrame>,
  work: () => Promise<T>,
) =>
  withSignInFrame(
    async () => ({ userId, via: "xiongbao", ...frame }),
    () => runAsTenant(userId, work),
  );

const approvals = () => createApprovalStore(database);
/** An employee wants to send a mail, and has asked. */
const asksToSend = (userId: string) =>
  runAsTenant(userId, () =>
    approvals().open(
      approvalAction({
        actorId: userId,
        botId: "bot",
        toolRef: "gmail/send",
        effect: "write",
        scope: "mail",
        args: { to: "boss@acme.test" },
        continuation: {
          runId: randomUUID(),
          threadId: randomUUID(),
          toolCallId: randomUUID(),
          toolName: "gmail__send",
          args: { to: "boss@acme.test" },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
        },
      } as never),
    ),
  );
const statusOf = async (userId: string, id: string) =>
  (await runAsTenant(userId, () => approvals().get(userId, id)))?.status;

describe("what whoever was put out decides at that moment does not count", () => {
  for (const [seen, frame] of [
    ["signed in with 熊宝", {}],
    ["whose sign-in is already gone when it is asked about", NOBODY],
  ] as const) {
    const approve = (userId: string, id: string) =>
      inRequest(userId, frame, () =>
        approvals().decide(userId, id, "allow_once", "web"),
      ).then(
        () => "approved",
        () => "refused",
      );

    test(`an approval waiting for it to be over, by somebody ${seen}`, async () => {
      const { userId, putOut } = await shared();
      const { id } = await asksToSend(userId);
      let said: Promise<string> | undefined;
      await putOut({
        inside: async () => {
          said = approve(userId, id);
          await somebodyWaits();
        },
      });
      expect(await said).toBe("refused");
      expect(await statusOf(userId, id)).toBe("pending");
    });

    test(`one that arrives once it is over, by somebody ${seen}`, async () => {
      const { userId, putOut } = await shared();
      const { id } = await asksToSend(userId);
      await putOut();
      expect(await approve(userId, id)).toBe("refused");
      expect(await statusOf(userId, id)).toBe("pending");
    });
  }

  test("and the owner decides it, signed in their own way", async () => {
    const { userId, putOut } = await shared();
    const { id } = await asksToSend(userId);
    await putOut();
    await inRequest(userId, { via: "own" }, () =>
      approvals().decide(userId, id, "allow_once", "web"),
    );
    expect(await statusOf(userId, id)).toBe("approved");
  });

  test("the administrator's answer and an approval do not wait for one another", async () => {
    const { userId, putOut } = await shared();
    // As `decide`: the link first, then something that belongs to the person.
    const { promise: held, resolve: hold } = Promise.withResolvers<void>();
    const deciding = runAsTenant(userId, () =>
      database.transaction(async (transaction) => {
        expect(await refusedAtCut(transaction, userId, "xiongbao")).toBe(false);
        hold();
        await somebodyWaits();
        await transaction.execute(
          sql`select 1 from users where id = ${userId} for key share`,
        );
      }),
    );
    await held;
    await putOut();
    await deciding;
    expect(await theLink(userId)).toEqual([]);
  });
});

describe("what their 熊宝 sign-in arranged goes no further", () => {
  const cuts = async (userId: string) =>
    Object.fromEntries(
      await Promise.all(
        (["own", "xiongbao", "unknown"] as const).map(async (via) => {
          const { cut } = await signInOfWork(database, userId, {
            signedInWith: via,
          });
          const refused = await runAsTenant(userId, () =>
            database.transaction((transaction) =>
              refusedAtCut(transaction, userId, via),
            ),
          );
          expect(refused).toBe(cut);
          return [via, cut] as const;
        }),
      ),
    ) as Record<SignedInWith, boolean>;

  test("theirs for good, and for a while what cannot be told apart from it", async () => {
    const { userId, putOut } = await shared();
    const none = { own: false, xiongbao: false, unknown: false };
    expect(await cuts(userId)).toEqual(none);
    await putOut();
    expect(await cuts(userId)).toEqual({
      own: false,
      xiongbao: true,
      unknown: true,
    });
    expect(await accountCut(database, userId)).toBe(true);
    // Later on a chat app, which has no sign-in to show, is the owner's again.
    await agesAgo(userId, 11);
    expect(await cuts(userId)).toEqual({
      own: false,
      xiongbao: true,
      unknown: false,
    });
    expect(await accountCut(database, userId)).toBeUndefined();
    // And so is a 熊宝 account of the owner's own.
    await links(userId);
    expect(await cuts(userId)).toEqual(none);
    expect(await accountCut(database, userId)).toBe(false);
  });

  test("a task the running turn hands on before it is stopped is not begun", async () => {
    const { userId, putOut } = await shared();
    const [runId, key] = [randomUUID(), randomUUID()];
    noteRunEndsWithAccount(runId, userId);
    await putOut({
      between: () =>
        inRequest(userId, {}, () =>
          markedAtCut(database, createWorkQueue(database)).offer({
            kind: HANDOFF_KIND,
            key,
            payload: { runId },
          }),
        ),
    });
    expect(
      await withQueuedSignIn({ kind: HANDOFF_KIND, key }, userId, () =>
        stoppedInQueue(userId),
      ),
    ).toBe(true);
  });

  test("a turn whose server was started again since has ended too, for as long as it may come back", async () => {
    const { userId, putOut } = await shared();
    // What an outside employee brings back says that the turn ends with the account, and when it was taken on.
    const takenOn = Date.now();
    const comesBack = () => endedAtCut(userId, randomUUID(), takenOn);
    expect(await comesBack()).toBe(false);
    await putOut();
    await agesAgo(userId, 11 * 60);
    expect(await comesBack()).toBe(true);
    expect(await endedAtCut(userId, randomUUID())).toBe(false);
  });

  test("a flow that could not be ended there and then waits for the owner, a new 熊宝 account or not", async () => {
    const { userId, putOut } = await shared();
    const flow = (signedInWith: SignedInWith) =>
      runAsTenant(userId, async () => {
        const [group] = await database
          .insert(wakerGroups)
          .values({ name: randomUUID(), ownerUserId: userId } as never)
          .returning({ id: wakerGroups.id });
        const [run] = await database
          .insert(groupTaskRuns)
          .values({ groupId: group?.id as string, steps: [], signedInWith })
          .returning({ id: groupTaskRuns.id });
        return run?.id as string;
      });
    const [theirs, owners] = [await flow("xiongbao"), await flow("own")];
    await putOut({
      abortRun: async () => {
        throw new Error("the database is away");
      },
    });
    await links(userId);
    const pausedAt = async (id: string) =>
      (
        await database
          .select({
            status: groupTaskRuns.status,
            at: groupTaskRuns.accountPausedAt,
          })
          .from(groupTaskRuns)
          .where(eq(groupTaskRuns.id, id))
      )[0];
    expect(await pausedAt(theirs)).toEqual({
      status: "running",
      at: expect.any(Date),
    });
    expect(await pausedAt(owners)).toEqual({ status: "running", at: null });
  });
});

describe("the employees' pages open in that account close", () => {
  const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

  /** Somebody's browser on an employee's page, by the ticket the server gave it. Only the computer is made up. */
  function browser(userId: string, byToken = false) {
    const clock = { now: Date.now() };
    const access = createContentAccess({
      canUseBot: async () => true,
      seatFor: async (bot, of) => personSeat(of, bot),
      artifact: {} as never,
      roleOf: async () => "user",
      signedOutSince: (...asked) => openedBeforePutOut(database, ...asked),
    });
    const content = createContentServer({
      key: KEY,
      now: () => clock.now,
      gateway: {
        serveFile: async () => null,
        forwardHttp: async () => new Response("the owner's page"),
      } as never,
      stillAllowed: (grant) => access.stillAllowed(grant),
    });
    const get = async (path: string, cookie = "") =>
      (await content.fetch(
        new Request(`http://content.test${path}`, { headers: { cookie } }),
        undefined as never,
      )) as Response;
    const cookieOf = (response: Response) =>
      response.headers.get("set-cookie")?.split(";")[0];
    let cookie = "";
    return {
      async opens() {
        clock.now = Math.max(clock.now, Date.now());
        const grant: ContentGrant = {
          person: userId,
          bot: "bot",
          seat: computerKeyText(personSeat(userId, "bot").key),
          target: { kind: "app", port: 4001, path: "" },
          born: clock.now,
          exp: clock.now + OPEN_TOKEN_TTL_MS,
          ...(byToken ? { byToken: true } : {}),
        };
        const response = await get(`/__open/${issueOpenToken(grant, KEY)}`);
        cookie = cookieOf(response) ?? "";
      },
      async sees(minutesLater = 0) {
        clock.now += minutesLater * 60_000;
        const response = await get("/", cookie);
        cookie = cookieOf(response) || cookie;
        return response.status;
      },
    };
  }

  for (const linked of [true, false])
    test(`${linked ? "with" : "without"} a 熊宝 account of theirs, and stay closed when the answer is taken back`, async () => {
      const { userId, who, admin, putOut } = await shared({ linked });
      const theirs = browser(userId);
      await theirs.opens();
      expect(await theirs.sees()).toBe(200);
      const desk = await putOut();
      expect(await theirs.sees(2)).toBe(404);
      const { status } = await desk.takeBack(
        admin,
        await desk.asked(admin, who),
      );
      expect(status).toBe(200);
      expect(await theirs.sees(20)).toBe(404);
    });

  test("also one opened with a company token, and one let through just before", async () => {
    const { userId, putOut } = await shared();
    const byToken = browser(userId, true);
    await byToken.opens();
    expect(await byToken.sees()).toBe(200);
    await putOut();
    expect(await byToken.sees(2)).toBe(404);
    for (const late of [browser(userId), browser(userId, true)]) {
      await late.opens();
      expect(await late.sees(2)).toBe(404);
    }
  });

  test("and the owner opens theirs again once signed in", async () => {
    const { app, who, userId, putOut } = await shared();
    const owners = browser(userId);
    await owners.opens();
    await putOut();
    expect(await owners.sees(2)).toBe(404);
    await aWhileLater();
    expect((await app.social("github", github, claimsOf(who))).userId).toBe(
      userId,
    );
    const again = browser(userId);
    await again.opens();
    expect(await again.sees(2)).toBe(200);
    // The one from before is not theirs for that.
    expect(await owners.sees(2)).toBe(404);
  });

  test("and nobody else's do", async () => {
    const { userId } = await shared();
    const { putOut } = await shared();
    const elsewhere = browser(userId);
    await elsewhere.opens();
    await putOut();
    expect(await elsewhere.sees(2)).toBe(200);
  });
});
