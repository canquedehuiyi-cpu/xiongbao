import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { answerDirectoryClaimMutationOptions } from "@/lib/directory-claims/mutations";
import {
  type DirectoryAnswer,
  type DirectoryBasis,
  type DirectoryClaim,
  isOpen,
} from "@/lib/directory-claims/queries";
import { queryClient } from "@/query-client";
import {
  ANSWERS,
  afterDifferent,
  BASES,
  LAPSES,
  sameAddress,
  settledBy,
} from "./directory-claim-words";

/** 对方的公司登录断开以后，这个账号还剩哪些登录方式。 */
function signInsLeft(claim: DirectoryClaim): string {
  const { providers, olderSignIn } = claim.account;
  if (olderSignIn)
    return "那次登录连上以后才加的其他登录方式也会断开，不能再加回来。";
  const theirs = signInsOf(claim).theirs.map(({ providerId }) => providerId);
  const left = providers.filter((one) => !theirs.includes(one));
  return left.length > 0
    ? `这个账号没有更早的登录方式，所以其他登录方式（${left.map(nameOf).join("、")}）会留下，请和主人核对是不是自己加的。`
    : "这个账号没有别的登录方式，断开以后谁也登录不了。";
}

/** 选了这个结论以后会怎样。 */
function effect(answer: DirectoryAnswer, claim: DirectoryClaim): string {
  if (answer === "different") {
    const { theirs, others } = signInsOf(claim);
    const joined = theirs.length > 0;
    return [
      `编号和目录里一样的公司登录不能打开这个账号，目录也不能把它交给对方。以后谁都不能凭这个邮箱给账号加新的登录方式，原来有的照用。${afterDifferent(claim)}。`,
      others.length > 0 &&
        `这个账号连着的公司登录（${listed(others)}）编号不一样，不会断开，仍然能登录。如果那是对方的，请先在公司目录里改正编号，等目录重新发来再核实。`,
      joined &&
        `对方连在这个账号上的公司登录会断开，这个账号在所有设备上都会退出，账号的主人要重新登录。${signInsLeft(claim)}从那以后绑定的熊宝账号、聊天账号和外部账号，配对的电脑，还有手机上的通知，也都会断开，要由主人重新设置。`,
      joined &&
        claim.account.xiongbao &&
        "熊宝账号断开的话，凭它安排的任务也会停下，等主人看过再恢复。",
      joined &&
        claim.account.admin &&
        "从那以后用这个账号发出、还没用掉的邀请也会作废。",
      !joined &&
        claim.account.xiongbao &&
        "没有记录说明对方登录进来过，所以这个账号绑着的熊宝账号不会断开。",
    ]
      .filter(Boolean)
      .join("");
  }
  const follows = sameAddress(claim)
    ? "姓名和分组以目录为准"
    : "分组以目录为准，姓名和邮箱保持不变";
  return `公司目录下次发来这个人时，会接管这个账号：${follows}，对方离职时由目录停用。7 天内有效，目录接管之前可以撤回。`;
}

/** 账号上连着的公司登录：编号和目录发来的一样的，和不一样、目录也没有这样叫过对方的。 */
function signInsOf({ account, directory }: DirectoryClaim) {
  const { companySignIns, formerIds } = account;
  return {
    theirs: companySignIns.filter(({ id }) => id === directory.externalId),
    others: companySignIns.filter(
      ({ id }) => id !== directory.externalId && !formerIds.includes(id),
    ),
  };
}

const PROVIDER_NAMES: Record<string, string> = {
  credential: "邮箱和密码",
  google: "Google",
  github: "GitHub",
  microsoft: "Microsoft",
  okta: "Okta",
};

const nameOf = (providerId: string) => PROVIDER_NAMES[providerId] ?? providerId;
const listed = (signIns: DirectoryClaim["account"]["companySignIns"]) =>
  signIns
    .map(({ providerId, id }) => `${nameOf(providerId)}：${id}`)
    .join("、");

const NOTE_MAX = 500;
const day = (at: string) => new Date(at).toLocaleDateString("zh-CN");

type Fact = [name: string, value: string | null | undefined];

function directoryFacts({ directory }: DirectoryClaim): Fact[] {
  const { details } = directory;
  return [
    ["姓名", directory.displayName],
    ["邮箱", directory.email],
    [
      "用户名",
      directory.userName === directory.email ? null : directory.userName,
    ],
    ["工号", details.employeeNumber],
    ["部门", details.department],
    ["职位", details.title],
    ["目录编号", directory.externalId],
    ["目录状态", directory.active ? "在用" : "已停用"],
  ];
}

