import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, linkOptions, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { PageCard, PageShell } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { replaceServerTokenMutationOptions } from "@/lib/plugins/mutations";
import {
  type AddTarget,
  addOwnCustomServerMutationOptions,
} from "@/lib/plugins/own-apps";

/** 回到连接子页上加它的那一节：自己的回「我的应用」，预置回管理员的「站点预置」。 */
function listOf(target: AddTarget) {
  return linkOptions({
    to: "/settings/connections/apps",
    hash: target === "preset" ? "team-apps" : "own-apps",
  });
}

/**
 * 按地址添加（`/settings/connections/apps/new`，own-apps 规格 §5.6）：单独一页，不是列表上的对话框。
 *
 * 加给自己时名字只是显示用的，行的编号由服务器起；加成站点预置（只有管理员，`?target=preset`）时还要一个英文
 * 名字，员工的工具名以它开头。令牌在加好以后写到新的那一行上。令牌没存上时行已经加了：再按一次只补令牌，不再
 * 加一行。
 */
export function NewCustomAppPage({ target }: { target: AddTarget }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const add = useMutation(addOwnCustomServerMutationOptions(queryClient));
  const token = useMutation(replaceServerTokenMutationOptions(queryClient));
  const [title, setTitle] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [name, setName] = React.useState("");
  const [secret, setSecret] = React.useState("");
  /** 已经加上的那一行：令牌没存上时记住它，重试只补令牌。 */
  const [added, setAdded] = React.useState<string | null>(null);
  const error = add.error ?? token.error;
  const list = listOf(target);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      let serverId = added;
      if (serverId === null) {
        const server = await add.mutateAsync({
          // 加给自己时服务器只检查这个名字，行的编号它自己起。
          id: target === "preset" ? name.trim() : "custom",
          title: title.trim(),
          url: url.trim(),
          target,
        });
        serverId = server.id;
        setAdded(serverId);
      }
      if (secret.trim()) {
        await token.mutateAsync({ serverId, token: secret });
      }
      await navigate(list);
    } catch {
      // 原话在下面的提示里。
    }
  };

  const busy = add.isPending || token.isPending;
  const preset = target === "preset";
  return (
    <PageShell
      backButton={{ label: "连接", ariaLabel: "返回连接", linkProps: list }}
      description={
        preset
          ? "添加以后它出现在站点预置里，人人都能装给自己的员工。"
          : "添加以后它出现在「我的应用」里，只有你看得到。"
      }
      title={preset ? "按地址添加站点预置" : "按地址添加"}
    >
      <form noValidate onSubmit={(event) => void submit(event)}>
        <PageCard
          footer={
            <>
              <Button
                render={(props) => <Link {...props} {...list} />}
                variant="outline"
              >
                取消
              </Button>
              <Button disabled={busy} type="submit">
                {busy ? "正在添加…" : "添加"}
              </Button>
            </>
          }
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="custom-app-title">名称</FieldLabel>
              <Input
                disabled={added !== null}
                id="custom-app-title"
                onChange={(event) => setTitle(event.target.value)}
                required
                value={title}
              />
            </Field>
            {preset ? (
              <Field>
                <FieldLabel htmlFor="custom-app-name">英文名字</FieldLabel>
                <FieldDescription>
                  小写字母、数字和连字符。员工的工具名以它开头，加好以后改不了。
                </FieldDescription>
                <Input
                  disabled={added !== null}
                  id="custom-app-name"
                  onChange={(event) => setName(event.target.value)}
                  required
                  value={name}
                />
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor="custom-app-url">地址</FieldLabel>
              <FieldDescription>
                应用给的连接地址，以 https:// 开头。内网和本机的地址加不上。
              </FieldDescription>
              <Input
                disabled={added !== null}
                id="custom-app-url"
                onChange={(event) => setUrl(event.target.value)}
                required
                type="url"
                value={url}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="custom-app-token">
                访问令牌（可选）
              </FieldLabel>
              <FieldDescription>
                应用要的话才填。保存以后不会再显示。
              </FieldDescription>
              <Input
                id="custom-app-token"
                onChange={(event) => setSecret(event.target.value)}
                type="password"
                value={secret}
              />
            </Field>
          </FieldGroup>
          {error ? (
            <p className="mt-5 text-destructive text-sm" role="alert">
              {added !== null && token.error
                ? "应用已经加上了，令牌没存上。再按一次「添加」只补令牌。"
                : error.message}
            </p>
          ) : null}
        </PageCard>
      </form>
    </PageShell>
  );
}
