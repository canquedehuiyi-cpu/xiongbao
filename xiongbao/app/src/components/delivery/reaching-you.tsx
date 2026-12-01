import {
  IconBrandSlack,
  IconBrandTeams,
  IconChevronRight,
  IconDeviceMobileMessage,
  IconSend,
} from "@tabler/icons-react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useEffect, useId, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { useBotNames } from "@/lib/agents/bot-names";
import { shortName } from "@/lib/brand";
import { conversationLabel } from "@/lib/channels/label";
import { channelListQueryOptions } from "@/lib/channels/queries";
import {
  type ChatLink,
  confirmSmsMutationOptions,
  deliveryQueryOptions,
  type Reachability,
  removeDeliveryBindingMutationOptions,
  startChatLinkMutationOptions,
  startSmsMutationOptions,
} from "@/lib/delivery";
import { readCompat, removeCompat, writeCompat } from "@/lib/storage-compat";
import { queryClient } from "@/query-client";

/**
 * The phone verification waiting for its code, kept for the tab.
 *
 * Only the challenge id lives in the page, and the text with the code arrives on the person's
 * phone a moment after they may have looked away: leaving and coming back used to drop the box to
 * type it into, with no way to confirm the code they had just been sent.
 */
const PENDING_SMS = "xiongbao.reachability.pendingSms";
function readPending(): string {
  try {
    return readCompat(PENDING_SMS, sessionStorage) ?? "";
  } catch {
    return "";
  }
}
function writePending(id: string) {
  try {
    if (id) writeCompat(PENDING_SMS, id, sessionStorage);
    else removeCompat(PENDING_SMS, sessionStorage);
  } catch {
    /* A browser that keeps nothing still confirms within the visit. */
  }
}

type Transport = Reachability["bindings"][number]["transport"];
type ChatPlatform = ChatLink["platform"];

/** A one-time link message, the conversation and Bot it links, and when it stops working. */
type HeldLink = ChatLink & {
  channelId: string;
  agentId: string;
  expiresAt: number;
};

const TRANSPORT: Record<
  Transport,
  { link: string; icon: typeof IconBrandSlack; summary: string }
> = {
  slack: {
    link: "关联 Slack",
    icon: IconBrandSlack,
    summary: "在 Slack 里接着对话。",
  },
  teams: {
    link: "关联 Microsoft Teams",
    icon: IconBrandTeams,
    summary: "在 Microsoft Teams 里接着对话。",
  },
  sms: {
    link: "关联手机",
    icon: IconDeviceMobileMessage,
    summary: "用短信接着对话。",
  },
};

/**
 * Continuing a conversation in Slack, Microsoft Teams or by text message. Given a Bot, only that
 * Bot's conversations and destinations, and no Bot to pick.
 *
 * The destinations already connected are rows with a Disconnect each. Connecting one is a row per
 * transport that opens a dialog, because it is several inputs — a conversation, then an account or
 * a phone number — and the answer is a code to send back.
 */
