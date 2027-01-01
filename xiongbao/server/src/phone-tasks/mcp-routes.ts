import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { LegalConsent } from "../legal/consent";
import { consentDue } from "../legal/gate";
import { CLOSED_ACCOUNT_MESSAGE } from "../people/self-closure";
import {
  ACCOUNT_ID,
  AccountRefusedError,
  AccountUnreachableError,
} from "../xiongbao-account/client";
import {
  AccountUninvitedError,
  UNINVITED_MESSAGE,
  UNINVITED_NO_LINK_MESSAGE,
} from "../xiongbao-account/invitee";
import type {
  AccountService,
  LinkedAccount,
} from "../xiongbao-account/service";
import type { PhoneTaskRunner } from "./runner";
import {
  type PhoneTask,
  PhoneTaskRefusedError,
  type PhoneTaskStore,
  type StoppedShort,
} from "./store";

/**
 * 熊宝手机服务端用的 MCP 入口，`POST /api/phone/mcp`。
 *
 * 谁能调：只有熊宝手机服务端，凭 `Authorization: Bearer <PHONE_MCP_KEY>`；`x-xiongbao-user-id` 写明替哪个
 * 熊宝账号来。密钥能代表任何账号，所以只能放在服务端，绝不能放进手机应用。每个账号只看得到、动得了自己的任务。
 *
 * 无状态：每个请求自成一次，不发会话号，答普通 JSON。
 */
export const PHONE_MCP_ROUTE = "/api/phone/mcp";
export const ACCOUNT_HEADER = "x-xiongbao-user-id";
const BODY_LIMIT = 64 * 1024;
export const REQUEST_CHARS = 2000;

const KEY_REFUSED = "服务密钥无效。";
const NO_ACCOUNT = `缺少有效的 ${ACCOUNT_HEADER}。`;
const DISABLED = "这个熊宝账号不可用。";
const SSO_REQUIRED = "你的组织要求使用单点登录，不能用这个熊宝账号派手机任务。";
const MISSING = "没有这个熊宝账号。";
const UNAVAILABLE = "暂时核对不了熊宝账号，请稍后再试。";

const ERRORS = {
  paused: "手机任务暂时关闭，请稍后再试。",
  not_found: "没有这件任务，或者内容已经清空。",
  request_conflict: "这个请求编号已经用过，内容不一样。请换一个编号。",
  too_many_active: "还有任务没做完，等它们结束再派新的。",
  daily_limit: "今天的次数用完了，明天再来。",
  monthly_limit: "这个月的次数用完了。",
  account_unavailable: UNAVAILABLE,
  account_mismatch:
    "这个熊宝账号不是你现在绑定的那个，没有记下同意。请用现在绑定的熊宝账号再试。",
} as const;

const CONSENT_REQUIRED = "请先阅读并同意《用户协议》和《隐私政策》，再派任务。";
const CONSENT_OUTDATED = "协议刚刚更新过，请重新阅读新的版本再同意。";
const NO_CONSENT_NEEDED = "现在没有要同意的协议。";

const FAILURES: Record<string, string> = {
  timeout: "时间到了还没做完，请把要求说得更具体再试。",
  budget: "可用的模型额度用完了。",
  no_answer: "没有写出内容，请换个说法再试。",
  paused: "手机任务暂时关闭，这件没有做完。",
  account_disabled: "账号停用过，这件任务已经作废。需要的话，请重新派一次。",
};
const FAILED = "没有做成，请稍后再试。";
/** 不怪本人的停下，还没开工（退回次数）和做到一半（仍算一次）各说各的。 */
const STOPPED_SHORT: Record<string, { returned: string; counted: string }> = {
  consent_required: {
    returned:
      "要重新确认《用户协议》和《隐私政策》，这件还没开始就停下了，次数已经退回。确认以后，请重新派一次。",
    counted:
      "要重新确认《用户协议》和《隐私政策》，这件做到一半停下了，仍算一次。确认以后可以重新派，会再算一次。",
  },
  interrupted: {
    returned: "服务中断，这件还没开始就停下了，次数已经退回。请重新派一次。",
    counted: "服务中断，这件做到一半停下了，仍算一次。可以重新派，会再算一次。",
  },
} satisfies Record<StoppedShort, unknown>;
/** 没做成的原因；不怪本人停下的，还写明这一次算没算（`counted`）。 */
const failureOf = ({ errorCode, startedAt }: PhoneTask) => {
  const code = errorCode ?? "failed";
  const stopped = STOPPED_SHORT[code];
  if (!stopped) return { code, message: FAILURES[code] ?? FAILED };
  const counted = startedAt !== null;
  return {
    code,
    message: counted ? stopped.counted : stopped.returned,
    counted,
  };
};
/** 早于这一年的「同意时间」是没赋值的时间，不是真的几点。 */
const EARLIEST_AGREED_YEAR = 2000;

