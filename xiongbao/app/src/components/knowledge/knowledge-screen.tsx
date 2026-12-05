import { IconBook, IconBook2, IconPlus, IconTrash } from "@tabler/icons-react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { PageSection } from "@/components/layout/page-shell";
import { RunWikiDialog } from "@/components/project-wiki/run-wiki-dialog";
import { wikiBookSummary } from "@/components/project-wiki/wiki-status";
import {
  ResourceCard,
  textMatch,
} from "@/components/resources/capability-tabs";
import {
  CardGrid,
  NoMatch,
  QueryState,
  TabEmpty,
  TabHeader,
  TabSearch,
  Tag,
} from "@/components/resources/resource-kit";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  addSourceMutationOptions,
  createNotebookMutationOptions,
  deleteNotebookMutationOptions,
  isKnowledgeConflict,
  KNOWLEDGE_CONFLICT_MESSAGE,
  KNOWLEDGE_SOURCE_MAX_CHARS,
  type KnowledgeNotebook,
  type KnowledgeNotebookDetail,
  type KnowledgeNotebookListing,
  type KnowledgeSource,
  type KnowledgeSourceKind,
  type KnowledgeSourceSummary,
  knowledgeChars,
  knowledgeNotebookQueryOptions,
  knowledgeNotebooksQueryOptions,
  knowledgeSourceQueryOptions,
  removeSourceMutationOptions,
  renameNotebookMutationOptions,
  setKnowledgeBindingMutationOptions,
  updateSourceMutationOptions,
} from "@/lib/knowledge/queries";
import {
  projectWikiBusy,
  projectWikiStatusQueryOptions,
} from "@/lib/project-wiki/queries";
import { PROJECT_WIKI_DIRECTORY } from "@xiongbao/shared/project-wiki";

const KIND_LABELS: Record<string, string> = {
  markdown: "Markdown",
  text: "纯文本",
};

/**
 * 能力与资源 › 知识库 (D08 RES1): a person's own knowledge bases, the text kept in them, and which of
 * their own employees may read which one.
 *
 * It used to be two screens — the standalone `/knowledge` page, and a summary tab here that counted
 * each base's grants and linked out to it. The page was archived into this tab (`/knowledge` now
 * redirects here), so the tab holds both: create, the list with each base's grant count, and the
 * open base's name, 资料 and 授权.
 *
 * 已授权 N 位员工 is the number of distinct employees bound to a base, read from each base's detail —
 * the list endpoint carries no bindings. One base's detail failing says so on that card; the list
 * failing is the tab's alert, with a retry.
 *
 * A project's wiki book (项目说明书) is listed apart, under 项目说明书, or under 已移除的项目 once its
 * project is gone (it stays, with the person's edits and lessons, but can no longer be updated). Open,
 * it lists its pages under 说明书 and its lessons under 经验, marked 可能过时 / 你改过, each with the
 * files it was written from; 记一条经验 adds a lesson of the person's own. `?notebook=` opens a book
 * directly (the projects page's 在知识库里打开).
 *
 * Every edit carries the revision it was drawn from. When the server answers 409 somebody else
 * (another tab, another device) wrote first: the screen says so, re-reads, and redraws the editors
 * from the fresh copy — it never retries the stale write over the newer one.
 */