export function ReachingYou({ agentId: fixedBot }: { agentId?: string }) {
  const reach = useQuery(deliveryQueryOptions());
  // People read Bots by name; the id is what the list used to show.
  const botName = useBotNames();
  const [challengeId, setChallengeId] = useState(readPending);
  useEffect(() => writePending(challengeId), [challengeId]);
  const [connecting, setConnecting] = useState<Transport | null>(null);
  /*
   * The last link message per platform, held here rather than in the dialog: the dialog unmounts
   * when it closes, and the code is only useful once it has been sent from Slack or Teams, which is
   * exactly when somebody closes it to go and do that. Dropped once it has expired.
   */
  const [links, setLinks] = useState<Partial<Record<ChatPlatform, HeldLink>>>(
    {},
  );
  const heldLink = (transport: Transport) => {
    if (transport === "sms") return undefined;
    const held = links[transport];
    return held && held.expiresAt > Date.now() ? held : undefined;
  };
  const remove = useMutation(removeDeliveryBindingMutationOptions(queryClient));
  const destinations = reach.data?.bindings.filter(
    (binding) =>
      binding.enabled &&
      (fixedBot === undefined || binding.agentId === fixedBot),
  );
  const listError = reach.error ?? remove.error;
  /*
   * A transport the deployment cannot reach is a row that says why rather than one that opens a
   * dialog whose every button is disabled. A phone with a code already on its way stays reachable,
   * so the code can still be confirmed.
   */
  const open = (transport: Transport) =>
    !!reach.data?.available[transport] ||
    (transport === "sms" && challengeId !== "");
  const summary = (transport: Transport) => {
    if (transport === "sms" && challengeId) {
      return "验证码已经发出，填进来就完成了。";
    }
    if (heldLink(transport)) {
      return "关联口令已经备好，可以去发送了。点开再看一次。";
    }
    if (open(transport)) return TRANSPORT[transport].summary;
    return transport === "sms"
      ? "短信还没设置，需要管理员先开启。"
      : "还没设置，需要管理员先开启 Slack 和 Teams。";
  };

  return (
    <>
      {fixedBot === undefined ? (
        <p className="mt-6 text-muted-foreground text-sm">
          你的设备、最近的投递记录和每类消息发到哪里，在
          <Link
            className="text-foreground underline underline-offset-4"
            to="/settings/notifications"
          >
            设置 › 主动与通知
          </Link>
          里。
        </p>
      ) : null}
      <PageSection title="已关联的去处">
        {listError ? (
          <p className="mt-4 text-destructive text-sm" role="alert">
            {listError.message}
          </p>
        ) : null}
        {reach.isPending || !destinations ? null : destinations.length === 0 ? (
          <PageEmpty icon={IconSend} title="还没有关联任何去处" />
        ) : (
          <PageRows>
            {destinations.map((binding, index) => {
              const Icon = TRANSPORT[binding.transport].icon;
              return (
                <Fragment key={binding.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item size="sm">
                    <ItemMedia variant="icon">
                      <Icon />
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle>
                        {binding.transport === "slack"
                          ? "Slack"
                          : binding.transport === "teams"
                            ? "Microsoft Teams"
                            : binding.address}
                      </ItemTitle>
                      <ItemDescription>
                        {botName(binding.agentId)}
                        {binding.optedOutAt
                          ? " · 你发过 STOP 退订，发 START 即可恢复。"
                          : null}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Button
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(binding.id)}
                        size="sm"
                        variant="outline"
                      >
                        断开
                      </Button>
                    </ItemActions>
                  </Item>
                </Fragment>
              );
            })}
          </PageRows>
        )}
      </PageSection>
      <PageSection
        description="在别人也能看到的 Slack 或 Teams 频道里，员工会私信回复你。"
        title="关联一段对话"
      >
        {reach.data ? (
          <PageRows>
            {(Object.keys(TRANSPORT) as Transport[]).map((transport, index) => {
              const Icon = TRANSPORT[transport].icon;
              const opens = open(transport);
              return (
                <Fragment key={transport}>
                  {index > 0 ? <Separator /> : null}
                  <Item
                    render={
                      opens ? (
                        <button
                          onClick={() => setConnecting(transport)}
                          type="button"
                        />
                      ) : undefined
                    }
                    size="sm"
                  >
                    <ItemMedia variant="icon">
                      <Icon />
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle>{TRANSPORT[transport].link}</ItemTitle>
                      <ItemDescription>{summary(transport)}</ItemDescription>
                    </ItemContent>
                    {opens ? (
                      <ItemActions>
                        <IconChevronRight className="size-4 text-muted-foreground" />
                      </ItemActions>
                    ) : null}
                  </Item>
                </Fragment>
              );
            })}
          </PageRows>
        ) : null}
      </PageSection>
      {connecting && reach.data ? (
        <ConnectDialog
          available={reach.data.available}
          botName={botName}
          challengeId={challengeId}
          fixedBot={fixedBot}
          linked={heldLink(connecting)}
          onChallenge={setChallengeId}
          onClose={() => setConnecting(null)}
          onLinked={(link) =>
            setLinks((prior) => ({ ...prior, [link.platform]: link }))
          }
          transport={connecting}
        />
      ) : null}
    </>
  );
}

/**
 * Choose the conversation, then link an account or verify a phone. Linking an account answers with a
 * one-time `link <code>` message to send to the XiongBao app; a phone answers with a text carrying a
 * code to type back here.
 */
