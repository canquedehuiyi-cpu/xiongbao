import { eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { agents } from "../db/schema";
import { ModelNotConnectedError } from "./model-not-connected";
import { bindingRefsFor } from "./runtime-resolver";

export {
  MODEL_NOT_CONNECTED_CODE,
  MODEL_NOT_CONNECTED_MESSAGE,
  ModelNotConnectedError,
} from "./model-not-connected";

/**
 * 内置员工这一轮拿什么去调模型（交付前审计 F03）：运行（`copilot.ts` 的 `builtInAgentConfiguration`）、
 * 就绪检查（`agents/readiness.ts`）和开卡前的预检（`threads/postgres-runner.ts`）都按这一个判断，免得状态行
 * 说「可以派活」，发出去才在运行里查出没有密钥。
 *
 * 有三样东西任一样就能调：
 * - `plan`：部署走订阅套餐的通道（`planModelForEnvironment`），不要密钥；
 * - `bound`：员工绑了模型库或平台体验模型，绑定自带密钥（`bindingsFor` 只认带密钥、没吊销的条目）；
 * - `deployment_key`：部署默认模型的密钥，先保管库后环境变量（`resolveModelApiKey`）。
 *
 * 部署默认模型的密钥今天没有「不要密钥」的例外：`OPENAI_BASE_URL` 指向本机 Ollama 一类端点而不给
 * `OPENAI_API_KEY` 时，运行同样会拒绝，所以这里也不放行。模型库里的本地端点照常带一把（随便填的）密钥，
 * 归 `bound`。
 */
export type ModelCredential = "plan" | "bound" | "deployment_key";

export function modelCredentialOf(input: {
  plan: boolean;
  bound: boolean;
  apiKey: string | null | undefined;
}): ModelCredential | null {
  if (input.plan) return "plan";
  if (input.bound) return "bound";
  return input.apiKey ? "deployment_key" : null;
}

/** 部署默认模型的凭据从哪儿来：index.ts 给 `runtimeModel.plan` 和 `resolveRuntimeModelApiKey`。 */
export type DeploymentCredential = {
  plan: () => boolean;
  /** 只在没有套餐、没有绑定时才读：读保管库是一次数据库查询。 */
  apiKey: () => Promise<string | null>;
  /**
   * 这位员工的绑定这一轮真能用上吗：运行自己的解析器（`createNamedAgentModelResolver`）解得出模型才算。
   * `bindingRefsFor` 不解密，密钥解不开的绑定它仍算有，运行却回落到部署默认（F03 审查后修复）。
   * 不给时退回 `bindingRefsFor` 的答案（测试、单元装配）。在调用方的租户帧里问。
   */
  bound?: (agentId: string) => Promise<boolean>;
};

/** 这位员工有没有一条运行用得上的绑定：给了 `bound` 就按它，否则按绑定行。 */
export async function hasUsableBinding(
  database: Database,
  agentId: string,
  deployment: DeploymentCredential,
): Promise<boolean> {
  if (deployment.bound) return deployment.bound(agentId);
  return (
    ((await bindingRefsFor(database, [agentId])).get(agentId) ?? null) !== null
  );
}

/** {@link modelCredentialOf}，密钥按需再读。 */
export async function resolveModelCredential(
  deployment: DeploymentCredential,
  bound: boolean,
): Promise<ModelCredential | null> {
  const plan = deployment.plan();
  return modelCredentialOf({
    plan,
    bound,
    apiKey: plan || bound ? null : await deployment.apiKey(),
  });
}

/**
 * 开卡之前问一次：这位员工这一轮有没有模型可调。没有就给出拒绝，调用方在记任务、扣额度之前拒绝这一轮。
 *
 * 只拦确定会失败的：不是内置员工（远程、外部员工自己选模型）、读不到这位员工、读的时候出错，都放行，
 * 交给运行自己判断（它照旧会在运行里报同一句话）。在调用方的租户帧里读。
 */
export async function modelNotConnected(
  database: Database,
  agentId: string,
  deployment: DeploymentCredential,
  /** 这个对话里选的模型自带密钥（自己模型库的一条或平台体验模型），而且取得出来吗。前两样都没有时才问。 */
  picked?: () => Promise<boolean>,
): Promise<ModelNotConnectedError | null> {
  try {
    const [row] = await database
      .select({ type: agents.type })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    if (row?.type !== "built_in") return null;
    if (deployment.plan()) return null;
    const bound = await hasUsableBinding(database, agentId, deployment);
    return (await resolveModelCredential(deployment, bound)) ||
      (await picked?.())
      ? null
      : new ModelNotConnectedError();
  } catch {
    // 预检读不出来不替运行做决定；从不记录抛出的值（数据库错误里可能有连接信息）。
    console.error({
      error: "model_credential_preflight_failed",
      context: { operation: "modelNotConnected", agentId },
      timestamp: new Date().toISOString(),
    });
    return null;
  }
}