export function KnowledgeScreen({
  notebook: asked,
  query,
  onQuery,
}: {
  /** The notebook to open first, from `?notebook=` (the projects page's 在知识库里打开). */
  notebook?: string;
  query: string;
  onQuery: (value: string) => void;
}) {
  const notebooks = useQuery(knowledgeNotebooksQueryOptions());
  const [selected, setSelected] = useState<string | null>(asked ?? null);
  const [conflict, setConflict] = useState(false);
  const [wikiProject, setWikiProject] = useState<string | null>(null);

  const rows = notebooks.data ?? [];
  // Each own notebook's detail, for its grant count; a wiki book's card says other things.
  const details = useQueries({
    queries: rows.map((notebook) => ({
      ...knowledgeNotebookQueryOptions(notebook.id),
      enabled: !notebook.projectWiki,
    })),
  });
  const indexed = rows.map((notebook, index) => ({ notebook, index }));
  const visible = indexed.filter(
    ({ notebook }) => !notebook.projectWiki && textMatch(query, notebook.title),
  );
  // A project's wiki book is kept apart from the person's own notebooks, and once its project is
  // removed it moves under 已移除的项目, where it can no longer be updated.
  const books = indexed.filter(({ notebook }) => notebook.projectWiki);
  const liveBooks = books.filter(({ notebook }) => notebook.projectId);
  const removedBooks = books.filter(({ notebook }) => !notebook.projectId);
  const ownCount = rows.length - books.length;
  // The chosen notebook while it still exists, otherwise the first one: a deleted notebook must not
  // leave the screen pointing at nothing.
  const current =
    rows.find((notebook) => notebook.id === selected)?.id ??
    (rows.find((notebook) => !notebook.projectWiki) ?? rows[0])?.id;

  const feedback = {
    conflict,
    onConflict: () => setConflict(true),
    clearConflict: () => setConflict(false),
  };
  const open = (notebookId: string) => {
    setConflict(false);
    setSelected(notebookId);
  };

  const boundSentence = (index: number): string => {
    const detail = details[index];
    if (!detail || detail.isPending) return "正在读取授权…";
    if (detail.error || !detail.data) return "读不到授权";
    const count = new Set(
      detail.data.bindings.map((binding) => binding.agentId),
    ).size;
    return count > 0 ? `已授权 ${count} 位员工` : "尚未授权任何员工";
  };

  const openButton = (notebook: KnowledgeNotebook) => {
    const isOpen = notebook.id === current;
    return (
      <Button
        aria-label={isOpen ? undefined : `打开 ${notebook.title}`}
        aria-pressed={isOpen}
        onClick={() => open(notebook.id)}
        size="sm"
        variant={isOpen ? "secondary" : "ghost"}
      >
        {isOpen ? "正在查看" : "打开"}
      </Button>
    );
  };

  const bookCards = (
    entries: { notebook: KnowledgeNotebookListing }[],
    label: string,
  ) => (
    <CardGrid className="mt-3" label={label}>
      {entries.map(({ notebook }) => (
        <ResourceCard
          actions={
            <span className="flex flex-col items-end gap-1">
              {openButton(notebook)}
              {notebook.projectId ? (
                <UpdateWikiButton
                  onUpdate={setWikiProject}
                  projectId={notebook.projectId}
                  title={notebook.title}
                />
              ) : null}
            </span>
          }
          description={wikiBookSummary({
            commit: notebook.projectWiki?.commit ?? null,
            pages: notebook.projectWikiCounts?.pages ?? 0,
            lessons: notebook.projectWikiCounts?.lessons ?? 0,
          })}
          key={notebook.id}
          media={
            <span className="flex size-[32px] items-center justify-center rounded-md bg-muted">
              <IconBook2 className="size-4" />
            </span>
          }
          title={
            <>
              {notebook.title}
              {notebook.projectWiki?.state === "incomplete" ? (
                <Tag tone="warning">未完成</Tag>
              ) : null}
            </>
          }
        />
      ))}
    </CardGrid>
  );
  const bookGroup = (
    entries: { notebook: KnowledgeNotebookListing }[],
    label: string,
  ) => {
    const shown = entries.filter(({ notebook }) =>
      textMatch(query, notebook.title),
    );
    return shown.length === 0 ? (
      <NoMatch onClear={() => onQuery("")} title="没有匹配的说明书" />
    ) : (
      bookCards(shown, label)
    );
  };

  return (
    <>
      <TabHeader
        description="把资料放进你自己的知识库，再决定哪些员工可以读。授权只读，随时可以收回。"
        search={
          <TabSearch label="搜索知识库" onChange={onQuery} value={query} />
        }
      />
      <CreateNotebookForm
        onCreated={(id) => {
          setConflict(false);
          setSelected(id);
        }}
      />

      {conflict ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {KNOWLEDGE_CONFLICT_MESSAGE}
        </p>
      ) : null}

      <PageSection className="mt-8" title="我的知识库">
        <QueryState
          label="读不到知识库"
          query={notebooks}
          skeleton={<Skeleton className="mt-3 h-14" />}
        >
          {ownCount === 0 ? (
            <TabEmpty
              description="先在上面起个名字，新建一个知识库，再授权给员工。"
              title="还没有知识库"
            />
          ) : visible.length === 0 ? (
            <NoMatch onClear={() => onQuery("")} title="没有匹配的知识库" />
          ) : (
            <CardGrid className="mt-3" label="知识库列表">
              {visible.map(({ notebook, index }) => (
                <ResourceCard
                  actions={openButton(notebook)}
                  key={notebook.id}
                  media={
                    <span className="flex size-[32px] items-center justify-center rounded-md bg-muted">
                      <IconBook className="size-4" />
                    </span>
                  }
                  meta={boundSentence(index)}
                  title={notebook.title}
                />
              ))}
            </CardGrid>
          )}
        </QueryState>
      </PageSection>

      {liveBooks.length > 0 ? (
        <PageSection
          description="员工读项目代码写下的说明书，和干活时记下的经验。你可以改也可以删，改过的页下次更新不会被覆盖。"
          title="项目说明书"
        >
          {bookGroup(liveBooks, "项目说明书")}
        </PageSection>
      ) : null}
      {removedBooks.length > 0 ? (
        <PageSection
          description="项目删掉后，它的说明书和经验还留在这里。再添加同一个仓库，会接着用这一本。"
          title="已移除的项目"
        >
          {bookGroup(removedBooks, "已移除的项目")}
        </PageSection>
      ) : null}

      {current ? (
        <NotebookPanel
          feedback={feedback}
          notebookId={current}
          onUpdateWiki={setWikiProject}
        />
      ) : null}

      {wikiProject ? (
        <RunWikiDialog
          mode="update"
          onOpenChange={(next) => {
            if (!next) setWikiProject(null);
          }}
          open
          projectId={wikiProject}
        />
      ) : null}
    </>
  );
}

