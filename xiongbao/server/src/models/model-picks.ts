/**
 * 员工设置和对话里选的模型，怎么变成一次运行真正用的模型（`shared/model-pick.ts` 说一项怎么写）。
 *
 * 选模型的每个列表都列出同样的三处：部署的模型目录、模型库、平台体验模型。目录里的名字由模型目录管
 * （`model-catalogue.ts`，管理员的白名单已算在里面）；模型库和平台体验模型的由绑定的那一套判断管
 * （`runtime-resolver.ts` 的 `pickedBinding`），这里再按同一份白名单看它的 `provider/model`：绑定的模型在运行前
 * 也按它判（`admin/gate.ts`），不能换个列表选就绕过去。
 */
import { eq } from "drizzle-orm";
import { employeeModelOf, modelPickRef } from "../../../shared/model-pick";
import type { Database } from "../db/client";
import { agents } from "../db/schema";
import {
  type BindingPick,
  type PickedBinding,
  pickedBinding,
} from "./runtime-resolver";

/** 选中的模型库条目或平台体验模型：运行照 `pick` 去取，别处照 `name`、`label` 说它。 */
export type ModelPick = PickedBinding & { pick: BindingPick };

export function createModelPicks(deps: {
  database: Database;
  /** 部署的模型目录里现在能用的模型名。 */
  allowed: () => Promise<readonly string[]>;
  /** 管理员的白名单，`provider/model`；没开时不拦。 */
  allowlist?: () =>
    | { enabled: boolean; models: readonly string[] }
    | null
    | undefined;
  /** 部署走订阅套餐：运行只认套餐自己的模型，模型库和平台体验模型都用不上，一条也不算能用。 */
  plan?: boolean;
}) {
  const { database } = deps;
  return {
    /**
     * 这个值指的那一条现在能不能用，能就说出它叫什么。部署目录里的模型名、用不了的、不在白名单里的都是
     * null。在调用方的租户帧里问；`agentId` 只对员工设置里的（`by: "employee"`）有用。
     */
    async binding(
      value: string,
      by: BindingPick["by"],
      agentId = "",
    ): Promise<ModelPick | null> {
      const ref = modelPickRef(value);
      if (!ref || deps.plan) return null;
      const pick: BindingPick = { ...ref, by };
      const found = await pickedBinding(database, agentId, pick);
      if (!found) return null;
      const list = deps.allowlist?.();
      if (list?.enabled && !list.models.includes(found.name)) return null;
      return { ...found, pick };
    },

    /**
     * 员工设置里的「模型」选了部署目录里的哪一个；没选，或者那个模型现在不在目录里了（管理员收回、换了
     * 提供方），就是没有，员工用部署默认模型。在调用方的租户帧里问。
     */
    async employeeModel(agentId: string): Promise<string | undefined> {
      const [row] = await database
        .select({ type: agents.type, configuration: agents.configuration })
        .from(agents)
        .where(eq(agents.id, agentId))
        .limit(1);
      if (row?.type !== "built_in") return undefined;
      const model = employeeModelOf(row.configuration);
      return model && (await deps.allowed()).includes(model)
        ? model
        : undefined;
    },
  };
}

export type ModelPicks = ReturnType<typeof createModelPicks>;

/**
 * 没绑模型的员工在这个对话里用哪个模型，顺序和运行选模型一样（`index.ts` 的 `pickedModelForActor`）：员工设置里
 * 选的部署模型，再是对话里选的，再是目录的默认。字符串是部署的模型名；`{ name }` 是模型库的一条或平台体验模型，
 * 自带密钥，而且密钥取得出来（取不出来时运行会退回部署的，这里也说部署的）。运行前的检查和开卡前的预检都问它，
 * 免得预检按对话里选的放行，运行却用了员工设置里的。没有对话时只看员工设置里的。
 */
export function createUnboundModelOf(deps: {
  /** 在这个人的租户帧里做。 */
  asActor: <T>(actorId: string, work: () => Promise<T>) => Promise<T>;
  employeeModel: ModelPicks["employeeModel"];
  forRun: (
    actorId: string,
    threadId: string,
  ) => Promise<{ model: string; binding?: { pick: BindingPick } }>;
  resolve: (
    agentId: string,
    options: { strict?: boolean; pick: BindingPick },
  ) => Promise<{ name: string } | null>;
}) {
  return async (
    actorId: string,
    threadId: string | null,
    agentId: string,
    /** `strict`：读的时候出错就抛出，不当成取不出来。 */
    read: { strict?: boolean } = {},
  ): Promise<string | { name: string } | undefined> => {
    const own = await deps.asActor(actorId, () => deps.employeeModel(agentId));
    if (own || !threadId) return own;
    const { model, binding } = await deps.forRun(actorId, threadId);
    if (!binding) return model;
    const picked = await deps.asActor(actorId, () =>
      deps.resolve(agentId, { ...read, pick: binding.pick }),
    );
    return picked ? { name: picked.name } : model;
  };
}
