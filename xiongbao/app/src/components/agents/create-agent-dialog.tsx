import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import useMeasure from "react-use-measure";
import { AbstractAvatar } from "@/components/agents/abstract-avatar";
import {
  IsolatedOption,
  type IsolationChoice,
} from "@/components/agents/new-bot-sheet";
import { TemplatePicker } from "@/components/roles/role-editor";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  Questionnaire,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireItem,
  QuestionnaireTitle,
} from "@/components/ui/questionnaire";
import { Textarea } from "@/components/ui/textarea";
import {
  type AgentFormValues,
  agentFormSchema,
  agentInputFrom,
  emptyAgentForm,
  randomAvatarSeed,
} from "@/lib/agents/form";
import { createAgentMutationOptions } from "@/lib/agents/mutations";
import {
  type AgentProfile,
  agentCapabilitiesQueryOptions,
  type ConnectionVerdict,
  testAgentConnection,
} from "@/lib/agents/queries";
import { agentReadinessQueryOptions } from "@/lib/agents/readiness";
import { isComposing } from "@/lib/composing";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { myCapabilitiesQueryOptions } from "@/lib/enterprise/queries";
import type { AnyRoleTemplate } from "@/lib/roles/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import {
  appStatusLine,
  MODEL_SOURCE_LABEL,
  modelStatusLine,
  type StatusLine,
  sourceLabel,
} from "@/lib/settings/status-words";
import { queryClient } from "@/query-client";

/**
 * Creating a coworker, one question at a time.
 *
 * A wizard rather than a form, because the answers are three different kinds of decision: what it is
 * called and who may see it, what it does, and where it works. The last one is where the paths split — a built-in
 * coworker needs nothing more, a managed one needs an endpoint — and a flat form showing endpoint
 * fields to everybody made the common case read like the hard one.
 *
 * 熊宝的新建入口只有这一个（员工页 `/bots?new=true`、新对话页），「独立运行」开关放在
 * 「它在哪里工作」这一步（M5b）：字段是 `POST /api/agents` 的 `isolated`。
 *
 * 设置整理 §5.7.2（T04）：名字和谁能看到它放在第一步最上面；角色在第二步，由模板预填；运行位置用任务语言
 * （「自己的云端工作区」「连接的电脑」，取值仍是 builtin / managed）。表单里没有模型，产品规则是建好后再选，
 * 所以建好以后不马上关，留在成功页：主按钮「选模型并开始对话」去员工设置，另外分两行写「已选模型」和
 * 「运行检查」（readiness 的词，`modelStatusLine`）。
 */
export function CreateAgentDialog({
  open,
  onClose,
  onCreated,
  setupHistory = "replace",
}: {
  open: boolean;
  onClose: () => void;
  /**
   * The new coworker's id, so the caller can open its page. With `setupHistory="push"`, a history
   * write made here has to be made synchronously: the push to its setup follows at once.
   */
  onCreated: (agentId: string) => void;
  /**
   * 成功页主按钮去员工设置时怎么跳，由调用方定。
   * - "replace"（默认，员工页）：顶掉打开向导的 `/bots?new=true`，从员工设置返回回到员工列表；不调 onCreated
   *   （员工页的 onCreated 自己也要跳，两次跳转会打架）。
   * - "push"（新对话页）：先调 onCreated 把新员工交给调用方（放进收件人），再新开一条历史，返回还能回到草稿。
   */
  setupHistory?: "replace" | "push";
}) {
  /*
   * 成功页上的员工已经建好了：从那里关掉对话框（「完成」、Esc、右上角的关闭）都按建好处理，交给调用方的
   * onCreated（员工页去它的页面，新对话页把它放进收件人）；还没建好时关掉就是 onClose。
   */
  const created = useRef<string | null>(null);
  const router = useRouter();
  const finish = () => {
    const agentId = created.current;
    created.current = null;
    if (agentId) onCreated(agentId);
    else onClose();
  };
  return (
    <Dialog onOpenChange={(next) => !next && finish()} open={open}>
      <DialogContent>
        {/* All wizard state lives below DialogContent, whose portal unmounts on close: dismissing
            the dialog mid-way discards the half-answered steps rather than pickling them. */}
        <CreateAgentWizard
          onClose={onClose}
          onCreated={(agentId) => {
            created.current = agentId;
          }}
          onDone={finish}
          onLeaveForSetup={() => {
            const agentId = created.current;
            created.current = null;
            if (!agentId || setupHistory !== "push") return;
            onCreated(agentId);
            /*
             * 浏览器里路由的历史写入先攒着，到微任务才交给浏览器；同一轮里先 replace 再 push，会合成一次 push，
             * 调用方刚写进当前这条的（新对话页的收件人）就丢了，返回时草稿里没有新员工（终审 #17）。先把它交出去，
             * 主按钮的 push 再另开一条。内存历史没有这一步。
             *
             * 约定：flush 只交得出已经排进历史的写入，所以调用方在 onCreated 里的 replace 必须同步排进去（前面
             * 不能有 await）。路由上一旦加了离开拦截（`useBlocker`），`history.replace` 要先等拦截器答复，写入会
             * 排到这次 flush 之后，这里就又会被合成一次 push；到时要改成等调用方的写入落地再 push。
             */
            router.history.flush();
          }}
          setupHistory={setupHistory}
        />
      </DialogContent>
    </Dialog>
  );
}

