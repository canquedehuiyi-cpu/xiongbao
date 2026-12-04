import { createFileRoute, redirect } from "@tanstack/react-router";
import { LEGACY_PAGES } from "@/lib/agents/legacy-routes";

/**
 * `/knowledge` 早先并进了能力与资源 › 知识库，现在是能力 › 知识库（M5b）。`?notebook=<id>` 照带，
 * 到了那边直接打开这一本。
 */
export const Route = createFileRoute("/_authed/_app/knowledge")({
  validateSearch: (search: Record<string, unknown>): { notebook?: string } =>
    typeof search.notebook === "string" && search.notebook
      ? { notebook: search.notebook }
      : {},
  beforeLoad: ({ search }) => {
    throw redirect({
      to: LEGACY_PAGES["/knowledge"],
      search,
      replace: true,
    });
  },
});
