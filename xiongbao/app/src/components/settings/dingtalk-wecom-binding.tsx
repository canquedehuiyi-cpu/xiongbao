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
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { shortName } from "@/lib/brand";
import {
  type ChatAppMeSummary,
  type DingTalkAdminConnection,
  deleteDingTalkAdminMutationOptions,
  deleteWeComAdminMutationOptions,
  deliveryKey,
  deliveryQueryOptions,
  dingtalkAdminQueryOptions,
  dingtalkMeQueryOptions,
  disableDingTalkAdminMutationOptions,
  disableWeComAdminMutationOptions,
  issueDingTalkLinkCodeMutationOptions,
  issueWeComLinkCodeMutationOptions,
  saveDingTalkAdminMutationOptions,
  saveWeComAdminMutationOptions,
  unbindDingTalkMutationOptions,
  unbindWeComMutationOptions,
  type WeComAdminConnection,
  wecomAdminQueryOptions,
  wecomMeQueryOptions,
} from "@/lib/delivery";
import { relativeTime } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { queryClient } from "@/query-client";

/**
 * 钉钉 Stream 与企业微信原生 IM 渠道设置与绑定界面（路线图 T-12 Part 2）：
 * - `DingTalkBindingSection` / `WeComBindingSection`：个人一次性关联码绑定与解绑；
 * - `DingTalkAdminSection` / `WeComAdminSection`：管理员配置部署级应用，绝不回显明文密钥；
 * - 当服务端未开启 `DINGTALK_ENABLED` / `WECOM_ENABLED` 时，对应段落返回 null 且不发出任何请求。
 */

const NOTICE = "text-[color:var(--wb-amber-fg,var(--foreground))]";

function chineseError(
  message: string | undefined,
  fallback: string,
): string | undefined {
  if (message === undefined) return undefined;
  return /[\u4e00-\u9fff]/.test(message) ? message : fallback;
}

function boundDay(boundAt: string) {
  return new Date(boundAt).toLocaleDateString("zh-CN", {
    month: "long",
    day: "numeric",
  });
}

const DINGTALK_SETUP_STEPS = [
  "在钉钉开发者后台创建企业内部应用，并开启「机器人」能力。",
  "在机器人配置中将消息接收模式设为「Stream 模式」（无需公网地址），并发布应用版本。",
  "如需在钉钉内渲染原生可点击交互卡片，可在钉钉卡片平台创建模板并填入卡片模板编号；留空则自动降级为消息通知。",
];

const WECOM_SETUP_STEPS = [
  "在企业微信管理后台创建企业自建应用，获取企业编号（CorpID）、应用编号（AgentId）与应用密钥（Secret）。",
  "在「接收消息 → 设置 API 接收」中填入下方回调地址，并配置回调 Token 与 43 位加密密钥（EncodingAESKey）。",
  "在应用「企业可信 IP」中添加本部署的出口公网 IP，确保主动推送与模板卡片接口调用放行。",
];

/* -------------------------------------------------------------------------- */
/* 钉钉个人绑定与管理员配置                                                    */
/* -------------------------------------------------------------------------- */