const digest = (value: string) => createHash("sha256").update(value).digest();

const answer = (value: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value,
});
const refusal = (code: keyof typeof ERRORS) => ({
  ...answer({ error: { code, message: ERRORS[code] } }),
  isError: true,
});

/** 还要同意的协议；`consent` 带着版本和两份文本的地址，手机端照着给本人看。 */
const consentRefusal = (
  code: "consent_required" | "consent_outdated",
  consent: PhoneConsent,
) => ({
  ...answer({
    error: {
      code,
      message:
        code === "consent_required" ? CONSENT_REQUIRED : CONSENT_OUTDATED,
      consent,
    },
  }),
  isError: true,
});

/**
 * 工具里没接住的错。SDK 会把错误原话当成答复，数据库出错时那是整条 SQL 和参数；这里统一答一句固定的，原因只进日志。
 */
function answeringFailures(server: McpServer): McpServer {
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, run) =>
    register(name, config, (async (...given: unknown[]) => {
      try {
        return await (run as (...given: unknown[]) => unknown)(...given);
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "phone-mcp-tool-error",
            tool: name,
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return {
          ...answer({ error: { code: "unavailable", message: FAILED } }),
          isError: true,
        };
      }
    }) as typeof run);
  return server;
}

const READ = { readOnlyHint: true, openWorldHint: false } as const;

/** 公布着的协议：在哪里看。 */
type PhoneTexts = { termsUrl: string; privacyUrl: string };
/** 给手机看的那一份。`version` 要原样带回来，正文改了也会变；`label` 是写给人看的版本号。 */
type PhoneConsent = PhoneTexts & { version: string; label: string };

export type PhoneMcpDeps = {
  key: string;
  /** 总开关：关着时不收新任务，别的照常。 */
  enabled: boolean;
  accounts: Pick<AccountService, "resolve">;
  /** 没受到邀请的，要不要告诉他还能先登录原来的账户再绑定。不给就告诉。 */
  canLink?: () => Promise<boolean>;
  store: PhoneTaskStore;
  runner: Pick<PhoneTaskRunner, "kick" | "cancel">;
  /** 没公布协议就没有：不用同意。 */
  legal?: PhoneTexts &
    Pick<LegalConsent, "version" | "revision" | "refusalOf" | "accept">;
};