/** The steps, in the order they are asked. The name is the questionnaire item's name. */
const STEPS = ["identity", "role", "kind"] as const;
type StepName = (typeof STEPS)[number];

/** The two ways a coworker can be seen. */
const VISIBILITY_OPTIONS: Array<{
  value: AgentFormValues["visibility"];
  title: string;
  description: string;
}> = [
  {
    value: "private",
    title: "私有",
    description: "只有你能看到它、和它开始对话。",
  },
  {
    value: "public",
    title: "公开",
    description: "其他人也能找到并使用它。",
  },
];

/**
 * Where the coworker runs. Not a stored field: the server knows only whether an endpoint was
 * given, so "built-in" is the empty endpoint and this choice exists to make that split explicit.
 */
type AgentKind = "builtin" | "managed";

const KIND_OPTIONS: Array<{
  value: AgentKind;
  title: string;
  description: string;
}> = [
  {
    value: "builtin",
    title: "自己的云端工作区",
    description: "在云端的工作区里干活。建好就能用，不用自己托管或连接。",
  },
  {
    value: "managed",
    title: "连接的电脑",
    description:
      "在你自己托管的电脑或服务上干活，通过 AG-UI 接入。每次运行都由这里去连它。",
  },
];

/** The first two steps' slices of the form contract, so their errors match the server's limits. */
const nameSchema = agentFormSchema.pick({ name: true });
const roleSchema = agentFormSchema.pick({ title: true, roleDescription: true });
const identitySchema = agentFormSchema.pick({
  name: true,
  title: true,
  roleDescription: true,
});

type IdentityField = keyof typeof identitySchema.shape;

/** First message per field, or nothing when the step parses. */
function identityIssues(
  values: AgentFormValues,
): Partial<Record<IdentityField, string>> {
  const parsed = identitySchema.safeParse(values);
  if (parsed.success) return {};
  const issues: Partial<Record<IdentityField, string>> = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0] as IdentityField | undefined;
    if (field && !issues[field]) issues[field] = issue.message;
  }
  return issues;
}

/** A pane arrives from the side the journey is moving toward, and leaves out the other. */
const variants = {
  initial: (direction: number) => ({ x: `${110 * direction}%`, opacity: 0 }),
  active: { x: "0%", opacity: 1 },
  exit: (direction: number) => ({ x: `${-110 * direction}%`, opacity: 0 }),
};

