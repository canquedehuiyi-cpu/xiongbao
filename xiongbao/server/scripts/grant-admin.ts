/**
 * Name an administrator from the server's own shell: an existing account, or somebody still to register.
 *
 * `INITIAL_ADMIN_EMAILS` only promotes an address something has verified: an identity provider, or
 * an SSO connection an administrator registered. A password sign-up is verified by nobody, so a
 * listed address registered with a password is whoever typed it first and is never promoted. A
 * deployment that signs people in with passwords alone therefore needs another way to name its first
 * administrator, and this is it: whoever can run a command inside the server already holds the
 * database and every secret, so their word is the strongest one available.
 *
 *   bun scripts/grant-admin.ts admin@example.com
 *
 * An address that has an account is promoted. One that has none gets a link to register with, printed
 * here once: with public sign-up closed (`SIGNUP_MODE`) that is how the first account comes to exist.
 * The link is good for a day and one account, and whoever holds it becomes an administrator, so it goes to
 * that person and nowhere else. Run the script again for a new one; the old one stops working.
 *
 * Where people sign in with a 熊宝 account, its number does as well as an address, and is the only thing
 * that does where nothing else may sign in (`XIONGBAO_ACCOUNT_ONLY`):
 *
 *   bun scripts/grant-admin.ts 0b0f1c1e-7f0a-4a43-9b57-8d8a4a3f6c11
 *
 * Somebody the number already signs in is promoted. Otherwise that account, and no other, comes in as an
 * administrator within the day; the sign-in page shows people their own number when they try. A row that
 * holds the number's own address with another way to sign in is somebody else's, and is never promoted.
 *
 * Needs DATABASE_URL (the application role) and ROLE_WRITER_DATABASE_URL (the only role allowed to
 * write identity roles), exactly as the server does; for a link, the address the app is served at too
 * (XIONGBAO_PUBLIC_URL or BETTER_AUTH_URL, which a deployment has set already). Writes an audit row saying who was promoted and
 * that the deployment, not a person in the product, did it.
 */
import { eq, sql } from "drizzle-orm";
import {
  createAuditStore,
  recordAuditEvent,
  recordPersonAuditEvent,
} from "../src/audit";
import {
  ADMIN_INVITATION_DAYS,
  createInvitationStore,
  invitationLink,
  SHELL_INVITER,
} from "../src/auth/invitations";
import {
  initializeRoleWriter,
  isConfiguredAdmin,
  setRole,
  stopRoleWriter,
} from "../src/auth/roles";
import { appUrlFrom } from "../src/config";
import { createDatabase } from "../src/db/client";
import { accounts, users, xiongbaoAccountLinks } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { ACCOUNT_ID } from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";

const given = process.argv[2]?.trim().toLowerCase() ?? "";
const accountId = ACCOUNT_ID.test(given) ? given : undefined;
if (!accountId && !given.includes("@")) {
  console.error(
    "Usage: bun scripts/grant-admin.ts <the administrator's email address, or their 熊宝 account number>",
  );
  process.exit(2);
}
const email = accountId ? accountEmail(accountId) : given;
const applicationUrl = process.env.DATABASE_URL;
const writerUrl = process.env.ROLE_WRITER_DATABASE_URL;
if (!applicationUrl || !writerUrl) {
  console.error("DATABASE_URL and ROLE_WRITER_DATABASE_URL must both be set.");
  process.exit(2);
}

const application = createDatabase(applicationUrl, { max: 1 });
const writer = createDatabase(writerUrl, { max: 1 });
let code = 1;
try {
  // An operator script acts for the deployment, which is nobody: every statement runs in an explicit
  // `platform` frame (G01-E P3), never through the legacy unframed `system` fallback.
  code = await runAsTenant("platform", grantAdmin);
} finally {
  await application.$client.end({ timeout: 5 });
  await writer.$client.end({ timeout: 5 });
}
process.exit(code);

