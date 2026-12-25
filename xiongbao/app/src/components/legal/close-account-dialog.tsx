import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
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
import { Input } from "@/components/ui/input";
import { forgetPerson } from "@/lib/auth/mutations";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { closeAccountMutationOptions } from "@/lib/closure/mutations";
import { closureStatusQueryOptions } from "@/lib/closure/queries";
import { queryClient } from "@/query-client";

/**
 * Closing one's own account: what it stops, what it leaves, and the address typed out to go on.
 *
 * It says that data is not deleted, because it is not. How long it is kept is the operator's to write in the
 * privacy policy.
 */
export function CloseAccountDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const emailId = useId();
  const passwordId = useId();
  const navigate = useNavigate();
  const { data: user } = useQuery(currentUserQueryOptions());
  const status = useQuery({ ...closureStatusQueryOptions(), enabled: open });
  const close = useMutation(closeAccountMutationOptions());
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const answer = status.data;
  const needsPassword = answer?.available === true && answer.needsPassword;
  const refusal =
    answer?.available === false
      ? "这里的账号由你的组织统一管理，请联系管理员注销。"
      : (answer?.refusal ?? null);
  const matches =
    user !== undefined &&
    user !== null &&
    email.trim().toLowerCase() === user.email.trim().toLowerCase();

  /** Closed or not, what was typed goes with the dialog. A closed account goes back to the sign-in screen. */
  const change = (next: boolean) => {
    if (close.isPending) return;
    if (!next && close.isSuccess) {
      forgetPerson(queryClient);
      void navigate({ to: "/sign" });
      return;
    }
    setEmail("");
    setPassword("");
    close.reset();
    onOpenChange(next);
  };

  return (
    <Dialog onOpenChange={change} open={open}>
      <DialogContent>
        {close.isSuccess ? (
          <>
            <DialogHeader>
              <DialogTitle>账号已注销</DialogTitle>
              <DialogDescription>
                所有设备都已退出登录，这个账号不能再登录了。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="mt-4">
              <Button onClick={() => change(false)} size="sm">
                回到登录页
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              if (!matches || refusal || close.isPending) return;
              close.mutate({
                email: email.trim(),
                ...(needsPassword ? { password } : {}),
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>注销账号</DialogTitle>
              <DialogDescription>
                注销后这个账号不能再登录，所有设备会立刻退出，定时任务也会停下。
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="mt-4 flex flex-col gap-3 overflow-y-auto">
              <p className="text-muted-foreground text-sm">
                你连接的外部账号会断开。你会退出所有群组，由你创建的交给其他成员，没有其他成员的会关闭。以后就算管理员恢复了账号，这些也不会恢复。
              </p>
              <p className="text-muted-foreground text-sm">
                注销不会自动删除你的对话、文件和任务记录。要删除它们，请按《隐私政策》里的联系方式提出；没有公布《隐私政策》时，请联系管理员。
              </p>
              {status.isPending ? null : status.error ? (
                <p className="text-destructive text-sm" role="alert">
                  {status.error.message}
                </p>
              ) : refusal ? (
                <p className="text-destructive text-sm" role="alert">
                  {refusal}
                </p>
              ) : (
                <>
                  <Field>
                    <FieldLabel htmlFor={emailId}>
                      输入你的登录邮箱 {user?.email} 来确认
                    </FieldLabel>
                    <Input
                      autoComplete="off"
                      id={emailId}
                      onChange={(event) => setEmail(event.target.value)}
                      type="email"
                      value={email}
                    />
                  </Field>
                  {needsPassword ? (
                    <Field>
                      <FieldLabel htmlFor={passwordId}>登录密码</FieldLabel>
                      <Input
                        autoComplete="current-password"
                        id={passwordId}
                        onChange={(event) => setPassword(event.target.value)}
                        type="password"
                        value={password}
                      />
                    </Field>
                  ) : null}
                </>
              )}
              {close.error ? (
                <p className="text-destructive text-sm" role="alert">
                  {close.error.message}
                </p>
              ) : null}
            </DialogBody>
            <DialogFooter className="mt-4">
              <Button
                disabled={close.isPending}
                onClick={() => change(false)}
                size="sm"
                type="button"
                variant="outline"
              >
                取消
              </Button>
              <Button
                disabled={
                  !answer ||
                  refusal !== null ||
                  !matches ||
                  (needsPassword && !password) ||
                  close.isPending
                }
                size="sm"
                type="submit"
                variant="destructive"
              >
                {close.isPending ? "正在注销…" : "注销账号"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