function CreateAgentWizard({
  onClose,
  onCreated,
  onDone,
  onLeaveForSetup,
  setupHistory,
}: {
  onClose: () => void;
  /** 建好了：记下 id，成功页之后关掉对话框时交给调用方。 */
  onCreated: (agentId: string) => void;
  /** 成功页的「完成」。 */
  onDone: () => void;
  /** 点了成功页的主按钮、跳去员工设置之前。 */
  onLeaveForSetup: () => void;
  setupHistory: "replace" | "push";
}) {
  const createAgent = useMutation(createAgentMutationOptions(queryClient));
  /*
   * Whether "built-in" is a coworker this deployment can actually make. Assumed true while the
   * answer is loading, so the common deployment never sees the card flash from disabled to
   * enabled; the server refuses the create either way, so an optimistic card risks nothing.
   */
  const { data: capabilities } = useQuery(agentCapabilitiesQueryOptions());
  const builtInAvailable = capabilities?.builtInAvailable ?? true;
  /*
   * A computer of its own (`isolated`): whether this deployment
   * can make one, and whether an administrator lets this person ask. Unavailable until the deployment
   * says otherwise, since promising a computer that cannot be made is the worse mistake; allowed
   * unless the switch says no, since the server refuses a create without it either way. The
   * personal edition has one person and one computer, so it is not asked there.
   */
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  const isolationAvailable = capabilities?.isolationAvailable ?? false;
  const { data: mine } = useQuery(myCapabilitiesQueryOptions());
  // Read defensively: an older server answers without `capabilities`, and the wizard must still open.
  const isolationAllowed = mine?.capabilities?.isolatedComputers !== false;
  /** Shared with the person's own computer unless they tick it. */
  const [isolated, setIsolated] = useState(false);

  const [step, setStep] = useState(0);
  const [direction, setDirection] = useState(1);
  /** Whether this step's Continue was pressed, which is when its errors become worth showing. */
  const [tried, setTried] = useState(false);
  /*
   * The avatar is drawn up front from a fresh seed, so the person sees a face before they type a name
   * and the face they see is the one that is created: the seed rides in `values` into the POST.
   */
  const [values, setValues] = useState<AgentFormValues>(() => ({
    ...emptyAgentForm,
    avatarSeed: randomAvatarSeed(),
  }));
  /** Deliberately unanswered to start with: revealing endpoint fields is the point of asking. */
  const [kind, setKind] = useState<AgentKind | null>(null);
  /*
   * The role template this coworker starts from (ROLE1), if any: it prefills the identity, and its
   * persona and 工作手册 are copied in. Only the person's own template is recorded as the source; an
   * official one has no stored version to point back to.
   */
  const [template, setTemplate] = useState<AnyRoleTemplate | null>(null);
  const pickTemplate = (picked: AnyRoleTemplate | null) => {
    setTemplate(picked);
    if (!picked) return;
    const { title, roleDescription } = picked.profile.identity;
    setValues((current) => ({
      ...current,
      title: title || current.title,
      /*
       * 角色说明必填（§5.7.2）：选了模板就预填好，直接往下走不报必填。模板没写角色说明时，留着人已经写的；
       * 也没有，就用模板的头衔或名字，人可以再改。
       */
      roleDescription:
        roleDescription ||
        current.roleDescription ||
        (title || picked.name).trim(),
    }));
  };
  /** 建好的员工：有了就画成功页。 */
  const [created, setCreated] = useState<AgentProfile | null>(null);

  const [connection, setConnection] = useState<ConnectionVerdict | null>(null);
  const [testing, setTesting] = useState(false);
  const [ref, bounds] = useMeasure();

  const last = step === STEPS.length - 1;
  const set = <K extends keyof AgentFormValues>(
    key: K,
    value: AgentFormValues[K],
  ) => setValues((current) => ({ ...current, [key]: value }));

  /** Test endpoint reachability from the server, which is what runs will use. */
  const testConnection = async () => {
    setTesting(true);
    setConnection(null);
    try {
      setConnection(
        await testAgentConnection(values.endpoint, values.authValue),
      );
    } finally {
      setTesting(false);
    }
  };

  const identityErrors = tried ? identityIssues(values) : {};
  const endpointError = !tried
    ? undefined
    : kind === "managed" && values.endpoint.trim() === ""
      ? "选了连接的电脑，就要填写员工地址。"
      : agentFormSchema.shape.endpoint.safeParse(values.endpoint).error
          ?.issues[0]?.message;

  const stepValid = (): boolean => {
    if (STEPS[step] === "identity") {
      return nameSchema.safeParse(values).success;
    }
    if (STEPS[step] === "role") {
      return roleSchema.safeParse(values).success;
    }
    if (STEPS[step] === "kind") {
      if (kind === null) return false;
      if (kind === "builtin") return true;
      return (
        values.endpoint.trim() !== "" &&
        agentFormSchema.shape.endpoint.safeParse(values.endpoint).success
      );
    }
    return true;
  };

  const go = (to: number) => {
    setDirection(to > step ? 1 : -1);
    setTried(false);
    setStep(to);
  };

  /**
   * Every way forward lands here — the Continue button, Enter in a field, Enter on a choice — as
   * the questionnaire form's submit. Backwards never validates; half answers are fine to leave.
   */
  const advance = async () => {
    if (!stepValid()) {
      setTried(true);
      return;
    }
    if (!last) {
      go(step + 1);
      return;
    }
    const input = agentInputFrom({
      ...values,
      // Only what the box shows: a tick the person can no longer change is not sent, and an
      // unticked box sends nothing, so the create is the one it always was.
      isolated:
        !personal && isolated && isolationAvailable && isolationAllowed
          ? true
          : undefined,
    });
    const fromTemplate = template
      ? {
          ...input,
          persona: template.profile.persona,
          bible: template.profile.bible || null,
          ...(template.official
            ? {}
            : { roleTemplate: { id: template.id, version: template.version } }),
        }
      : input;
    const agent = await createAgent.mutateAsync(fromTemplate);
    onCreated(agent.id);
    setCreated(agent);
  };

  if (created) {
    return (
      <>
        <DialogTitle className="sr-only">新建员工</DialogTitle>
        <DialogBody className="overflow-y-auto">
          <CreatedPane
            agent={created}
            onDone={onDone}
            onLeave={onLeaveForSetup}
            replace={setupHistory === "replace"}
          />
        </DialogBody>
      </>
    );
  }

  return (
    <>
      {/* Read aloud, never shown: each step carries its own heading, and a dialog-level title
          above them made two heading sizes compete. The popup still needs an accessible name. */}
      <DialogTitle className="sr-only">新建员工</DialogTitle>
      <DialogBody className="overflow-y-auto">
        <Questionnaire
          item={STEPS[step]}
          noValidate
          /*
           * Enter means Continue, handled here rather than through the form's submit. The
           * questionnaire's own submit path refuses any item it does not consider answered, and it
           * cannot see these fields: the identity inputs are this dialog's own, not registered
           * answers. Running first and preventing default also keeps the primitive's Enter
           * handling out of the way; a textarea keeps Enter for its line breaks. The Enter that
           * confirms a composed character is left alone, as the primitive leaves it: it finishes a
           * character, not the step.
           */
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !isComposing(event) &&
              event.target instanceof HTMLInputElement
            ) {
              event.preventDefault();
              void advance();
            }
          }}
          onSubmit={(event) => event.preventDefault()}
        >
          {/* A plain element rather than QuestionnaireProgress: only the active step is mounted,
              so the primitive would count one question and announce the wrong total. */}
          <p className="text-xs font-medium text-muted-foreground tabular-nums">
            第 {step + 1} 步，共 {STEPS.length} 步
          </p>
          <MotionConfig
            transition={{ duration: 0.5, type: "spring", bounce: 0 }}
          >
            {/* The frame follows each pane's height, so the buttons glide instead of jumping.
                `relative` is load-bearing: popLayout positions the exiting pane absolutely, and an
                absolute element is clipped by overflow-hidden only on an ancestor that positions
                it. Without this its containing block is the dialog popup, and the old pane slides
                across the whole dialog instead of out of this frame. */}
            <motion.div
              animate={{ height: bounds.height > 0 ? bounds.height : "auto" }}
              className="relative overflow-hidden"
            >
              <div ref={ref}>
                <AnimatePresence
                  custom={direction}
                  initial={false}
                  mode="popLayout"
                >
                  <motion.div
                    animate="active"
                    className="pt-4"
                    custom={direction}
                    exit="exit"
                    initial="initial"
                    key={STEPS[step]}
                    variants={variants}
                  >
                    {STEPS[step] === "identity" ? (
                      <IdentityStep
                        errors={identityErrors}
                        onReroll={() => set("avatarSeed", randomAvatarSeed())}
                        set={set}
                        values={values}
                      />
                    ) : STEPS[step] === "role" ? (
                      <RoleStep
                        errors={identityErrors}
                        onPickTemplate={pickTemplate}
                        set={set}
                        values={values}
                      />
                    ) : (
                      <KindStep
                        builtInAvailable={builtInAvailable}
                        endpointError={endpointError}
                        kind={kind}
                        onKind={(next) => {
                          setKind(next);
                          if (next === "builtin") {
                            // A built-in coworker has no endpoint; whatever was typed on the way
                            // past must not ride along into the create.
                            set("endpoint", "");
                            set("authValue", "");
                            setConnection(null);
                          }
                        }}
                        onTest={() => void testConnection()}
                        connection={connection}
                        isolation={
                          personal
                            ? null
                            : {
                                checked: isolated,
                                available: isolationAvailable,
                                allowed: isolationAllowed,
                                onChange: setIsolated,
                              }
                        }
                        set={set}
                        showKindError={tried && kind === null}
                        testing={testing}
                        values={values}
                      />
                    )}
                  </motion.div>
                </AnimatePresence>
              </div>
            </motion.div>
          </MotionConfig>

          {createAgent.error ? (
            <p className="mt-4 text-sm text-destructive" role="alert">
              {createAgent.error.message}
            </p>
          ) : null}

          <div className="mt-6 flex justify-between gap-2">
            <Button
              onClick={step === 0 ? onClose : () => go(step - 1)}
              type="button"
              variant="outline"
            >
              {step === 0 ? "取消" : "上一步"}
            </Button>
            <Button
              disabled={createAgent.isPending}
              onClick={() => void advance()}
              type="button"
            >
              {last
                ? createAgent.isPending
                  ? "正在创建…"
                  : "创建员工"
                : "下一步"}
            </Button>
          </div>
        </Questionnaire>
      </DialogBody>
    </>
  );
}

