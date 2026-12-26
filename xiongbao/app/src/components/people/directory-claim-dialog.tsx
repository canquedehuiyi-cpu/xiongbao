import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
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
import {
  answerDirectoryClaimMutationOptions,
  type DirectoryAnswer,
  type DirectoryBasis,
  type DirectoryClaim,
} from "@/lib/people/directory-claims";
import { queryClient } from "@/query-client";

/** 怎么核实的。邮箱相同、名字相同都不在里面：那些已经写在两边的资料里了。 */
const BASES: Record<DirectoryBasis, string> = {
  in_person: "当面核对过本人",
  hr_record: "核对过人事记录",
  known_contact: "用以前留存的联系方式问过本人",
};

const ANSWERS: Record<DirectoryAnswer, { name: string; effect: string }> = {
  same: {
    name: "是同一个人",
    effect:
      "公司目录下次发来这个人时，会接管这个账号：姓名和分组以目录为准，对方离职时由目录停用。7 天内有效，目录接管之前可以撤回。",
  },
  different: {
    name: "不是同一个人",
    effect:
      "目录不能用这个邮箱添加对方，对方也不能用公司登录打开这个账号。请在公司目录里给对方换一个邮箱。",
  },
};

const PROVIDER_NAMES: Record<string, string> = {
  credential: "邮箱和密码",
  google: "Google",
  github: "GitHub",
  microsoft: "Microsoft",
  okta: "Okta",
};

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
    [
      "登录方式",
      account.providers.map((id) => PROVIDER_NAMES[id] ?? id).join("、") ||
        "没有",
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
        : account.revokedBy
          ? "已移除"
          : "正常",
    ],
    ["以前的目录编号", account.formerIds.join("、")],
  ];
}

/** 下结论之前要特别留意的事，按这个人的情况列出来。 */
function cautions(claim: DirectoryClaim, own: boolean): string[] {
  const { account, directory, held } = claim;
  return [
    held &&
      `公司目录里还有这个账号的旧条目${held.externalId ? `（编号 ${held.externalId}）` : ""}。请先在目录里删除旧条目，才能确认是同一个人。`,
    own && "这是你自己的账号，最好请另一位管理员来核实。",
    account.name &&
      account.name.trim() !== directory.displayName.trim() &&
      "两边的姓名不一样。",
    account.email.toLowerCase() !== directory.email.toLowerCase() &&
      "目录里的邮箱已经和这个账号的不一样。确认以后，这个账号的邮箱不会变。",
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
    account.revokedBy === "administrator" &&
      "这个账号的访问权限已经移除。确认是谁不会恢复访问，需要恢复请在成员名单里另外操作。",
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
  const [decision, setDecision] = useState<DirectoryAnswer | null>(null);
  const [basis, setBasis] = useState<DirectoryBasis | null>(null);
  const [note, setNote] = useState("");
  const warned = cautions(claim, user?.id === claim.account.userId);
  const ready = decision && basis && note.trim();

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !answer.isPending) onClose();
      }}
      open
    >
      <DialogContent>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready || answer.isPending) return;
            answer.mutate(
              {
                id: claim.id,
                version: claim.version,
                decision,
                basis,
                note: note.trim(),
              },
              {
                onSuccess: onClose,
                // 多半是资料刚变：看过新的，再选一次。
                onError: () => setDecision(null),
              },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>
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
                    disabled={one === "same" && claim.held !== null}
                    key={one}
                    onClick={() => setDecision(one)}
                    size="sm"
                    type="button"
                    variant={decision === one ? "default" : "outline"}
                  >
                    {ANSWERS[one].name}
                  </Button>
                ))}
              </div>
              {decision ? (
                <p className="text-muted-foreground text-sm" role="status">
                  {ANSWERS[decision].effect}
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
