import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { type AuditEventType, createAuditStore } from "../src/audit";
import {
  createDirectoryClaims,
  type DirectoryClaim,
} from "../src/auth/directory-claims";
import { createRoleRepository } from "../src/auth/guards";
import { setRole } from "../src/auth/roles";
import { loadConfig } from "../src/config";
import {
  auditEvents,
  directoryClaims,
  revokedAccess,
  users,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  accountsOf,
  claimsOf,
  database,
  eventsAt,
  github,
  person,
  refusalsAt,
  sessionsOf,
  useDirectoryDeployments,
  usersAt,
  whileWritesFail,
} from "./support/directory-deployment";
import { ways } from "./support/directory-ways";
import { testEnvironment } from "./support/environment";
import { beforeEach, test } from "./support/platform-frame";

/*
 * The people the directory sends whom nothing here recognises. An administrator looks at both sides and
 * says whether they are one person; only that lets the directory take the account over, and it is all
 * that it does.
 */
useDirectoryDeployments();

type Who = ReturnType<typeof person>;

const DAY = 24 * 3_600_000;
const CHECKED = {
  basis: "in_person",
  note: "在前台看过工牌，工号对得上。",
} as const;

/** Somebody here with this role, who has nothing to do with the directory. */
async function colleague(role: "admin" | "user") {
  const id = `${role}-${randomUUID()}`;
  await database
    .insert(users)
    .values({ id, email: `${id}@xiongbao.test`, name: "Colleague" });
  await setRole(database, id, role);
  return id;
}

/** The people screen's requests, by whoever is signed in, over the server's own routes. */
function office(options: { configured?: boolean; now?: () => Date } = {}) {
  const args = Array.from({ length: 40 }) as never[];
  args[0] = loadConfig(testEnvironment()) as never;
  args[1] = {
    handler: () => new Response(null, { status: 204 }),
    api: {
      // The session's word on the role, which is not what decides: DEMOTED still says admin.
      getSession: async ({ headers }: { headers: Headers }) => {
        const [id, role] = (headers.get("x-actor") ?? "").split(" ");
        return id
          ? {
              user: { id, email: `${id}@xiongbao.test`, role: role ?? "admin" },
            }
          : null;
      },
    },
  } as never;
  args[2] = createRoleRepository(database) as never;
  args[12] = createAuditStore(database) as never;
  if (options.configured !== false)
    args[33] = {
      directoryClaims: createDirectoryClaims(
        database,
        "directory",
        options.now,
      ),
    } as never;
  const app = (
    createApp as (...given: never[]) => ReturnType<typeof createApp>
  )(...args);
  const request = async (
    actor: string,
    method: string,
    path = "",
    body?: unknown,
  ) => {
    const response = await app.request(
      `http://xiongbao.test/api/admin/people/directory-claims${path}`,
      {
        method,
        headers: { "content-type": "application/json", "x-actor": actor },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as {
        claims: DirectoryClaim[];
        error?: string;
      },
    };
  };
  return {
    request,
    async find(actor: string, who: Pick<Who, "id">) {
      const { status, body } = await request(actor, "GET");
      expect(status, body.error).toBe(200);
      return body.claims.find((claim) => claim.directory.externalId === who.id);
    },
    decide: (
      actor: string,
      claim: Pick<DirectoryClaim, "id" | "version">,
      decision: "same" | "different",
      rest: Record<string, unknown> = CHECKED,
    ) =>
      request(actor, "PUT", `/${claim.id}/decision`, {
        version: claim.version,
        decision,
        ...rest,
      }),
  };
}

let admin: string;
let desk: ReturnType<typeof office>;
beforeEach(async () => {
  admin = await colleague("admin");
  desk = office();
});

const refused = {
  status: 409,
  detail: "A Better Auth User already uses this email",
  scimId: "",
  userId: "",
};
const sent = (who: Who) => ({ email: who.email, externalId: who.id });

/** The claim, which has to be there. */
async function claimOf(who: Pick<Who, "id">, by = admin) {
  const claim = await desk.find(by, who);
  if (!claim) throw new Error("the directory's person is not on the list");
  return claim;
}

async function settle(
  who: Pick<Who, "id">,
  decision: "same" | "different" = "same",
) {
  const { status, body } = await desk.decide(
    admin,
    await claimOf(who),
    decision,
  );
  expect(status, body.error).toBe(200);
}

/** What the trail has about this directory person, by their id there. */
const trailOf = async (who: Pick<Who, "id">, eventType: AuditEventType) =>
  database
    .select({
      actor: auditEvents.actorUserId,
      target: auditEvents.targetId,
      tenant: auditEvents.tenantId,
      payload: auditEvents.payload,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.eventType, eventType),
        sql`${auditEvents.payload}->>'externalId' = ${who.id}`,
      ),
    );

