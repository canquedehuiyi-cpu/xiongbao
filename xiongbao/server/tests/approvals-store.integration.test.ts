import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  DECLINED_BY_PERSON,
  MAY_HAVE_BEEN_DONE_SINCE,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { createApprovalRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalCandidate,
  ApprovalNotFoundError,
  approvalAction,
} from "../src/approvals/types";
import { createAdminScope } from "../src/auth/admin-scope";
import type { AppVariables } from "../src/auth/guards";
import { createRoleRepository } from "../src/auth/guards";
import { setRole } from "../src/auth/roles";
import { createDatabase } from "../src/db/client";
import {
  approvalRequests,
  approvalTeamSettings,
} from "../src/db/schema/approvals";
import { auditEvents, users } from "../src/db/schema/core";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { workItems } from "../src/db/schema/work";
import { PRIVATE_SHARE_EFFECT } from "../src/proactive/private-share";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `approval-${randomUUID()}`;
const owner = `${prefix}-owner`,
  stranger = `${prefix}-stranger`,
  adminA = `${prefix}-admin-a`,
  adminB = `${prefix}-admin-b`;
const people = [owner, stranger, adminA, adminB];
const scope = createAdminScope({
  roleRepository: createRoleRepository(database),
});
let releaseRoleWriter: (() => Promise<void>) | undefined;
/** The deployment's one team settings row as it was, restored afterwards. */
let priorTeam: typeof approvalTeamSettings.$inferSelect | undefined;
const store = createApprovalStore(database);
const keys: string[] = [];
// The owner's calls run in her own frame, as the request guard frames them. The user rows are
// identity rows, written and removed in the deployment's own (platform) frame.
const asOwner = <T>(work: () => Promise<T>) => runAsTenant(owner, work);
// The stranger's probes run as `platform`, which can see the owner's row: in the stranger's own frame
// row-level security would hide it, and "not found" would no longer prove the store's owner filter.
const asStranger = <T>(work: () => Promise<T>) => runAsTenant("platform", work);
beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  await runAsTenant("platform", async () => {
    await database
      .insert(users)
      .values(people.map((id) => ({ id, email: `${id}@example.test` })));
    [priorTeam] = await database
      .select()
      .from(approvalTeamSettings)
      .where(eq(approvalTeamSettings.id, "team"));
  });
  for (const id of [adminA, adminB])
    await asPlatform(() => setRole(database, id, "admin"));
});
afterAll(async () => {
  if (keys.length)
    await runAsTenant(owner, () =>
      database
        .delete(workItems)
        .where(
          and(
            eq(workItems.kind, "approval.resume"),
            inArray(workItems.key, keys),
          ),
        ),
    );
  await runAsTenant("platform", async () => {
    await database
      .delete(approvalTeamSettings)
      .where(eq(approvalTeamSettings.id, "team"));
    if (priorTeam)
      await database.insert(approvalTeamSettings).values(priorTeam);
    // `user_roles` follows its user by cascade.
    await database.delete(users).where(inArray(users.id, people));
  });
  await releaseRoleWriter?.();
  await database.$client.close();
});
function candidate(scope = "project"): ApprovalCandidate {
  const runId = randomUUID();
  return {
    actorId: owner,
    botId: `${prefix}-bot`,
    toolRef: "computer_write_file",
    effect: "write",
    scope,
    args: { path: "notes.txt", contents: "saved" },
    target: { filePath: `${scope}/notes.txt` },
    continuation: {
      runId,
      threadId: `${prefix}-thread`,
      toolCallId: randomUUID(),
      toolName: "computer_write_file",
      args: { path: "notes.txt", contents: "saved" },
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
  };
}
test("PostgreSQL stores one immutable owned request, one decision queue item and one atomic consumption", () =>
  asOwner(async () => {
    await store.setEnabled(owner, true);
    const action = approvalAction(candidate());
    const requests = await Promise.all([
      store.open(action),
      store.open(action),
    ]);
    const request = requests[0];
    if (!request) throw new Error("missing request");
    keys.push(request.id);
    expect(requests[1]?.id).toBe(request.id);
    await expect(
      asStranger(() => store.get(stranger, request.id)),
    ).rejects.toBeInstanceOf(ApprovalNotFoundError);
    await expect(
      asStranger(() => store.decide(stranger, request.id, "allow_once", "web")),
    ).rejects.toBeInstanceOf(ApprovalNotFoundError);
    const choices = await Promise.allSettled([
      store.decide(owner, request.id, "allow_once", "web"),
      store.decide(owner, request.id, "allow_once", "web"),
    ]);
    expect(
      choices.filter((choice) => choice.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      await database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "approval.resume"),
            eq(workItems.key, request.id),
          ),
        ),
    ).toHaveLength(1);
    const consumed = await Promise.all([
      store.consume(owner, request.id, action.actionDigest),
      store.consume(owner, request.id, action.actionDigest),
    ]);
    expect(consumed.filter(Boolean)).toHaveLength(1);
    await store.saveResult(owner, request.id, { content: '{"saved":true}' });
    await store.finish(owner, request.id);
    const restarted = createApprovalService(createApprovalStore(database));
    expect(await restarted.gate({ ...action })).toMatchObject({
      replay: { saved: true },
    });
    await expect(
      store.open(
        approvalAction({ ...action, args: { path: "different.txt" } }),
      ),
    ).rejects.toThrow("changed");
  }));
