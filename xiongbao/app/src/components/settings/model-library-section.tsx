import { IconCloud, IconCube, IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ComponentType, ReactNode } from "react";
import { Fragment, useId, useState } from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { QueryError } from "@/components/layout/query-error";
import { CARD_FACE } from "@/components/resources/resource-kit";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui/skeleton";
import {
  connectModelMutationOptions,
  deleteModelMutationOptions,
  modelReferencesMutationOptions,
  setModelContextWindowMutationOptions,
  setModelEnabledMutationOptions,
  testModelMutationOptions,
} from "@/lib/models/mutations";
import type { ConnectedModel } from "@/lib/models/queries";
import {
  modelChoiceName,
  modelLibraryQueryOptions,
  PROVIDER_NAMES,
  poolChoiceName,
} from "@/lib/models/queries";
import { modelTestLine } from "@/lib/settings/status-words";
import { formatTokens } from "@/lib/threads/sidebar";
import { cn } from "@/lib/utils";

/**
 * 员工与模型 › 模型库（`#model-library`，P07、P08）：平台体验模型（只读）和你自己的模型库，从能力 › 模型库
 * 原样搬来。每行的连通测试结果读服务器记下的最近一次测试（`lastTest`），用有效状态的原因词（§5.5）；打开
 * 页面不会测试，只有点「测试」才测。
 */
export function ModelLibrarySection() {
  return (
    <SettingsSection
      description="接入你自己的模型，并测试它连不连得上。平台提供的体验模型也列在这里。"
      id="model-library"
      title="模型库"
    >
      <PlatformModelZone />
      <ModelZone />
    </SettingsSection>
  );
}

/**
 * 模型库里的一块：小标题（右边是它唯一的动作）、一句说明、各行。小标题的间距照电脑与设备「团队的电脑」的
 * 小标题：第一块紧跟节的描述（16px），第二块隔开 48px。
 */
function Zone({
  title,
  description,
  action,
  first = false,
  children,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  first?: boolean;
  children: ReactNode;
}) {
  return (
    <div data-slot="model-zone">
      <div
        className={cn(
          "flex min-h-8 items-center justify-between gap-4",
          first ? "mt-4" : "mt-12",
        )}
      >
        <h3 className="font-medium text-sm">{title}</h3>
        {action}
      </div>
      <p className="mt-1 max-w-prose text-pretty text-muted-foreground text-sm leading-relaxed">
        {description}
      </p>
      {children}
    </div>
  );
}

/**
 * The four states a list of anything has, said once rather than five times. A failed read is an
 * alert with a retry; a failed background refetch keeps the rows it already had under that alert.
 * The rows sit in one `PageRows` card, divided by `Separator`s, like every other section on the page
 * (one `Item` variant per page).
 */
function ZoneRows({
  children,
  empty,
  failure,
  query,
}: {
  children: ReactNode;
  empty: boolean;
  /** The zone's own words when its read failed, so a screen of failures says which ones. */
  failure: string;
  query: {
    isPending: boolean;
    isFetching: boolean;
    error: unknown;
    data: unknown;
    refetch: () => unknown;
  };
}) {
  if (query.isPending) {
    return (
      <div className="mt-4 flex flex-col gap-3">
        <Skeleton className="h-14 rounded-[14px]" />
        <Skeleton className="h-14 w-2/3 rounded-[14px]" />
      </div>
    );
  }
  return (
    <>
      {query.error ? (
        <div className="mt-4">
          <QueryError
            error={query.error}
            label={failure}
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        </div>
      ) : null}
      {query.data === undefined || empty ? null : (
        <PageRows>{children}</PageRows>
      )}
    </>
  );
}

function ZoneEmpty({
  icon,
  title,
  description,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description: string;
}) {
  return (
    <PageEmpty icon={icon} title={title}>
      {description}
    </PageEmpty>
  );
}

/**
 * The tenant's own model library.
 *
 * A connection is saved before it can be tested: the key goes straight into the encrypted vault and
 * the probe runs against the stored row, so no half-typed credential is ever dialled and no key sits
 * in browser state waiting on a second click.
 */
