import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Streamdown } from "streamdown";
import { PageShell } from "@/components/layout/page-shell";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  LEGAL_TITLES,
  type LegalDocument,
  legalSummaryQueryOptions,
  legalTextQueryOptions,
} from "@/lib/legal/queries";
import { markdownComponents, markdownPlugins } from "@/lib/markdown";

/** 隐私政策和用户协议：不用登录就能看，注册前要先读得到。正文由部署方提供，见 docs/legal-materials.md。 */
export const Route = createFileRoute("/legal/$document")({
  beforeLoad: ({ params }) => {
    if (!Object.hasOwn(LEGAL_TITLES, params.document))
      throw redirect({ to: "/" });
  },
  component: LegalDocumentPage,
});

/**
 * 正文通常以自己的标题开头，页面已经写了标题，同一句不重复。两份文本按文件名互相引用（`privacy.md`、`terms.md`），
 * 在网页上指到对应的页面。
 */
const forPage = (text: string, title: string) =>
  text
    .replace(new RegExp(`^\\s*#\\s+${title}\\s*(?:\\n|$)`), "")
    .replace(/\]\((?:\.\/)?(privacy|terms)\.md(?=[)#])/g, "](/legal/$1");

function LegalDocumentPage() {
  const document = Route.useParams().document as LegalDocument;
  const summary = useQuery(legalSummaryQueryOptions());
  const published = summary.data?.published ? summary.data : null;
  const text = useQuery({
    ...legalTextQueryOptions(document),
    enabled: published !== null,
  });
  const { data: user } = useQuery(currentUserQueryOptions());
  const failure = summary.error ?? text.error;

  return (
    <main className="min-h-dvh bg-background">
      <PageShell
        backButton={
          user
            ? { label: "设置", linkProps: { to: "/settings" } }
            : { label: "登录", linkProps: { to: "/sign" } }
        }
        description={
          published
            ? `${published.operator.name} · 版本 ${published.version} · ${published.effectiveDate} 起生效`
            : undefined
        }
        title={LEGAL_TITLES[document]}
      >
        {/* `prose` puts nothing between the heading and what follows it. */}
        <div className="mt-8">
          {failure ? (
            <p className="text-destructive text-sm" role="alert">
              {failure.message}
            </p>
          ) : summary.isPending ? null : !published ? (
            <p className="text-muted-foreground text-sm">
              这里还没有公布{LEGAL_TITLES[document]}。需要了解请联系管理员。
            </p>
          ) : text.data ? (
            <Streamdown
              // A section's heading stays under the page's own title in size.
              className="break-words text-sm leading-relaxed [&_h1]:text-lg [&_h2]:text-lg [&_h3]:text-base"
              components={markdownComponents}
              mode="static"
              plugins={markdownPlugins}
            >
              {forPage(text.data.text, LEGAL_TITLES[document])}
            </Streamdown>
          ) : null}
        </div>
      </PageShell>
    </main>
  );
}
