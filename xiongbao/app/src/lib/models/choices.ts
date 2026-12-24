import { useQuery } from "@tanstack/react-query";
import { libraryPick, poolPick } from "@xiongbao/shared/model-pick";
import {
  type ModelCatalogue,
  type ModelLibrary,
  type ModelOption,
  modelCatalogueQueryOptions,
  modelChoiceName,
  modelLibraryQueryOptions,
  poolChoiceName,
} from "./queries";

/**
 * 每个选模型的列表都列出同样的全部模型（用户 2026-12-24）：部署的模型目录、平台体验模型、自己的模型库。
 *
 * 一项的值是 `shared/model-pick.ts` 的写法：目录里的是模型名，另外两处带前缀和编号。员工设置里的「模型」和
 * 「难任务模型」用 {@link modelGroups}，发送区的选择器用 {@link everyModel}。
 */
export type ModelGroup = {
  label: string;
  items: { value: string; name: string; disabled: boolean }[];
};

/** 分组列出的全部模型；一处一个也没有就没有那一组。停用的、部署没配钥匙的照样列出，标明，不能选。 */
export function modelGroups(
  catalogue: ModelCatalogue | undefined,
  library: ModelLibrary | undefined,
): ModelGroup[] {
  return [
    {
      label: "部署的模型",
      items: (catalogue?.models ?? []).map((model) => ({
        value: model.id,
        name: model.label || model.id,
        disabled: false,
      })),
    },
    {
      label: "平台体验模型",
      items: (library?.pool ?? []).map((model) => ({
        value: poolPick(model.id),
        name: model.available
          ? poolChoiceName(model)
          : `${poolChoiceName(model)}（暂不可用）`,
        disabled: !model.available,
      })),
    },
    {
      label: "我的模型库",
      items: (library?.models ?? []).map((model) => ({
        value: libraryPick(model.id),
        name: model.enabled
          ? modelChoiceName(model)
          : `${modelChoiceName(model)}（已停用）`,
        disabled: !model.enabled,
      })),
    },
  ].filter((group) => group.items.length > 0);
}

/** 发送区选择器的那份目录，加上平台体验模型和自己的模型库里现在能用的；思考强度只有目录里的有。 */
export function everyModel(
  catalogue: ModelCatalogue,
  library: ModelLibrary | undefined,
): ModelCatalogue {
  const own: ModelOption[] = [
    ...(library?.pool ?? [])
      .filter((model) => model.available)
      .map((model) => ({
        id: poolPick(model.id),
        label: poolChoiceName(model),
        vendor: model.provider,
      })),
    ...(library?.models ?? [])
      .filter((model) => model.enabled)
      .map((model) => ({
        id: libraryPick(model.id),
        label: modelChoiceName(model),
        vendor: model.provider,
      })),
  ];
  if (own.length === 0) return catalogue;
  return {
    ...catalogue,
    models: [...catalogue.models, ...own],
    choosable: true,
  };
}

/**
 * 发送区能选的模型。`enabled`：这位员工用熊宝的模型；`library`：它就在这台部署上跑，模型库和平台体验模型
 * 也用得上（部署时选的别的框架只认部署的模型）。模型库第一次读完之前什么也不给，免得先把选过的那一个画成
 * 默认的；第一次没读到就先列部署的，不等重试，重试读到了再补上。
 */
export function useEveryModel(options: {
  enabled: boolean;
  library: boolean;
}): ModelCatalogue | undefined {
  const catalogue = useQuery({
    ...modelCatalogueQueryOptions(),
    enabled: options.enabled,
  }).data;
  const library = useQuery({
    ...modelLibraryQueryOptions(),
    enabled: options.enabled && options.library,
  });
  if (!options.enabled || !catalogue) return undefined;
  if (!options.library) return catalogue;
  if (library.isPending && library.failureCount === 0) return undefined;
  return everyModel(catalogue, library.data);
}
