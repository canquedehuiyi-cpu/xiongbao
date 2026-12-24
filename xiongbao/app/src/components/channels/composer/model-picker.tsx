import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import {
  IconCheck,
  IconChevronDown,
  IconCpu,
  IconCube,
  IconLock,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ComponentProps, useMemo, useRef, useState } from "react";
import { HarnessMark } from "@/components/agents/harness-mark";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
} from "@/components/ui/combobox";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { AgentProfile } from "@/lib/agents/queries";
import {
  type AgentReadiness,
  agentReadinessQueryOptions,
} from "@/lib/agents/readiness";
import { markFor } from "@/lib/marks";
import {
  effortLabel,
  type ModelPick,
  shownEffort,
  switchModel,
  thinks,
} from "@/lib/models/effort";
import {
  type ModelCatalogue,
  type ModelLibrary,
  type ModelOption,
  modelLibraryQueryOptions,
} from "@/lib/models/queries";
import { cn } from "@/lib/utils";

/** One row of the popup: a model, or a thinking effort for the model in use. */
type Choice =
  | { kind: "model"; model: ModelOption }
  | {
      kind: "effort";
      /** Null is the model's own default, offered as its own row when nobody knows what it is. */
      effort: string | null;
      label: string;
    };

type ChoiceGroup = { value: "models" | "thinking"; items: Choice[] };

const sameChoice = (a: Choice, b: Choice) =>
  a.kind === "model"
    ? b.kind === "model" && a.model.id === b.model.id
    : b.kind === "effort" && a.effort === b.effort;

/**
 * The word beside XiongBao's own model, and beside a model's own effort: quiet text at the row's end,
 * in one style on every row, so it reads on the highlighted row too (a filled tag once matched the
 * highlight and vanished). The row's own right padding keeps it clear of the check.
 */
function DefaultTag() {
  return (
    <span className="ml-auto shrink-0 pr-5 text-muted-foreground text-xs">
      默认
    </span>
  );
}

/**
 * A model's mark, or a plain model icon where its maker has none vendored (a gateway's own alias,
 * such as `fast`), so no row starts with an empty gap. The icon is the app's, never a stand-in
 * drawn for somebody's brand; see `shared/marks/README.md`.
 */
function ModelMark({ model }: { model: ModelOption }) {
  return markFor(model.vendor) ? (
    <HarnessMark
      className="size-3.5"
      id={model.vendor ?? null}
      name={model.label}
    />
  ) : (
    <IconCube aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
  );
}

/**
 * The model a conversation's Bot answers on, and how hard it thinks, picked in the composer.
 *
 * A quiet icon button in the controls row, a CPU and a chevron, rather than the model's mark and
 * name: the row has the send and dictation controls to fit, and a name of any length crowded them.
 * The tooltip and the button's accessible name say the model and its effort ("GPT-6.1 Terra ·
 * High"). The popup is searchable, because a provider's own list runs to dozens,
 * newest first as the server sends it, with XiongBao's own model marked.
 *
 * TWO COLUMNS, ONE LIST, as T3 Code lays it out: the search and the models on the left, and the
 * model in use's efforts in a "Thinking" column on the right. A listbox option cannot hold a second
 * control, so the efforts are a second group of the same listbox, placed beside the models by the
 * popup's grid (the list itself is `display: contents`). One list means one keyboard model: the
 * arrows run from the models into the efforts and Enter picks either, and a screen reader hears the
 * efforts as options in a labelled group. The models scroll on their own; the efforts stay put, and
 * stay while a search is typed, since a search only ever looks for a model. A model that takes no
 * effort has no column, and the popup is one column wide.
 *
 * Renders nothing when there is nothing to pick: a plan, a provider that could not be read, or an
 * allowlist that leaves one model.
 */