/**
 * 更新说明书 on a wiki book in the list. Not there while the book's wiki is being written (queued or
 * running): another run cannot start until this one ends. The status is read, and read again while a
 * run goes on, as on the projects page; until it is in, there is no button either.
 */
function UpdateWikiButton({
  projectId,
  title,
  onUpdate,
}: {
  projectId: string;
  title: string;
  onUpdate: (projectId: string) => void;
}) {
  const status = useQuery(projectWikiStatusQueryOptions(projectId));
  if (status.isPending || projectWikiBusy(status.data)) return null;
  return (
    <Button
      aria-label={`更新说明书 ${title}`}
      onClick={() => onUpdate(projectId)}
      size="sm"
      variant="outline"
    >
      更新说明书
    </Button>
  );
}

type Feedback = {
  conflict: boolean;
  onConflict: () => void;
  clearConflict: () => void;
};

function CreateNotebookForm({
  onCreated,
}: {
  onCreated: (notebookId: string) => void;
}) {
  const queryClient = useQueryClient();
  const create = useMutation(createNotebookMutationOptions(queryClient));
  const [title, setTitle] = useState("");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = title.trim();
    if (!name) return;
    create.mutate(
      { title: name },
      {
        onSuccess: (notebook) => {
          setTitle("");
          if (notebook?.id) onCreated(notebook.id);
        },
      },
    );
  };

  return (
    <form className="mt-5 flex flex-col gap-2" onSubmit={submit}>
      <label className="font-medium text-sm" htmlFor="knowledge-new-title">
        新知识库名称
      </label>
      <div className="flex gap-2">
        <Input
          id="knowledge-new-title"
          maxLength={120}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="例如：产品手册"
          value={title}
        />
        <Button disabled={!title.trim() || create.isPending} type="submit">
          <IconPlus />
          新建知识库
        </Button>
      </div>
      {create.error ? (
        <p className="text-destructive text-sm" role="alert">
          {create.error.message}
        </p>
      ) : null}
    </form>
  );
}

function NotebookPanel({
  feedback,
  notebookId,
  onUpdateWiki,
}: {
  feedback: Feedback;
  notebookId: string;
  /** 更新说明书 on an open project wiki book: the book's project. */
  onUpdateWiki: (projectId: string) => void;
}) {
  const detail = useQuery(knowledgeNotebookQueryOptions(notebookId));

  if (detail.isPending) return <Skeleton className="mt-12 h-40" />;
  if (detail.error || !detail.data) {
    return (
      <p className="mt-12 text-destructive text-sm" role="alert">
        {detail.error?.message ?? "读不到这个知识库。"}
      </p>
    );
  }
  const { notebook } = detail.data;
  const book = notebook.projectWiki;
  const projectId = notebook.projectId;

  return (
    <>
      <PageSection
        action={
          book && projectId ? (
            <Button
              onClick={() => onUpdateWiki(projectId)}
              size="sm"
              variant="outline"
            >
              更新说明书
            </Button>
          ) : undefined
        }
        description={
          book ? (
            <>
              {wikiBookSummary({
                commit: book.commit,
                ...wikiCounts(detail.data),
              })}
              {book.state === "incomplete" ? (
                <>
                  {" "}
                  <Tag tone="warning">未完成</Tag>
                </>
              ) : null}
            </>
          ) : undefined
        }
        title={notebook.title}
      >
        {/* Keyed by revision: after a refresh the form starts again from what the server holds. */}
        <NotebookSettings
          detail={detail.data}
          feedback={feedback}
          key={`${notebook.id}:${notebook.revision}`}
        />
      </PageSection>
      {book ? (
        <WikiPagesSection detail={detail.data} feedback={feedback} />
      ) : (
        <SourcesSection detail={detail.data} feedback={feedback} />
      )}
      <AuthorizeFieldset detail={detail.data} />
    </>
  );
}

