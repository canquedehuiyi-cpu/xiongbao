import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import { checkExpectedUser, EXPECTED_USER_HEADER } from "../auth/expected-user";
import type { AppVariables } from "../auth/guards";
import type { QuotaService } from "../quota/limits";
import { QuotaExceeded } from "../quota/limits";
import { idIn } from "../threads/last-turn";
import type { DispatchTarget } from "./channel";
import { DeviceOfflineError } from "./channel";
import type { DeviceQueue } from "./queue";
import { QUEUE_ATTENTION_THRESHOLD } from "./queue";
import { AnotherAccount, type DeviceStore, normalizePairCode } from "./store";

type Ctx = { Variables: AppVariables };

/** The card a page names, and the conversation it is in. */
function onCard(
  said: { card?: unknown; conversation?: unknown } | null,
): { card: string; conversation?: string } | undefined {
  const card = idIn(said?.card);
  const conversation = idIn(said?.conversation);
  return card ? { card, ...(conversation ? { conversation } : {}) } : undefined;
}

/** Which press on that card it was, as the page counts them. */
const pressOf = (said: { press?: unknown } | null): number | undefined =>
  typeof said?.press === "number" ? said.press : undefined;

/** The turn a page watched end. */
function afterRun(said: { threadId?: unknown; runId?: unknown } | undefined) {
  const threadId = idIn(said?.threadId);
  const runId = idIn(said?.runId);
  return threadId && runId ? { threadId, runId } : undefined;
}

/**
 * The tenant's own machines, as their owner sees and starts them (ticket 016).
 *
 * Pairing is minted here and spent by `createRunnerRoutes` below, split that way because the two ends
 * are authenticated by different things: this half by a person's session, that half by a code nobody
 * has to be signed in to type.
 */
