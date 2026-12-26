import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import type { SignUpMode } from "../config";
import { accountEmail, isAccountEmail } from "../xiongbao-account/identity";
import type { InviteeLookup } from "../xiongbao-account/invitee";
import { emailDomainAllowed } from "./email-domain";
import type { AppVariables } from "./guards";
import {
  type InvitationRefusal,
  type InvitationStore,
  invitationLink,
} from "./invitations";

const REFUSALS: Record<InvitationRefusal, string> = {
  has_account: "这个邮箱已经有账号了，直接登录就行。",
  access_removed:
    "这个人的访问权限已经停用。请先在下面的名单里恢复，再让对方登录。",
  sender_out: "你的账号刚被停用，或者已经不是管理员，邀请没有发出。",
};

/** A row id. Anything else is not one, and would only make the database complain. */
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Inviting somebody, for an administrator: `/api/admin/people/invitations`.
 *
 * Under `/api/admin/people`, so the personal edition closes it with the rest. The link is answered once,
 * to the administrator who made it. Nothing here sends mail: they pass it on the way they choose.
 */
export function createInvitationRoutes(options: {
  requireAdminUser: MiddlewareHandler<{ Variables: AppVariables }>;
  /** The route's own admin check, answering the refusal. */
  denied: (
    context: Context<{ Variables: AppVariables }>,
  ) => Response | undefined;
  invitations: InvitationStore | undefined;
  /** Inviting a 熊宝 account by its number, where people can sign in with one. */
  invitee?: InviteeLookup | undefined;
  /** Only 熊宝 accounts may sign in here, so an invited address would have no way in. */
  accountOnly: boolean;
  signUp: SignUpMode;
  allowedEmailDomains: readonly string[];
  /** Whether everybody has to sign in through the company's identity provider, asked each time. */
  ssoRequired: () => boolean;
  /** Where people open the app, which is where the link has to lead. */
  appUrl: string;
  auditStore?: AuditStore | undefined;
}) {
  const { invitations, invitee, auditStore } = options;
  const routes = new Hono<{ Variables: AppVariables }>();
  const unavailable = {
    error: "这里的账号由你的组织统一管理，不能在这里邀请。",
  };

  const record = async (
    context: Context<{ Variables: AppVariables }>,
    eventType: "person.invited" | "person.invitation_revoked",
    invitation: { id: string; email: string; expiresAt: string },
  ) => {
    if (!auditStore) return;
    await recordAuditEvent(auditStore, {
      eventType,
      targetType: "invitation",
      targetId: invitation.id,
      actorUserId: context.var.actor.id,
      payload: { email: invitation.email, expiresAt: invitation.expiresAt },
    });
  };

  routes.get("/", options.requireAdminUser, async (context) => {
    const refused = options.denied(context);
    if (refused) return refused;
    if (!invitations) return context.json({ available: false });
    return context.json({
      available: true,
      signUp: options.signUp,
      byAccount: invitee !== undefined,
      accountOnly: options.accountOnly,
      ssoRequired: options.ssoRequired(),
      invitations: await invitations.listOpen(),
    });
  });

  routes.post("/", options.requireAdminUser, async (context) => {
    const refused = options.denied(context);
    if (refused) return refused;
    if (!invitations) return context.json(unavailable, 409);
    // The link leads to a password form, which nobody may use then. New people come from the directory.
    if (options.ssoRequired())
      return context.json(
        {
          error:
            "这里要求单点登录，邀请链接用不了。请在公司的身份系统里添加对方，接了公司目录的也要加进目录。",
        },
        409,
      );
    const body = (await context.req.json().catch(() => null)) as {
      email?: unknown;
      accountId?: unknown;
    } | null;
    if (invitee && typeof body?.accountId === "string") {
      const found = await invitee(body.accountId);
      if (!found.ok)
        return context.json({ error: found.message }, found.status);
      const made = await invitations.create({
        email: accountEmail(found.accountId),
        name: found.name,
        role: "user",
        invitedBy: context.var.actor.id,
      });
      if (!made.ok) return context.json({ error: REFUSALS[made.reason] }, 409);
      await record(context, "person.invited", made.invitation);
      return context.json(
        {
          invitation: made.invitation,
          // No code in it: who may use the invitation is settled by the account, not by holding a link.
          link: new URL("/sign", options.appUrl).toString(),
        },
        201,
      );
    }
    if (options.accountOnly)
      return context.json(
        { error: "这里只能用熊宝账号登录，请填对方的熊宝账号编号。" },
        409,
      );
    const email = typeof body?.email === "string" ? body.email.trim() : "";
    if (email.length > 254 || !EMAIL.test(email) || isAccountEmail(email))
      return context.json({ error: "请输入对方的邮箱地址。" }, 400);
    if (!emailDomainAllowed(email, options.allowedEmailDomains))
      return context.json(
        {
          error:
            "这个邮箱的域名不在允许登录的名单（SIGNIN_ALLOWED_EMAIL_DOMAINS）里，邀请了也登录不了。",
        },
        409,
      );
    const made = await invitations.create({
      email,
      // Never an administrator from here: that is a second, separate decision on the People screen.
      role: "user",
      invitedBy: context.var.actor.id,
    });
    if (!made.ok) return context.json({ error: REFUSALS[made.reason] }, 409);
    await record(context, "person.invited", made.invitation);
    return context.json(
      {
        invitation: made.invitation,
        link: invitationLink(options.appUrl, made.invitation, made.code),
      },
      201,
    );
  });

  routes.delete("/:id", options.requireAdminUser, async (context) => {
    const refused = options.denied(context);
    if (refused) return refused;
    if (!invitations) return context.json(unavailable, 409);
    const id = context.req.param("id");
    const revoked = UUID.test(id) ? await invitations.revoke(id) : undefined;
    if (!revoked)
      return context.json({ error: "这份邀请已经用过或撤回了。" }, 404);
    await record(context, "person.invitation_revoked", revoked);
    return context.json({ ok: true });
  });

  return routes;
}
