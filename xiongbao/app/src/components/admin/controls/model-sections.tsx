import {
  IconBrain,
  IconChartBar,
  IconChevronRight,
  IconCloud,
  IconCube,
  IconKey,
  IconSearch,
  IconShieldLock,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { HarnessMark } from "@/components/agents/harness-mark";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogBody,
  DialogContent,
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
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { setEnterpriseSettingMutationOptions } from "@/lib/enterprise/mutations";
import {
  enterpriseOverviewQueryOptions,
  modelUsageQueryOptions,
} from "@/lib/enterprise/queries";
import { markFor } from "@/lib/marks";
import { effortLabel } from "@/lib/models/effort";
import {
  type AvailableModels,
  availableModelsQueryOptions,
  type ModelOption,
  type ModelSource,
} from "@/lib/models/queries";

/** Who serves the models, by the name an admin knows it by. */
const SOURCE_NAMES: Record<ModelSource, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  xai: "xAI",
  gateway: "兼容 OpenAI 的接口",
  chatgpt: "ChatGPT 订阅",
  claude: "Claude 订阅",
};

/**
 * The mark that stands beside a source, from `shared/marks`. A Claude plan is Claude's own; a
 * ChatGPT plan is OpenAI's, whose mark ChatGPT itself uses. An endpoint is nobody's, so that row
 * gets a plain icon. Nothing is drawn to stand in for a missing mark.
 */
const SOURCE_VENDORS: Partial<Record<ModelSource, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  xai: "xai",
  chatgpt: "openai",
  claude: "claude",
};

/**
 * 员工与模型 › ★ 团队的模型（`#team-models`，N28–N31）：员工的模型由哪个提供方提供、大家在对话里能挑哪些
 * 模型、唯一的白名单开关「只用允许的模型」和允许的模型，以及最近 30 天的用量。原来是管理 › 模型提供方一页，
 * 企业管控里那份重复的白名单和用量已删（O11–O13）。
 *
 * 一个人在自己电脑上用（`exposure: "all"`）时提供方列出的模型都能挑，没有可允许的，所以不画白名单，用量也
 * 不提被拒的运行。团队从管理员在这里允许的模型里挑。
 */
export function TeamModelsSection() {
  return (
    <SettingsSection
      audience={{ who: "team-admin", edition: "team" }}
      description="查看员工的模型由哪个提供方提供，并选择大家可以挑选哪些模型。所有改动都会记入审计。"
      id="team-models"
      title="团队的模型"
    >
      <TeamModelsParts />
    </SettingsSection>
  );
}

/** 只在节画出来以后才读：成员和个人版不碰管理员的接口。 */
function TeamModelsParts() {
  const available = useQuery(availableModelsQueryOptions());
  const team = available.data?.exposure === "allowed";
  return (
    <>
      <ProviderSection />
      <ModelChoiceSection />
      {team ? <ModelAllowlistSection /> : null}
      <ModelUsageSection team={team} />
    </>
  );
}

/**
 * 团队的模型里的一块：小标题、一句说明、内容。间距照电脑与设备「团队的电脑」的小标题：第一块紧跟节的描述
 * （16px），之后每块隔开 48px，眼睛不会把两件不相干的事连成一片。
 */