async function grantAdmin(): Promise<number> {
  const user = (await signedInBy(accountId)) ?? (await holderOf(email));
  if (!user) return inviteAdmin();
  // Registered with a password before that was refused (0.2.28 and earlier): not the account's person, as
  // `xiongbao-account/service.ts` answers it too.
  if (accountId && "otherSignIn" in user && user.otherSignIn) {
    console.error(
      `Somebody else's sign-in already holds the address kept for ${accountId}, so nobody was made an administrator. Remove that person on the members page first (user id ${user.id}).`,
    );
    return 1;
  }
  await initializeRoleWriter(application, writer);
  try {
    await setRole(application, user.id, "admin");
  } finally {
    await stopRoleWriter(application);
  }
  // The promotion is about this person, so the row is filed in their tenant, not as `platform`.
  await recordPersonAuditEvent(createAuditStore(application), user.id, {
    eventType: "person.admin_by_configuration",
    targetType: "person",
    targetId: user.id,
    initiator: { kind: "deployment" },
    payload: {
      email: user.email,
      reason: "granted from the server shell with scripts/grant-admin.ts",
    },
  });
  console.info(JSON.stringify({ type: "admin-granted", userId: user.id }));
  return 0;
}

/** Whoever a 熊宝 account signs in already, by its link. */
async function signedInBy(accountId: string | undefined) {
  if (!accountId) return undefined;
  const [user] = await application
    .select({ id: users.id, email: users.email })
    .from(xiongbaoAccountLinks)
    .innerJoin(users, eq(users.id, xiongbaoAccountLinks.userId))
    .where(eq(xiongbaoAccountLinks.accountId, accountId))
    .limit(1);
  return user;
}

async function holderOf(address: string) {
  const [user] = await application
    .select({ id: users.id, email: users.email, otherSignIn: accounts.id })
    .from(users)
    .leftJoin(accounts, eq(accounts.userId, users.id))
    .where(eq(sql`lower(${users.email})`, address))
    .limit(1);
  return user;
}

async function inviteAdmin(): Promise<number> {
  const appUrl = appUrlFrom(process.env, process.env.BETTER_AUTH_URL?.trim());
  if (!appUrl) {
    console.error(
      `No account has the address ${email}, and the link to register with needs the address the app is served at. Set XIONGBAO_PUBLIC_URL or BETTER_AUTH_URL.`,
    );
    return 2;
  }
  if (accountId && !process.env.XIONGBAO_ACCOUNT_URL?.trim()) {
    console.error(
      "Nobody signs in with a 熊宝 account here (XIONGBAO_ACCOUNT_URL is not set). Give an email address instead.",
    );
    return 2;
  }
  const accountOnly = ["true", "1"].includes(
    process.env.XIONGBAO_ACCOUNT_ONLY?.trim().toLowerCase() ?? "",
  );
  const named = isConfiguredAdmin(
    email,
    (process.env.INITIAL_ADMIN_EMAILS ?? "").split(","),
  );
  if (accountOnly && !accountId && !named) {
    console.error(
      `Only 熊宝 accounts may sign in here (XIONGBAO_ACCOUNT_ONLY), so ${email} could not register with a link. Run this with their 熊宝 account number, or add the address to INITIAL_ADMIN_EMAILS first.`,
    );
    return 2;
  }
  const made = await createInvitationStore(application).create({
    email,
    role: "admin",
    invitedBy: SHELL_INVITER,
    days: ADMIN_INVITATION_DAYS,
  });
  if (!made.ok) {
    console.error(
      made.reason === "access_removed"
        ? `${email} had access and it was removed. An administrator has to restore it first.`
        : `${email} has just registered. Run this again to make them an administrator.`,
    );
    return 1;
  }
  // Without the code: the log is read by more people than may become an administrator.
  await recordAuditEvent(createAuditStore(application), {
    eventType: "person.invited",
    targetType: "invitation",
    targetId: made.invitation.id,
    initiator: { kind: "deployment" },
    payload: {
      email,
      role: "admin",
      expiresAt: made.invitation.expiresAt,
      reason: "invited from the server shell with scripts/grant-admin.ts",
    },
  });
  console.info(
    JSON.stringify({
      type: "admin-invited",
      email,
      expiresAt: made.invitation.expiresAt,
      link: accountId
        ? new URL("/sign", appUrl).toString()
        : invitationLink(appUrl, made.invitation, made.code),
    }),
  );
  return 0;
}