const ban = (email: string, revokedBy: string) =>
  database.insert(revokedAccess).values({ email, revokedBy });
const bannedBy = async (email: string) =>
  (
    await database
      .select({ by: revokedAccess.revokedBy })
      .from(revokedAccess)
      .where(eq(revokedAccess.email, email))
  )[0]?.by;

describe("somebody who only had a password", () => {
  for (const [way, open] of Object.entries(ways))
    test(`is taken over once an administrator confirms them, signs in through the company, and is stopped when they leave, ${way}`, async () => {
      const { app, arrive } = await open();
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      expect(await app.directoryTries(sent(who))).toMatchObject(refused);
      // The company's sign-in at the same address is not proof of it either.
      expect((await arrive(who)).userId).toBeNull();

      await settle(who);
      const made = await app.directoryCreates(sent(who));
      expect(made.userId).toBe(userId);
      expect(await usersAt(who.email)).toHaveLength(1);
      expect(await arrive(who)).toEqual({ userId, error: null });
      expect((await app.withPassword(who.email)).userId).toBe(userId);
      expect(await desk.find(admin, who)).toBeUndefined();

      await app.directorySetsActive(made.scimId, false);
      expect(await sessionsOf(userId)).toEqual([]);
      expect((await arrive(who)).userId).toBeNull();
      expect((await app.withPassword(who.email)).userId).toBeNull();
    });

  test("is not joined by somebody else's company sign-in after that", async () => {
    const { app, arrive } = await ways.acme();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    await app.directoryCreates(sent(who));
    expect(
      (await arrive({ email: who.email, id: randomUUID() })).userId,
    ).toBeNull();
    expect(
      (await app.social("github", github, claimsOf(who))).userId,
    ).toBeNull();
    expect((await accountsOf(userId)).map((row) => row.providerId)).toEqual([
      "credential",
    ]);
  });
});

describe("somebody who left and came back under a new id", () => {
  const cameBack = async () => {
    const { app, arrive } = await ways.okta();
    const old = person("returning");
    const made = await app.directoryCreates(sent(old));
    await arrive(old);
    await app.directoryDeletes(made.scimId);
    const who = { ...old, id: randomUUID() };
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    return { app, arrive, old, who, userId: made.userId };
  };

  test("gets their account back, under the new id only", async () => {
    const { app, arrive, old, who, userId } = await cameBack();
    expect(await bannedBy(who.email)).toBe("scim:directory");
    const claim = await claimOf(who);
    expect(claim.account).toMatchObject({
      userId,
      revokedBy: "directory",
      formerIds: [old.id],
    });
    expect((await arrive(who)).userId).toBeNull();

    await settle(who);
    // The administrator's word on who they are does not let them in: the directory's on them does.
    expect(await bannedBy(who.email)).toBe("scim:directory");
    expect((await arrive(who)).userId).toBeNull();

    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
    expect(await bannedBy(who.email)).toBeUndefined();
    expect(await arrive(who)).toEqual({ userId, error: null });
    expect((await arrive(old)).userId).toBeNull();
    expect(await refusalsAt(who.email)).toContain(
      "the directory deleted this id, and has them under another",
    );
  });

  test("cannot be confirmed while the directory still has them under the old one", async () => {
    const { app, arrive } = await ways.okta();
    const old = person("returning");
    const made = await app.directoryCreates(sent(old));
    await arrive(old);
    await app.directorySetsActive(made.scimId, false);
    const who = { ...old, id: randomUUID() };
    const again = { ...sent(who), userName: `new-${who.email}` };
    expect(await app.directoryTries(again)).toMatchObject(refused);
    const claim = await claimOf(who);
    expect(claim.held).toEqual({ externalId: old.id, active: false });
    const answer = await desk.decide(admin, claim, "same");
    expect(answer).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("旧条目") },
    });
    expect((await claimOf(who)).decision).toBeNull();

    await app.directoryDeletes(made.scimId);
    // The list the administrator had open is not the one they would be confirming now.
    expect((await desk.decide(admin, claim, "same")).status).toBe(409);
    await settle(who);
    expect((await app.directoryCreates(again)).userId).toBe(made.userId);
  });
});

