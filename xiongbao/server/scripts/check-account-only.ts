/**
 * 打开 XIONGBAO_ACCOUNT_ONLY 之前先跑一遍：只读，列出切换以后会进不来的人，什么都不改。
 *
 *   bun scripts/check-account-only.ts
 *
 * 要和服务端一样的 DATABASE_URL、XIONGBAO_ACCOUNT_URL、XIONGBAO_ACCOUNT_SERVICE_KEY 和 INITIAL_ADMIN_EMAILS。
 * 全都进得来退出码是 0，有人进不来是 1，没法查是 2。服务端启动时会自己再查一遍，没过就不切换。
 */
import { createEnterpriseStore } from "../src/admin/settings-store";
import { createDatabase } from "../src/db/client";
import { asPlatform } from "../src/tenant/context";
import { createAccountClient } from "../src/xiongbao-account/client";
import { xiongbaoAccountConfig } from "../src/xiongbao-account/config";
import { accountOnlyBlockers } from "../src/xiongbao-account/only";

const account = xiongbaoAccountConfig(process.env);
const url = process.env.DATABASE_URL;
if (!account || !url) {
  console.error(
    "DATABASE_URL、XIONGBAO_ACCOUNT_URL 和 XIONGBAO_ACCOUNT_SERVICE_KEY 都要设。",
  );
  process.exit(2);
}
const database = createDatabase(url, { max: 1 });
let code = 2;
try {
  const blockers = await accountOnlyBlockers({
    database,
    client: createAccountClient(account),
    initialAdminEmails: (process.env.INITIAL_ADMIN_EMAILS ?? "")
      .split(",")
      .map((each) => each.trim())
      .filter(Boolean),
  });
  const { ssoRequired } = await asPlatform(() =>
    createEnterpriseStore(database).settings(),
  );
  for (const blocker of blockers) console.log(JSON.stringify(blocker));
  if (ssoRequired)
    console.log("不能切换：管理员开着「强制 SSO」，两样只能开一样。");
  if (blockers.length > 0)
    console.log(`不能切换：有 ${blockers.length} 人切换以后进不来。`);
  code = ssoRequired || blockers.length > 0 ? 1 : 0;
  if (code === 0) console.log("可以切换：原来的人都能用熊宝账号登录。");
} finally {
  await database.$client.end({ timeout: 5 });
}
process.exit(code);