function accountFacts({ account }: DirectoryClaim): Fact[] {
  return [
    ["姓名", account.name ?? "没有填写"],
    [
      "邮箱",
      `${account.email}（${account.emailVerified ? "验证过" : "没有验证过"}）`,
    ],
    ["登录方式", account.providers.map(nameOf).join("、") || "没有"],
    [
      "熊宝账号",
      account.xiongbao &&
        `${account.xiongbao.name}（${day(account.xiongbao.since)} 绑定）`,
    ],
    ["注册", day(account.createdAt)],
    [
      "上次登录",
      account.lastSignedInAt ? day(account.lastSignedInAt) : "从未登录",
    ],
    ["角色", account.admin ? "管理员" : "成员"],
    [
      "访问权限",
      account.revokedBy === "directory"
        ? "被公司目录停用"
        : account.revokedBy === "self"
          ? "本人已注销"
          : account.revokedBy === "xiongbao"
            ? "随熊宝账号停用"
            : account.revokedBy
              ? "已移除"
              : "正常",
    ],
    ["公司登录编号", listed(account.companySignIns)],
    [
      "以前的目录编号",
      [
        account.stoppedUnnamed && "停用时目录没有给能用的编号",
        ...account.formerIds,
      ]
        .filter(Boolean)
        .join("、"),
    ],
  ];
}

/** 下结论之前要特别留意的事，按这个人的情况列出来。 */
function cautions(claim: DirectoryClaim, own: boolean): string[] {
  const { account, directory, held } = claim;
  const { theirs, others } = signInsOf(claim);
  return [
    held &&
      `公司目录里还有这个账号的旧条目${held.externalId ? `（编号 ${held.externalId}）` : ""}。请先在目录里删除旧条目，才能确认是同一个人。`,
    claim.inherits &&
      `目录想把原来的条目${account.formerIds[0] ? `（编号 ${account.formerIds[0]}）` : ""}交给这个人。用户名和邮箱可能换了人用，请先问清楚。`,
    claim.inherits &&
      account.revokedBy === null &&
      "这个账号现在没有停用，原来的主人还能登录。他要是已经离职，请在成员名单里另外移除他的访问权限。",
    account.stoppedUnnamed &&
      "目录停用这个账号的时候没有给能用的编号，所以从编号看不出以前是谁在用。请问清楚账号的主人是谁。",
    own &&
      "这是你自己的账号，最好请另一位管理员来核实。答「不是同一个人」会把你自己请出去，所以你不能选。",
    others.length > 0 &&
      `这个账号连着公司登录的另一个编号（${listed(others)}）。请问清楚那是不是对方以前的编号：确认以后，那个编号仍然能登录这个账号。`,
    theirs.length > 0 &&
      `这个账号连着的公司登录（${theirs.map(({ providerId }) => nameOf(providerId)).join("、")}）编号和目录里的一样，但还不能证明那就是目录用的公司登录。请照样核对本人：确认以后，它仍然能登录这个账号。`,
    account.xiongbao &&
      `这个账号绑着熊宝账号「${account.xiongbao.name}」。请问清楚那是谁的：确认以后，它仍然能登录这个账号。`,
    account.name &&
      account.name.trim() !== directory.displayName.trim() &&
      "两边的姓名不一样。",
    !sameAddress(claim) &&
      "目录里的邮箱和这个账号的不一样。确认以后，这个账号的姓名和邮箱都不会变。",
    account.providers.includes("credential") &&
      !account.emailVerified &&
      "这个账号是用密码注册的，邮箱没有验证过，谁都可能填这个邮箱。请问清楚是不是对方本人注册的：确认以后，原来的密码仍然能登录。",
    account.admin &&
      "这个账号是管理员。确认以后，对方用公司登录进来就有管理员权限。",
    !directory.active &&
      "目录里这个人已经停用。目录接管以后，这个账号会马上停用。",
    account.revokedBy === "directory" &&
      directory.active &&
      "这个账号是公司目录停用的。确认以后，目录接管时会重新启用它。",
    account.revokedBy === "xiongbao" &&
      "这个账号的主人用的熊宝账号停用了，所以这里也停着。确认是谁不会恢复访问。",
    account.revokedBy === "administrator" &&
      "这个账号的访问权限已经移除。确认是谁不会恢复访问，需要恢复请在成员名单里另外操作。",
    account.revokedBy === "self" &&
      "这个账号是本人注销的。确认是谁不会恢复访问，需要恢复请在成员名单里另外操作。",
  ].filter((caution): caution is string => Boolean(caution));
}

function Facts({ title, facts }: { title: string; facts: Fact[] }) {
  return (
    <section
      aria-label={title}
      className="min-w-0 rounded-[9px] border border-input p-3"
    >
      <h3 className="font-medium text-sm">{title}</h3>
      <dl className="mt-2 space-y-1.5 text-sm">
        {facts.map(([name, value]) =>
          value ? (
            <div key={name}>
              <dt className="text-muted-foreground text-xs">{name}</dt>
              <dd className="[overflow-wrap:anywhere]">{value}</dd>
            </div>
          ) : null,
        )}
      </dl>
    </section>
  );
}

