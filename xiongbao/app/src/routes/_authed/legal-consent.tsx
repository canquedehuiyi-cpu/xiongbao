import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { PageShell } from "@/components/layout/page-shell";
import { CloseAccountDialog } from "@/components/legal/close-account-dialog";
import {
  LegalConsentCheckbox,
  useConsentTick,
} from "@/components/legal/legal-links";
import { Button } from "@/components/ui/button";
import { signOutMutationOptions } from "@/lib/auth/mutations";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { safeReturnPath } from "@/lib/auth/return-to";
import { acceptLegalMutationOptions } from "@/lib/legal/mutations";
import {
  consentHistoryQueryOptions,
  legalSummaryQueryOptions,
} from "@/lib/legal/queries";
import { searchTextEntry } from "@/lib/search-text";
import { queryClient } from "@/query-client";

/**
 * 新公布或更新过的《用户协议》和《隐私政策》：登录后先到这里，同意了才进应用（`_authed.tsx` 的守卫）。
 * 不同意的人可以退出登录，也可以在这里注销账号。
 */
export const Route = createFileRoute("/_authed/legal-consent")({
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
    const back = safeReturnPath(
      searchTextEntry("redirect", search.redirect).redirect,
    );
    return back ? { redirect: back } : {};
  },
  beforeLoad: async ({ context, search }) => {
    // Asked now: a page that has been open since before the texts were published still remembers "not due".
    const user = await context.queryClient.fetchQuery({
      ...currentUserQueryOptions(),
      staleTime: 0,
    });
    // Agreed meanwhile, on the phone for one: back to the page that sent this person here.
    if (user?.legalConsentDue) return;
    if (search.redirect) throw redirect({ href: search.redirect });
    throw redirect({ to: "/" });
  },
  component: LegalConsentPage,
});

function LegalConsentPage() {
  const back = safeReturnPath(Route.useSearch().redirect);
  const navigate = useNavigate();
  const legal = useQuery(legalSummaryQueryOptions());
  // 只为说明为什么又问一次。读不到也不妨碍同意，所以它出错不写在页面上。
  const history = useQuery(consentHistoryQueryOptions());
  const again = history.data?.published ? history.data.because : null;
  const accept = useMutation(acceptLegalMutationOptions(queryClient));
  const signOut = useMutation(signOutMutationOptions(queryClient));
  const [closing, setClosing] = useState(false);
  const revision = legal.data?.published ? legal.data.revision : undefined;
  const tick = useConsentTick(revision);
  // The line over the box already says that the texts changed; the refusal that found out says it again.
  const failure =
    signOut.error ?? legal.error ?? (tick.outdated ? null : accept.error);

  return (
    <main className="min-h-dvh bg-background">
      <PageShell
        description="继续使用前，请先阅读《用户协议》和《隐私政策》。"
        title="请确认协议和隐私政策"
      >
        <div className="flex flex-col gap-4">
          {legal.data?.published ? (
            <p className="text-muted-foreground text-sm">
              由{legal.data.operator.name}公布，版本 {legal.data.version}，
              {legal.data.effectiveDate} 起生效。
            </p>
          ) : null}
          {again ? <p className="text-sm">{again}</p> : null}
          <LegalConsentCheckbox
            tick={{
              ...tick,
              setAgreed: (next) => {
                accept.reset();
                tick.setAgreed(next);
              },
            }}
          />
          {failure ? (
            <p className="text-destructive text-sm" role="alert">
              {failure.message}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={!tick.agreed || accept.isPending}
              onClick={() => {
                if (revision === undefined) return;
                accept.mutate(revision, {
                  onSuccess: () =>
                    back ? navigate({ href: back }) : navigate({ to: "/" }),
                  onError: () => tick.setAgreed(false),
                });
              }}
              size="lg"
            >
              {accept.isPending ? "请稍候…" : "同意并继续"}
            </Button>
            <Button
              disabled={signOut.isPending}
              onClick={() =>
                signOut.mutate(undefined, {
                  onSuccess: () => navigate({ to: "/sign" }),
                })
              }
              size="lg"
              variant="outline"
            >
              退出登录
            </Button>
            <Button onClick={() => setClosing(true)} size="lg" variant="ghost">
              不同意，注销账号
            </Button>
          </div>
        </div>
        <CloseAccountDialog onOpenChange={setClosing} open={closing} />
      </PageShell>
    </main>
  );
}
