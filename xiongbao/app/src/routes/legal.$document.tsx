import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { GalleryMarkdown } from "@/components/gallery/markdown";
import { PageShell } from "@/components/layout/page-shell";
import {
  LEGAL_TITLES,
  type LegalDocument,
  legalSummaryQueryOptions,
  legalTextQueryOptions,
} from "@/lib/legal/queries";

/** 隐私政策和用户协议：不用登录就能看，注册前要先读得到。正文由部署方提供，见 docs/legal-materials.md。 */
export const Route = createFileRoute("/legal/$document")({
  beforeLoad: ({ params }) => {
    if (!Object.hasOwn(LEGAL_TITLES, params.document))
      throw redirect({ to: "/" });
  },
  component: LegalDocumentPage,
});

function LegalDocumentPage() {
  const document = Route.useParams().document as LegalDocument;
  const summary = useQuery(legalSummaryQueryOptions());
  const published = summary.data?.published ? summary.data : null;
  const text = useQuery({
    ...legalTextQueryOptions(document),
    enabled: published !== null,
  });
  const failure = summary.error ?? text.error;

  return (
    <main className="min-h-dvh bg-background">
      <PageShell
        description={
          published
            ? `${published.operator.name} · 版本 ${published.version} · ${published.effectiveDate} 起生效`
            : undefined
        }
        title={LEGAL_TITLES[document]}
      >
        {failure ? (
          <p className="text-destructive text-sm" role="alert">
            {failure.message}
          </p>
        ) : summary.isPending ? null : !published ? (
          <p className="text-muted-foreground text-sm">
            这里还没有公布{LEGAL_TITLES[document]}。需要了解请联系管理员。
          </p>
        ) : text.data ? (
          <GalleryMarkdown className="text-sm leading-relaxed">
            {text.data.text}
          </GalleryMarkdown>
        ) : null}
      </PageShell>
    </main>
  );
}
