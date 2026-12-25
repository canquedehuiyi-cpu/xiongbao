/**
 * 熊宝账号登录和手机远程派任务的部署配置，全部按环境变量，没设就是没开。
 *
 * 次数写成能改的配置：每天几次按套餐分，每月几次沿用套餐自己的 `tasksPerMonth`。这里没有扣余额。
 */
type Environment = Record<string, string | undefined>;

export type XiongbaoAccountConfig = {
  /** 熊宝 AIGC 的地址，不带结尾斜杠。 */
  url: string;
  serviceKey: string;
  /** 登录页「用熊宝账号登录」把人送去的地址。 */
  loginUrl: string;
  /** 只留熊宝账号一种登录；INITIAL_ADMIN_EMAILS 里的人仍可用原来的方式应急登录。 */
  only: boolean;
  /** 会员档位对应本站哪个套餐；没设就不按会员档位换套餐。 */
  plans?: ReadonlyMap<string, string>;
};

export type PhoneTasksConfig = {
  key: string;
  /** 总开关。关着时不收新任务、不再开工，仍能查进度、取结果、取消和删除。 */
  enabled: boolean;
  /** 每人每天几次，按本站套餐 id；`default` 管没写到的套餐。 */
  perDay: ReadonlyMap<string, number>;
  /** 每人同时最多几件没做完的。 */
  maxActive: number;
  /** 一件任务最多跑多久。 */
  timeoutMs: number;
  /** 一件「查一下」最多搜索和读网页共几次。 */
  webCalls: number;
  /** 要求、结果和来源保留几天。 */
  retentionDays: number;
};

/** 服务密钥最短多少个字符。 */
export const MIN_KEY_LENGTH = 32;

const read = (environment: Environment, name: string) =>
  environment[name]?.trim() || undefined;

function key(environment: Environment, name: string): string | undefined {
  const value = read(environment, name);
  if (value !== undefined && value.length < MIN_KEY_LENGTH)
    throw new Error(
      `${name} must be at least ${MIN_KEY_LENGTH} characters. Generate one with: openssl rand -hex 32`,
    );
  return value;
}

function httpUrl(name: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  return parsed.toString();
}

function whole(
  environment: Environment,
  name: string,
  fallback: number,
  most: number,
): number {
  const raw = read(environment, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > most)
    throw new Error(`${name} must be a whole number from 1 to ${most}`);
  return value;
}

/** `a=b,c=d` 写法。 */
function pairs(name: string, raw: string): [string, string][] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [left, right, ...rest] = entry
        .split("=")
        .map((each) => each.trim());
      if (!left || !right || rest.length > 0)
        throw new Error(`${name} must be written as name=value,name=value`);
      return [left, right];
    });
}

export function xiongbaoAccountConfig(
  environment: Environment,
): XiongbaoAccountConfig | undefined {
  const rawUrl = read(environment, "XIONGBAO_ACCOUNT_URL");
  const serviceKey = key(environment, "XIONGBAO_ACCOUNT_SERVICE_KEY");
  const only = ["true", "1"].includes(
    read(environment, "XIONGBAO_ACCOUNT_ONLY")?.toLowerCase() ?? "",
  );
  if (!rawUrl && !serviceKey) {
    if (only)
      throw new Error(
        "XIONGBAO_ACCOUNT_ONLY needs XIONGBAO_ACCOUNT_URL and XIONGBAO_ACCOUNT_SERVICE_KEY, otherwise nobody could sign in.",
      );
    return undefined;
  }
  if (!rawUrl || !serviceKey)
    throw new Error(
      "XIONGBAO_ACCOUNT_URL and XIONGBAO_ACCOUNT_SERVICE_KEY must be set together.",
    );
  const url = httpUrl("XIONGBAO_ACCOUNT_URL", rawUrl).replace(/\/+$/, "");
  const loginUrl = read(environment, "XIONGBAO_ACCOUNT_LOGIN_URL");
  const plans = read(environment, "XIONGBAO_ACCOUNT_PLANS");
  return {
    url,
    serviceKey,
    loginUrl: loginUrl
      ? httpUrl("XIONGBAO_ACCOUNT_LOGIN_URL", loginUrl)
      : `${url}/?open=employee`,
    only,
    ...(plans
      ? { plans: new Map(pairs("XIONGBAO_ACCOUNT_PLANS", plans)) }
      : {}),
  };
}

/** 写错了就拒绝启动：以为关了其实没关，会一直花钱。 */
function enabled(environment: Environment): boolean {
  const name = "PHONE_TASKS_ENABLED";
  const raw = read(environment, name)?.toLowerCase();
  if (raw === undefined || raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`${name} must be true or false`);
}

const DEFAULT_PER_DAY = 10;

function perDay(environment: Environment): ReadonlyMap<string, number> {
  const name = "PHONE_TASKS_PER_DAY";
  const raw = read(environment, name);
  if (!raw?.includes("="))
    return new Map([
      ["default", whole(environment, name, DEFAULT_PER_DAY, 1000)],
    ]);
  const limits = new Map([["default", DEFAULT_PER_DAY]]);
  for (const [plan, value] of pairs(name, raw))
    limits.set(plan, whole({ [name]: value }, name, DEFAULT_PER_DAY, 1000));
  return limits;
}

export function phoneTasksConfig(
  environment: Environment,
): PhoneTasksConfig | undefined {
  const phoneKey = key(environment, "PHONE_MCP_KEY");
  if (!phoneKey) return undefined;
  return {
    key: phoneKey,
    enabled: enabled(environment),
    perDay: perDay(environment),
    maxActive: whole(environment, "PHONE_TASKS_MAX_ACTIVE", 2, 20),
    timeoutMs:
      whole(environment, "PHONE_TASK_TIMEOUT_SECONDS", 300, 1800) * 1000,
    webCalls: whole(environment, "PHONE_TASK_WEB_CALLS", 12, 100),
    retentionDays: whole(environment, "PHONE_TASK_RETENTION_DAYS", 7, 365),
  };
}