describe("somebody who is out", () => {
  test("stays out when an administrator removed them, whoever confirms them", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("removed");
    const userId = await app.signsUp(who.email);
    await ban(who.email, "an-administrator");
    await app.directoryTries(sent(who));
    expect((await claimOf(who)).account.revokedBy).toBe("administrator");
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
    expect(await bannedBy(who.email)).toBe("an-administrator");
    expect((await arrive(who)).userId).toBeNull();
    expect((await app.withPassword(who.email)).userId).toBeNull();
  });

  test("is stopped at once when the directory has them inactive", async () => {
    const { app } = await ways.okta();
    const who = person("leaving");
    const userId = await app.signsUp(who.email);
    const inactive = { ...sent(who), active: false };
    await app.directoryTries(inactive);
    expect((await claimOf(who)).directory.active).toBe(false);
    await settle(who);
    await app.directoryCreates(inactive);
    expect(await sessionsOf(userId)).toEqual([]);
    expect((await app.withPassword(who.email)).userId).toBeNull();
  });
});

describe("somebody who is not the one with the account", () => {
  test("is not joined to it by a sign-in that vouches for the address, and gets their own elsewhere", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const { userId } = await app.social("github", github, claimsOf(who));
    await app.directoryTries(sent(who));
    await settle(who, "different");

    expect(await arrive(who)).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    expect(await refusalsAt(who.email)).toEqual([
      "an administrator found that the account at this address is somebody else's",
    ]);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect((await accountsOf(userId ?? "")).map((r) => r.providerId)).toEqual([
      "github",
    ]);
    // Whose account it is goes on as before.
    expect((await app.social("github", github, claimsOf(who))).userId).toBe(
      userId,
    );

    const theirs = { email: `own-${who.email}`, id: who.id };
    const made = await app.directoryCreates(sent(theirs));
    expect(made.userId).not.toBe(userId ?? "");
    expect(await arrive(theirs)).toEqual({ userId: made.userId, error: null });
  });

  test("can be looked at again", async () => {
    const { app } = await ways.okta();
    const who = person("namesake");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who, "different");
    const { id } = await claimOf(who);
    expect(
      (await desk.request(admin, "DELETE", `/${id}/decision`)).status,
    ).toBe(200);
    expect((await claimOf(who)).decision).toBeNull();
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
  });
});