function ConnectDialog({
  transport,
  available,
  fixedBot,
  botName,
  challengeId,
  linked,
  onChallenge,
  onLinked,
  onClose,
}: {
  transport: Transport;
  available: Reachability["available"];
  fixedBot: string | undefined;
  botName: (id: string) => string;
  challengeId: string;
  /** The link message this platform last answered with, while it still works. */
  linked: HeldLink | undefined;
  onChallenge: (id: string) => void;
  onLinked: (link: HeldLink) => void;
  onClose: () => void;
}) {
  const formId = useId();
  const channels = useInfiniteQuery(channelListQueryOptions());
  // Reopened with a link message still held, the dialog shows the conversation it links.
  const [channelId, setChannelId] = useState(linked?.channelId ?? "");
  const [pickedBot, setAgentId] = useState(linked?.agentId ?? "");
  const agentId = fixedBot ?? pickedBot;
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const link = useMutation(startChatLinkMutationOptions());
  const sms = useMutation(startSmsMutationOptions());
  const confirm = useMutation(confirmSmsMutationOptions(queryClient));
  const startLink = (platform: ChatPlatform) =>
    link.mutate(
      { channelId, agentId, platform },
      {
        onSuccess: (result) => {
          onLinked({
            ...result,
            channelId,
            agentId,
            expiresAt: Date.now() + result.expiresInMinutes * 60_000,
          });
          setCopied(false);
        },
      },
    );
  const conversations =
    channels.data?.filter(
      (channel) =>
        channel.active &&
        (fixedBot === undefined || channel.agentIds.includes(fixedBot)),
    ) ?? [];
  const selected = channels.data?.find((channel) => channel.id === channelId);
  const chosen = !!agentId && !!channelId;
  const error = channels.error ?? link.error ?? sms.error ?? confirm.error;

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{TRANSPORT[transport].link}</DialogTitle>
          <DialogDescription>
            每个账号或手机号同一时间只对应一段对话。在这里关联，会把它从现在关联的那段对话移过来。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4 grid gap-4 overflow-y-auto">
          <Field>
            <FieldLabel htmlFor={`${formId}-conversation`}>对话</FieldLabel>
            <Select
              items={Object.fromEntries(
                conversations.map((channel) => [
                  channel.id,
                  conversationLabel(channel),
                ]),
              )}
              onValueChange={(next) => {
                setChannelId(typeof next === "string" ? next : "");
                if (fixedBot === undefined) setAgentId("");
              }}
              value={channelId || null}
            >
              <SelectTrigger className="w-full" id={`${formId}-conversation`}>
                <SelectValue placeholder="选择一段对话" />
              </SelectTrigger>
              <SelectContent>
                {conversations.map((channel) => (
                  <SelectItem key={channel.id} value={channel.id}>
                    {conversationLabel(channel)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {fixedBot === undefined ? (
            <Field>
              <FieldLabel htmlFor={`${formId}-bot`}>员工</FieldLabel>
              <Select
                items={Object.fromEntries(
                  (selected?.agentIds ?? []).map((id) => [id, botName(id)]),
                )}
                onValueChange={(next) =>
                  setAgentId(typeof next === "string" ? next : "")
                }
                value={pickedBot || null}
              >
                <SelectTrigger className="w-full" id={`${formId}-bot`}>
                  <SelectValue placeholder="选择一位员工" />
                </SelectTrigger>
                <SelectContent>
                  {selected?.agentIds.map((id) => (
                    <SelectItem key={id} value={id}>
                      {botName(id)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : null}
          {channels.hasNextPage ? (
            <Button
              className="justify-self-start"
              onClick={() => channels.fetchNextPage()}
              size="sm"
              variant="outline"
            >
              加载更多对话
            </Button>
          ) : null}
          {transport === "sms" ? (
            <>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  sms.mutate(
                    { channelId, agentId, phone },
                    { onSuccess: onChallenge },
                  );
                }}
              >
                <Field>
                  <FieldLabel htmlFor={`${formId}-phone`}>手机号</FieldLabel>
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${formId}-phone`}
                      onChange={(event) => setPhone(event.target.value)}
                      pattern="\+[1-9][0-9]{7,14}"
                      placeholder="+15551234567"
                      required
                      type="tel"
                      value={phone}
                    />
                    <Button
                      disabled={!chosen || !available.sms || sms.isPending}
                      size="sm"
                      type="submit"
                      variant={challengeId ? "outline" : "default"}
                    >
                      发送验证码
                    </Button>
                  </div>
                </Field>
              </form>
              {challengeId ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    confirm.mutate(
                      { challengeId, code },
                      {
                        onSuccess: () => {
                          onChallenge("");
                          setCode("");
                          onClose();
                        },
                      },
                    );
                  }}
                >
                  <Field>
                    <FieldLabel htmlFor={`${formId}-code`}>验证码</FieldLabel>
                    <div className="flex items-center gap-2">
                      <Input
                        autoComplete="one-time-code"
                        id={`${formId}-code`}
                        onChange={(event) => setCode(event.target.value)}
                        required
                        value={code}
                      />
                      <Button
                        disabled={confirm.isPending}
                        size="sm"
                        type="submit"
                      >
                        确认手机号
                      </Button>
                    </div>
                  </Field>
                </form>
              ) : null}
            </>
          ) : linked ? (
            <Item size="sm" variant="muted">
              <ItemContent>
                <ItemDescription className="line-clamp-none">
                  在 {Math.ceil((linked.expiresAt - Date.now()) / 60_000)}{" "}
                  分钟内，在{" "}
                  {linked.platform === "teams" ? "Microsoft Teams" : "Slack"}{" "}
                  里私信{shortName()}
                  应用发送这条消息，就会把那个账号关联到这段对话和这位员工。
                </ItemDescription>
                <ItemTitle className="break-all font-mono">
                  {linked.command}
                </ItemTitle>
              </ItemContent>
              <ItemActions>
                <Button
                  onClick={async () => {
                    await navigator.clipboard.writeText(linked.command);
                    setCopied(true);
                  }}
                  size="sm"
                  variant="outline"
                >
                  {copied ? "已复制" : "复制"}
                </Button>
              </ItemActions>
            </Item>
          ) : null}
          {error ? (
            <p className="text-destructive text-sm" role="alert">
              {error.message}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" variant="outline">
            关闭
          </Button>
          {/* A phone's two steps each submit their own field, beside it. */}
          {transport === "sms" ? null : (
            <Button
              disabled={!chosen || !available[transport] || link.isPending}
              onClick={() => startLink(transport)}
              size="sm"
            >
              {TRANSPORT[transport].link}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