test("PostgreSQL persistent permissions are exact, revocable and denied choices stay durable", () =>
  asOwner(async () => {
    const first = await store.open(approvalAction(candidate("persistent")));
    keys.push(first.id);
    await store.decide(owner, first.id, "allow_always", "web");
    const subsequent = await store.open(
      approvalAction(candidate("persistent")),
    );
    keys.push(subsequent.id);
    expect(subsequent.status).toBe("approved");
    const elsewhere = await store.open(
      approvalAction(candidate("other-project")),
    );
    keys.push(elsewhere.id);
    expect(elsewhere.status).toBe("pending");
    const [rule] = await store.rules(owner);
    if (!rule) throw new Error("missing rule");
    await expect(
      asStranger(() => store.revoke(stranger, rule.id)),
    ).rejects.toBeInstanceOf(ApprovalNotFoundError);
    await store.revoke(owner, rule.id);
    expect(
      await store.consume(owner, subsequent.id, subsequent.action.actionDigest),
    ).toBe(false);
    const denied = await store.open(approvalAction(candidate("deny")));
    keys.push(denied.id);
    await store.decide(owner, denied.id, "deny", "web");
    const restarted = createApprovalService(createApprovalStore(database));
    await expect(restarted.gate(denied.action)).rejects.toThrow("declined");
  }));

/**
 * `work` inside an admin request, the way the team-settings route runs it: framed as `id`, through
 * `adminCapability`, which re-reads `user_roles`. Errors come back out to the caller.
 */
