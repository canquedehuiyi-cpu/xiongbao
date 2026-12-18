import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { freeSkillSlug, importSkillMd } from "@xiongbao/shared/skill-md";
import { useId, useState } from "react";
import { SkillFields } from "@/components/skills/skill-fields";
import { saveSkillMutationOptions } from "@/lib/plugins/mutations";
import { pluginsPageQueryOptions } from "@/lib/plugins/queries";
import { emptySkillForm, type SkillFormValues } from "@/lib/skills/form";

/**
 * Writing a skill, in the detail panel beside the list.
 *
 * The panel rather than a page of its own, so the skills you already have stay on screen while you
 * write the next one — the usual reason to open this is to make a variant of one that exists.
 *
 * A standard skill package's `SKILL.md` can fill the form (`shared/skill-md.ts`). It only fills it:
 * nothing is saved until the person reads what came in and presses save, and the save is checked by
 * the server as a typed one is. What did not carry over (its allowed-tools, its bundled files) is
 * said above the form, so nobody takes the import for more than it is.
 *
 * A save is an upsert by command name, so an imported name that is already taken here would quietly
 * replace that skill (or, for one a package brought in, shadow it). The import takes the next free
 * name instead and says so; putting the old name back is then a choice the person makes.
 */
export function NewSkill() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const fileId = useId();

  const createSkill = useMutation(saveSkillMutationOptions(queryClient));
  const [draft, setDraft] = useState<{
    values: SkillFormValues;
    notes: string[];
    file: string;
    /** Bumped per import, so the form starts again from what came in. */
    round: number;
  } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  async function importFile(file: File | undefined) {
    if (!file) return;
    setImportError(null);
    const read = importSkillMd(await file.text());
    if (!read.ok) {
      setImportError(read.error);
      return;
    }
    const notes = [...read.notes];
    let slug = read.skill.slug;
    try {
      const page = await queryClient.ensureQueryData(pluginsPageQueryOptions());
      const taken = new Set(page.skills.map((skill) => skill.slug));
      slug = freeSkillSlug(read.skill.slug, taken);
      if (slug !== read.skill.slug)
        notes.unshift(
          `这里已经有一条命令是 /${read.skill.slug} 的技能。为了不覆盖它，命令名改成了「${slug}」；确实要替换原来那条，把命令名改回去再保存。`,
        );
    } catch {
      notes.unshift(
        `没能核对这里有没有同名的技能。命令 /${slug} 已经有了的话，保存会替换原来那条。`,
      );
    }
    setDraft((previous) => ({
      values: { ...read.skill, slug, tools: [] },
      notes,
      file: file.name,
      round: (previous?.round ?? 0) + 1,
    }));
  }

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6 p-8">
      <header>
        <h1 className="text-2xl font-semibold">新建技能</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          用 <code>/</code>调用的具名指令。它会交给你自己的员工，别人看不到。
        </p>
      </header>

      <section className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm">
        <label className="font-medium" htmlFor={fileId}>
          从 SKILL.md 导入
        </label>
        <p className="text-muted-foreground">
          选一份标准技能包里的
          SKILL.md，下面的表单会按它填好，你看过、改过再保存。
        </p>
        <input
          accept=".md,text/markdown,text/plain"
          id={fileId}
          onChange={(event) => {
            const input = event.currentTarget;
            void importFile(input.files?.[0]).finally(() => {
              // The same file chosen again is imported again.
              input.value = "";
            });
          }}
          type="file"
        />
        {importError ? (
          <p className="text-destructive" role="alert">
            {importError}
          </p>
        ) : null}
        {draft ? (
          <div className="flex flex-col gap-1" role="status">
            <p>已按「{draft.file}」填好表单，还没有保存。</p>
            {draft.notes.length > 0 ? (
              <ul className="list-disc pl-5 text-muted-foreground">
                {draft.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </section>

      <SkillFields
        defaultValues={draft?.values ?? emptySkillForm}
        error={createSkill.error}
        key={draft?.round ?? 0}
        onSubmit={async (values) => {
          await createSkill.mutateAsync(values);
          // Panel closed rather than swapped for a detail view: there is nothing more to say about a
          // skill than the form just said, and the new row is already behind it in the list.
          await navigate({ search: {}, to: "/settings/connections/skills" });
        }}
        submitLabel="保存技能"
      />
    </div>
  );
}
