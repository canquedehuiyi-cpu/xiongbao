import { and, eq, gt } from "drizzle-orm";
import type { Database } from "../db/client";
import { verifications } from "../db/schema";
import { asPlatform } from "../tenant/context";
import type { SignedInWith } from "../tenant/sign-in-frame";
import { sessionSignIn } from "./sign-in";

/**
 * 桌面端用一次性码换会话，那个会话和授权它的浏览器登录算同一种（`sign-in.ts`）。
 *
 * 插件（`@better-auth/electron`）的一次性码里只有用户 id，用掉就删，所以另存一行同样快过期的，
 * 记着码是哪种登录发的。
 */
const CODE = "electron:";
const KEPT = "electron-signed-in-with:";
const EXCHANGE = "/electron/token";

type HookContext =
  | {
      path?: string;
      body?: unknown;
      context?: {
        session?: { session: { id: string } } | null;
        newSession?: { session: { id: string } } | null;
      };
    }
  | null
  | undefined;

/** 发一次性码时记下现在是哪种登录。 */
export async function carryDesktopSignIn(
  database: Database,
  code: { identifier: string; expiresAt: Date },
  context: HookContext,
): Promise<void> {
  if (!code.identifier.startsWith(CODE)) return;
  // 和插件认人的先后一样。
  const session = context?.context?.session ?? context?.context?.newSession;
  if (!session) return;
  const via = await sessionSignIn(database, session.session.id);
  await asPlatform(() =>
    database.insert(verifications).values({
      id: crypto.randomUUID(),
      identifier: `${KEPT}${code.identifier.slice(CODE.length)}`,
      value: via,
      expiresAt: code.expiresAt,
    }),
  );
}

/** 新会话是哪种登录开的：换码的看码，其它都是原来的登录方式。 */
export async function desktopSignIn(
  database: Database,
  context: HookContext,
): Promise<SignedInWith> {
  if (!context?.path) return "unknown";
  if (context.path !== EXCHANGE) return "own";
  const token = (context.body as { token?: unknown } | undefined)?.token;
  if (typeof token !== "string") return "unknown";
  const [row] = await asPlatform(() =>
    database
      .delete(verifications)
      .where(
        and(
          eq(verifications.identifier, `${KEPT}${token}`),
          gt(verifications.expiresAt, new Date()),
        ),
      )
      .returning({ value: verifications.value }),
  );
  return row?.value === "own" || row?.value === "xiongbao"
    ? row.value
    : "unknown";
}