function ModelZone() {
  const queryClient = useQueryClient();
  const library = useQuery(modelLibraryQueryOptions());
  const [connecting, setConnecting] = useState(false);
  const models = library.data?.models ?? [];
  /*
   * Connecting a model with one's own key is a Pro capability (K1). The server refuses the write on
   * Free whatever this screen shows; the screen's part is to say so before the key is typed, and to
   * point at the one place that changes it. Until the library answers, the button waits too.
   */
  const locked = library.data ? !library.data.customModels : true;

  return (
    <Zone
      action={
        <Button
          data-setting-key="models.library"
          disabled={locked}
          onClick={() => setConnecting((open) => !open)}
          size="sm"
          variant={connecting ? "outline" : "default"}
        >
          <IconPlus />
          接入
        </Button>
      }
      description="每位员工都在这些模型之一上回答，或者用部署默认模型——正因如此，开发者可以跑在一个模型上、它的审核员跑在另一个上。"
      title="模型"
    >
      {library.data && locked ? (
        <ConnectForm locked onDone={() => {}} />
      ) : connecting ? (
        <ConnectForm onDone={() => setConnecting(false)} />
      ) : null}
      <ZoneRows
        empty={models.length === 0}
        failure="读不到模型库"
        query={library}
      >
        {models.map((model, index) => (
          <Fragment key={model.id}>
            {index > 0 ? <Separator /> : null}
            <ModelRow model={model} queryClient={queryClient} />
          </Fragment>
        ))}
      </ZoneRows>
      {!library.isPending && !library.error && models.length === 0 ? (
        <ZoneEmpty
          icon={IconCube}
          description="每位员工都在用部署默认模型回答。接入一个模型，才能给某位员工配上它自己的模型。"
          title="还没有接入任何模型"
        />
      ) : null}
    </Zone>
  );
}

/**
 * The platform's own experience models (stories H1, K1), read-only.
 *
 * They are keyed and run by the platform, so nothing here edits them: a person sees which ones their
 * plan offers, how many of their coworkers answer on each, and which ones cannot be picked right now
 * because the deployment holds no key for them. Binding one is done on the coworker, like any model.
 */
function PlatformModelZone() {
  const library = useQuery(modelLibraryQueryOptions());
  const pool = library.data?.pool ?? [];
  return (
    <Zone
      first
      description="平台提供并托管密钥的共享模型，套餐内可直接给员工使用，不需要你自己的 key。"
      title="平台体验模型"
    >
      <ZoneRows
        empty={pool.length === 0}
        failure="读不到平台体验模型"
        query={library}
      >
        {pool.map((model, index) => (
          <Fragment key={model.id}>
            {index > 0 ? <Separator /> : null}
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconCloud />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{poolChoiceName(model)}</ItemTitle>
                <ItemDescription>
                  {model.available
                    ? `有 ${model.coworkers} 位员工在它上面回答`
                    : `暂不可用——平台还没有为它配置密钥（有 ${model.coworkers} 位员工绑定了它）`}
                </ItemDescription>
              </ItemContent>
            </Item>
          </Fragment>
        ))}
      </ZoneRows>
      {!library.isPending && !library.error && pool.length === 0 ? (
        <ZoneEmpty
          icon={IconCloud}
          description="你的套餐目前没有可用的平台体验模型。"
          title="暂无平台体验模型"
        />
      ) : null}
    </Zone>
  );
}

/**
 * The form a person connects a model of their own through.
 *
 * `locked` is the Free plan's view of it (K1): drawn whole, so it is plain what Pro unlocks, but
 * every field and the submit disabled, with the way to the plans page beside it.
 */
