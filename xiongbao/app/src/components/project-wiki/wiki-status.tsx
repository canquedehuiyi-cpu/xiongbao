import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  RunWikiDialog,
  type RunWikiMode,
} from "@/components/project-wiki/run-wiki-dialog";
import { Button } from "@/components/ui/button";
import {
  type ProjectWikiStatus,
  projectWikiStatusQueryOptions,
} from "@/lib/project-wiki/queries";

/** A commit as a person reads it: its first seven characters. */
export const shortCommit = (commit: string) => commit.slice(0, 7);

/** 「更新于 a1b2c3d · 12 页 · 8 条经验」: one wiki book in a line. A folder project has no commit. */
export function wikiBookSummary(book: {
  commit: string | null;
  pages: number;
  lessons: number;
}): string {
  return [
    ...(book.commit ? [`更新于 ${shortCommit(book.commit)}`] : []),
    `${book.pages} 页`,
    `${book.lessons} 条经验`,
  ].join(" · ");
}

/**
 * What the projects page says about one project's wiki, or null when there is none yet. When the last
 * run stopped short, the server's sentence on why (and what to do) follows.
 */
export function wikiStatusSentence(status: ProjectWikiStatus): string | null {
  const commit = status.commit
    ? `，对应提交 ${shortCommit(status.commit)}`
    : "";
  const why = status.note ? `。${status.note}` : "";
  switch (status.state) {
    case "none":
      return null;
    case "ready":
      return `说明书：已生成，${status.pages} 页${commit}${why}`;
    case "incomplete":
      return `说明书：未完成，已写 ${status.pages} 页${commit}${why}`;
    case "queued":
    case "running": {
      const progress =
        status.planned > 0
          ? ` 已写 ${status.written}/${status.planned} 页`
          : "";
      const waiting = status.waitingForDevice
        ? `${progress ? "，" : " "}等设备上线后继续`
        : "";
      return `生成中……${progress}${waiting}`;
    }
  }
}

/**
 * One project's wiki on the projects page: how far it is, and 生成说明书 / 更新说明书 / 在知识库里打开.
 *
 * Nothing at all where the wiki does not exist as a feature: off device mode the status read answers
 * 404 and comes back as `null`. A run under way is read again every few seconds until it ends.
 */
export function WikiStatus({ projectId }: { projectId: string }) {
  const status = useQuery(projectWikiStatusQueryOptions(projectId));
  const [dialog, setDialog] = useState<RunWikiMode | null>(null);
  if (status.isPending) return null;
  if (status.error)
    return (
      <p className="text-destructive text-xs" role="alert">
        {status.error.message}
      </p>
    );
  const wiki = status.data;
  if (!wiki) return null;
  const sentence = wikiStatusSentence(wiki);
  const busy = wiki.state === "queued" || wiki.state === "running";

  const update = busy ? null : (
    <Button
      onClick={() => setDialog(wiki.state === "none" ? "generate" : "update")}
      size="sm"
      variant="outline"
    >
      {wiki.state === "none" ? "生成说明书" : "更新说明书"}
    </Button>
  );
  const open =
    wiki.notebookId && wiki.state !== "none" ? (
      <Button
        render={
          <Link
            search={{ notebook: wiki.notebookId }}
            to="/capabilities/knowledge"
          />
        }
        size="sm"
        variant="ghost"
      >
        在知识库里打开
      </Button>
    ) : null;

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {sentence ? (
        <span className="text-muted-foreground" role="status">
          {sentence}
        </span>
      ) : null}
      {/* The buttons are one row that wraps as a whole, so 在知识库里打开 stays beside 更新说明书. */}
      {update || open ? (
        <div className="flex shrink-0 items-center gap-2">
          {update}
          {open}
        </div>
      ) : null}
      <RunWikiDialog
        mode={dialog ?? "generate"}
        onOpenChange={(next) => {
          if (!next) setDialog(null);
        }}
        open={dialog !== null}
        projectId={projectId}
      />
    </div>
  );
}