function NotebookSettings({
  detail,
  feedback,
}: {
  detail: KnowledgeNotebookDetail;
  feedback: Feedback;
}) {
  const queryClient = useQueryClient();
  // Conflicts are reported from the mutation's own options rather than from `mutate`'s callbacks:
  // the refetch a write settles with redraws this form under a new key, and callbacks given to
  // `mutate` are dropped once the component that called it is gone.
  const onError = (error: Error) => {
    if (isKnowledgeConflict(error)) feedback.onConflict();
  };
  const rename = useMutation({
    ...renameNotebookMutationOptions(queryClient),
    onError,
  });
  const remove = useMutation({
    ...deleteNotebookMutationOptions(queryClient),
    onError,
  });
  const { notebook } = detail;
  const [title, setTitle] = useState(notebook.title);
  const [confirming, setConfirming] = useState(false);
  const inputId = `knowledge-title-${notebook.id}`;

  const save = (event: FormEvent) => {
    event.preventDefault();
    const name = title.trim();
    if (!name || name === notebook.title) return;
    feedback.clearConflict();
    rename.mutate({
      notebookId: notebook.id,
      title: name,
      revision: notebook.revision,
    });
  };

  const error = [rename.error, remove.error].find(
    (candidate) => candidate && !isKnowledgeConflict(candidate),
  );

  return (
    <div className="mt-3 flex flex-col gap-3">
      <form className="flex flex-col gap-2" onSubmit={save}>
        <label className="font-medium text-sm" htmlFor={inputId}>
          名称
        </label>
        <div className="flex gap-2">
          <Input
            id={inputId}
            maxLength={120}
            onChange={(event) => setTitle(event.target.value)}
            value={title}
          />
          <Button
            disabled={
              !title.trim() ||
              title.trim() === notebook.title ||
              rename.isPending
            }
            type="submit"
            variant="outline"
          >
            保存名称
          </Button>
        </div>
      </form>
      <div className="flex items-center gap-2">
        {confirming ? (
          <>
            <span className="text-muted-foreground text-sm">
              删除后资料和授权都会一起移除。
            </span>
            <Button
              disabled={remove.isPending}
              onClick={() => {
                feedback.clearConflict();
                setConfirming(false);
                remove.mutate({
                  notebookId: notebook.id,
                  revision: notebook.revision,
                });
              }}
              size="sm"
              variant="destructive"
            >
              确认删除
            </Button>
            <Button
              onClick={() => setConfirming(false)}
              size="sm"
              variant="ghost"
            >
              取消
            </Button>
          </>
        ) : (
          <Button onClick={() => setConfirming(true)} size="sm" variant="ghost">
            <IconTrash />
            删除知识库
          </Button>
        )}
      </div>
      {error ? (
        <p className="text-destructive text-sm" role="alert">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}

function SourcesSection({
  detail,
  feedback,
}: {
  detail: KnowledgeNotebookDetail;
  feedback: Feedback;
}) {
  const rows = useSourceRows(detail, feedback);
  const { notebook, sources } = detail;

  return (
    <PageSection
      description="纯文本或 Markdown，每份最多 64K 字符。"
      title="资料"
    >
      {sources.length === 0 ? (
        <p className="mt-3 text-muted-foreground text-sm">
          这个知识库还没有资料。
        </p>
      ) : (
        <ItemGroup className="mt-3">
          {sources.map((source) => (
            <Item key={source.id} variant="muted">
              <ItemContent>
                <ItemTitle>{source.title}</ItemTitle>
                <ItemDescription>
                  {KIND_LABELS[source.kind] ?? source.kind} ·{" "}
                  {source.chars.toLocaleString("en-US")} 字符
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <SourceRowActions rows={rows} source={source} />
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      )}
      <SourceRowsFooter feedback={feedback} rows={rows} sources={sources} />

      <AddSourceForm feedback={feedback} notebookId={notebook.id} />
    </PageSection>
  );
}

/**
 * Editing and deleting the sources a section lists: which one is open in the editor, and the delete
 * in flight. Shared by 资料 and by a project wiki book's 说明书 and 经验.
 */
function useSourceRows(detail: KnowledgeNotebookDetail, feedback: Feedback) {
  const queryClient = useQueryClient();
  // A stale delete is the same conflict a stale edit is: said once at the top, with the refetch the
  // write settles with already showing the newer copy.
  const remove = useMutation({
    ...removeSourceMutationOptions(queryClient),
    onError: (error: Error) => {
      if (isKnowledgeConflict(error)) feedback.onConflict();
    },
  });
  const [editing, setEditing] = useState<string | null>(null);
  return {
    editing,
    edit: (sourceId: string) => {
      feedback.clearConflict();
      setEditing(sourceId);
    },
    closeEditor: () => setEditing(null),
    remove,
    removeSource: (source: KnowledgeSourceSummary) => {
      feedback.clearConflict();
      if (editing === source.id) setEditing(null);
      remove.mutate({
        notebookId: detail.notebook.id,
        sourceId: source.id,
        // What this row shows, so a newer copy saved elsewhere is refused (409), not erased.
        revision: source.revision,
      });
    },
  };
}

type SourceRows = ReturnType<typeof useSourceRows>;

function SourceRowActions({
  rows,
  source,
}: {
  rows: SourceRows;
  source: KnowledgeSourceSummary;
}) {
  return (
    <>
      <Button
        aria-label={`编辑 ${source.title}`}
        onClick={() => rows.edit(source.id)}
        size="sm"
        variant="outline"
      >
        编辑
      </Button>
      <Button
        aria-label={`删除 ${source.title}`}
        disabled={
          rows.remove.isPending && rows.remove.variables?.sourceId === source.id
        }
        onClick={() => rows.removeSource(source)}
        size="sm"
        variant="ghost"
      >
        删除
      </Button>
    </>
  );
}

/**
 * Under a list of sources: a delete that failed, and the editor for the one being edited. A screen with
 * two lists over the same rows says a failed delete under one of them only (`showsRemoveError`).
 */
function SourceRowsFooter({
  feedback,
  rows,
  sources,
  showsRemoveError = true,
}: {
  feedback: Feedback;
  rows: SourceRows;
  sources: KnowledgeSourceSummary[];
  showsRemoveError?: boolean;
}) {
  const editingSource = sources.find((source) => source.id === rows.editing);
  return (
    <>
      {showsRemoveError &&
      rows.remove.error &&
      !isKnowledgeConflict(rows.remove.error) ? (
        <p className="mt-2 text-destructive text-sm" role="alert">
          {rows.remove.error.message}
        </p>
      ) : null}
      {editingSource ? (
        <SourceEditor
          feedback={feedback}
          // A refreshed revision redraws the editor from the server's copy.
          key={`${editingSource.id}:${editingSource.revision}`}
          onClose={rows.closeEditor}
          source={editingSource}
        />
      ) : null}
    </>
  );
}

/** How many wiki pages and lessons an open book holds, counted as the list counts them. */
function wikiCounts(detail: KnowledgeNotebookDetail) {
  const lessons = detail.sources.filter(
    (source) => source.provenance?.role === "lesson",
  ).length;
  const pages = detail.sources.filter(
    (source) => source.provenance?.role === "wiki",
  ).length;
  return { pages, lessons };
}

/**
 * An open project wiki book: its pages under 说明书 and its lessons under 经验, each marked 可能过时
 * or 你改过, with the files it was written from. Editing and deleting are the same as for any source;
 * 记一条经验 adds one to the book's 经验 directory, which makes it the person's own lesson.
 */
function WikiPagesSection({
  detail,
  feedback,
}: {
  detail: KnowledgeNotebookDetail;
  feedback: Feedback;
}) {
  const rows = useSourceRows(detail, feedback);
  const [noting, setNoting] = useState(false);
  const { notebook, sources, directories } = detail;
  const lessonDirectory = directories.find(
    (directory) =>
      directory.parentId === null &&
      directory.title === PROJECT_WIKI_DIRECTORY.lesson,
  );
  const isLesson = (source: KnowledgeSourceSummary) =>
    source.provenance?.role === "lesson" ||
    (lessonDirectory !== undefined &&
      source.directoryId === lessonDirectory.id);
  const lessons = sources.filter(isLesson);
  const pages = sources.filter((source) => !isLesson(source));
  // A failed delete is said once: under 经验 when it was a lesson, under 说明书 otherwise.
  const removedLesson = lessons.some(
    (source) => source.id === rows.remove.variables?.sourceId,
  );

  const list = (entries: KnowledgeSourceSummary[], label: string) => (
    <ItemGroup aria-label={label} className="mt-3">
      {entries.map((source) => (
        <WikiSourceRow key={source.id} rows={rows} source={source} />
      ))}
    </ItemGroup>
  );

  return (
    <>
      <PageSection
        description="员工读代码写的页。员工干活前会先看这里，再去读代码核对。"
        title={PROJECT_WIKI_DIRECTORY.wiki}
      >
        {pages.length === 0 ? (
          <p className="mt-3 text-muted-foreground text-sm">还没有写好的页。</p>
        ) : (
          list(pages, "说明书的页")
        )}
        <SourceRowsFooter
          feedback={feedback}
          rows={rows}
          showsRemoveError={!removedLesson}
          sources={pages}
        />
      </PageSection>
      <PageSection
        action={
          lessonDirectory && !noting ? (
            <Button
              onClick={() => {
                feedback.clearConflict();
                setNoting(true);
              }}
              size="sm"
              variant="outline"
            >
              <IconPlus />
              记一条经验
            </Button>
          ) : undefined
        }
        description="这个项目的坑、你定的规矩、某个决定和原因。员工会记，你也可以自己记。"
        title={PROJECT_WIKI_DIRECTORY.lesson}
      >
        {lessons.length === 0 ? (
          <p className="mt-3 text-muted-foreground text-sm">还没有经验。</p>
        ) : (
          list(lessons, "经验")
        )}
        <SourceRowsFooter
          feedback={feedback}
          rows={rows}
          showsRemoveError={removedLesson}
          sources={lessons}
        />
        {noting && lessonDirectory ? (
          <AddSourceForm
            directoryId={lessonDirectory.id}
            feedback={feedback}
            notebookId={notebook.id}
            onClose={() => setNoting(false)}
          />
        ) : null}
      </PageSection>
    </>
  );
}

function WikiSourceRow({
  rows,
  source,
}: {
  rows: SourceRows;
  source: KnowledgeSourceSummary;
}) {
  const [showCites, setShowCites] = useState(false);
  const provenance = source.provenance;
  const cites = provenance?.cites ?? [];
  return (
    <Item variant="muted">
      <ItemContent>
        <ItemTitle className="flex-wrap">
          {source.title}
          {provenance?.stale ? <Tag tone="warning">可能过时</Tag> : null}
          {provenance?.editedByPerson ? <Tag>你改过</Tag> : null}
        </ItemTitle>
        {provenance?.summary ? (
          <ItemDescription>{provenance.summary}</ItemDescription>
        ) : null}
      </ItemContent>
      <ItemActions>
        {cites.length > 0 ? (
          <Button
            aria-expanded={showCites}
            onClick={() => setShowCites((shown) => !shown)}
            size="sm"
            variant="ghost"
          >
            出处 {cites.length} 个文件
          </Button>
        ) : null}
        <SourceRowActions rows={rows} source={source} />
      </ItemActions>
      {showCites ? (
        <ItemFooter>
          <ul
            aria-label={`${source.title} 的出处`}
            className="flex flex-col gap-0.5 text-muted-foreground text-xs"
          >
            {cites.map((path) => (
              <li className="break-all font-mono" key={path}>
                {path}
              </li>
            ))}
          </ul>
        </ItemFooter>
      ) : null}
    </Item>
  );
}

function CharCounter({ value, id }: { value: string; id: string }) {
  const count = knowledgeChars(value);
  const over = count > KNOWLEDGE_SOURCE_MAX_CHARS;
  return (
    <p
      aria-live="polite"
      className={
        over ? "text-destructive text-xs" : "text-muted-foreground text-xs"
      }
      data-over={over ? "true" : "false"}
      id={id}
    >
      {count.toLocaleString("en-US")} /{" "}
      {KNOWLEDGE_SOURCE_MAX_CHARS.toLocaleString("en-US")} 字符
      {over ? "，超过 64K 上限，请删减后再保存。" : ""}
    </p>
  );
}

function withinLimit(value: string) {
  return (
    value.trim() !== "" && knowledgeChars(value) <= KNOWLEDGE_SOURCE_MAX_CHARS
  );
}

/**
 * 添加资料, or — given a project wiki book's 经验 directory — 记一条经验, which the server keeps as the
 * person's own lesson (and refuses past the book's lesson cap, with a sentence shown here).
 */
function AddSourceForm({
  directoryId,
  feedback,
  notebookId,
  onClose,
}: {
  directoryId?: string;
  feedback: Feedback;
  notebookId: string;
  /** A form opened by a button: closed again on cancel or once saved. */
  onClose?: () => void;
}) {
  const lesson = directoryId !== undefined;
  const heading = lesson ? "记一条经验" : "添加资料";
  const queryClient = useQueryClient();
  const add = useMutation(addSourceMutationOptions(queryClient));
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<KnowledgeSourceKind>("markdown");
  const [content, setContent] = useState("");
  const prefix = `knowledge-new-source-${notebookId}`;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !withinLimit(content)) return;
    feedback.clearConflict();
    add.mutate(
      {
        notebookId,
        title: title.trim(),
        kind,
        content,
        ...(directoryId ? { directoryId } : {}),
      },
      {
        onSuccess: () => {
          setTitle("");
          setContent("");
          onClose?.();
        },
      },
    );
  };

  return (
    <form
      aria-label={heading}
      className="mt-6 flex flex-col gap-2 rounded-lg border border-dashed p-3"
      onSubmit={submit}
    >
      <p className="font-medium text-sm">{heading}</p>
      <label className="text-sm" htmlFor={`${prefix}-title`}>
        {lesson ? "标题" : "资料名称"}
      </label>
      <Input
        id={`${prefix}-title`}
        maxLength={120}
        onChange={(event) => setTitle(event.target.value)}
        value={title}
      />
      <label className="text-sm" htmlFor={`${prefix}-kind`}>
        格式
      </label>
      <select
        className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
        id={`${prefix}-kind`}
        onChange={(event) =>
          setKind(event.target.value === "text" ? "text" : "markdown")
        }
        value={kind}
      >
        <option value="markdown">Markdown</option>
        <option value="text">纯文本</option>
      </select>
      <label className="text-sm" htmlFor={`${prefix}-content`}>
        内容
      </label>
      <Textarea
        aria-describedby={`${prefix}-count`}
        className="min-h-32 font-mono"
        id={`${prefix}-content`}
        onChange={(event) => setContent(event.target.value)}
        value={content}
      />
      <CharCounter id={`${prefix}-count`} value={content} />
      <div className="flex gap-2">
        <Button
          disabled={!title.trim() || !withinLimit(content) || add.isPending}
          type="submit"
        >
          {lesson ? "记下这条经验" : "添加资料"}
        </Button>
        {onClose ? (
          <Button onClick={onClose} type="button" variant="ghost">
            取消
          </Button>
        ) : null}
      </div>
      {add.error && !isKnowledgeConflict(add.error) ? (
        <p className="text-destructive text-sm" role="alert">
          {add.error.message}
        </p>
      ) : null}
    </form>
  );
}

function SourceEditor({
  feedback,
  onClose,
  source,
}: {
  feedback: Feedback;
  onClose: () => void;
  source: KnowledgeSourceSummary;
}) {
  const full = useQuery(
    knowledgeSourceQueryOptions(source.notebookId, source.id),
  );

  if (full.isPending) return <Skeleton className="mt-4 h-32" />;
  if (full.error || !full.data) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        {full.error?.message ?? "读不到这份资料。"}
      </p>
    );
  }
  return (
    <SourceEditorForm
      feedback={feedback}
      // The summary and the full read can briefly disagree after a refresh: the form is drawn from,
      // and saves against, the revision of the full copy it shows.
      key={full.data.revision}
      onClose={onClose}
      source={full.data}
    />
  );
}

function SourceEditorForm({
  feedback,
  onClose,
  source,
}: {
  feedback: Feedback;
  onClose: () => void;
  source: KnowledgeSource;
}) {
  const queryClient = useQueryClient();
  // Callbacks on the options, not on `mutate`: the refetch this write settles with redraws the
  // editor under a new key, and `mutate`'s own callbacks die with the component that called it.
  const update = useMutation({
    ...updateSourceMutationOptions(queryClient),
    onSuccess: onClose,
    onError: (error: Error) => {
      if (isKnowledgeConflict(error)) feedback.onConflict();
    },
  });
  const [title, setTitle] = useState(source.title);
  const [content, setContent] = useState(source.content);
  const prefix = `knowledge-source-${source.id}`;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !withinLimit(content)) return;
    feedback.clearConflict();
    update.mutate({
      notebookId: source.notebookId,
      sourceId: source.id,
      title: title.trim(),
      content,
      revision: source.revision,
    });
  };

  return (
    <form
      aria-label={`编辑资料 ${source.title}`}
      className="mt-4 flex flex-col gap-2 rounded-lg border p-3"
      onSubmit={submit}
    >
      <label className="text-sm" htmlFor={`${prefix}-title`}>
        资料名称
      </label>
      <Input
        id={`${prefix}-title`}
        maxLength={120}
        onChange={(event) => setTitle(event.target.value)}
        value={title}
      />
      <label className="text-sm" htmlFor={`${prefix}-content`}>
        内容（{KIND_LABELS[source.kind] ?? source.kind}）
      </label>
      <Textarea
        aria-describedby={`${prefix}-count`}
        className="min-h-32 font-mono"
        id={`${prefix}-content`}
        onChange={(event) => setContent(event.target.value)}
        value={content}
      />
      <CharCounter id={`${prefix}-count`} value={content} />
      <div className="flex gap-2">
        <Button
          disabled={!title.trim() || !withinLimit(content) || update.isPending}
          type="submit"
        >
          保存资料
        </Button>
        <Button onClick={onClose} type="button" variant="ghost">
          取消
        </Button>
      </div>
      {update.error && !isKnowledgeConflict(update.error) ? (
        <p className="text-destructive text-sm" role="alert">
          {update.error.message}
        </p>
      ) : null}
    </form>
  );
}

