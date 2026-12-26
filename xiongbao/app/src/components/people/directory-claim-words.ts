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
  decider: "上次核实的人后来不是管理员了，或者被停用过，请重新核实",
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

export const sameAddress = ({ account, directory }: DirectoryClaim): boolean =>
  account.email.toLowerCase() === directory.email.toLowerCase();

/** 答了「不是同一个人」以后，管理员在公司目录里还要做什么。 */
export function afterDifferent(claim: DirectoryClaim): string {
  if (claim.inherits)
    return "请在公司目录里给对方换一个用户名和邮箱，再重新推送";
  return sameAddress(claim)
    ? "请在公司目录里给对方换一个邮箱"
    : "目录下次发来时，会用新邮箱给对方另建账号";
}