/**
 * `hidden={false}` and `inert={false}` on every item, against the questionnaire's own hiding.
 *
 * The primitive blanks any item that is not the active one, which is right for its stacked layout
 * and wrong here: only the active step is mounted, except for the instant an old pane is sliding
 * out under AnimatePresence — exactly when the primitive would blank it mid-slide. The item's
 * visibility is the animation's job in this dialog, never the questionnaire's.
 */
function StepItem({
  name,
  children,
}: {
  name: StepName;
  children: React.ReactNode;
}) {
  return (
    <QuestionnaireItem hidden={false} inert={false} name={name}>
      {children}
    </QuestionnaireItem>
  );
}

function IdentityStep({
  values,
  errors,
  set,
  onReroll,
}: {
  values: AgentFormValues;
  errors: Partial<Record<IdentityField, string>>;
  /** Draw a different face. The preview and the eventual create both follow `values.avatarSeed`. */
  onReroll: () => void;
  set: <K extends keyof AgentFormValues>(
    key: K,
    value: AgentFormValues[K],
  ) => void;
}) {
  return (
    <StepItem name="identity">
      <QuestionnaireTitle>它叫什么，谁能看到它？</QuestionnaireTitle>
      <FieldGroup>
        <Field data-invalid={errors.name ? true : undefined}>
          <FieldLabel htmlFor="create-agent-name">名字</FieldLabel>
          <Input
            aria-invalid={errors.name ? true : undefined}
            id="create-agent-name"
            onChange={(event) => set("name", event.target.value)}
            placeholder="报销专员"
            value={values.name}
          />
          {errors.name ? (
            <FieldError errors={[{ message: errors.name }]} />
          ) : null}
        </Field>
        <FieldSet>
          <FieldLegend variant="label">谁能看到它</FieldLegend>
          <QuestionnaireChoices>
            {VISIBILITY_OPTIONS.map((option) => (
              <QuestionnaireChoice
                checked={values.visibility === option.value}
                key={option.value}
                onChange={() => set("visibility", option.value)}
                value={option.value}
              >
                <span className="font-medium">{option.title}</span>
                <QuestionnaireChoiceDescription>
                  {option.description}
                </QuestionnaireChoiceDescription>
              </QuestionnaireChoice>
            ))}
          </QuestionnaireChoices>
        </FieldSet>
        {values.avatarSeed ? (
          <Field>
            <FieldTitle>头像</FieldTitle>
            <div
              className="flex items-center gap-3"
              data-avatar-seed={values.avatarSeed}
              data-testid="create-agent-avatar-preview"
            >
              <AbstractAvatar
                name={`${values.name.trim() || "新员工"}的头像`}
                seed={values.avatarSeed}
                size={48}
              />
              <Button
                onClick={onReroll}
                size="sm"
                type="button"
                variant="outline"
              >
                换一个
              </Button>
            </div>
          </Field>
        ) : null}
      </FieldGroup>
    </StepItem>
  );
}