/**
 * 授权给: the person's own employees (Wakers), one box each.
 *
 * Only Wakers the person created are offered — the server refuses a binding to anybody else's with
 * a 403, and a box that can only bounce is worse than not drawing it.
 *
 * Hidden ones too: `/api/agents` leaves out the Wakers this person has hidden, which only come back
 * with `?hidden=true`, and a binding one of them holds still lets it read the notebook. Reading the
 * default list alone dropped that box, so the grant could neither be seen nor taken back here.
 */
function AuthorizeFieldset({ detail }: { detail: KnowledgeNotebookDetail }) {
  const queryClient = useQueryClient();
  const shown = useQuery(agentListQueryOptions());
  const hidden = useQuery(agentListQueryOptions(true));
  const agents = {
    isPending: shown.isPending || hidden.isPending,
    error: shown.error ?? hidden.error,
  };
  const setBinding = useMutation(
    setKnowledgeBindingMutationOptions(queryClient),
  );
  const { notebook, bindings } = detail;
  const hiddenIds = new Set((hidden.data ?? []).map((agent) => agent.id));
  const owned = [
    ...(shown.data ?? []),
    ...(hidden.data ?? []).filter(
      (agent) => !(shown.data ?? []).some((other) => other.id === agent.id),
    ),
  ].filter((agent) => agent.mine);
  const bound = new Set(bindings.map((binding) => binding.agentId));

  return (
    <PageSection
      description="勾选的员工可以只读这个知识库；取消勾选立即收回。"
      title="授权"
    >
      <fieldset className="mt-3 flex flex-col gap-2 rounded-lg border p-3">
        <legend className="px-1 font-medium text-sm">授权给</legend>
        {agents.isPending ? (
          <Skeleton className="h-8" />
        ) : agents.error ? (
          <p className="text-destructive text-sm" role="alert">
            读不到你的员工列表。
          </p>
        ) : owned.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            你还没有自己的员工，招聘一位后再来授权。
          </p>
        ) : (
          owned.map((agent) => {
            const id = `knowledge-bind-${notebook.id}-${agent.id}`;
            return (
              // The label sits beside the box rather than around it: wrapped, its text would include
              // the box's own aria-label and name it twice ("小熊审稿 小熊审稿").
              <div className="flex items-center gap-2 text-sm" key={agent.id}>
                <Checkbox
                  aria-label={agent.name}
                  checked={bound.has(agent.id)}
                  disabled={
                    setBinding.isPending &&
                    setBinding.variables?.agentId === agent.id
                  }
                  id={id}
                  onCheckedChange={(checked) =>
                    setBinding.mutate({
                      notebookId: notebook.id,
                      agentId: agent.id,
                      granted: checked === true,
                    })
                  }
                />
                <label htmlFor={id}>{agent.name}</label>
                {hiddenIds.has(agent.id) ? (
                  <span className="text-muted-foreground text-xs">已隐藏</span>
                ) : null}
              </div>
            );
          })
        )}
      </fieldset>
      {setBinding.error ? (
        <p className="mt-2 text-destructive text-sm" role="alert">
          {setBinding.error.message}
        </p>
      ) : null}
    </PageSection>
  );
}