describe("an answer is about what the administrator saw", () => {
  test("both sides are there, once however often the directory asks", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await setRole(database, userId, "admin");
    const full = {
      ...sent(who),
      displayName: "张三",
      title: "会计",
      department: "财务部",
      employeeNumber: "A-0042",
    };
    await app.directoryTries({ ...full, title: "出纳" });
    const first = await claimOf(who);
    await app.directoryTries(full);
    const claim = await claimOf(who);
    expect(claim.id).toBe(first.id);
    expect(claim.firstAskedAt).toBe(first.firstAskedAt);
    expect(claim.version).not.toBe(first.version);
    expect(claim).toMatchObject({
      directory: {
        externalId: who.id,
        email: who.email,
        userName: who.email,
        displayName: "张三",
        active: true,
        details: {
          title: "会计",
          department: "财务部",
          employeeNumber: "A-0042",
        },
      },
      account: {
        userId,
        email: who.email,
        name: "Regular",
        emailVerified: false,
        admin: true,
        providers: ["credential"],
        revokedBy: null,
        formerIds: [],
      },
      held: null,
      decision: null,
    });
  });

  test("so it is refused when either side has changed since", async () => {
    const { app } = await ways.okta();
    const changes: Record<
      string,
      (who: Who, userId: string) => Promise<unknown>
    > = {
      "the directory's word": (who) =>
        app.directoryTries({ ...sent(who), displayName: "Somebody else" }),
      "their role": (_who, userId) => setRole(database, userId, "admin"),
      "a ban": (who) => ban(who.email, "an-administrator"),
      "their address": (who, userId) =>
        database
          .update(users)
          .set({ email: `moved-${who.email}` })
          .where(eq(users.id, userId)),
      "a colleague's answer": (who) => settle(who, "different"),
    };
    for (const [what, change] of Object.entries(changes)) {
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      const seen = await claimOf(who);
      await change(who, userId);
      const answer = await desk.decide(admin, seen, "same");
      expect(answer.status, what).toBe(409);
      expect((await claimOf(who)).decision?.answer, what).not.toBe("same");
    }
  });

  test("and is asked for again when the directory changes what it says of them", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const renamed = { ...sent(who), displayName: "Somebody else" };
    expect(await app.directoryTries(renamed)).toMatchObject(refused);
    expect((await claimOf(who)).decision?.lapsed).toBe("changed");
    // Not by asking twice, and not by asking as before: that is a new question too.
    expect(await app.directoryTries(renamed)).toMatchObject(refused);
    await settle(who);
    expect((await app.directoryCreates(renamed)).userId).toBe(userId);
  });

  test("and nobody new is made of them when it moves them to a free address", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const elsewhere = `moved-${who.email}`;
    const moved = { email: elsewhere, externalId: who.id };
    for (const _ of [1, 2])
      expect(await app.directoryTries(moved)).toMatchObject({
        status: 409,
        detail: "An administrator has to confirm who this User is again",
      });
    expect(await usersAt(elsewhere)).toEqual([]);

    await settle(who);
    const made = await app.directoryCreates(moved);
    expect(made.userId).toBe(userId);
    // The deny list goes by the address they have here, so it stays theirs.
    expect(await usersAt(who.email)).toHaveLength(1);
    expect((await arrive({ ...who, email: elsewhere })).userId).toBe(userId);
    await app.directorySetsActive(made.scimId, false);
    expect((await app.withPassword(who.email)).userId).toBeNull();
  });

  test("somebody new at a free address is made even if they were asked about before", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const made = await app.directoryCreates({
      email: `own-${who.email}`,
      externalId: who.id,
    });
    expect(made.userId).not.toBe(userId);
    expect(await desk.find(admin, who)).toBeUndefined();
  });

  test("and not when the address has gone to somebody else", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    await database
      .update(users)
      .set({ email: `moved-${who.email}` })
      .where(eq(users.id, userId));
    const next = await app.signsUp(who.email);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect(await claimOf(who)).toMatchObject({
      account: { userId: next },
      decision: { lapsed: "changed" },
    });
  });

  test("and lasts a week", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const longAgo = office({
      now: () => new Date(Date.now() - 7 * DAY - 1000),
    });
    const claim = await claimOf(who);
    expect((await longAgo.decide(admin, claim, "same")).status).toBe(200);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect((await claimOf(who)).decision?.lapsed).toBe("expired");
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
  });

  test("and can be taken back until the directory acts on it", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const { id } = await claimOf(who);
    const takeBack = () => desk.request(admin, "DELETE", `/${id}/decision`);
    expect((await takeBack()).status).toBe(409);
    await settle(who);
    expect((await takeBack()).status).toBe(200);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    await settle(who);
    await app.directoryCreates(sent(who));
    expect((await takeBack()).status).toBe(404);
    expect(await trailOf(who, "person.directory_reopened")).toHaveLength(1);
  });

  test("two administrators at once do not both answer", async () => {
    const { app } = await ways.okta();
    const second = await colleague("admin");
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    const answers = await Promise.all([
      desk.decide(admin, claim, "same"),
      desk.decide(second, claim, "different"),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect([
      ...(await trailOf(who, "person.directory_confirmed")),
      ...(await trailOf(who, "person.directory_declined")),
    ]).toHaveLength(1);
  });
});

describe("whom the directory names in no way that can be kept", () => {
  test("are not on the list, and the trail says what to change", async () => {
    const { app } = await ways.okta();
    for (const externalId of [undefined, "an@address.test"]) {
      const who = person("nameless");
      await app.signsUp(who.email);
      const { status } = await app.directoryTries({
        email: who.email,
        ...(externalId ? { externalId } : {}),
      });
      expect(status).toBe(409);
      const { body } = await desk.request(admin, "GET");
      expect(
        body.claims.filter((claim) => claim.directory.email === who.email),
      ).toEqual([]);
      expect(
        (await eventsAt(who.email, "person.provision_refused"))[0],
      ).toContain("map externalId");
    }
  });
});