export function DingTalkBindingSection() {
  const reach = useQuery(deliveryQueryOptions());
  const enabled = Boolean(reach.data?.available?.dingtalk);
  const me = useQuery({
    ...dingtalkMeQueryOptions(),
    enabled,
  });
  const [binding, setBinding] = useState(false);
  const [unbinding, setUnbinding] = useState(false);

  if (reach.isPending || !enabled) return null;

  if (me.error) {
    return (
      <PageSection id="dingtalk" title="钉钉">
        <p className="mt-4 text-destructive text-sm" role="alert">
          {chineseError(me.error.message, "暂时连不上钉钉服务，请稍后再试")}
        </p>
      </PageSection>
    );
  }
  if (me.isPending || !me.data) return null;

  const summary = me.data;
  const appLabel = summary.appName
    ? `钉钉 · ${summary.appName}`
    : "钉钉企业机器人";

  return (
    <PageSection
      description="绑定后，在钉钉里私聊机器人即可给员工派活，审批卡片与交付提醒会直接发到钉钉。"
      id="dingtalk"
      title="钉钉"
    >
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconMessage />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{appLabel}</ItemTitle>
            <PersonImBindingState label="钉钉" summary={summary} />
          </ItemContent>
          <ItemActions>
            {!summary.available ? null : summary.bound ? (
              <Button
                onClick={() => setUnbinding(true)}
                size="sm"
                variant="outline"
              >
                解绑
              </Button>
            ) : (
              <Button onClick={() => setBinding(true)} size="sm">
                绑定钉钉
              </Button>
            )}
          </ItemActions>
        </Item>
      </PageRows>
      {binding ? (
        <PersonImBindDialog
          appName={summary.appName}
          fallbackError="暂时连不上钉钉服务，请稍后再试"
          issueMutation={issueDingTalkLinkCodeMutationOptions}
          label="钉钉"
          onClose={() => setBinding(false)}
          platform="dingtalk"
        />
      ) : null}
      {unbinding ? (
        <PersonImUnbindDialog
          fallbackError="暂时连不上钉钉服务，请稍后再试"
          label="钉钉"
          onClose={() => setUnbinding(false)}
          unbindMutation={unbindDingTalkMutationOptions}
        />
      ) : null}
    </PageSection>
  );
}

export function DingTalkAdminSection() {
  const reach = useQuery(deliveryQueryOptions());
  const user = useQuery(currentUserQueryOptions());
  const isAdmin = user.data?.role === "admin";
  const enabled = Boolean(reach.data?.available?.dingtalk);
  const admin = useQuery({
    ...dingtalkAdminQueryOptions(),
    enabled: enabled && isAdmin,
  });
  const disable = useMutation(disableDingTalkAdminMutationOptions(queryClient));
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (reach.isPending || !enabled || !isAdmin) return null;

  if (admin.error) {
    return (
      <PageSection
        description={`${TEAM_ADMIN_NOTE}为当前部署接入自家钉钉 Stream 企业应用。`}
        id="dingtalk-admin"
        title="钉钉应用接入"
      >
        <p className="mt-4 text-destructive text-sm" role="alert">
          {chineseError(admin.error.message, "暂时连不上钉钉服务，请稍后再试")}
        </p>
      </PageSection>
    );
  }
  if (admin.isPending || !admin.data) return null;

  const conn = admin.data.connection;
  const statusText = !conn
    ? "尚未接入钉钉企业应用。"
    : conn.status === "connected"
      ? `已连接 · Stream 长连接模式${conn.lastConnectedAt ? ` · 最近连接 ${relativeTime(conn.lastConnectedAt)}` : ""}`
      : conn.status === "disabled"
        ? "已停用 · 停止收发钉钉消息，已发出的卡片按钮均会提示连接已停用。"
        : `连接异常${conn.lastError ? ` · ${conn.lastError}` : ""}`;

  return (
    <PageSection
      description={`${TEAM_ADMIN_NOTE}为当前部署接入企业内部钉钉应用后，每位成员均可在上方绑定个人钉钉账号。`}
      id="dingtalk-admin"
      title="钉钉应用接入"
    >
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconMessage />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              {conn
                ? `${conn.appName?.trim() || "钉钉企业内部应用"}（${conn.appId}）`
                : "钉钉企业内部应用"}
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
              {conn ? "修改配置" : "接入钉钉"}
            </Button>
          </ItemActions>
        </Item>
      </PageRows>
      {disable.error ? (
        <p className="mt-3 text-destructive text-sm" role="alert">
          {chineseError(
            disable.error.message,
            "暂时连不上钉钉服务，请稍后再试",
          )}
        </p>
      ) : null}
      {editing ? (
        <DingTalkAdminConfigDialog
          existing={conn}
          onClose={() => setEditing(false)}
        />
      ) : null}
      {deleting ? (
        <AdminDeleteDialog
          fallbackError="暂时连不上钉钉服务，请稍后再试"
          label="钉钉"
          mutation={deleteDingTalkAdminMutationOptions}
          onClose={() => setDeleting(false)}
        />
      ) : null}
    </PageSection>
  );
}