function phoneServer(
  deps: PhoneMcpDeps,
  accountId: string,
  account: LinkedAccount,
): McpServer {
  const { store, runner } = deps;
  const { userId } = account;
  const legal: PhoneConsent | undefined = deps.legal && {
    version: deps.legal.revision,
    label: deps.legal.version,
    termsUrl: deps.legal.termsUrl,
    privacyUrl: deps.legal.privacyUrl,
  };
  /** 他还要同意的那一版；同意过了、或者没公布就没有。 */
  const consentNeeded = async () =>
    legal && (await consentDue(userId)) ? legal : null;
  const server = answeringFailures(
    new McpServer({ name: "xiongbao-phone", version: "1.0.0" }),
  );

  const shown = (task: PhoneTask) => ({
    taskId: task.id,
    requestId: task.requestId,
    kind: task.kind,
    status: task.status,
    title: task.title,
    createdAt: task.createdAt.toISOString(),
    finishedAt: task.finishedAt?.toISOString() ?? null,
    expiresAt: store.expiresAt(task).toISOString(),
    error: task.status === "failed" ? failureOf(task) : null,
  });
  const full = (task: PhoneTask) => ({
    ...shown(task),
    request: task.request,
    result:
      task.status === "succeeded"
        ? { format: "markdown", content: task.result ?? "" }
        : null,
    sources: task.sources,
  });
  const taskId = { taskId: z.string().min(1).max(64) };

  server.registerTool(
    "getQuota",
    {
      description:
        "查这个账号今天和这个月还能派几次任务。consent 不是 null 时，要先给本人看协议、由本人同意，才能派任务。",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const usage = await store.usage(userId);
      return answer({
        enabled: deps.enabled,
        plan: usage.plan,
        today: { ...usage.today, resetsAt: usage.today.resetsAt.toISOString() },
        month: usage.month,
        consent: await consentNeeded(),
      });
    },
  );

  server.registerTool(
    "createTask",
    {
      description:
        "派一件任务，马上返回编号，之后用 getTask 查进度。kind=research 上网查一件事并给出来源，kind=document 写一份文档（只给标题和 Markdown 正文）。超时重试时用同一个 requestId 和同样的内容，不会重复开工或多扣次数。",
      inputSchema: {
        requestId: z.uuid(),
        kind: z.enum(["research", "document"]),
        request: z.string().trim().min(1).max(REQUEST_CHARS),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      if (!deps.enabled) return refusal("paused");
      // 核对不了账号是不是停用了，就先不花钱。
      if (!account.verified) return refusal("account_unavailable");
      const consent = await consentNeeded();
      // 已经派成的那件照答：他的手机没收到上一次的回答，要靠这次重试才知道派成了。
      if (consent && !(await store.made(userId, input.requestId)))
        return consentRefusal("consent_required", consent);
      let created: Awaited<ReturnType<PhoneTaskStore["create"]>>;
      try {
        created = await store.create(userId, input);
      } catch (error) {
        if (error instanceof PhoneTaskRefusedError) return refusal(error.code);
        throw error;
      }
      const { task, reused } = created;
      if (task.purgedAt) return refusal("not_found");
      if (task.status === "queued" && !consent)
        await runner.kick(userId, task.id);
      return answer({ ...shown(task), reused });
    },
  );

  server.registerTool(
    "acceptTerms",
    {
      description:
        "记下本人同意了《用户协议》和《隐私政策》。只在本人看到这两份文本、亲手点了同意之后才调，不能替他同意。version 用 getQuota 或 createTask 答的那一版，原样带回。consentRequestId 是手机服务端日志里这次请求的编号，agreedAt 是它那边记的同意时间，都要传：没有出处的同意以后没法核对，不能算数。答复里是这边记下、算数的那一条。",
      inputSchema: {
        version: z.string().min(1).max(300),
        consentRequestId: z.string().regex(/^[\x21-\x7e]{1,200}$/),
        agreedAt: z.iso
          .datetime({ offset: true })
          .refine((at) => new Date(at).getFullYear() >= EARLIEST_AGREED_YEAR),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ version, consentRequestId, agreedAt }) => {
      if (!deps.legal || !legal)
        return {
          ...answer({
            error: { code: "consent_not_needed", message: NO_CONSENT_NEEDED },
          }),
          isError: true,
        };
      if (deps.legal.refusalOf(version))
        return consentRefusal("consent_outdated", legal);
      const counts = await deps.legal.accept(userId, {
        via: "phone",
        accountId,
        requestId: consentRequestId,
        agreedAt: new Date(agreedAt),
      });
      if (!counts) return refusal("account_mismatch");
      // 已经同意过的，算数的是以前那一条：手机服务端照着它对，不会拿这次的编号来找不存在的记录。
      return answer({
        accepted: true,
        version,
        recorded: {
          at: counts.acceptedAt.toISOString(),
          via: counts.via,
          consentRequestId: counts.report?.requestId ?? null,
        },
      });
    },
  );

  server.registerTool(
    "getTask",
    {
      description:
        "查一件任务的进度和结果。status 为 queued 或 running 时隔几秒再查；succeeded 时 result 里是 Markdown 正文。",
      inputSchema: taskId,
      annotations: READ,
    },
    async ({ taskId: id }) => {
      const task = await store.get(userId, id);
      return task ? answer(full(task)) : refusal("not_found");
    },
  );

  server.registerTool(
    "listTasks",
    {
      description: "列出这个账号最近的任务，新的在前，不含正文。",
      inputSchema: { limit: z.number().int().min(1).max(50).default(20) },
      annotations: READ,
    },
    async ({ limit }) =>
      answer({ tasks: (await store.list(userId, limit)).map(shown) }),
  );

  server.registerTool(
    "cancelTask",
    {
      description: "取消一件没做完的任务。已经结束的不变。用掉的次数不退。",
      inputSchema: taskId,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ taskId: id }) => {
      await runner.cancel(userId, id);
      const task = await store.get(userId, id);
      return task ? answer(shown(task)) : refusal("not_found");
    },
  );

  server.registerTool(
    "deleteTask",
    {
      description:
        "删除一件任务的要求、结果和来源，删了找不回来。没做完的先取消再删。",
      inputSchema: taskId,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ taskId: id }) => {
      await runner.cancel(userId, id);
      await store.purge(userId, id);
      return answer({ taskId: id, deleted: true });
    },
  );

  return server;
}