function ConnectForm({
  locked = false,
  onDone,
}: {
  locked?: boolean;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const library = useQuery(modelLibraryQueryOptions());
  const templates = library.data?.templates ?? [];
  const [provider, setProvider] = useState("");
  const [modelName, setModelName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const connect = useMutation(connectModelMutationOptions(queryClient));

  const template = templates.find((entry) => entry.id === provider);
  const ready = Boolean(provider && modelName.trim() && apiKey.trim());

  return (
    <form
      className={cn(CARD_FACE, "mt-4 flex flex-col gap-3 p-4")}
      onSubmit={(event) => {
        event.preventDefault();
        if (locked || !ready) return;
        connect.mutate(
          {
            provider,
            modelName: modelName.trim(),
            apiKey: apiKey.trim(),
            ...(template?.allowsBaseUrl && baseUrl.trim()
              ? { baseUrl: baseUrl.trim() }
              : {}),
          },
          { onSuccess: onDone },
        );
      }}
    >
      {locked ? (
        <p className="text-sm" role="note">
          免费版只能使用平台体验模型。
          <Link className="underline" to="/settings/plans">
            升级 Pro 解锁自定义 key
          </Link>
        </p>
      ) : null}
      <fieldset className="flex flex-col gap-3" disabled={locked}>
        <legend className="font-bold text-[14px]">接入一个模型</legend>
        <Select
          disabled={locked}
          // The label map, so the closed trigger names the provider rather than its slug.
          items={Object.fromEntries(
            templates.map((entry) => [
              entry.id,
              PROVIDER_NAMES[entry.id] ?? entry.label,
            ]),
          )}
          onValueChange={(value) => setProvider(value ?? "")}
          value={provider}
        >
          <SelectTrigger className="w-56">
            <SelectValue placeholder="服务商" />
          </SelectTrigger>
          <SelectContent>
            {templates.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {PROVIDER_NAMES[entry.id] ?? entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          disabled={locked}
          onChange={(event) => setModelName(event.target.value)}
          placeholder="模型名，例如 gpt-6"
          value={modelName}
        />
        {template?.allowsBaseUrl ? (
          <Input
            disabled={locked}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="接口地址，例如 https://llm.internal/v1"
            value={baseUrl}
          />
        ) : null}
        <Input
          disabled={locked}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="API 密钥"
          type="password"
          value={apiKey}
        />
        <p className="text-muted-foreground text-xs">
          密钥在写入时加密，之后不会再显示。
        </p>
        {connect.error ? (
          <p className="text-destructive text-sm" role="alert">
            {connect.error.message}
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button
            disabled={locked || connect.isPending || !ready}
            size="sm"
            type="submit"
          >
            {connect.isPending ? "正在接入…" : "接入"}
          </Button>
          {locked ? null : (
            <Button
              disabled={connect.isPending}
              onClick={onDone}
              size="sm"
              type="button"
              variant="outline"
            >
              取消
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function ModelRow({
  model,
  queryClient,
}: {
  model: ConnectedModel;
  queryClient: ReturnType<typeof useQueryClient>;
}) {
  const toggle = useMutation(setModelEnabledMutationOptions(queryClient));
  const test = useMutation(testModelMutationOptions(queryClient));
  const remove = useMutation(deleteModelMutationOptions(queryClient));
  const references = useMutation(modelReferencesMutationOptions());
  const [listed, setListed] = useState<string[] | null>(null);
  const failure = [
    test.error,
    remove.error,
    references.error,
    toggle.error,
  ].find((error): error is Error => error instanceof Error);
  const message = failure?.message ?? (failure ? "这件事没能完成。" : null);
  /*
   * 结果以服务器记下的为准：测完重读模型库就有新的 `lastTest`。不带这个字段的旧服务器，退回这一次测试的回答。
   */
  const tested = modelTestLine(
    model.lastTest !== undefined
      ? model.lastTest
      : test.data
        ? { ok: test.data.ok, status: null, reason: test.data.error ?? null }
        : null,
  );

  return (
    <Item size="sm">
      <ItemMedia variant="icon">
        <IconCube />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle>{modelChoiceName(model)}</ItemTitle>
        <ItemDescription className="line-clamp-none">
          {model.enabled
            ? `有 ${model.coworkers} 位员工在它上面回答`
            : "已停用——绑定到它的员工都改用部署默认模型回答"}
          <span
            className={cn(
              "block",
              tested.tone === "blocked" ? "text-destructive" : null,
            )}
            data-slot="model-test"
          >
            {tested.text}
          </span>
          {tested.detail ? (
            <span className="block">{tested.detail}</span>
          ) : null}
          {listed?.length ? (
            <span className="block">{listed.join(", ")}</span>
          ) : null}
          {message ? (
            <span className="block text-destructive">{message}</span>
          ) : null}
        </ItemDescription>
        <ContextWindowField model={model} queryClient={queryClient} />
      </ItemContent>
      <ItemActions className="flex-wrap justify-end">
        <Button
          disabled={test.isPending}
          onClick={() => test.mutate(model.id)}
          size="sm"
          variant="outline"
        >
          {test.isPending
            ? "正在测试…"
            : tested.next?.action === "retest"
              ? tested.next.label
              : "测试"}
        </Button>
        <Button
          disabled={toggle.isPending}
          onClick={() =>
            toggle.mutate({ id: model.id, enabled: !model.enabled })
          }
          size="sm"
          variant="outline"
        >
          {model.enabled ? "停用" : "启用"}
        </Button>
        {model.coworkers > 0 ? (
          /*
           * Blocked rather than merely warned. Deleting unbinds these coworkers and they start
           * answering on the deployment's model — a change nobody reads off a toast — so the person is
           * made to see which ones first, and go rebind them if that was not the intent.
           */
          <Button
            disabled={references.isPending}
            onClick={() =>
              references.mutate(model.id, {
                onSuccess: (body) =>
                  setListed(body.coworkers.map((c) => c.name)),
              })
            }
            size="sm"
            variant="outline"
          >
            {references.isPending ? "正在加载…" : "使用中——查看"}
          </Button>
        ) : (
          <Button
            disabled={remove.isPending}
            onClick={() => remove.mutate(model.id)}
            size="sm"
            variant="outline"
          >
            {remove.isPending ? "正在移除…" : "移除"}
          </Button>
        )}
      </ItemActions>
    </Item>
  );
}

/**
 * 「上下文长度」：对话侧栏拿它算「已使用 %」和什么时候自动压缩。接入时从模型目录预填，这里能改；
 * 留空保存就是不知道（侧栏只写已用数，也不自动压缩）。
 */
function ContextWindowField({
  model,
  queryClient,
}: {
  model: ConnectedModel;
  queryClient: ReturnType<typeof useQueryClient>;
}) {
  const save = useMutation(setModelContextWindowMutationOptions(queryClient));
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const fieldId = useId();
  const current = model.contextWindow ?? null;
  if (!editing)
    return (
      <div className="flex items-center gap-2 text-muted-foreground text-sm">
        <span>上下文长度 {current ? formatTokens(current) : "未设置"}</span>
        <Button
          aria-label="改上下文长度"
          onClick={() => {
            setDraft(current ? String(current) : "");
            setInvalid(false);
            save.reset();
            setEditing(true);
          }}
          size="sm"
          variant="ghost"
        >
          修改
        </Button>
      </div>
    );
  return (
    <form
      className="flex flex-wrap items-center gap-2 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        const text = draft.trim();
        const value = text === "" ? null : Number(text);
        if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
          setInvalid(true);
          return;
        }
        save.mutate(
          { id: model.id, contextWindow: value },
          { onSuccess: () => setEditing(false) },
        );
      }}
    >
      <label htmlFor={fieldId}>上下文长度（token）</label>
      <Input
        className="h-8 w-32"
        id={fieldId}
        inputMode="numeric"
        min={1}
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(false);
        }}
        placeholder="不知道就留空"
        step={1}
        type="number"
        value={draft}
      />
      <Button disabled={save.isPending} size="sm" type="submit">
        {save.isPending ? "正在保存…" : "保存"}
      </Button>
      <Button
        onClick={() => setEditing(false)}
        size="sm"
        type="button"
        variant="outline"
      >
        取消
      </Button>
      {invalid || save.error ? (
        <span className="basis-full text-destructive">
          {invalid
            ? "填一个正整数，或留空表示不知道。"
            : (save.error?.message ?? "没能保存。")}
        </span>
      ) : null}
    </form>
  );
}
