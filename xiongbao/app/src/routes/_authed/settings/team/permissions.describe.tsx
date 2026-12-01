import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  ChangeRows,
  PermissionsPreview,
} from "@/components/admin/controls/describe-capabilities";
import { DescribeField } from "@/components/boundaries/describe-rule";
import { ReadingStatus } from "@/components/boundaries/rule-reading";
import { PageCard, PageShell } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import { shortName } from "@/lib/brand";
import { saveCapabilityChangesMutationOptions } from "@/lib/capability-changes/mutations";
import { capabilityChangesPreviewQueryOptions } from "@/lib/capability-changes/queries";
import {
  type CapabilityChange,
  type CapabilityTranslation,
  translateCapabilityChanges,
} from "@/lib/capability-changes/translate";
import { guardSubpage } from "@/lib/settings/audience";
import { CAPABILITY_NAMES } from "@/lib/settings/capability-names";
import { queryClient } from "@/query-client";

/**
 * 团队管理 › 权限 › 用一句话描述（N42，原 `/admin/permissions/describe`，U56 转来）。从权限一节的一行进来；
 * 返回、取消和保存后都回到那一节。只有团队版管理员进得去，别人送回团队管理。
 */
export const Route = createFileRoute(
  "/_authed/settings/team/permissions/describe",
)({
  beforeLoad: guardSubpage("team-admin", "/settings/team"),
  component: DescribePermissionsPage,
});

const BACK_TO = { to: "/settings/team" as const, hash: "permissions" };

const BACK = { label: "团队管理", linkProps: BACK_TO };

/** 改动行上每个开关的名字：§5.8 的中文名，同权限一节（不用服务器的英文 `title`）。 */
const TITLES: Partial<Record<string, string>> = Object.fromEntries(
  Object.entries(CAPABILITY_NAMES).map(([capability, name]) => [
    capability,
    name.title,
  ]),
);

/** What came back for one description, kept beside the words it came from. */
type WrittenChanges = CapabilityTranslation & { text: string };

const same = (a: readonly CapabilityChange[], b: readonly CapabilityChange[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Who can do what, described in words, as team approval rules are on Describe team rules.
 *
 * The model's switch changes land as rows the admin can remove, beside an independent reading of them
 * and whether they check. Who they would change is worked out on the server for every member, with
 * the recent use of what anybody would lose. Only Save writes them, together, with the sentence they
 * were written from.
 */
function DescribePermissionsPage() {
  const navigate = Route.useNavigate();
  const save = useMutation(saveCapabilityChangesMutationOptions(queryClient));
  const [written, setWritten] = useState<WrittenChanges | null>(null);
  const [changes, setChanges] = useState<CapabilityChange[]>([]);

  const preview = useQuery({
    ...capabilityChangesPreviewQueryOptions(changes),
    enabled: changes.length > 0,
    // The last answer stays up while the next loads, so the list does not blink after a removal.
    placeholderData: keepPreviousData,
  });
  /* The check of the changes on screen now, and not of the ones before a removal still loading. */
  const current =
    preview.data && !preview.isPlaceholderData ? preview.data : null;
  const ready = Boolean(current?.check.ok) && changes.length > 0;
  const edited = written !== null && !same(changes, written.changes);

  const saveChanges = () => {
    if (!ready) return;
    save.mutate(
      {
        changes,
        ...(written
          ? { authoring: { source: "english" as const, text: written.text } }
          : {}),
      },
      { onSuccess: () => void navigate(BACK_TO) },
    );
  };

  return (
    <PageShell
      backButton={BACK}
      description="说出谁可以用什么，由你的模型写成权限改动。保存之前什么都不会改变。"
      title="用一句话描述谁能做什么"
    >
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          saveChanges();
        }}
      >
        <PageCard
          footer={
            <>
              <Button
                render={(props) => <Link {...props} {...BACK_TO} />}
                variant="outline"
              >
                取消
              </Button>
              <Button disabled={!ready || save.isPending} type="submit">
                {save.isPending ? "正在保存…" : "保存改动"}
              </Button>
            </>
          }
        >
          <FieldGroup>
            <DescribeField
              action="写成改动"
              description="用一句话说出谁可以或不可以做某件事，由你的模型按这个部署的角色和用户组写成改动。另一次从没见过你原话的解读会说明这些改动做什么。"
              id="permissions-english"
              label="描述这次改动"
              placeholder="外包人员不能用自己的电脑"
              write={async (described) => {
                const translation = await translateCapabilityChanges(described);
                save.reset();
                setWritten({ ...translation, text: described });
                setChanges(translation.changes);
                return null;
              }}
            />
            {written ? (
              <ReadingStatus
                check={written.check}
                edited={
                  edited
                    ? "写好之后你删掉过一条改动。上面的检查和解读说的是写出来的改动，不是你改过的版本。"
                    : null
                }
                explanation={written.explanation}
                failed={
                  // No changes says so itself, with the model's reason.
                  written.changes.length === 0
                    ? ""
                    : `这些改动没通过检查，${shortName()}不会保存。`
                }
                heading="这些改动做什么"
                passed="通过检查。每条改动都对得上这个部署里的权限、角色或用户组。"
                warning={written.warning}
              />
            ) : null}
            {changes.length > 0 ? (
              <ChangeRows
                changes={changes}
                onRemove={(index) =>
                  setChanges(changes.filter((_, at) => at !== index))
                }
                problems={
                  current && !current.check.ok ? current.check.problems : []
                }
                titles={TITLES}
              />
            ) : null}
            {current &&
            !current.check.ok &&
            current.check.problems.length === 0 ? (
              <p className="text-destructive text-sm">{current.check.error}</p>
            ) : null}
            {changes.length > 0 ? (
              <PermissionsPreview preview={preview} />
            ) : null}
          </FieldGroup>
          {save.error ? (
            <p className="mt-5 text-destructive text-sm" role="alert">
              {save.error.message}
            </p>
          ) : null}
        </PageCard>
      </form>
    </PageShell>
  );
}