function RoleStep({
  values,
  errors,
  set,
  onPickTemplate,
}: {
  values: AgentFormValues;
  errors: Partial<Record<IdentityField, string>>;
  /** 从模板开始 (ROLE1): prefill from one of the person's templates or an official one. */
  onPickTemplate: (template: AnyRoleTemplate | null) => void;
  set: <K extends keyof AgentFormValues>(
    key: K,
    value: AgentFormValues[K],
  ) => void;
}) {
  return (
    <StepItem name="role">
      <QuestionnaireTitle>它负责什么？</QuestionnaireTitle>
      <QuestionnaireDescription>
        选一个模板，角色会先填好，你可以再改。这里写的角色，在它参与的每个对话里都生效。
      </QuestionnaireDescription>
      <FieldGroup>
        <TemplatePicker onPick={onPickTemplate} />
        <Field data-invalid={errors.title ? true : undefined}>
          <FieldLabel htmlFor="create-agent-title">头衔</FieldLabel>
          <Input
            aria-invalid={errors.title ? true : undefined}
            id="create-agent-title"
            onChange={(event) => set("title", event.target.value)}
            placeholder="财务运营"
            value={values.title}
          />
          {errors.title ? (
            <FieldError errors={[{ message: errors.title }]} />
          ) : null}
        </Field>
        <Field data-invalid={errors.roleDescription ? true : undefined}>
          <FieldLabel htmlFor="create-agent-role">角色</FieldLabel>
          <Textarea
            aria-invalid={errors.roleDescription ? true : undefined}
            id="create-agent-role"
            onChange={(event) => set("roleDescription", event.target.value)}
            placeholder="审核票据、给费用分类，并准备报销报告。"
            rows={4}
            value={values.roleDescription}
          />
          {errors.roleDescription ? (
            <FieldError errors={[{ message: errors.roleDescription }]} />
          ) : null}
        </Field>
      </FieldGroup>
    </StepItem>
  );
}