async function asAdminRequest<T>(id: string, work: () => Promise<T>) {
  let outcome: { value: T } | { error: unknown } | undefined;
  const app = new Hono<{ Variables: AppVariables }>();
  app.use(
    "*",
    async (context, next) => {
      context.set("actor", { id, email: `${id}@example.test`, role: "admin" });
      await runAsTenant(id, () => next());
    },
    scope.adminCapability,
  );
  app.get("/", async (context) => {
    outcome = await work().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    return context.body(null, 204);
  });
  await app.request("http://xiongbao.test/");
  if (!outcome) throw new Error("The admin request never ran its work.");
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

test("two admins save the one team settings row in turn; members read it and the trail names each admin", async () => {
  /*
   * The regression: the row used to be stamped with the first admin's tenant, so a second admin could
   * neither see it nor save over it (the primary key collided with a row RLS hid). It is the team's
   * now, written from each admin's own frame with the capability.
   */
  const first = await asAdminRequest(adminA, () =>
    store.policy!.setTeamSettings(adminA, { hostCommandsCap: "ask" }),
  );
  expect(first.hostCommandsCap).toBe("ask");
  const second = await asAdminRequest(adminB, () =>
    store.policy!.setTeamSettings(adminB, { enforceAutoReview: true }),
  );
  // B saw A's change and kept it.
  expect(second).toMatchObject({
    hostCommandsCap: "ask",
    enforceAutoReview: true,
  });
  expect(
    await runAsTenant(stranger, () => store.policy!.teamSettings()),
  ).toMatchObject({ hostCommandsCap: "ask", enforceAutoReview: true });

  const [row] = await asPlatform(() =>
    database
      .select({
        tenantId: approvalTeamSettings.tenantId,
        updatedBy: approvalTeamSettings.updatedBy,
      })
      .from(approvalTeamSettings)
      .where(eq(approvalTeamSettings.id, "team")),
  );
  expect(row).toEqual({ tenantId: TEAM_TENANT, updatedBy: adminB });

  // A member's save, and an admin's without the capability, change nothing.
  await expect(
    runAsTenant(stranger, () =>
      store.policy!.setTeamSettings(stranger, { hostCommandsCap: "allow" }),
    ),
  ).rejects.toThrow();
  await expect(
    runAsTenant(adminA, () =>
      store.policy!.setTeamSettings(adminA, { hostCommandsCap: "allow" }),
    ),
  ).rejects.toThrow();
  expect(
    await runAsTenant(stranger, () => store.policy!.teamSettings()),
  ).toMatchObject({ hostCommandsCap: "ask" });

  // Each admin's audit row is in that admin's own tenant, not the team's.
  const trail = await asPlatform(() =>
    database
      .select({
        tenantId: auditEvents.tenantId,
        actorUserId: auditEvents.actorUserId,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "approval.settings_changed"),
          inArray(auditEvents.actorUserId, [adminA, adminB, stranger]),
        ),
      )
      .orderBy(desc(auditEvents.createdAt)),
  );
  expect(trail).toHaveLength(2);
  expect(trail).toEqual(
    expect.arrayContaining([
      { tenantId: adminA, actorUserId: adminA },
      { tenantId: adminB, actorUserId: adminB },
    ]),
  );
});