export function ModelPicker({
  catalogue,
  value,
  onChange,
  disabled,
  saving,
  className,
}: {
  catalogue: ModelCatalogue | undefined;
  value: ModelPick | undefined;
  onChange: (pick: ModelPick) => void;
  disabled?: boolean;
  /** A pick is being saved: the picker shows it and holds still until the save settles. */
  saving?: boolean;
  className?: string;
}) {
  if (!catalogue?.choosable || !value) return null;
  const selected =
    catalogue.models.find((model) => model.id === value.model) ??
    catalogue.models.find((model) => model.id === catalogue.default);
  if (!selected) return null;
  return (
    <Picker
      catalogue={catalogue}
      className={className}
      disabled={disabled || saving}
      effort={value.model === selected.id ? value.effort : null}
      onChange={onChange}
      selected={selected}
    />
  );
}

function Picker({
  catalogue,
  selected,
  effort,
  onChange,
  disabled,
  className,
}: {
  catalogue: ModelCatalogue;
  selected: ModelOption;
  effort: string | null;
  onChange: (pick: ModelPick) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { contains } = ComboboxPrimitive.useFilter();
  /** What is typed in the search, to say when no model matches: the efforts always do. */
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  /*
   * PICKING A MODEL LEAVES THE POPUP OPEN when that model thinks, so its efforts can be chosen next
   * in the column beside it; picking an effort is the last step and closes it. Set when a model is
   * picked and read by the close that the same press asks for.
   */
  const stayOpen = useRef(false);
  const current: Choice = useMemo(
    () => ({ kind: "model", model: selected }),
    [selected],
  );
  /** The effort the model will run at, chosen or its own: the row that carries the check. */
  const running = shownEffort(selected, effort) ?? null;
  const groups = useMemo((): ChoiceGroup[] => {
    const models: ChoiceGroup = {
      value: "models",
      items: catalogue.models.map((model) => ({ kind: "model", model })),
    };
    if (!thinks(selected)) return [models];
    const efforts: Choice[] = (selected.efforts ?? []).map((level) => ({
      kind: "effort",
      effort: level,
      label: effortLabel(level),
    }));
    // A provider that does not say which effort is its default still has one: offer it by name.
    if (!selected.defaultEffort)
      efforts.unshift({ kind: "effort", effort: null, label: "默认" });
    return [models, { value: "thinking", items: efforts }];
  }, [catalogue.models, selected]);

  const matches = (model: ModelOption, typed: string) =>
    contains(model.label, typed) || contains(model.id, typed);
  const noModels =
    query.trim() !== "" &&
    !catalogue.models.some((model) => matches(model, query));
  const twoColumns = groups.length > 1;

  const effortText = running ? effortLabel(running) : null;
  const shown = effortText
    ? `${selected.label} · ${effortText}`
    : selected.label;

  return (
    <Combobox<Choice>
      disabled={disabled}
      // A search looks for a model; the efforts belong to the model in use and stay in their column.
      filter={(choice, typed) =>
        choice.kind === "effort" || matches(choice.model, typed)
      }
      isItemEqualToValue={sameChoice}
      items={groups}
      itemToStringLabel={(choice) =>
        choice.kind === "model" ? choice.model.label : choice.label
      }
      onInputValueChange={setQuery}
      onOpenChange={(next, details) => {
        const keep =
          !next && stayOpen.current && details.reason === "item-press";
        stayOpen.current = false;
        if (!keep) setOpen(next);
      }}
      onValueChange={(choice) => {
        if (!choice) return;
        stayOpen.current = choice.kind === "model" && thinks(choice.model);
        onChange(
          choice.kind === "model"
            ? switchModel({ model: selected.id, effort }, choice.model)
            : { model: selected.id, effort: choice.effort },
        );
      }}
      open={open}
      value={current}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            /*
             * Base UI's trigger rather than `ComboboxTrigger`, which draws its own larger chevron:
             * this one is a ghost button like its neighbours in the row.
             */
            <ComboboxPrimitive.Trigger
              aria-label={
                effortText
                  ? `模型：${selected.label}，思考强度：${effortText}`
                  : `模型：${selected.label}`
              }
              className={cn(
                "h-8 shrink-0 gap-1 px-2 font-normal text-muted-foreground",
                className,
              )}
              data-slot="composer-model"
              render={<Button size="sm" type="button" variant="ghost" />}
              nativeButton
            >
              <IconCpu aria-hidden className="size-4 shrink-0" />
              <IconChevronDown aria-hidden className="size-3.5 shrink-0" />
            </ComboboxPrimitive.Trigger>
          }
        />
        <TooltipContent side="top">{shown}</TooltipContent>
      </Tooltip>
      <ComboboxContent
        align="start"
        className={cn(
          // A grid: the search over the models on the left, the efforts down the right.
          "grid grid-rows-[auto_minmax(0,1fr)] *:data-[slot=input-group]:m-2 *:data-[slot=input-group]:mb-1",
          twoColumns
            ? "w-[30rem] grid-cols-[minmax(0,1fr)_11rem]"
            : "w-72 grid-cols-1",
        )}
        side="top"
        sideOffset={8}
      >
        <ComboboxInput
          className="col-start-1 row-start-1"
          placeholder="搜索模型"
          showTrigger={false}
        />
        {noModels ? (
          <p className="col-start-1 row-start-2 px-3 py-6 text-center text-muted-foreground text-sm">
            没有匹配的模型。
          </p>
        ) : null}
        <ComboboxList className="contents">
          {(group: ChoiceGroup) =>
            group.value === "models" ? (
              <ComboboxGroup
                aria-label="模型"
                className="no-scrollbar col-start-1 row-start-2 max-h-[min(20rem,calc(var(--available-height)-4rem))] min-h-0 scroll-py-1 overflow-y-auto overscroll-contain p-1.5 pt-0.5"
                items={group.items}
                key="models"
              >
                <ComboboxCollection>
                  {(choice: Choice) =>
                    choice.kind === "model" ? (
                      <ComboboxItem
                        // `pl` only: the item keeps its own right padding, where the check sits.
                        className="h-9 gap-2.5 pl-2.5"
                        key={choice.model.id}
                        value={choice}
                      >
                        <ModelMark model={choice.model} />
                        <span className="min-w-0 truncate">
                          {choice.model.label}
                        </span>
                        {choice.model.id === catalogue.default ? (
                          <DefaultTag />
                        ) : null}
                      </ComboboxItem>
                    ) : null
                  }
                </ComboboxCollection>
              </ComboboxGroup>
            ) : (
              <ComboboxGroup
                className="col-start-2 row-span-2 row-start-1 min-h-0 overflow-y-auto border-l p-1.5"
                items={group.items}
                key="thinking"
              >
                {/*
                 * Headed with the model it belongs to, as the column beside a list of models. The
                 * name sits outside the label, so the group is still called "Thinking".
                 */}
                <div className="flex h-10 items-center gap-2 px-2.5">
                  <ComboboxLabel className="p-0">思考强度</ComboboxLabel>
                  <span
                    aria-hidden
                    className="ml-auto min-w-0 truncate text-muted-foreground text-xs"
                  >
                    {selected.label}
                  </span>
                </div>
                <ComboboxCollection>
                  {(choice: Choice) =>
                    choice.kind === "effort" ? (
                      <ComboboxItem
                        // The combobox's own value is the model, so an effort says itself whether
                        // it is the one in use, and draws its own check where the model's sits.
                        aria-selected={choice.effort === running}
                        className="h-9 pl-2.5"
                        key={choice.effort ?? "default"}
                        value={choice}
                      >
                        <span className="min-w-0 truncate">{choice.label}</span>
                        {choice.effort !== null &&
                        choice.effort === selected.defaultEffort ? (
                          <DefaultTag />
                        ) : null}
                        {choice.effort === running ? (
                          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
                            <IconCheck />
                          </span>
                        ) : null}
                      </ComboboxItem>
                    ) : null
                  }
                </ComboboxCollection>
              </ComboboxGroup>
            )
          }
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

/**
 * 员工绑定的模型：员工设置里选了部署的某个模型、绑了模型库条目或平台体验模型时，服务器照用绑定的，不看这次对话选的（`server/src/copilot.ts`
 * 的 `bindingFor`）。读 readiness：来源是这三种、模型名读得到时就是绑定的那一个；其余为 null，照旧让人选。
 */
export function boundModelOf(
  readiness: AgentReadiness | undefined,
): string | null {
  if (readiness?.kind !== "built_in" || !readiness.model) return null;
  return readiness.source === "deployment_model" ||
    readiness.source === "model_library" ||
    readiness.source === "platform_pool"
    ? readiness.model
    : null;
}

/**
 * 发送区的模型：员工绑定了模型时只读显示模型名，改要去员工设置（能管这位员工的人点它就去）；没绑定时是
 * {@link ModelPicker}。员工资料里写着绑了（`modelRef` / `platformModelRef` / `deploymentModel`）才读 readiness 确认绑定还有效、拿模型名；
 * 读的时候什么都不画，免得先画一个选了也不算数的选择器。读不到就照旧让人选。
 */
export function ComposerModel({
  agent,
  boundLabel,
  ...picker
}: {
  /** 收件员工；没有（群组、还没选人）就只是选择器。 */
  agent: Pick<
    AgentProfile,
    "id" | "canManage" | "modelRef" | "platformModelRef" | "deploymentModel"
  > | null;
  /**
   * 绑定模型的显示名，调用方读得到时给（对话页读侧栏「环境」，见 `boundModelLabel`）。不给就到你的模型库里按
   * 员工绑定的那一行找；都找不到才写模型标识。
   */
  boundLabel?: string | null;
} & ComponentProps<typeof ModelPicker>) {
  const bindsModel = Boolean(
    agent?.modelRef || agent?.platformModelRef || agent?.deploymentModel,
  );
  const readiness = useQuery({
    ...agentReadinessQueryOptions(agent?.id ?? ""),
    enabled: agent !== null && bindsModel,
  });
  const bound = agent && bindsModel ? boundModelOf(readiness.data) : null;
  const library = useQuery({
    ...modelLibraryQueryOptions(),
    enabled: bound !== null && !boundLabel,
  });
  if (agent && bindsModel && readiness.isLoading) return null;
  if (agent && bound)
    return (
      <BoundModel
        agentId={agent.id}
        canManage={agent.canManage}
        model={boundLabel?.trim() || libraryLabel(library.data, agent) || bound}
        {...(picker.className ? { className: picker.className } : {})}
      />
    );
  return <ModelPicker {...picker} />;
}

/** 员工设置里选的部署模型的名字，或你的模型库里它绑定的那一行的显示名（`label`，空时用模型名）；库里没有（别人的员工）为 null。 */
function libraryLabel(
  library: ModelLibrary | undefined,
  agent: Pick<
    AgentProfile,
    "modelRef" | "platformModelRef" | "deploymentModel"
  >,
): string | null {
  if (agent.deploymentModel) return agent.deploymentModel;
  const row = agent.modelRef
    ? library?.models.find((model) => model.id === agent.modelRef)
    : agent.platformModelRef
      ? library?.pool.find((model) => model.id === agent.platformModelRef)
      : undefined;
  return row ? row.label?.trim() || row.modelName : null;
}

const BOUND_HINT = "这位员工在员工设置里绑定了模型，在这里不能改。";

function BoundModel({
  agentId,
  canManage,
  model,
  className,
}: {
  agentId: string;
  canManage: boolean;
  model: string;
  className?: string;
}) {
  const inner = (
    <>
      <IconCpu aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 truncate">{model}</span>
      <IconLock aria-hidden className="size-3 shrink-0" />
    </>
  );
  const classes = cn(
    "inline-flex h-8 min-w-0 max-w-48 items-center sm:max-w-72 gap-1 rounded-md px-2 text-muted-foreground text-xs",
    className,
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          canManage ? (
            <Link
              aria-label={`模型：${model}。${BOUND_HINT}去员工设置改`}
              className={cn(
                classes,
                "hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
              )}
              data-slot="composer-model-bound"
              params={{ agentId }}
              to="/bots/$agentId/setup"
            >
              {inner}
            </Link>
          ) : (
            <span className={classes} data-slot="composer-model-bound">
              <span className="sr-only">{`模型：${model}。${BOUND_HINT}`}</span>
              <span aria-hidden className="contents">
                {inner}
              </span>
            </span>
          )
        }
      />
      <TooltipContent side="top">
        {canManage ? `${BOUND_HINT}点一下去员工设置改。` : BOUND_HINT}
      </TooltipContent>
    </Tooltip>
  );
}
