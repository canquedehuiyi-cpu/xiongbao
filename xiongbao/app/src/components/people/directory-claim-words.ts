import type {
  DirectoryAnswer,
  DirectoryBasis,
  DirectoryClaim,
} from "@/lib/directory-claims/queries";

/** 怎么核实的。邮箱相同、名字相同都不在里面：那些已经写在两边的资料里了。 */
export const BASES: Record<DirectoryBasis, string> = {
  in_person: "当面核对过本人",
  hr_record: "核对过人事记录",
  known_contact: "用以前留存的联系方式问过本人",
};

export const ANSWERS: Record<DirectoryAnswer, string> = {
  same: "是同一个人",
  different: "不是同一个人",
};

type Decision = NonNullable<DirectoryClaim["decision"]>;

/** 下过的结论为什么不算数了。 */
export const LAPSES: Record<NonNullable<Decision["lapsed"]>, string> = {
  changed: "上次核实以后资料变了，请重新核实",
  expired: "上次确认已经超过 7 天，目录还没有接管，请重新核实",
  decider: "上次核实的人已经不是管理员，请重新核实",
};

export const moment = (at: string): string =>
  new Date(at).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export const settledBy = ({ by, at }: Decision): string =>
  `${by.name ?? "管理员"} ${moment(at)} 核实`;