function KindStep({
  builtInAvailable,
  kind,
  onKind,
  showKindError,
  values,
  set,
  endpointError,
  connection,
  isolation,
  testing,
  onTest,
}: {
  /** Whether this deployment has a Bot of its own for a coworker to run on. */
  builtInAvailable: boolean;
  kind: AgentKind | null;
  onKind: (kind: AgentKind) => void;
  showKindError: boolean;
  values: AgentFormValues;
  set: <K extends keyof AgentFormValues>(
    key: K,
    value: AgentFormValues[K],
  ) => void;
  endpointError?: string;
  connection: ConnectionVerdict | null;
  /** 「独立运行」的状态；个人版不问（null）。 */
  isolation: IsolationChoice | null;
  testing: boolean;
  onTest: () => void;
}) {
  return (
    <StepItem name="kind">
      <QuestionnaireTitle>它在哪里工作？</QuestionnaireTitle>
      <QuestionnaireChoices>
        {KIND_OPTIONS.map((option) => {
          /*
           * Shown but not offerable, rather than hidden: a deployment with no managed Bot cannot
           * back a built-in coworker, and the create would be refused. The card staying visible is
           * what tells the person the kind exists and why it is not theirs to pick.
           */
          const unavailable = option.value === "builtin" && !builtInAvailable;
          return (
            <QuestionnaireChoice
              checked={kind === option.value}
              disabled={unavailable}
              key={option.value}
              onChange={() => onKind(option.value)}
              value={option.value}
            >
              <span className="font-medium">{option.title}</span>
              <QuestionnaireChoiceDescription>
                {unavailable
                  ? "现在还用不了：云端工作区还没设置好。"
                  : option.description}
              </QuestionnaireChoiceDescription>
            </QuestionnaireChoice>
          );
        })}
      </QuestionnaireChoices>
      {showKindError ? (
        <p className="text-sm text-destructive" role="alert">
          选一个它工作的地方。
        </p>
      ) : null}
      {kind === "managed" ? (
        <FieldGroup>
          <Field data-invalid={endpointError ? true : undefined}>
            <FieldLabel htmlFor="create-agent-endpoint">员工地址</FieldLabel>
            <div className="flex gap-2">
              <Input
                aria-invalid={endpointError ? true : undefined}
                id="create-agent-endpoint"
                onChange={(event) => set("endpoint", event.target.value)}
                placeholder="https://your-agent.example.com/ag-ui"
                value={values.endpoint}
              />
              <Button
                disabled={!values.endpoint || testing}
                onClick={onTest}
                type="button"
                variant="outline"
              >
                {testing ? "正在测试…" : "测试"}
              </Button>
            </div>
            {endpointError ? (
              <FieldError errors={[{ message: endpointError }]} />
            ) : null}
            {connection ? (
              <p
                className={`text-sm ${connection.ok ? "text-muted-foreground" : "text-destructive"}`}
                role="status"
              >
                {connection.ok
                  ? `对方有回应：${connection.events.join("、")}`
                  : connection.reason}
              </p>
            ) : (
              <p className="text-muted-foreground text-sm">
                任何支持 AG-UI
                的服务都可以。由这台服务器去连你的员工，所以跑在你自己电脑上的员工必须能从这里访问到。
              </p>
            )}
          </Field>
          <Field>
            <FieldLabel htmlFor="create-agent-key">
              这位员工的密钥（可选）
            </FieldLabel>
            <Input
              autoComplete="off"
              id="create-agent-key"
              onChange={(event) => set("authValue", event.target.value)}
              placeholder="Bearer …"
              type="password"
              value={values.authValue}
            />
            <p className="text-muted-foreground text-sm">
              每次运行都会作为 <code>Authorization</code>{" "}
              请求头发送，并保存在密钥库里。
            </p>
          </Field>
        </FieldGroup>
      ) : null}
      {/*
        Asked where it runs: never hidden, drawn disabled with
        the reason where it cannot be ticked.
      */}
      {isolation ? (
        <div className="mt-4">
          <IsolatedOption
            {...isolation}
            isPublic={values.visibility === "public"}
          />
        </div>
      ) : null}
    </StepItem>
  );
}