export function createDeviceRoutes(
  store: DeviceStore,
  requireUser: MiddlewareHandler<Ctx>,
  /**
   * What each machine still owes, so the list can say "asleep, with work waiting" (ticket 018).
   *
   * Read here rather than stored on the device row: the backlog is a fact about the queue, and a
   * number copied into a second table is a number that can be wrong on its own.
   */
  queue?: DeviceQueue,
  onReviewed?: (target: { tenantId: string; deviceId: string }) => void,
  /**
   * Which agents a machine has that can be hired as external employees (spec §2): asked of the
   * connected machine now (`agents.discover`, a read sent straight to its socket, never queued).
   * Absent, `GET /:deviceId/agents` answers every machine as offline.
   */
  agentDiscovery?: {
    isReachable: (target: DispatchTarget) => boolean;
    discover: (target: DispatchTarget) => Promise<unknown>;
  },
  /** Where a change to which local apps' read-only claims count is written down. */
  audit?: AuditStore,
  /** Whether a person's coworkers all use one machine of theirs; otherwise every task has its own. */
  onePerPerson = false,
  /** The last turn this server took in for a conversation, one that has not written anything yet included. */
  lastTurnOf: (threadId: string) => string | undefined = () => undefined,
) {
  const routes = new Hono<Ctx>();

  routes.get("/", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const listed = await store.list(tenantId);
    const devices = onePerPerson
      ? listed
      : listed.map(({ inUse: _none, ...device }) => device);
    if (!queue) return context.json({ devices });
    const withBacklog = await Promise.all(
      devices.map(async (device) => {
        const queued = await queue.pending({
          tenantId,
          deviceId: device.deviceId,
        });
        const uncertain = await queue.uncertain({
          tenantId,
          deviceId: device.deviceId,
        });
        // Past that line the backlog is no longer a queue, it is a decision somebody owes: the
        // machine is not coming back by itself and there is work sitting on it.
        return {
          ...device,
          queued,
          uncertain,
          needsAttention: uncertain > 0 || queued > QUEUE_ATTENTION_THRESHOLD,
        };
      }),
    );
    return context.json({ devices: withBacklog });
  });

  /**
   * Pairing endpoints check both the repository's canonical header (`x-xiongbao-expected-user-id`)
   * and `x-expected-user-id`, failing closed against the authenticated session actor.
   */
  const pairExpectedUserHeaders = [
    EXPECTED_USER_HEADER,
    "x-expected-user-id",
  ] as const;

  const noStore: MiddlewareHandler<Ctx> = async (context, next) => {
    context.header("Cache-Control", "no-store");
    await next();
  };

  const guardPairExpectedUser: MiddlewareHandler<Ctx> = async (
    context,
    next,
  ) => {
    const refused = checkExpectedUser(context, pairExpectedUserHeaders);
    if (refused) return refused;
    await next();
  };

  routes.post(
    "/pair",
    noStore,
    requireUser,
    guardPairExpectedUser,
    async (context) => {
      const code = await store.mintPairCode(
        context.var.actor.id,
        context.var.actor.id,
      );
      return context.json({ code: code.code, expiresAt: code.expiresAt }, 201);
    },
  );

  const parsePairCodeBody = async (context: {
    req: { json: () => Promise<unknown> };
  }): Promise<string | null> => {
    const body: unknown = await context.req.json().catch(() => null);
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !Object.hasOwn(body, "code")
    )
      return null;
    return normalizePairCode((body as { code: unknown }).code);
  };

  routes.post(
    "/pair/cancel",
    noStore,
    requireUser,
    guardPairExpectedUser,
    async (context) => {
      const code = await parsePairCodeBody(context);
      if (!code) return context.json({ error: "配对码格式不正确。" }, 400);
      await store.cancelPairCode(
        context.var.actor.id,
        context.var.actor.id,
        code,
      );
      return context.body(null, 204);
    },
  );

  routes.post(
    "/pair/status",
    noStore,
    requireUser,
    guardPairExpectedUser,
    async (context) => {
      const code = await parsePairCodeBody(context);
      if (!code) return context.json({ error: "配对码格式不正确。" }, 400);
      const status = await store.pairCodeStatus(
        context.var.actor.id,
        context.var.actor.id,
        code,
      );
      return context.json(status, 200);
    },
  );

  routes.get(
    "/pair/pending",
    noStore,
    requireUser,
    guardPairExpectedUser,
    async (context) => {
      const pending = await store.pendingPairCodes(
        context.var.actor.id,
        context.var.actor.id,
      );
      return context.json(
        {
          count: pending.count,
          latestExpiresAt: pending.latestExpiresAt
            ? pending.latestExpiresAt.toISOString()
            : null,
        },
        200,
      );
    },
  );

  const parseConfirmCancelAllBody = async (context: {
    req: { json: () => Promise<unknown> };
  }): Promise<boolean> => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record);
    return (
      keys.length === 1 &&
      keys[0] === "confirmAll" &&
      record.confirmAll === true
    );
  };

  routes.post(
    "/pair/cancel-pending",
    noStore,
    requireUser,
    guardPairExpectedUser,
    async (context) => {
      if (!(await parseConfirmCancelAllBody(context))) {
        return context.json({ error: "请确认取消全部未使用的待配对码。" }, 400);
      }
      const result = await store.cancelPendingPairCodes(
        context.var.actor.id,
        context.var.actor.id,
      );
      return context.json({ cancelled: result.cancelled }, 200);
    },
  );

  /* What the person pressed on a card that asks for a computer, for their other windows (`sayOnCard`). */
  routes.post("/cards", requireUser, async (context) => {
    const said = await context.req.json().catch(() => null);
    const card = onCard(said);
    if (!card || (said.said !== "later" && said.said !== "connect"))
      return context.json({ error: "请求内容不正确。" }, 400);
    await store.sayOnCard(context.var.actor.id, {
      ...card,
      said: said.said,
      press: pressOf(said),
    });
    return context.body(null, 204);
  });

  /* Which computer a conversation of theirs uses, and what waits in it for which: a card says so first. */
  routes.get("/conversations/:conversation", requireUser, async (context) =>
    context.json(
      await store.inConversation(
        context.var.actor.id,
        context.req.param("conversation"),
      ),
    ),
  );

  /*
   * The person says which of their machines their coworkers use from here on: the one they connected
   * from the card in a conversation, or picked there or in the settings. Only their own, and only one that is
   * there, so a choice never waits for a machine that may not come back.
   *
   * A card that is about to go on with its task names itself, and whether this is the press itself or it
   * goes on by itself some time after one. Where it may not (see `goesOn`), nothing is changed and the
   * answer says why, so that the page says nothing for the person either.
   */
  routes.post("/:id/use", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const device = (await store.list(tenantId)).find(
      (row) => row.id === context.req.param("id"),
    );
    if (!device) return context.json({ error: "找不到该设备。" }, 404);
    if (!device.online)
      return context.json(
        { error: `「${device.name}」刚刚断开了，等它连上再试。` },
        409,
      );
    const said = await context.req.json().catch(() => null);
    const card = onCard(said);
    const byItself = said?.byItself === true;
    if (card || byItself) {
      const after = afterRun(said?.after);
      const last = after && lastTurnOf(after.threadId);
      // Said from another window a moment ago: going on by itself would break that turn off.
      const spoken = byItself && last !== undefined && last !== after?.runId;
      const answer =
        card && !spoken
          ? await store.goesOn(tenantId, {
              ...card,
              deviceId: device.deviceId,
              choose: onePerPerson,
              byItself,
              press: pressOf(said),
              after,
              again: said?.again === true,
            })
          : "theirs";
      if (answer !== "yes") return context.json({ not: answer });
    } else if (onePerPerson)
      await store.choose({ tenantId, deviceId: device.deviceId });
    return context.body(null, 204);
  });

  routes.get("/:id/actions", requireUser, async (context) => {
    const device = (await store.list(context.var.actor.id)).find(
      (row) => row.id === context.req.param("id"),
    );
    if (!device) return context.json({ error: "找不到该设备。" }, 404);
    if (!queue) return context.json({ actions: [] });
    return context.json({
      actions: await queue.reviews({
        tenantId: context.var.actor.id,
        deviceId: device.deviceId,
      }),
    });
  });

  routes.post("/:id/actions/review", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const device = (await store.list(tenantId)).find(
      (row) => row.id === context.req.param("id"),
    );
    if (!device) return context.json({ error: "找不到该设备。" }, 404);
    if (!queue) return context.json({ error: "设备操作回执暂不可用。" }, 409);
    const body = await context.req.json().catch(() => null);
    if (
      body?.confirmedChecked !== true ||
      typeof body.key !== "string" ||
      !body.key ||
      body.key.length > 2000 ||
      typeof body.note !== "string" ||
      !body.note.trim() ||
      body.note.length > 2000 ||
      !["checked_executed", "checked_not_executed"].includes(body.resolution)
    )
      return context.json(
        {
          error:
            "Check the device, select what actually happened, and provide a review note before confirming.",
        },
        400,
      );
    const target = { tenantId, deviceId: device.deviceId };
    if (!(await queue.review(target, body.key, body)))
      return context.json(
        { error: "This action is not awaiting review. Refresh its receipt." },
        409,
      );
    const uncertain = await queue.uncertain(target);
    if (!uncertain) onReviewed?.(target);
    return context.json({ ok: true, uncertain, paused: uncertain > 0 });
  });

  /*
   * 从我的电脑招: what this machine has installed, signed in and ready to speak ACP. Only booleans and
   * a version come back (the runner keeps everything else on the machine); whatever it sent is
   * untrusted, so only those fields of the agents XiongBao knows are passed on. A machine that is not
   * connected answers `{online: false, agents: []}`.
   */
  routes.get("/:deviceId/agents", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const wanted = context.req.param("deviceId");
    const device = (await store.list(tenantId)).find(
      (row) => row.deviceId === wanted || row.id === wanted,
    );
    if (!device) return context.json({ error: "找不到该设备。" }, 404);
    const target = { tenantId, deviceId: device.deviceId };
    const offline = { online: false, agents: [] };
    if (!agentDiscovery?.isReachable(target)) return context.json(offline);
    try {
      return context.json({
        online: true,
        agents: discoveredAgents(await agentDiscovery.discover(target)),
      });
    } catch (error) {
      if (error instanceof DeviceOfflineError) return context.json(offline);
      return context.json(
        { error: "没能读到这台电脑上的智能体，请稍后再试。" },
        502,
      );
    }
  });

  /*
   * Whether one local app's own "read-only" claims count (migration 0012). Off, every call of the
   * app's tools asks; on, a tool the app marks read-only and not destructive runs without asking.
   * Only the owner's own machines, only an app the machine reports now.
   */
  routes.put("/:id/apps/:ref/trust", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const body = await context.req.json().catch(() => null);
    if (typeof body?.trusted !== "boolean")
      return context.json({ error: "请说明是否信任这个应用的只读声明。" }, 400);
    const id = context.req.param("id");
    const result = await store.setAppTrust(
      tenantId,
      id,
      context.req.param("ref"),
      body.trusted,
    );
    if (!result.ok)
      return context.json(
        {
          error:
            result.reason === "no_device"
              ? "找不到该设备。"
              : "这台设备上没有这个本机应用，请刷新后再试。",
        },
        404,
      );
    if (audit)
      await recordAuditEvent(audit, {
        eventType: "configuration.changed",
        targetType: "device_app",
        targetId: result.app.ref,
        actorUserId: tenantId,
        payload: {
          change: "app_read_only_trust",
          device: id,
          app: result.app.name,
          trusted: result.app.trustReadOnly,
        },
      });
    return context.json({ app: result.app });
  });

  routes.delete("/:id", requireUser, async (context) => {
    const removed = await store.remove(
      context.var.actor.id,
      context.req.param("id"),
    );
    return removed
      ? context.json({ ok: true })
      : context.json({ error: "找不到该设备。" }, 404);
  });

  return routes;
}