test("what became of each step is told from its own request, however old: to the person asked, in that conversation", async () => {
  const at = (call: string, how: Partial<ApprovalCandidate> = {}) => {
    const given = { ...candidate(call), ...how };
    return approvalAction({
      ...given,
      continuation: {
        ...(given.continuation as NonNullable<typeof given.continuation>),
        threadId: `${prefix}-steps`,
        toolCallId: call,
      },
    });
  };
  const ended = { status: "completed", decision: "allow_once" } as const;
  const BEGUN = new Date();
  await asOwner(async () => {
    const open = async (
      action: ReturnType<typeof at>,
      how: Partial<typeof approvalRequests.$inferInsert> = {},
    ) => {
      const { id } = await store.open(action);
      if (Object.keys(how).length)
        await database
          .update(approvalRequests)
          .set(how)
          .where(eq(approvalRequests.id, id));
    };
    await open(at("sent"), {
      ...ended,
      consumedAt: BEGUN,
      result: { content: "Sent to a@example.com." },
      createdAt: new Date(Date.now() - 86_400_000),
    });
    await open(at("waiting"));
    await open(at("approved"), { status: "approved", decision: "allow_once" });
    await open(at("declined"), { status: "denied", decision: "deny" });
    await open(at("withdrawn"), {
      status: "completed",
      result: {
        content: WITHDRAWN_RULE_ALLOWS,
        error: WITHDRAWN_RULE_ALLOWS,
      },
    });
    await open(at("shared", { effect: PRIVATE_SHARE_EFFECT }), {
      ...ended,
      consumedAt: BEGUN,
      result: { content: "The person allowed this share." },
    });
    // 同一步问过两回：照后来那回说；有一回还没定，就还在等。
    const earlier = new Date(Date.now() - 60_000);
    for (const call of ["twice", "again"])
      await open(at(call), {
        ...ended,
        consumedAt: BEGUN,
        result: { content: "The first time." },
        createdAt: earlier,
      });
    await open(at("crossed"), { createdAt: earlier });
    for (const call of ["twice", "crossed"])
      await open(at(call), {
        ...ended,
        consumedAt: BEGUN,
        result: { content: "The second time." },
      });
    await open(at("again"));
    // 外部员工的一步：对话里是它自己的编号，决定以后这里就不知道了。
    const theirs = (call: string) =>
      at(`acp:device:${call}`, {
        toolRef: "acp/execute",
        target: { acp: { toolCallId: call } },
      });
    await open(theirs("theirs-waiting"));
    await open(theirs("theirs-allowed"), {
      status: "approved",
      decision: "allow_once",
    });
    // 后面又问过一百多回：收件箱里已经没有最早的那几步了。
    const [like] = await database
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, owner))
      .limit(1);
    if (!like) throw new Error("missing request");
    await database.insert(approvalRequests).values(
      Array.from({ length: 120 }, (_, index) => ({
        ...like,
        id: randomUUID(),
        runId: randomUUID(),
        toolCallId: `later-${index}`,
        status: "denied" as const,
        decision: "deny" as const,
        createdAt: new Date(Date.now() + index),
      })),
    );
    const inbox = await store.list(owner);
    expect(inbox.map(({ action }) => action.toolCallId)).not.toContain("sent");
  });

  const app = (actor: string, tenant: string) =>
    createApprovalRoutes(createApprovalService(store), async (ctx, next) => {
      ctx.set("actor", {
        id: actor,
        email: `${actor}@example.test`,
        role: "user",
      });
      await runAsTenant(tenant, () => next());
    });
  const ask = async (
    calls: unknown,
    { actor = owner, tenant = owner, thread = `${prefix}-steps` } = {},
  ) =>
    app(actor, tenant).request(`/threads/${thread}/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ calls }),
    });
  const calls = [
    "sent",
    "waiting",
    "approved",
    "declined",
    "withdrawn",
    "shared",
    "twice",
    "again",
    "crossed",
    "theirs-waiting",
    "theirs-allowed",
    "never-asked",
  ];
  const answered = await ask(calls);
  expect(answered.status).toBe(200);
  expect(await answered.json()).toEqual({
    answers: {
      sent: "Sent to a@example.com.",
      waiting: null,
      approved: null,
      declined: DECLINED_BY_PERSON,
      withdrawn: MAY_HAVE_BEEN_DONE_SINCE,
      shared: MAY_HAVE_BEEN_DONE_SINCE,
      twice: "The second time.",
      again: null,
      crossed: null,
      "theirs-waiting": null,
    },
  });
  // 只问到的那几步，只在这段对话里，只给提问的人。`platform` 看得见这几行，所以是这一句查询自己挡住的。
  expect(await (await ask(["sent"])).json()).toEqual({
    answers: { sent: "Sent to a@example.com." },
  });
  for (const elsewhere of [
    { thread: `${prefix}-other` },
    { actor: stranger, tenant: "platform" },
  ])
    expect(await (await ask(calls, elsewhere)).json()).toEqual({ answers: {} });
  // 个别员工给的调用 id 是空的，不碍着同一次问的别的步骤。
  expect(await (await ask(["sent", ""])).json()).toEqual({
    answers: { sent: "Sent to a@example.com." },
  });
  for (const bad of [[], "sent", undefined])
    expect((await ask(bad)).status).toBeGreaterThanOrEqual(400);
});