function Part({
  title,
  description,
  first = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  first?: boolean;
  children?: ReactNode;
}) {
  return (
    <div>
      <h3
        className={
          first ? "mt-4 font-medium text-sm" : "mt-12 font-medium text-sm"
        }
      >
        {title}
      </h3>
      {description ? (
        <p className="mt-1 text-pretty text-muted-foreground text-sm leading-relaxed">
          {description}
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** 读不到这一块要的东西时，就在这一块里说。 */
function PartError({ children }: { children: ReactNode }) {
  return (
    <p className="mt-4 text-destructive text-sm" role="alert">
      {children}
    </p>
  );
}

/**
 * 提供方（今天的「已连接」）：内置员工的模型由谁提供。今天只有一个，读自部署配置；部署能接多个时一个一行。
 */
export function ProviderSection() {
  const available = useQuery(availableModelsQueryOptions());
  return (
    <Part
      description="内置员工和部署时选定的框架，都运行在这个提供方的模型上。"
      first
      title="提供方"
    >
      {available.isPending ? null : available.error ? (
        <PartError>读不到提供方。请刷新页面。</PartError>
      ) : (
        <ProviderRow data={available.data} />
      )}
    </Part>
  );
}

function ProviderRow({ data }: { data: AvailableModels }) {
  const name = SOURCE_NAMES[data.source] ?? data.source;
  const vendor = SOURCE_VENDORS[data.source];
  return (
    <PageRows>
      <Item size="sm">
        {vendor && markFor(vendor) ? (
          <ItemMedia>
            <HarnessMark id={vendor} name={name} />
          </ItemMedia>
        ) : (
          <ItemMedia variant="icon">
            <IconCloud />
          </ItemMedia>
        )}
        <ItemContent>
          <ItemTitle>{name}</ItemTitle>
          <ItemDescription>
            {data.listed
              ? `默认 ${data.default} · 列出了 ${data.models.length} 个模型`
              : `默认 ${data.default} · 读不到它的模型列表`}
          </ItemDescription>
        </ItemContent>
      </Item>
    </PageRows>
  );
}

/**
 * 对话中可选的模型：一个人用时是提供方列出的全部；团队里是下面允许的模型，一个都没允许之前只有默认模型。
 * 没有开关：允许了什么就是什么。
 */
export function ModelChoiceSection() {
  const available = useQuery(availableModelsQueryOptions());
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const listing = available.data;
  return (
    <Part
      description={
        !listing
          ? "大家在每段对话里可以挑选哪些模型。"
          : listing.exposure === "all"
            ? `大家在每段对话里可以挑选提供方列出的任意模型及其思考强度。没人另选之前，员工都用 ${listing.default}。`
            : `大家在每段对话里从你在下面允许的模型中挑选，并选择思考强度。你允许任何模型之前，所有对话都用 ${listing.default}。`
      }
      title="对话中可选的模型"
    >
      {overview.isPending || !listing ? null : overview.error ||
        !overview.data?.settings ? (
        <PartError>读不到这些设置。请刷新页面。</PartError>
      ) : (
        <ChoiceRow
          allowlist={overview.data.settings.modelAllowlist.models}
          listing={listing}
        />
      )}
    </Part>
  );
}

function ChoiceRow({
  allowlist,
  listing,
}: {
  allowlist: readonly string[];
  listing: AvailableModels;
}) {
  const allowed = allowlist.filter((name) =>
    listing.models.some((model) => `${listing.provider}/${model.id}` === name),
  ).length;
  return (
    <PageRows>
      <Item size="sm">
        <ItemMedia variant="icon">
          <IconBrain />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>
            {listing.exposure === "all"
              ? "所有列出的模型"
              : allowed === 0
                ? "还没有允许任何模型"
                : `已允许 ${allowed} 个模型`}
          </ItemTitle>
          <ItemDescription>
            {listing.exposure === "all"
              ? `${listing.models.length} 个模型，随提供方的列表保持更新。`
              : allowed === 0
                ? "大家看不到模型选择器。在下面允许一些模型，就能提供给大家。"
                : "大家会在输入框的模型选择器里看到它们和默认模型。"}
          </ItemDescription>
        </ItemContent>
      </Item>
    </PageRows>
  );
}

/** What the allowed-models row says: the models themselves, the first few by name. */
export function allowedSummary(models: readonly string[]): string {
  if (models.length === 0) return "未列出任何模型";
  if (models.length <= 3) return models.join("、");
  return `${models.slice(0, 3).join("、")}等另外 ${models.length - 3} 个`;
}

/**
 * 允许的模型：唯一的白名单开关「只用允许的模型」（`enterprise.modelAllowlist`），和打开对话框挑模型的那一行。
 * 那一行写 `modelAllowlist.models`，带 `enterprise.modelAllowlist.models`（见 `setting-keys.ts`）。
 */
export function ModelAllowlistSection() {
  const queryClient = useQueryClient();
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const setSetting = useMutation(
    setEnterpriseSettingMutationOptions(queryClient),
  );
  const [open, setOpen] = useState(false);
  const data = overview.data;
  return (
    <Part
      description="大家在每段对话里可以挑选的模型。打开「只用允许的模型」后，用其他模型的员工会在运行前被拒绝，远程员工自己的模型也会被检查。"
      title="允许的模型"
    >
      {overview.isPending ? null : overview.error || !data?.settings ? (
        <PartError>读不到这些设置。请刷新页面。</PartError>
      ) : (
        <>
          {setSetting.error ? (
            <PartError>{setSetting.error.message}</PartError>
          ) : null}
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconShieldLock />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>只用允许的模型</ItemTitle>
                <ItemDescription>
                  {data.settings.modelAllowlist.enabled
                    ? "员工只能用下面列出的模型运行。"
                    : "已关闭。用其他模型运行（包括远程员工自己的模型）不会被拒绝。"}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  aria-label="只用允许的模型"
                  checked={data.settings.modelAllowlist.enabled}
                  data-setting-key="enterprise.modelAllowlist"
                  disabled={setSetting.isPending}
                  onCheckedChange={(enabled) =>
                    setSetting.mutate({
                      key: "modelAllowlist",
                      value: { ...data.settings.modelAllowlist, enabled },
                    })
                  }
                />
              </ItemActions>
            </Item>
            <Separator />
            <Item
              data-setting-key="enterprise.modelAllowlist.models"
              render={<button onClick={() => setOpen(true)} type="button" />}
              size="sm"
            >
              <ItemMedia variant="icon">
                <IconKey />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>允许的模型</ItemTitle>
                <ItemDescription>
                  {allowedSummary(data.settings.modelAllowlist.models)}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <IconChevronRight className="size-4 text-muted-foreground" />
              </ItemActions>
            </Item>
          </PageRows>
          {/* A fresh draft on each open, from the latest saved allowlist. */}
          {open ? (
            <AllowedModelsDialog
              builtInModel={data.builtInModel}
              initial={data.settings.modelAllowlist.models}
              onClose={() => setOpen(false)}
              onSave={(models) =>
                setSetting.mutate({
                  key: "modelAllowlist",
                  value: { ...data.settings.modelAllowlist, models },
                })
              }
              open
            />
          ) : null}
        </>
      )}
    </Part>
  );
}

/** `provider/model`, the spelling the allowlist and the usage view share. */
const FULL_NAME = /^[^\s/]+\/\S+$/;

/**
 * Pick the allowed models from what the provider or gateway lists, newest first, with the
 * deployment's own model marked. A model the listing does not have (a remote Bot's own, say) is
 * added by its full name and listed with the rest.
 */
export function AllowedModelsDialog({
  open,
  initial,
  builtInModel,
  onSave,
  onClose,
}: {
  open: boolean;
  /** As stored: `provider/model`. */
  initial: readonly string[];
  /** The deployment's model, as `provider/model`. */
  builtInModel: string | null;
  onSave: (models: string[]) => void;
  onClose: () => void;
}) {
  const available = useQuery({
    ...availableModelsQueryOptions(),
    enabled: open,
  });
  const [selected, setSelected] = useState<string[]>([...initial]);
  const [search, setSearch] = useState("");
  const [other, setOther] = useState("");

  const listed: { name: string; label: string; model?: ModelOption }[] = (
    available.data?.models ?? []
  ).map((model) => ({
    name: `${available.data?.provider}/${model.id}`,
    label: model.label,
    model,
  }));
  const listedNames = new Set(listed.map((model) => model.name));
  // The default as the list says it today: the operator's model, or the middle of the line.
  const defaultName = available.data
    ? `${available.data.provider}/${available.data.default}`
    : builtInModel;
  // Saved models the listing no longer (or never) had, so they can still be seen and removed.
  const extra: { name: string; label: string; model?: ModelOption }[] = selected
    .filter((name) => !listedNames.has(name))
    .map((name) => ({ name, label: name }));
  const needle = search.trim().toLowerCase();
  const rows = [...extra, ...listed].filter(
    (model) =>
      !needle ||
      model.label.toLowerCase().includes(needle) ||
      model.name.toLowerCase().includes(needle),
  );
  const toggle = (name: string, on: boolean) =>
    setSelected((current) =>
      on
        ? [...current.filter((entry) => entry !== name), name]
        : current.filter((entry) => entry !== name),
    );
  const otherName = other.trim();
  const otherValid = FULL_NAME.test(otherName);

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      open={open}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>允许的模型</DialogTitle>
        </DialogHeader>
        <DialogBody className="mt-4 flex flex-col gap-3 overflow-y-auto">
          <Input
            aria-label="搜索模型"
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索模型"
            value={search}
          />
          {available.isPending ? null : available.error ? (
            <p className="text-destructive text-sm" role="alert">
              {available.error.message}
            </p>
          ) : !available.data.listed ? (
            <p className="text-muted-foreground text-sm">
              读不到提供方的模型列表，所以只列出了已配置的那个。其他模型请按完整名称添加。
            </p>
          ) : null}
          {rows.length === 0 ? (
            <PageEmpty icon={IconSearch} title="没有匹配的模型" />
          ) : (
            <div className="flex flex-col gap-px">
              {rows.map((model) => (
                <Item key={model.name} size="sm" variant="muted">
                  {/* The same mark the composer's picker draws, or its plain model icon. */}
                  <ItemMedia>
                    {model.model?.vendor && markFor(model.model.vendor) ? (
                      <HarnessMark
                        className="size-4"
                        id={model.model.vendor}
                        name={model.label}
                      />
                    ) : (
                      <IconCube
                        aria-hidden
                        className="size-4 text-muted-foreground"
                      />
                    )}
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{model.label}</ItemTitle>
                    <ItemDescription className="text-xs">
                      <span className="font-mono">{model.name}</span>
                      {model.name === defaultName ? " · 默认" : ""}
                      {model.model?.efforts?.length
                        ? ` · 思考强度：${model.model.efforts.map(effortLabel).join("、")}`
                        : ""}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Checkbox
                      aria-label={`允许 ${model.label}`}
                      checked={selected.includes(model.name)}
                      onCheckedChange={(checked) =>
                        toggle(model.name, checked === true)
                      }
                    />
                  </ItemActions>
                </Item>
              ))}
            </div>
          )}
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!otherValid) return;
              toggle(otherName, true);
              setOther("");
            }}
          >
            <Input
              aria-label="其他模型"
              className="font-mono text-xs"
              onChange={(event) => setOther(event.target.value)}
              placeholder="未列出的模型，格式为 提供方/模型"
              value={other}
            />
            <Button
              disabled={!otherValid}
              size="sm"
              type="submit"
              variant="outline"
            >
              添加
            </Button>
          </form>
          {defaultName && !selected.includes(defaultName) ? (
            <p className="text-muted-foreground text-xs">
              {defaultName}{" "}
              是默认模型，会一直提供。打开「只用允许的模型」后，除非你允许它，用它的内置员工会被拒绝。
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" type="button" variant="outline">
            取消
          </Button>
          <Button
            onClick={() => {
              onSave(selected);
              onClose();
            }}
            size="sm"
            type="button"
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 一个模型名从哪来，写成中文；没列出的值照服务器写的显示。 */
const USAGE_SOURCES: Record<string, string> = {
  configured: "部署配置",
  observed: "运行中报出",
  unknown: "来源未知",
};

/**
 * 用量：最近 30 天里员工在每个模型上运行了多少次。只有团队有允许的模型，所以只对团队说被拒的运行也算在里面。
 */
export function ModelUsageSection({ team }: { team: boolean }) {
  const usage = useQuery(modelUsageQueryOptions(30));
  // 一个不带 `summary` 的回答按「最近没有运行」画，不让整页跟着崩。
  const summary = usage.data?.summary ?? [];
  return (
    <Part
      description={
        team
          ? "最近 30 天里每个模型的运行次数，包括被允许列表拒绝的运行。"
          : "最近 30 天里每个模型的运行次数。"
      }
      title="用量"
    >
      {usage.isPending ? null : usage.error ? (
        <PartError>读不到模型用量。请刷新页面。</PartError>
      ) : summary.length === 0 ? (
        <PageEmpty icon={IconChartBar} title="最近没有运行">
          员工回复后，运行记录会出现在这里。
        </PageEmpty>
      ) : (
        <PageRows>
          {summary.map((row, index) => (
            <div key={`${row.model}-${row.source}`}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconChartBar />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{row.model}</ItemTitle>
                  <ItemDescription>
                    {row.people} 人运行了 {row.runs} 次
                    {row.refused > 0
                      ? ` · ${row.refused} 次不在允许列表中`
                      : ""}{" "}
                    · {USAGE_SOURCES[row.source] ?? row.source}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <span className="text-muted-foreground text-sm">
                    {new Date(row.lastUsedAt).toLocaleDateString("zh-CN")}
                  </span>
                </ItemActions>
              </Item>
            </div>
          ))}
        </PageRows>
      )}
    </Part>
  );
}