function DingTalkAdminConfigDialog({
  existing,
  onClose,
}: {
  existing: DingTalkAdminConnection | null;
  onClose: () => void;
}) {
  const save = useMutation(saveDingTalkAdminMutationOptions(queryClient));
  const [appId, setAppId] = useState(existing?.appId ?? "");
  const [appSecret, setAppSecret] = useState("");
  const [robotCode, setRobotCode] = useState(existing?.robotCode ?? "");
  const [clearRobotCode, setClearRobotCode] = useState(false);
  const [cardTemplateId, setCardTemplateId] = useState("");
  const [clearCardTemplateId, setClearCardTemplateId] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmedAppId = appId.trim();
    const trimmedSecret = appSecret.trim();
    const trimmedRobot = robotCode.trim();
    const trimmedTemplate = cardTemplateId.trim();
    if (!trimmedAppId) {
      setValidationError("请填写钉钉应用的 Client ID（AppKey）。");
      return;
    }
    if (!existing && !trimmedSecret) {
      setValidationError("首次接入必须填写 Client Secret（AppSecret）。");
      return;
    }
    setValidationError(null);
    save.mutate(
      {
        appId: trimmedAppId,
        ...(trimmedSecret ? { appSecret: trimmedSecret } : {}),
        ...(clearRobotCode || (existing?.robotCode && !trimmedRobot)
          ? { robotCode: "" }
          : trimmedRobot
            ? { robotCode: trimmedRobot }
            : {}),
        ...(clearCardTemplateId
          ? { cardTemplateId: "" }
          : trimmedTemplate
            ? { cardTemplateId: trimmedTemplate }
            : {}),
      },
      { onSuccess: () => onClose() },
    );
  }

  const errorText =
    validationError ??
    chineseError(save.error?.message, "保存钉钉应用配置失败");

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {existing ? "修改钉钉配置" : "接入钉钉应用"}
          </DialogTitle>
          <DialogDescription>
            密钥会加密存放在团队保险库中，界面和响应不会再展示明文。保存前会自动向钉钉开放平台校验连通性。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4 flex flex-col gap-4 overflow-y-auto">
          <div className="rounded-lg border bg-[color:var(--wb-card2,var(--muted))] p-3 text-xs leading-relaxed">
            <p className="mb-1.5 font-medium text-foreground">接入步骤指引</p>
            <ol className="flex list-decimal flex-col gap-1 pl-4 text-muted-foreground">
              {DINGTALK_SETUP_STEPS.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>

          <form
            className="flex flex-col gap-4"
            id="dingtalk-admin-config-form"
            onSubmit={submit}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="dingtalk-app-id">Client ID（AppKey）</Label>
              <Input
                autoComplete="off"
                id="dingtalk-app-id"
                onChange={(e) => setAppId(e.target.value)}
                placeholder="例如 dingxxxxxxxxxxxx（必填）"
                value={appId}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="dingtalk-app-secret">
                Client Secret（应用密钥）
              </Label>
              <Input
                autoComplete="new-password"
                id="dingtalk-app-secret"
                onChange={(e) => setAppSecret(e.target.value)}
                placeholder={
                  existing
                    ? "已加密保存，留空则保持不变"
                    : "请输入钉钉应用密钥（必填）"
                }
                type="password"
                value={appSecret}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="dingtalk-robot-code">
                  机器人编码（RobotCode，可选）
                </Label>
                {existing?.robotCode ? (
                  <Button
                    onClick={() => {
                      const next = !clearRobotCode;
                      setClearRobotCode(next);
                      if (next) setRobotCode("");
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {clearRobotCode ? "取消清除" : "清除已保存编码"}
                  </Button>
                ) : null}
              </div>
              <Input
                autoComplete="off"
                disabled={clearRobotCode}
                id="dingtalk-robot-code"
                onChange={(e) => {
                  setClearRobotCode(false);
                  setRobotCode(e.target.value);
                }}
                placeholder={
                  clearRobotCode
                    ? "保存后将清除，默认使用 Client ID"
                    : "留空默认与 Client ID 一致"
                }
                value={robotCode}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="dingtalk-card-template">
                  交互卡片模板编号（可选）
                </Label>
                {existing?.hasCardTemplateId ? (
                  <Button
                    onClick={() => {
                      const next = !clearCardTemplateId;
                      setClearCardTemplateId(next);
                      if (next) setCardTemplateId("");
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {clearCardTemplateId ? "取消清除" : "清除已保存模板"}
                  </Button>
                ) : null}
              </div>
              <Input
                autoComplete="off"
                disabled={clearCardTemplateId}
                id="dingtalk-card-template"
                onChange={(e) => {
                  setClearCardTemplateId(false);
                  setCardTemplateId(e.target.value);
                }}
                placeholder={
                  clearCardTemplateId
                    ? "保存后将清除模板编号"
                    : existing?.hasCardTemplateId
                      ? "已配置，留空保持不变"
                      : "可选，填写钉钉卡片模板编号以启用按钮卡片"
                }
                value={cardTemplateId}
              />
            </div>

            {errorText ? (
              <p className="text-destructive text-sm" role="alert">
                {errorText}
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
            form="dingtalk-admin-config-form"
            size="sm"
            type="submit"
          >
            {save.isPending ? "正在检测并保存…" : "检测连接并保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* 企业微信个人绑定与管理员配置                                                */
/* -------------------------------------------------------------------------- */

export function WeComBindingSection() {
  const reach = useQuery(deliveryQueryOptions());
  const enabled = Boolean(reach.data?.available?.wecom);
  const me = useQuery({
    ...wecomMeQueryOptions(),
    enabled,
  });
  const [binding, setBinding] = useState(false);
  const [unbinding, setUnbinding] = useState(false);

  if (reach.isPending || !enabled) return null;

  if (me.error) {
    return (
      <PageSection id="wecom" title="企业微信">
        <p className="mt-4 text-destructive text-sm" role="alert">
          {chineseError(me.error.message, "暂时连不上企业微信服务，请稍后再试")}
        </p>
      </PageSection>
    );
  }
  if (me.isPending || !me.data) return null;

  const summary = me.data;
  const appLabel = summary.appName
    ? `企业微信 · ${summary.appName}`
    : "企业微信自建应用";

  return (
    <PageSection
      description="绑定后，在企业微信里私聊应用即可给员工派活，审批卡片与交付提醒会直接发到企业微信。"
      id="wecom"
      title="企业微信"
    >
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconMessage />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{appLabel}</ItemTitle>
            <PersonImBindingState label="企业微信" summary={summary} />
          </ItemContent>
          <ItemActions>
            {!summary.available ? null : summary.bound ? (
              <Button
                onClick={() => setUnbinding(true)}
                size="sm"
                variant="outline"
              >
                解绑
              </Button>
            ) : (
              <Button onClick={() => setBinding(true)} size="sm">
                绑定企业微信
              </Button>
            )}
          </ItemActions>
        </Item>
      </PageRows>
      {binding ? (
        <PersonImBindDialog
          appName={summary.appName}
          fallbackError="暂时连不上企业微信服务，请稍后再试"
          issueMutation={issueWeComLinkCodeMutationOptions}
          label="企业微信"
          onClose={() => setBinding(false)}
          platform="wecom"
        />
      ) : null}
      {unbinding ? (
        <PersonImUnbindDialog
          fallbackError="暂时连不上企业微信服务，请稍后再试"
          label="企业微信"
          onClose={() => setUnbinding(false)}
          unbindMutation={unbindWeComMutationOptions}
        />
      ) : null}
    </PageSection>
  );
}

export function WeComAdminSection() {
  const reach = useQuery(deliveryQueryOptions());
  const user = useQuery(currentUserQueryOptions());
  const isAdmin = user.data?.role === "admin";
  const enabled = Boolean(reach.data?.available?.wecom);
  const admin = useQuery({
    ...wecomAdminQueryOptions(),
    enabled: enabled && isAdmin,
  });
  const disable = useMutation(disableWeComAdminMutationOptions(queryClient));
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (reach.isPending || !enabled || !isAdmin) return null;

  if (admin.error) {
    return (
      <PageSection
        description={`${TEAM_ADMIN_NOTE}为当前部署接入自家企业微信自建应用。`}
        id="wecom-admin"
        title="企业微信应用接入"
      >
        <p className="mt-4 text-destructive text-sm" role="alert">
          {chineseError(
            admin.error.message,
            "暂时连不上企业微信服务，请稍后再试",
          )}
        </p>
      </PageSection>
    );
  }
  if (admin.isPending || !admin.data) return null;

  const conn = admin.data.connection;
  const statusText = !conn
    ? "尚未接入企业微信自建应用。"
    : conn.status === "connected"
      ? `已连接 · 加密回调模式${conn.lastConnectedAt ? ` · 最近连接 ${relativeTime(conn.lastConnectedAt)}` : ""}`
      : conn.status === "disabled"
        ? "已停用 · 停止收发企业微信消息，已发出的卡片按钮均会提示连接已停用。"
        : `连接异常${conn.lastError ? ` · ${conn.lastError}` : ""}`;

  return (
    <PageSection
      description={`${TEAM_ADMIN_NOTE}为当前部署接入企业微信自建应用后，每位成员均可在上方绑定个人企业微信账号。`}
      id="wecom-admin"
      title="企业微信应用接入"
    >
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconMessage />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              {conn
                ? `${conn.appName?.trim() || "企业微信自建应用"}（${conn.corpId}${conn.agentId ? ` / ${conn.agentId}` : ""}）`
                : "企业微信自建应用"}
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
              {conn ? "修改配置" : "接入企业微信"}
            </Button>
          </ItemActions>
        </Item>
      </PageRows>
      {disable.error ? (
        <p className="mt-3 text-destructive text-sm" role="alert">
          {chineseError(
            disable.error.message,
            "暂时连不上企业微信服务，请稍后再试",
          )}
        </p>
      ) : null}
      {editing ? (
        <WeComAdminConfigDialog
          existing={conn}
          onClose={() => setEditing(false)}
        />
      ) : null}
      {deleting ? (
        <AdminDeleteDialog
          fallbackError="暂时连不上企业微信服务，请稍后再试"
          label="企业微信"
          mutation={deleteWeComAdminMutationOptions}
          onClose={() => setDeleting(false)}
        />
      ) : null}
    </PageSection>
  );
}

function WeComAdminConfigDialog({
  existing,
  onClose,
}: {
  existing: WeComAdminConnection | null;
  onClose: () => void;
}) {
  const save = useMutation(saveWeComAdminMutationOptions(queryClient));
  const [corpId, setCorpId] = useState(existing?.corpId ?? "");
  const [agentIdText, setAgentIdText] = useState(
    existing?.agentId ? String(existing.agentId) : "",
  );
  const [corpSecret, setCorpSecret] = useState("");
  const [token, setToken] = useState("");
  const [encodingAesKey, setEncodingAesKey] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const callbackUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/delivery/webhooks/wecom`
      : "/api/delivery/webhooks/wecom";

  async function copyCallbackUrl() {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 2_000);
    } catch {
      setCopiedUrl(false);
    }
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmedCorpId = corpId.trim();
    const parsedAgentId = Number(agentIdText.trim());
    const trimmedSecret = corpSecret.trim();
    const trimmedToken = token.trim();
    const trimmedAes = encodingAesKey.trim();

    if (!trimmedCorpId) {
      setValidationError("请填写企业微信企业编号（CorpID）。");
      return;
    }
    if (!Number.isInteger(parsedAgentId) || parsedAgentId <= 0) {
      setValidationError("请填写正整数形式的应用编号（AgentId）。");
      return;
    }
    if (!existing && !trimmedSecret) {
      setValidationError("首次接入必须填写应用密钥（Secret）。");
      return;
    }
    const needsCallbackSecrets =
      !existing || existing.hasCallbackConfig === false;
    if (needsCallbackSecrets && !trimmedToken) {
      setValidationError("首次接入必须填写接收消息回调 Token。");
      return;
    }
    if (needsCallbackSecrets && !trimmedAes) {
      setValidationError("首次接入必须填写 43 位 EncodingAESKey。");
      return;
    }
    if (trimmedAes && !/^[A-Za-z0-9+/]{43}$/.test(trimmedAes)) {
      setValidationError("EncodingAESKey 格式无效，应为 43 位字符。");
      return;
    }

    setValidationError(null);
    save.mutate(
      {
        corpId: trimmedCorpId,
        agentId: parsedAgentId,
        ...(trimmedSecret ? { corpSecret: trimmedSecret } : {}),
        ...(trimmedToken ? { token: trimmedToken } : {}),
        ...(trimmedAes ? { encodingAesKey: trimmedAes } : {}),
      },
      { onSuccess: () => onClose() },
    );
  }

  const errorText =
    validationError ??
    chineseError(save.error?.message, "保存企业微信应用配置失败");

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {existing ? "修改企业微信配置" : "接入企业微信应用"}
          </DialogTitle>
          <DialogDescription>
            应用密钥与回调加解密密钥均会加密存放在团队保险库中，界面和响应不会再展示明文。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4 flex flex-col gap-4 overflow-y-auto">
          <div className="rounded-lg border bg-[color:var(--wb-card2,var(--muted))] p-3 text-xs leading-relaxed">
            <p className="mb-1.5 font-medium text-foreground">接入步骤指引</p>
            <ol className="flex list-decimal flex-col gap-1 pl-4 text-muted-foreground">
              {WECOM_SETUP_STEPS.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <div className="mt-2.5 flex items-center justify-between gap-2 rounded border bg-background px-2.5 py-1.5">
              <code className="truncate font-mono text-[11px]">
                {callbackUrl}
              </code>
              <Button
                onClick={() => void copyCallbackUrl()}
                size="sm"
                type="button"
                variant="outline"
              >
                {copiedUrl ? (
                  <>
                    <IconCheck className="mr-1 size-3.5" />
                    已复制
                  </>
                ) : (
                  <>
                    <IconCopy className="mr-1 size-3.5" />
                    复制回调地址
                  </>
                )}
              </Button>
            </div>
          </div>

          <form
            className="flex flex-col gap-4"
            id="wecom-admin-config-form"
            onSubmit={submit}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="wecom-corp-id">企业编号（CorpID）</Label>
              <Input
                autoComplete="off"
                id="wecom-corp-id"
                onChange={(e) => setCorpId(e.target.value)}
                placeholder="例如 wwxxxxxxxxxxxxxxxx（必填）"
                value={corpId}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="wecom-agent-id">应用编号（AgentId）</Label>
              <Input
                autoComplete="off"
                id="wecom-agent-id"
                inputMode="numeric"
                onChange={(e) => setAgentIdText(e.target.value)}
                placeholder="例如 1000002（正整数，必填）"
                value={agentIdText}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="wecom-corp-secret">应用密钥（Secret）</Label>
              <Input
                autoComplete="new-password"
                id="wecom-corp-secret"
                onChange={(e) => setCorpSecret(e.target.value)}
                placeholder={
                  existing
                    ? "已加密保存，留空则保持不变"
                    : "请输入企业微信应用密钥（必填）"
                }
                type="password"
                value={corpSecret}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="wecom-token">接收消息回调 Token</Label>
              <Input
                autoComplete="new-password"
                id="wecom-token"
                onChange={(e) => setToken(e.target.value)}
                placeholder={
                  existing
                    ? "已配置，留空保持不变"
                    : "请输入企业微信后台生成的回调 Token（必填）"
                }
                type="password"
                value={token}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="wecom-aes-key">
                消息加密密钥（EncodingAESKey）
              </Label>
              <Input
                autoComplete="new-password"
                id="wecom-aes-key"
                onChange={(e) => setEncodingAesKey(e.target.value)}
                placeholder={
                  existing
                    ? "已配置，留空保持不变"
                    : "请输入 43 位 EncodingAESKey（必填）"
                }
                type="password"
                value={encodingAesKey}
              />
            </div>

            {errorText ? (
              <p className="text-destructive text-sm" role="alert">
                {errorText}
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
            form="wecom-admin-config-form"
            size="sm"
            type="submit"
          >
            {save.isPending ? "正在检测并保存…" : "检测连接并保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* 共享个人绑定/解绑与管理员删除确认弹窗                                       */
/* -------------------------------------------------------------------------- */

function PersonImBindingState({
  label,
  summary,
}: {
  label: string;
  summary: ChatAppMeSummary;
}) {
  if (!summary.available) {
    return (
      <ItemDescription className="line-clamp-none">
        管理员还没有接入{label}应用，接入后可在这里绑定你的{label}账号。
      </ItemDescription>
    );
  }
  if (!summary.bound) {
    return (
      <ItemDescription className="line-clamp-none">
        还没绑定。获取一次性关联码并在{label}里私聊发送给应用即可完成绑定。
      </ItemDescription>
    );
  }
  const who = summary.bound.displayName?.trim() || `${label}账号`;
  return (
    <ItemDescription className="line-clamp-none">
      已绑定 · {who} · {boundDay(summary.bound.boundAt)}绑定
    </ItemDescription>
  );
}

function PersonImBindDialog({
  label,
  appName,
  fallbackError,
  issueMutation,
  platform,
  onClose,
}: {
  label: string;
  appName: string | null;
  fallbackError: string;
  issueMutation: typeof issueDingTalkLinkCodeMutationOptions;
  platform: "dingtalk" | "wecom";
  onClose: () => void;
}) {
  const issue = useMutation(issueMutation());
  const dingtalkPoll = useQuery({
    ...dingtalkMeQueryOptions({ poll: true }),
    enabled: platform === "dingtalk",
  });
  const wecomPoll = useQuery({
    ...wecomMeQueryOptions({ poll: true }),
    enabled: platform === "wecom",
  });
  const bound =
    platform === "dingtalk" ? dingtalkPoll.data?.bound : wecomPoll.data?.bound;
  const [copied, setCopied] = useState(false);
  const requested = useRef(false);
  const { mutate: requestCode } = issue;

  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    requestCode();
  }, [requestCode]);

  useEffect(() => {
    if (!bound) return;
    void queryClient.invalidateQueries({ queryKey: deliveryKey });
    onClose();
  }, [bound, onClose]);

  const command = issue.data?.command ?? "";
  const targetApp = appName ? `「${appName}」` : `${shortName()}${label}应用`;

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
          <DialogTitle>绑定{label}</DialogTitle>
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
              <span>
                打开{label}，搜索并进入{targetApp}的私聊窗口
              </span>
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
              {chineseError(issue.error.message, fallbackError)}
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
                等待你在{label}发送关联码…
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

function PersonImUnbindDialog({
  label,
  fallbackError,
  unbindMutation,
  onClose,
}: {
  label: string;
  fallbackError: string;
  unbindMutation: typeof unbindDingTalkMutationOptions;
  onClose: () => void;
}) {
  const unbind = useMutation(unbindMutation(queryClient));

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>解绑{label}？</DialogTitle>
          <DialogDescription>
            解绑后，员工的审批卡片和提醒不再发到你的{label}
            ；之前已发出的对话记录仍保留在
            {shortName()}里，随时可以重新绑定。
          </DialogDescription>
        </DialogHeader>
        {unbind.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {chineseError(unbind.error.message, fallbackError)}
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

function AdminDeleteDialog({
  label,
  fallbackError,
  mutation,
  onClose,
}: {
  label: string;
  fallbackError: string;
  mutation: typeof deleteDingTalkAdminMutationOptions;
  onClose: () => void;
}) {
  const remove = useMutation(mutation(queryClient));

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>删除{label}连接？</DialogTitle>
          <DialogDescription>
            删除后将断开连接、吊销团队保险库中的应用密钥，并清空所有成员当前的
            {label}账号绑定。历史对话记录不受影响。
          </DialogDescription>
        </DialogHeader>
        {remove.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {chineseError(remove.error.message, fallbackError)}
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