const DISCOVERED = new Set(["codex", "claude-code", "hermes"]);

/**
 * A machine's `agents.discover` answer, kept to the fields and agents XiongBao knows. The runner
 * answers `{agents: [...]}` (runner/src/acp/discover.ts `discoverAgents`, carried as the action's
 * `output`); a bare list is read the same way.
 */
export function discoveredAgents(output: unknown): {
  harness: "codex" | "claude-code" | "hermes";
  version: string | null;
  installed: boolean;
  acpReady: boolean;
  signedIn: boolean | null;
}[] {
  const list = Array.isArray(output)
    ? output
    : output && typeof output === "object"
      ? (output as { agents?: unknown }).agents
      : undefined;
  if (!Array.isArray(list)) return [];
  const kept: ReturnType<typeof discoveredAgents> = [];
  for (const entry of list) {
    const { harness, version, installed, acpReady, signedIn } = (entry ??
      {}) as Record<string, unknown>;
    if (typeof harness !== "string" || !DISCOVERED.has(harness)) continue;
    if (kept.some((agent) => agent.harness === harness)) continue;
    kept.push({
      harness: harness as "codex" | "claude-code" | "hermes",
      version:
        typeof version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(version)
          ? version
          : null,
      installed: installed === true,
      acpReady: acpReady === true,
      signedIn: typeof signedIn === "boolean" ? signedIn : null,
    });
  }
  return kept;
}

