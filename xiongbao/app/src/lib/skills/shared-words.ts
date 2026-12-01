import { useQuery } from "@tanstack/react-query";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/**
 * 没有主人的那些技能（`ownerUserId === null`）在人看得到的地方叫什么。技能子页的组名、组的空状态、页头那句
 * 说明和话题页那一行都从这里取，一处一个说法。
 *
 * 不叫「部署」：管理员页以外不出现这个词（xiongbao-copy）。团队版里它们是管理员为团队写的，叫「团队的」，和
 * 话题页「团队的 M 个」、管理员的「团队的技能」一节同一个词。个人版没有团队：这个人在技能管理里写的、产品
 * 自带的都在这里，每位员工都会（`personal-defaults.ts`），所以叫「所有员工的」。
 */
export type SharedSkillWords = {
  /** 组名，也是话题页那一行的前半句：「团队的 3 个」。 */
  group: string;
  /** 这一组空着时说的话。 */
  empty: string;
  /** 页头说明里讲这一组的那半句。 */
  where: string;
};

export function sharedSkillWords(
  edition: "team" | "personal",
): SharedSkillWords {
  return edition === "personal"
    ? {
        group: "所有员工的",
        empty: "还没有所有员工都会的技能。",
        where: "每位员工都会的在“所有员工的”里，要改就到下面的技能管理",
      }
    : {
        group: "团队的",
        empty: "团队还没有管理员写的技能。",
        where:
          "管理员写的在“团队的”里，你可以在员工的设置页里自己装到你的员工身上",
      };
}

/** 按这个部署的版本取；版本读到之前按团队版（同 `useManagePaths`）。 */
export function useSharedSkillWords(): SharedSkillWords {
  const { data } = useQuery(deploymentCapabilitiesQueryOptions());
  return sharedSkillWords(data?.edition === "personal" ? "personal" : "team");
}
