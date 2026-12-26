import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { DIRECTORY_BASES, DIRECTORY_DECISIONS } from "../db/schema";
import type {
  DirectoryClaimRefusal,
  DirectoryClaims,
} from "./directory-claims";
import type { AppVariables } from "./guards";

const REFUSALS: Record<
  DirectoryClaimRefusal,
  { status: 403 | 404 | 409; error: string }
> = {
  unauthorized: {
    status: 403,
    error: "你已经不是管理员了，这次没有改动。",
  },
  gone: {
    status: 404,
    error:
      "这个人已经不在待核实的名单里：公司目录可能已经接管了这个账号。要让对方停止使用，请在成员名单里移除访问权限。",
  },
  stale: {
    status: 409,
    error: "资料或者核实结论刚刚变了，这次没有改动。请看过新的再决定。",
  },
  held: {
    status: 409,
    error:
      "公司目录里还有这个账号的旧条目，目录不能重复接管。请先在公司目录里删除旧条目，再来确认。",
  },
  own: {
    status: 409,
    error:
      "这是你自己的账号。答「不是同一个人」会把你自己请出去，请让另一位管理员来核实。",
  },
  settled: {
    status: 409,
    error: "已经有管理员核实过这个人。要改结论，请先撤回原来的结论。",
  },
  acting: {
    status: 409,
    error: "公司目录正在接管这个账号，现在不能改结论。请过一分钟再来看。",
  },
  undecided: { status: 409, error: "这个人还没有核实结论，不用撤回。" },
  busy: {
    status: 409,
    error: "这个账号正在被别的操作改动，这次没有改动。请稍后再试。",
  },
};

/** A row id. Anything else is not one, and would only make the database complain. */
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NOTE_MAX = 500;

const oneOf = <const T extends string>(
  values: readonly T[],
  value: unknown,
): value is T => (values as readonly unknown[]).includes(value);

/**
 * Settling who somebody in the company's directory is, for an administrator:
 * `/api/admin/people/directory-claims`. Under `/api/admin/people`, so the personal edition closes it
 * with the rest.
 *
 * One person at a time, on purpose: there is no way to answer for several, and none to answer without
 * saying how it was checked. That the two addresses are the same is on the page already, and is not one
 * of the ways.
 */
export function createDirectoryClaimRoutes(options: {
  requireAdminUser: MiddlewareHandler<{ Variables: AppVariables }>;
  /** The route's own admin check, answering the refusal. */
  denied: (
    context: Context<{ Variables: AppVariables }>,
  ) => Response | undefined;
  /** Absent on a deployment without a directory. */
  claims: DirectoryClaims | undefined;
}) {
  const { claims } = options;
  const routes = new Hono<{ Variables: AppVariables }>();
  const unavailable = { error: "这个部署没有接入公司目录。" };

  const refuse = (
    context: Context<{ Variables: AppVariables }>,
    refusal: DirectoryClaimRefusal,
  ) => {
    const { status, error } = REFUSALS[refusal];
    return context.json({ error }, status);
  };

  routes.get("/", options.requireAdminUser, async (context) => {
    const refused = options.denied(context);
    if (refused) return refused;
    if (!claims) return context.json({ claims: [], more: false });
    return context.json(await claims.list());
  });

  routes.put("/:id/decision", options.requireAdminUser, async (context) => {
    const refused = options.denied(context);
    if (refused) return refused;
    if (!claims) return context.json(unavailable, 409);
    const id = context.req.param("id");
    if (!UUID.test(id)) return refuse(context, "gone");
    const body = (await context.req.json().catch(() => null)) as {
      version?: unknown;
      decision?: unknown;
      basis?: unknown;
      note?: unknown;
    } | null;
    if (
      typeof body?.version !== "string" ||
      !oneOf(DIRECTORY_DECISIONS, body.decision)
    )
      return context.json({ error: "请选择是不是同一个人。" }, 400);
    if (!oneOf(DIRECTORY_BASES, body.basis))
      return context.json({ error: "请选择你是怎么核实身份的。" }, 400);
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!note || note.length > NOTE_MAX)
      return context.json(
        { error: `请写下核实的经过，最多 ${NOTE_MAX} 个字。` },
        400,
      );
    const answered = await claims.answer({
      id,
      version: body.version,
      decision: body.decision,
      basis: body.basis,
      note,
      by: context.var.actor.id,
    });
    return answered === "answered"
      ? context.json({ ok: true })
      : refuse(context, answered);
  });

  routes.delete("/:id/decision", options.requireAdminUser, async (context) => {
    const refused = options.denied(context);
    if (refused) return refused;
    if (!claims) return context.json(unavailable, 409);
    const id = context.req.param("id");
    if (!UUID.test(id)) return refuse(context, "gone");
    // Which answer they mean to take back, so that nobody undoes one they have not seen.
    const version = context.req.query("version");
    if (!version) return refuse(context, "stale");
    const reopened = await claims.reopen({ id, version }, context.var.actor.id);
    return reopened === "reopened"
      ? context.json({ ok: true })
      : refuse(context, reopened);
  });

  return routes;
}