export function createPhoneMcpRoutes(deps: PhoneMcpDeps) {
  const routes = new Hono();
  const expected = digest(deps.key);
  const refuse = (
    context: Context,
    status: 400 | 401 | 403 | 404 | 413 | 503,
    code: string,
    message: string,
  ) => context.json({ error: { code, message } }, status);

  routes.use("*", async (context, next) => {
    const sent = /^Bearer\s+(\S+)$/i.exec(
      context.req.header("authorization")?.trim() ?? "",
    )?.[1];
    if (!sent || !timingSafeEqual(digest(sent), expected))
      return refuse(context, 401, "unauthorized", KEY_REFUSED);
    await next();
    context.header("cache-control", "no-store");
  });
  routes.use(
    "*",
    bodyLimit({
      maxSize: BODY_LIMIT,
      onError: (context) => refuse(context, 413, "too_large", "请求内容太大。"),
    }),
  );
  routes.onError((error, context) => {
    console.error(
      JSON.stringify({ type: "phone-mcp-error", error: error.name }),
    );
    return refuse(context, 503, "unavailable", FAILED);
  });

  routes.post("/", async (context) => {
    const accountId = context.req.header(ACCOUNT_HEADER)?.trim().toLowerCase();
    if (!accountId || !ACCOUNT_ID.test(accountId))
      return refuse(context, 400, "account_required", NO_ACCOUNT);
    let account: LinkedAccount;
    try {
      account = await deps.accounts.resolve(accountId);
    } catch (error) {
      if (error instanceof AccountUninvitedError)
        return refuse(
          context,
          403,
          "invitation_required",
          (await deps.canLink?.()) === false
            ? UNINVITED_NO_LINK_MESSAGE
            : UNINVITED_MESSAGE,
        );
      if (error instanceof AccountRefusedError) {
        if (error.reason === "missing")
          return refuse(context, 404, "account_missing", MISSING);
        if (error.reason === "sso")
          return refuse(context, 403, "sso_required", SSO_REQUIRED);
        return refuse(
          context,
          403,
          "account_disabled",
          error.reason === "closed" ? CLOSED_ACCOUNT_MESSAGE : DISABLED,
        );
      }
      if (error instanceof AccountUnreachableError)
        return refuse(context, 503, "account_unavailable", UNAVAILABLE);
      throw error;
    }
    const server = phoneServer(deps, accountId, account);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(context.req.raw);
    } finally {
      await server.close();
    }
  });
  // 无状态，没有要续的流，也没有要关的会话。
  routes.on(["GET", "DELETE"], "/", (context) => {
    context.header("allow", "POST");
    return context.body(null, 405);
  });
  return routes;
}