describe("who may answer", () => {
  test("only an administrator, as of now, sees or answers anything", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    const member = await colleague("user");
    for (const actor of [`${member} user`, `${member} admin`, ""]) {
      const expected = actor ? 403 : 401;
      const path = `/${claim.id}/decision`;
      expect((await desk.request(actor, "GET")).status).toBe(expected);
      expect((await desk.decide(actor, claim, "same")).status).toBe(expected);
      expect((await desk.request(actor, "DELETE", path)).status).toBe(expected);
    }
    expect((await claimOf(who)).decision).toBeNull();
  });

  test("the database shows the rows to nobody else, and takes no answer from them", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const { id } = await claimOf(who);
    const member = await colleague("user");
    // An administrator's own background work holds no capability, and is nobody here either.
    for (const tenant of [member, userId, admin])
      await runAsTenant(tenant, async () => {
        expect(await database.select().from(directoryClaims)).toEqual([]);
        expect(
          await database
            .update(directoryClaims)
            .set({ displayName: "changed" })
            .where(eq(directoryClaims.id, id))
            .returning(),
        ).toEqual([]);
        const written = database.insert(directoryClaims).values({
          connectionId: "directory",
          externalId: randomUUID(),
          userId,
          email: who.email,
          userName: who.email,
          displayName: "made up",
          active: true,
        });
        expect(written.execute()).rejects.toThrow();
      });
    expect((await claimOf(who)).directory.displayName).toBe(who.email);
  });

  test("an answer says how it was checked", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    for (const rest of [
      {},
      { note: CHECKED.note },
      { basis: "same_address", note: CHECKED.note },
      { basis: CHECKED.basis, note: "  " },
      { basis: CHECKED.basis, note: "长".repeat(501) },
    ])
      expect((await desk.decide(admin, claim, "same", rest)).status).toBe(400);
    expect(
      (await desk.decide(admin, claim, "maybe" as "same", CHECKED)).status,
    ).toBe(400);
    for (const id of ["not-an-id", randomUUID()])
      expect(
        (await desk.decide(admin, { id, version: claim.version }, "same"))
          .status,
      ).toBe(404);
    expect((await claimOf(who)).decision).toBeNull();
  });

  test("nothing is there where there is no directory", async () => {
    const without = office({ configured: false });
    expect(await without.request(admin, "GET")).toEqual({
      status: 200,
      body: { claims: [], more: false } as never,
    });
    const claim = { id: randomUUID(), version: "" };
    expect((await without.decide(admin, claim, "same")).status).toBe(409);
  });
});

describe("the trail", () => {
  test("says who settled it, how, and what they compared, and who the takeover rests on", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries({ ...sent(who), title: "会计" });
    await settle(who, "different");
    await settle(who);
    await app.directoryCreates({ ...sent(who), title: "会计" });

    for (const type of [
      "person.directory_declined",
      "person.directory_confirmed",
    ] as const) {
      const rows = await trailOf(who, type);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor: admin,
        target: userId,
        tenant: admin,
        payload: {
          email: who.email,
          externalId: who.id,
          ...CHECKED,
          directory: { email: who.email, details: { title: "会计" } },
          account: { userId, providers: ["credential"], emailVerified: false },
        },
      });
      expect(rows[0]?.payload).not.toHaveProperty("own");
    }
    const [taken] = await database
      .select({ payload: auditEvents.payload })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "person.provisioned"),
          eq(auditEvents.targetId, userId),
        ),
      );
    expect(taken?.payload).toMatchObject({ via: "SCIM", confirmedBy: admin });
  });

  test("says when an administrator settled their own account", async () => {
    const { app } = await ways.okta();
    const who = person("own");
    const userId = await app.signsUp(who.email);
    await setRole(database, userId, "admin");
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    expect((await desk.decide(userId, claim, "same")).status).toBe(200);
    const [row] = await trailOf(who, "person.directory_confirmed");
    expect(row).toMatchObject({ actor: userId, payload: { own: true } });
  });

  test("and an answer that cannot be written there is not given", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    await whileWritesFail("audit_events", async () => {
      expect((await desk.decide(admin, claim, "same")).status).toBe(500);
    });
    expect((await claimOf(who)).decision).toBeNull();
  });
});

describe("another directory connection", () => {
  test("has a list of its own", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const other = createDirectoryClaims(database, "another");
    expect((await other.list()).claims).toEqual([]);
    const theirs = {
      externalId: who.id,
      email: who.email,
      userName: who.email,
      displayName: who.email,
      active: true,
      details: {},
    };
    expect(await other.ask(theirs, undefined)).toBe("unknown");
    expect(await other.notTheirs(who.id)).toBeUndefined();
  });
});