/** What a runner sends when it arrives with a code from its owner's screen. */
type RegisterBody = {
  code?: unknown;
  deviceId?: unknown;
  name?: unknown;
  platform?: unknown;
  /** Said by a runner that keeps what one account shared from the next (`runner/src/accounts.ts`). */
  keepsAccountsApart?: unknown;
  /** Whose things lie open there, and that they cannot be put away now (`DeviceStore.redeemPairCode`). */
  openAccount?: unknown;
  onlyOpenAccount?: unknown;
};

/**
 * The runner's side: spend a pairing code, then say you are alive.
 *
 * NOT behind `requireUser`, and that is the whole design. A machine being set up in somebody's study
 * has no session cookie and should not need one; the code on their screen is the credential, it is
 * short-lived, single-use and typed once, and it is what the tenant minted minutes earlier. After it
 * is spent the runner holds a device token, and nothing here accepts a password, a session, or an
 * administrator's key.
 *
 * The device is registered under the tenant the code was minted in — never a tenant named by the
 * caller — which is why the redeeming store returns the row rather than taking one.
 */
export function createRunnerRoutes(
  store: DeviceStore,
  /** The tenant's device ceiling, when this deployment counts one. */
  quota?: QuotaService,
) {
  const routes = new Hono();

  routes.post("/register", async (context) => {
    const body = (await context.req
      .json<RegisterBody>()
      .catch(() => null)) as RegisterBody | null;
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    const deviceId =
      typeof body?.deviceId === "string" ? body.deviceId.trim() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!code || !deviceId || !name) {
      return context.json({ error: "配对码、设备 ID 和名称均为必填项。" }, 400);
    }
    /*
     * A device app from before accounts were kept apart gives the folders and apps one account shared to
     * whichever is connected next. Whether this computer ever was another account's cannot be told from
     * here (it may have been on another server), so none of those is connected any more. One that is
     * connected already goes on as before. Shown in the device app as it stands; the code is not spent.
     */
    if (body?.keepsAccountsApart !== true)
      return context.json(
        {
          error:
            "这个版本的设备端分不开不同账号的文件夹和本机应用，所以没有连接。请先更新设备端，再连接一次。",
        },
        409,
      );
    /*
     * Read the ceiling before the code is spent, and say 402 rather than 403.
     *
     * The two refusals are different pieces of advice: "that code is no good" sends a person to look
     * for a typo, "your plan allows one machine" sends them to the plan. The code is not consumed by a
     * refusal, so pairing the second machine after upgrading uses the same code they already typed.
     */
    let claimed: Awaited<ReturnType<DeviceStore["redeemPairCode"]>>;
    try {
      claimed = await store.redeemPairCode(
        {
          code,
          deviceId: deviceId.slice(0, 200),
          name: name.slice(0, 120),
          platform:
            typeof body?.platform === "string"
              ? body.platform.trim().slice(0, 60)
              : null,
          openAccount:
            typeof body.openAccount === "string" || body.openAccount === null
              ? body.openAccount
              : undefined,
          onlyOpenAccount: body.onlyOpenAccount === true,
        },
        quota,
      );
    } catch (thrown) {
      if (thrown instanceof AnotherAccount)
        return context.json(
          {
            error:
              "这台电脑上原来账号的文件正在使用，收不起来，所以没有连接到另一个账号。",
            otherAccount: true,
          },
          409,
        );
      // This sentence is what the desktop client shows, so it is in Chinese and says what to do.
      if (thrown instanceof QuotaExceeded)
        return context.json(
          {
            ...thrown.body,
            error: `你的套餐最多连接 ${thrown.limit} 台电脑，已经连了 ${thrown.used} 台，不在线的也算。请先在网页「设置 › 电脑与设备」里移除不再用的，再连接这一台。`,
          },
          402,
        );
      throw thrown;
    }
    if (!claimed) {
      return context.json({ error: "该配对码无效或已过期。" }, 403);
    }
    // The token is returned once and never again: the store keeps only its hash.
    return context.json(
      {
        token: claimed.token,
        device: claimed.device,
        // Whose computer it is now: another account's folders and files stay out of its reach.
        ...(claimed.account ? { account: claimed.account } : {}),
      },
      201,
    );
  });

  /*
   * The heartbeat for a runner that has no socket open — and the way a runner notices it should dial
   * again.
   *
   * The socket is the primary channel, but a reconnect is exactly when a device knows least about
   * whether the server can see it, so this writes the same one column the socket does. One value,
   * two ways to say it, no second answer: `last_seen_at` is presence and nothing else is stored.
   */
  routes.post("/heartbeat", async (context) => {
    const token = context.req.header("authorization")?.replace(/^Bearer /, "");
    if (!token) return context.json({ error: "No token." }, 401);
    const owner = await store.deviceForToken(token);
    if (!owner) return context.json({ error: "Not a device." }, 401);
    await store.heartbeat(owner.tenantId, owner.deviceId);
    return context.json({ ok: true });
  });

  return routes;
}