/**
 * 建好以后（§5.7.2）：表单里没有模型，产品规则是建好后再选，所以主按钮「选模型并开始对话」去员工设置
 * （`/bots/$agentId/setup`，模型在那一页）。下面分两行：「已选模型」只说这位员工自己绑的模型，没绑写「还没选」；
 * 「运行检查」读 readiness（与运行入口同一判定），词和下一步照 `modelStatusLine` 原样写，读失败照
 * `appStatusLine` 的 unreadable 写「读不到」。副标题按状态写，不和运行检查打架。
 *
 * 连接的电脑上的员工（远程）用它自己选的模型，这里没有模型可选：副标题不提模型，主按钮叫「打开员工设置」，
 * 去同一页看它的地址和连接。
 *
 * 跳转方式由调用方定（`setupHistory`）：员工页 replace，新对话页 push。
 */
function CreatedPane({
  agent,
  onDone,
  onLeave,
  replace,
}: {
  agent: AgentProfile;
  onDone: () => void;
  onLeave: () => void;
  replace: boolean;
}) {
  const audience = useSettingsAudience();
  const readiness = useQuery(agentReadinessQueryOptions(agent.id));
  const r = readiness.error ? undefined : readiness.data;
  const primary = useRef<HTMLAnchorElement>(null);
  // 点「创建员工」的那个按钮已经不在了，焦点交给主按钮。
  useEffect(() => primary.current?.focus(), []);

  const remote = Boolean(agent.endpoint) && !agent.builtIn;
  const chosen =
    agent.modelRef || agent.platformModelRef
      ? (r?.model ?? (readiness.error ? "读不到" : "正在读取…"))
      : remote
        ? MODEL_SOURCE_LABEL.remote
        : "还没选";

  const line: StatusLine | null = readiness.error
    ? appStatusLine(
        { kind: "unreadable", reason: "稍后可以在员工设置里再看。" },
        { isAdmin: audience.isAdmin },
      )
    : r
      ? modelStatusLine(r, {
          isAdmin: audience.isAdmin,
          edition: audience.edition,
          modelLabel: r.model ?? MODEL_SOURCE_LABEL.deployment_default,
          sourceLabel: sourceLabel(r.source, r.deploymentDefault),
        })
      : null;
  // 「测试」「再测一次」要重测员工绑的模型库条目；刚建好的员工没绑，不画点不动的一步。
  const next = line?.next && !line.next.action ? line.next : null;

  const subtitle = remote
    ? "它用自己选的模型。打开员工设置可以查看它的地址和连接。"
    : readiness.error
      ? "去员工设置可以给它选模型。"
      : !r
        ? "正在检查它现在能不能派活。"
        : r.verdict === "ready" || r.verdict === "untested"
          ? "它现在就能派活，也可以另选一个模型。"
          : r.reason === "no_model"
            ? "给它选好模型，就能开始对话。"
            : "它现在还不能派活，原因写在下面。";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <AbstractAvatar
          name={`${agent.name}的头像`}
          seed={agent.avatarSeed ?? agent.id}
          size={40}
        />
        <div className="min-w-0">
          <h2 className="font-heading text-base leading-snug font-medium text-pretty break-words">
            {agent.name}建好了
          </h2>
          <p className="text-muted-foreground text-sm text-pretty">
            {subtitle}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <Item size="sm" variant="muted">
          <ItemContent className="min-w-0">
            <ItemTitle>已选模型</ItemTitle>
            <ItemDescription className="line-clamp-none">
              {chosen}
            </ItemDescription>
          </ItemContent>
        </Item>
        <Item size="sm" variant="muted">
          <ItemContent className="min-w-0">
            <ItemTitle>运行检查</ItemTitle>
            <ItemDescription className="line-clamp-none">
              {line ? (
                <>
                  <span className="block">
                    {line.text}
                    {next ? (
                      <>
                        {" · "}
                        {next.to ? (
                          <Link
                            {...next.to}
                            className="text-foreground underline underline-offset-2"
                          >
                            {next.label}
                          </Link>
                        ) : (
                          next.label
                        )}
                      </>
                    ) : null}
                  </span>
                  {line.detail ? (
                    <span className="block">{line.detail}</span>
                  ) : null}
                </>
              ) : (
                "正在检查…"
              )}
            </ItemDescription>
          </ItemContent>
        </Item>
      </div>
      <div className="mt-2 flex justify-between gap-2">
        <Button onClick={onDone} type="button" variant="outline">
          完成
        </Button>
        <Link
          className={buttonVariants()}
          onClick={onLeave}
          params={{ agentId: agent.id }}
          ref={primary}
          replace={replace}
          to="/bots/$agentId/setup"
        >
          {remote ? "打开员工设置" : "选模型并开始对话"}
        </Link>
      </div>
    </div>
  );
}
