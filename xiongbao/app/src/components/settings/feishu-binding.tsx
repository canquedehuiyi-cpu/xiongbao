import {
  IconCheck,
  IconCopy,
  IconMessage,
  IconRefresh,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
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
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { shortName } from "@/lib/brand";
import {
  deleteFeishuAdminMutationOptions,
  deliveryKey,
  deliveryQueryOptions,
  disableFeishuAdminMutationOptions,
  type FeishuAdminConnection,
  type FeishuMeSummary,
  feishuAdminQueryOptions,
  feishuMeQueryOptions,
  issueFeishuLinkCodeMutationOptions,
  saveFeishuAdminMutationOptions,
  unbindFeishuMutationOptions,
} from "@/lib/delivery";
import { relativeTime } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { queryClient } from "@/query-client";

/**
 * 飞书原生 IM 渠道设置与绑定界面（路线图 T-11 Part 2）：
 * - `FeishuBindingSection`：每个人在「设置 › 主动与通知」里查看并绑定自己的飞书账号（发送一次性关联码）；
 * - `FeishuAdminSection`：管理员配置部署级飞书企业自建应用（支持长连接与事件回调两种模式），
 *   响应与界面绝不回显已保存的明文密钥。
 *
 * 当服务端未开启 `FEISHU_ENABLED`（总览 `available.feishu` 为 false / 缺失）时，两节均返回 null 且
 * 不发出任何 `/api/delivery/feishu/*` 请求，对存量部署零干扰。
 */

const NOTICE = "text-[color:var(--wb-amber-fg,var(--foreground))]";
const UNAVAILABLE = "暂时连不上飞书服务，请稍后再试";

function feishuError(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  return /[\u4e00-\u9fff]/.test(message) ? message : UNAVAILABLE;
}

function boundDay(boundAt: string) {
  return new Date(boundAt).toLocaleDateString("zh-CN", {
    month: "long",
    day: "numeric",
  });
}

const ADMIN_SETUP_STEPS = [
  "在飞书开放平台创建企业自建应用，并开启「机器人」能力。",
  "开通权限：接收单聊消息、以应用身份发消息，以及获取用户姓名（用于显示绑定人）。要在群里派活，再开通「接收群聊中 @ 机器人的消息」，不需要读取群里全部消息。",
  "在「事件与回调」中选择「使用长连接接收事件」（推荐，无需公网地址），订阅接收消息与卡片回传交互事件并发布应用版本。",
];

export function FeishuBindingSection() {
  const reach = useQuery(deliveryQueryOptions());
  const feishuEnabled = Boolean(reach.data?.available?.feishu);
  const me = useQuery({
    ...feishuMeQueryOptions(),
    enabled: feishuEnabled,
  });
  const [binding, setBinding] = useState(false);
  const [unbinding, setUnbinding] = useState(false);

  if (reach.isPending || !feishuEnabled) return null;

  if (me.error) {
    return (
      <PageSection id="feishu" title="飞书">
        <p className="mt-4 text-destructive text-sm" role="alert">
          {feishuError(me.error.message)}
        </p>
      </PageSection>
    );
  }
  if (me.isPending || !me.data) return null;

  const summary = me.data;
  const bound = summary.bound;
  const appLabel = summary.appName
    ? `飞书 · ${summary.appName}`
    : "飞书企业应用";

  return (
    <PageSection
      description="绑定后，在飞书里私聊应用即可给员工派活，审批卡片与交付提醒会直接发到飞书。"
      id="feishu"
      title="飞书"
    >
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconMessage />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{appLabel}</ItemTitle>
            <FeishuBindingState summary={summary} />
          </ItemContent>
          <ItemActions>
            {!summary.available ? null : bound ? (
              <Button
                onClick={() => setUnbinding(true)}
                size="sm"
                variant="outline"
              >
                解绑
              </Button>
            ) : (
              <Button onClick={() => setBinding(true)} size="sm">
                绑定飞书
              </Button>
            )}
          </ItemActions>
        </Item>
      </PageRows>
      {binding ? (
        <FeishuBindDialog
          appName={summary.appName}
          onClose={() => setBinding(false)}
        />
      ) : null}
      {unbinding ? (
        <FeishuUnbindDialog onClose={() => setUnbinding(false)} />
      ) : null}
    </PageSection>
  );
}

function FeishuBindingState({ summary }: { summary: FeishuMeSummary }) {
  if (!summary.available) {
    return (
      <ItemDescription className="line-clamp-none">
        管理员还没有接入飞书应用，接入后可在这里绑定你的飞书账号。
      </ItemDescription>
    );
  }
  if (!summary.bound) {
    return (
      <ItemDescription className="line-clamp-none">
        还没绑定。获取一次性关联码并在飞书里私聊发送给应用即可完成绑定。
      </ItemDescription>
    );
  }
  const who = summary.bound.displayName?.trim() || "飞书账号";
  return (
    <ItemDescription className="line-clamp-none">
      已绑定 · {who} · {boundDay(summary.bound.boundAt)}绑定
    </ItemDescription>
  );
}

function FeishuBindDialog({
  appName,
  onClose,
}: {
  appName: string | null;
  onClose: () => void;
}) {
  const issue = useMutation(issueFeishuLinkCodeMutationOptions());
  const pollMe = useQuery(feishuMeQueryOptions({ poll: true }));
  const [copied, setCopied] = useState(false);
  const requested = useRef(false);
  const { mutate: requestCode } = issue;

  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    requestCode();
  }, [requestCode]);

  useEffect(() => {
    if (!pollMe.data?.bound) return;
    void queryClient.invalidateQueries({ queryKey: deliveryKey });
    onClose();
  }, [pollMe.data?.bound, onClose]);

  const command = issue.data?.command ?? "";
  const targetApp = appName ? `「${appName}」` : `${shortName()}飞书应用`;

  async function copyCommand() {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>绑定飞书</DialogTitle>
          <DialogDescription>
            关联码 10 分钟内有效，仅可使用一次。发送后页面会自动更新绑定状态。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4 flex flex-col gap-4 overflow-y-auto">
          <ol className="flex flex-col gap-2 text-sm">
            <li className="flex items-baseline gap-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[color:var(--wb-card2,var(--muted))] text-[color:var(--wb-fg2,var(--muted-foreground))] text-xs tabular-nums">
                1
              </span>
              <span>打开飞书，搜索并进入{targetApp}的私聊窗口</span>
            </li>
            <li className="flex items-baseline gap-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[color:var(--wb-card2,var(--muted))] text-[color:var(--wb-fg2,var(--muted-foreground))] text-xs tabular-nums">
                2
              </span>
              <span>复制下方绑定口令并发送给应用</span>
            </li>
            <li className="flex items-baseline gap-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[color:var(--wb-card2,var(--muted))] text-[color:var(--wb-fg2,var(--muted-foreground))] text-xs tabular-nums">
                3
              </span>
              <span>收到绑定成功回复后，即可直接「@员工名 需求」派活</span>
            </li>
          </ol>

          {issue.isPending ? (
            <p className="text-muted-foreground text-sm">正在生成关联码…</p>
          ) : issue.error ? (
            <p className="text-destructive text-sm" role="alert">
              {feishuError(issue.error.message)}
            </p>
          ) : command ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-[color:var(--wb-card2,var(--muted))] p-3">
              <div className="flex items-center justify-between gap-2">
                <code className="select-all font-mono text-sm">{command}</code>
                <Button
                  onClick={() => void copyCommand()}
                  size="sm"
                  variant="outline"
                >
                  {copied ? (
                    <>
                      <IconCheck className="mr-1 size-4" />
                      已复制
                    </>
                  ) : (
                    <>
                      <IconCopy className="mr-1 size-4" />
                      复制口令
                    </>
                  )}
                </Button>
              </div>
              <p className="text-muted-foreground text-xs">
                等待你在飞书发送关联码…
              </p>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button
            disabled={issue.isPending}
            onClick={() => issue.mutate()}
            size="sm"
            variant="ghost"
          >
            <IconRefresh className="mr-1 size-4" />
            换一个关联码
          </Button>
          <Button onClick={onClose} size="sm" variant="outline">
            取消
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FeishuUnbindDialog({ onClose }: { onClose: () => void }) {
  const unbind = useMutation(unbindFeishuMutationOptions(queryClient));

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>解绑飞书？</DialogTitle>
          <DialogDescription>
            解绑后，员工的审批卡片和提醒不再发到你的飞书；之前已发出的对话记录仍保留在
            {shortName()}里，随时可以重新绑定。
          </DialogDescription>
        </DialogHeader>
        {unbind.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {feishuError(unbind.error.message)}
          </p>
        ) : null}
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" variant="outline">
            取消
          </Button>
          <Button
            disabled={unbind.isPending}
            onClick={() =>
              unbind.mutate(undefined, { onSuccess: () => onClose() })
            }
            size="sm"
            variant="destructive"
          >
            {unbind.isPending ? "正在解绑…" : "确认解绑"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function FeishuAdminSection() {
  const reach = useQuery(deliveryQueryOptions());
  const user = useQuery(currentUserQueryOptions());
  const isAdmin = user.data?.role === "admin";
  const feishuEnabled = Boolean(reach.data?.available?.feishu);
  const admin = useQuery({
    ...feishuAdminQueryOptions(),
    enabled: feishuEnabled && isAdmin,
  });
  const disable = useMutation(disableFeishuAdminMutationOptions(queryClient));
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (reach.isPending || !feishuEnabled || !isAdmin) return null;

  if (admin.error) {
    return (
      <PageSection
        description={`${TEAM_ADMIN_NOTE}为当前部署接入自家飞书企业自建应用。`}
        id="feishu-admin"
        title="飞书应用接入"
      >
        <p className="mt-4 text-destructive text-sm" role="alert">
          {feishuError(admin.error.message)}
        </p>
      </PageSection>
    );
  }
  if (admin.isPending || !admin.data) return null;

  const conn = admin.data.connection;
  const statusText = !conn
    ? "尚未接入飞书企业自建应用。"
    : conn.status === "connected"
      ? `已连接 · ${conn.receiveMode === "ws" ? "长连接模式" : "事件回调模式"}${conn.lastConnectedAt ? ` · 最近连接 ${relativeTime(conn.lastConnectedAt)}` : ""}`
      : conn.status === "disabled"
        ? "已停用 · 停止收发飞书消息，已发出的卡片按钮均会提示连接已停用。"
        : `连接异常${conn.lastError ? ` · ${conn.lastError}` : ""}`;

  return (
    <PageSection
      description={`${TEAM_ADMIN_NOTE}为当前部署接入企业自建飞书应用后，每位成员均可在上方绑定个人飞书账号。`}
      id="feishu-admin"
      title="飞书应用接入"
    >
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconMessage />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              {conn
                ? `${conn.appName?.trim() || "飞书企业自建应用"}（${conn.appId}）`
                : "飞书企业自建应用"}
            </ItemTitle>
            <ItemDescription
              className={cn(
                "line-clamp-none",
                conn && conn.status !== "connected" ? NOTICE : undefined,
              )}
            >
              {statusText}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            {conn && conn.status !== "disabled" ? (
              <Button
                disabled={disable.isPending}
                onClick={() => disable.mutate()}
                size="sm"
                variant="outline"
              >
                {disable.isPending ? "停用中…" : "停用"}
              </Button>
            ) : null}
            {conn ? (
              <Button
                onClick={() => setDeleting(true)}
                size="sm"
                variant="outline"
              >
                删除连接
              </Button>
            ) : null}
            <Button onClick={() => setEditing(true)} size="sm">
              {conn ? "修改配置" : "接入飞书"}
            </Button>
          </ItemActions>
        </Item>
      </PageRows>
      {disable.error ? (
        <p className="mt-3 text-destructive text-sm" role="alert">
          {feishuError(disable.error.message)}
        </p>
      ) : null}
      {editing ? (
        <FeishuAdminConfigDialog
          existing={conn}
          onClose={() => setEditing(false)}
        />
      ) : null}
      {deleting ? (
        <FeishuDeleteDialog onClose={() => setDeleting(false)} />
      ) : null}
    </PageSection>
  );
}

function FeishuAdminConfigDialog({
  existing,
  onClose,
}: {
  existing: FeishuAdminConnection | null;
  onClose: () => void;
}) {
  const save = useMutation(saveFeishuAdminMutationOptions(queryClient));
  const [appId, setAppId] = useState(existing?.appId ?? "");
  const [appSecret, setAppSecret] = useState("");
  const [receiveMode, setReceiveMode] = useState<"ws" | "webhook">(
    existing?.receiveMode ?? "ws",
  );
  const [encryptKey, setEncryptKey] = useState("");
  const [clearEncryptKey, setClearEncryptKey] = useState(false);
  const [verificationToken, setVerificationToken] = useState("");
  const [clearVerificationToken, setClearVerificationToken] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const keepsEncrypt = Boolean(existing?.hasEncryptKey) && !clearEncryptKey;
  const keepsVerify =
    Boolean(existing?.hasVerificationToken) && !clearVerificationToken;

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setValidationError(null);

    const trimmedAppId = appId.trim();
    const trimmedSecret = appSecret.trim();
    const trimmedEncrypt = encryptKey.trim();
    const trimmedVerify = verificationToken.trim();

    if (!trimmedAppId) {
      setValidationError("请填写飞书应用标识。");
      return;
    }
    if (!existing && !trimmedSecret) {
      setValidationError("首次接入必须填写应用密钥。");
      return;
    }
    if (existing && trimmedAppId !== existing.appId && !trimmedSecret) {
      setValidationError("更换应用标识时请同时填写新应用的密钥。");
      return;
    }
    if (
      receiveMode === "webhook" &&
      !trimmedEncrypt &&
      !trimmedVerify &&
      !keepsEncrypt &&
      !keepsVerify
    ) {
      setValidationError(
        "使用事件回调模式时，请至少填写加密密钥或校验令牌用于回调验签。",
      );
      return;
    }

    save.mutate(
      {
        appId: trimmedAppId,
        ...(trimmedSecret ? { appSecret: trimmedSecret } : {}),
        receiveMode,
        ...(trimmedEncrypt
          ? { encryptKey: trimmedEncrypt }
          : clearEncryptKey
            ? { encryptKey: "" }
            : {}),
        ...(trimmedVerify
          ? { verificationToken: trimmedVerify }
          : clearVerificationToken
            ? { verificationToken: "" }
            : {}),
      },
      { onSuccess: () => onClose() },
    );
  }

  const webhookEndpoint =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/delivery/webhooks/feishu`
      : "/api/delivery/webhooks/feishu";

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{existing ? "修改飞书配置" : "接入飞书"}</DialogTitle>
          <DialogDescription>
            保存时会先向飞书开放平台校验应用密钥与连接状态；所有密钥均加密保存，界面不会回显。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4 overflow-y-auto">
          <form
            className="flex flex-col gap-4"
            id="feishu-admin-config-form"
            onSubmit={handleSubmit}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="feishu-app-id">应用标识（App ID）</Label>
              <Input
                autoComplete="off"
                id="feishu-app-id"
                onChange={(e) => setAppId(e.target.value)}
                placeholder="输入飞书开放平台的应用标识，例如 cli_a1b2c3..."
                value={appId}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="feishu-app-secret">应用密钥（App Secret）</Label>
              <Input
                autoComplete="new-password"
                id="feishu-app-secret"
                onChange={(e) => setAppSecret(e.target.value)}
                placeholder={
                  existing
                    ? "已加密保存，留空则沿用现有应用密钥"
                    : "输入飞书企业自建应用密钥"
                }
                type="password"
                value={appSecret}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="feishu-receive-mode">事件接收方式</Label>
              <Select
                onValueChange={(value) => {
                  if (value === "ws" || value === "webhook") {
                    setReceiveMode(value);
                  }
                }}
                value={receiveMode}
              >
                <SelectTrigger
                  aria-label="选择飞书事件接收方式"
                  id="feishu-receive-mode"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="ws">
                      长连接（推荐，无需公网地址）
                    </SelectItem>
                    <SelectItem value="webhook">
                      事件回调（需公网可访问地址）
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            {receiveMode === "webhook" ? (
              <div className="flex flex-col gap-3 rounded-lg border bg-[color:var(--wb-card2,var(--muted))] p-3">
                <p className="text-muted-foreground text-xs">
                  请在飞书开放平台将请求地址配置为：
                  <code className="ml-1 select-all font-mono">
                    {webhookEndpoint}
                  </code>
                </p>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="feishu-encrypt-key">
                      加密密钥（Encrypt Key
                      {keepsEncrypt
                        ? " · 已保存"
                        : clearEncryptKey
                          ? " · 将清除"
                          : ""}
                      ）
                    </Label>
                    {existing?.hasEncryptKey ? (
                      <Button
                        onClick={() => {
                          setClearEncryptKey((prev) => !prev);
                          setEncryptKey("");
                        }}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        {clearEncryptKey ? "撤销清除加密密钥" : "清除加密密钥"}
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    autoComplete="off"
                    disabled={clearEncryptKey}
                    id="feishu-encrypt-key"
                    onChange={(e) => {
                      setClearEncryptKey(false);
                      setEncryptKey(e.target.value);
                    }}
                    placeholder={
                      clearEncryptKey
                        ? "保存时将清除已保存的加密密钥"
                        : existing?.hasEncryptKey
                          ? "已加密保存，留空则沿用现有加密密钥"
                          : "推荐填写，用于回调签名校验与消息体解密"
                    }
                    type="password"
                    value={encryptKey}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="feishu-verify-token">
                      校验令牌（Verification Token
                      {keepsVerify
                        ? " · 已保存"
                        : clearVerificationToken
                          ? " · 将清除"
                          : ""}
                      ）
                    </Label>
                    {existing?.hasVerificationToken ? (
                      <Button
                        onClick={() => {
                          setClearVerificationToken((prev) => !prev);
                          setVerificationToken("");
                        }}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        {clearVerificationToken
                          ? "撤销清除校验令牌"
                          : "清除校验令牌"}
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    autoComplete="off"
                    disabled={clearVerificationToken}
                    id="feishu-verify-token"
                    onChange={(e) => {
                      setClearVerificationToken(false);
                      setVerificationToken(e.target.value);
                    }}
                    placeholder={
                      clearVerificationToken
                        ? "保存时将清除已保存的校验令牌"
                        : existing?.hasVerificationToken
                          ? "已加密保存，留空则沿用现有校验令牌"
                          : "可选，填写飞书事件订阅页的校验令牌"
                    }
                    type="password"
                    value={verificationToken}
                  />
                </div>
              </div>
            ) : null}

            <div className="rounded-lg border p-3">
              <p className="font-medium text-xs">飞书开放平台配置指引</p>
              <ol className="mt-2 flex flex-col gap-1.5 text-muted-foreground text-xs">
                {ADMIN_SETUP_STEPS.map((step, index) => (
                  <li key={step}>
                    {index + 1}. {step}
                  </li>
                ))}
              </ol>
            </div>

            {validationError ? (
              <p className="text-destructive text-sm" role="alert">
                {validationError}
              </p>
            ) : save.error ? (
              <p className="text-destructive text-sm" role="alert">
                {feishuError(save.error.message)}
              </p>
            ) : null}
          </form>
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" type="button" variant="outline">
            取消
          </Button>
          <Button
            disabled={save.isPending}
            form="feishu-admin-config-form"
            size="sm"
            type="submit"
          >
            {save.isPending ? "正在校验并保存…" : "校验并保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FeishuDeleteDialog({ onClose }: { onClose: () => void }) {
  const remove = useMutation(deleteFeishuAdminMutationOptions(queryClient));

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>删除飞书连接？</DialogTitle>
          <DialogDescription>
            删除后会立即断开飞书长连接、吊销已保存的应用密钥并清空所有成员的飞书绑定。如需临时暂停，可改为点击「停用」。
          </DialogDescription>
        </DialogHeader>
        {remove.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {feishuError(remove.error.message)}
          </p>
        ) : null}
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" variant="outline">
            取消
          </Button>
          <Button
            disabled={remove.isPending}
            onClick={() =>
              remove.mutate(undefined, { onSuccess: () => onClose() })
            }
            size="sm"
            variant="destructive"
          >
            {remove.isPending ? "正在删除…" : "确认删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
