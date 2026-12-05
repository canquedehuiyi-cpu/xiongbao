import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { CapabilitiesShell } from "@/components/capabilities/capabilities-shell";
import { KnowledgeScreen } from "@/components/knowledge/knowledge-screen";

/** 能力 › 知识库：整个知识库页（`/knowledge` 与 `/resources?tab=knowledge` 重定向到这里）。 */
export const Route = createFileRoute("/_authed/_app/capabilities/knowledge")({
  // 搜索框里的字，和打开哪一本（项目页的「在知识库里打开」带过来）。路由会把纯数字解析成数字，所以数字
  // 也收成文字。
  validateSearch: (
    search: Record<string, unknown>,
  ): { q?: string; notebook?: string } => {
    const q = typeof search.q === "number" ? String(search.q) : search.q;
    return {
      ...(typeof q === "string" && q ? { q } : {}),
      ...(typeof search.notebook === "string" && search.notebook
        ? { notebook: search.notebook }
        : {}),
    };
  },
  component: KnowledgePage,
});

function KnowledgePage() {
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const [query, setQuery] = useState(search.q ?? "");
  return (
    <CapabilitiesShell>
      <KnowledgeScreen
        notebook={search.notebook}
        onQuery={(value) => {
          setQuery(value);
          // Typing replaces history, so every keystroke is not a step for Back.
          navigate({
            search: (previous) => ({
              ...previous,
              q: value || undefined,
            }),
            replace: true,
          });
        }}
        query={query}
      />
    </CapabilitiesShell>
  );
}