/** 一个人的两边资料放在一起，管理员看过、说明怎么核实的，再下结论。 */
export function DirectoryClaimDialog({
  claim,
  onClose,
}: {
  claim: DirectoryClaim;
  onClose: () => void;
}) {
  const noteId = useId();
  const { data: user } = useQuery(currentUserQueryOptions());
  const answer = useMutation(answerDirectoryClaimMutationOptions(queryClient));
  // 结论只对选它时屏幕上的那一版资料算数：目录又来问过、同事下过结论，都要看过新的再选。
  const [chosen, setChosen] = useState<{
    answer: DirectoryAnswer;
    version: string;
  } | null>(null);
  const decision = chosen?.version === claim.version ? chosen.answer : null;
  const [basis, setBasis] = useState<DirectoryBasis | null>(null);
  const [note, setNote] = useState("");
  const own = user?.id === claim.account.userId;
  const warned = cautions(claim, own);
  // 一打开先看到两边的资料，而不是停在「是同一个人」上，把资料滚到屏幕外面。
  const title = useRef<HTMLHeadingElement>(null);
  const settled = !isOpen(claim);
  const ready = !settled && decision && basis && note.trim();

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !answer.isPending) onClose();
      }}
      open
    >
      <DialogContent initialFocus={title}>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready || answer.isPending) return;
            answer.mutate(
              {
                id: claim.id,
                input: {
                  version: claim.version,
                  decision,
                  basis,
                  note: note.trim(),
                },
              },
              { onSuccess: onClose },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle
              className="outline-none [overflow-wrap:anywhere]"
              ref={title}
              tabIndex={-1}
            >
              核实「{claim.directory.displayName}」是不是账号的主人
            </DialogTitle>
            <DialogDescription>
              邮箱会换人用，相同不能证明是同一个人。请先核对本人身份，再下结论。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 flex flex-col gap-4 overflow-y-auto">
            <div className="grid gap-3 sm:grid-cols-2">
              <Facts facts={directoryFacts(claim)} title="公司目录里的人" />
              <Facts facts={accountFacts(claim)} title="这里的账号" />
            </div>
            {claim.decision ? (
              <section
                aria-label="上次的结论"
                className="text-muted-foreground text-sm [overflow-wrap:anywhere]"
              >
                <p>
                  {settledBy(claim.decision)}：{ANSWERS[claim.decision.answer]}
                  （{BASES[claim.decision.basis]}）。{claim.decision.note}
                </p>
                <p className="mt-1">
                  {claim.decision.lapsed
                    ? `${LAPSES[claim.decision.lapsed]}。`
                    : "这个结论现在有效。要改，请先关掉这里，再撤回结论。"}
                </p>
              </section>
            ) : null}
            {warned.length > 0 ? (
              <ul className="list-disc space-y-1 pl-5 text-destructive text-sm">
                {warned.map((caution) => (
                  <li key={caution}>{caution}</li>
                ))}
              </ul>
            ) : null}
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 font-medium text-sm">核实结论</legend>
              <div className="flex flex-wrap gap-2">
                {(Object.keys(ANSWERS) as DirectoryAnswer[]).map((one) => (
                  <Button
                    aria-pressed={decision === one}
                    disabled={
                      settled || (one === "same" ? claim.held !== null : own)
                    }
                    key={one}
                    onClick={() => {
                      answer.reset();
                      setChosen({ answer: one, version: claim.version });
                    }}
                    size="sm"
                    type="button"
                    variant={decision === one ? "default" : "outline"}
                  >
                    {ANSWERS[one]}
                  </Button>
                ))}
              </div>
              {decision ? (
                <p className="text-muted-foreground text-sm" role="status">
                  {effect(decision, claim)}
                </p>
              ) : chosen && !answer.error ? (
                <p className="text-destructive text-sm" role="alert">
                  资料刚刚变了，请看过新的资料再选。
                </p>
              ) : null}
            </fieldset>
            <Field>
              <FieldLabel>怎么核实的</FieldLabel>
              <Select
                onValueChange={(value) => setBasis(value as DirectoryBasis)}
                value={basis}
              >
                <SelectTrigger aria-label="怎么核实的">
                  <SelectValue>{basis ? BASES[basis] : "请选择"}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {(Object.keys(BASES) as DirectoryBasis[]).map((one) => (
                      <SelectItem key={one} value={one}>
                        {BASES[one]}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor={noteId}>核实经过</FieldLabel>
              <Textarea
                id={noteId}
                maxLength={NOTE_MAX}
                onChange={(event) => setNote(event.target.value)}
                placeholder="例如：今天在前台看过工牌，工号对得上。会记进审计记录。"
                value={note}
              />
            </Field>
            {answer.error ? (
              <p className="text-destructive text-sm" role="alert">
                {answer.error.message}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter className="mt-4">
            <Button
              disabled={answer.isPending}
              onClick={onClose}
              size="sm"
              type="button"
              variant="outline"
            >
              取消
            </Button>
            <Button
              disabled={!ready || answer.isPending}
              size="sm"
              type="submit"
            >
              {answer.isPending ? "正在保存…" : "保存结论"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
