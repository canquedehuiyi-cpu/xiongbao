import { useMutation } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { motion, useReducedMotion } from "motion/react";
import * as React from "react";
import { FINISH_MS, useNameStep } from "@/components/onboarding/name-step";
import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";
import { currentUserQueryOptions, needsOnboarding } from "@/lib/auth/queries";
import { safeReturnPath } from "@/lib/auth/return-to";
import { completeOnboardingMutationOptions } from "@/lib/onboarding/mutations";
import { queryClient } from "@/query-client";

/** The page the person was on their way to, when it is one of this site's own. */
function nextPage(value: unknown): string | undefined {
  const next = safeReturnPath(value);
  // Back to this page would go round in circles.
  return next && !/^\/onboarding(?:[/?#]|$)/.test(next) ? next : undefined;
}

/**
 * The one question before the app: what to call somebody whose account carries no name.
 *
 * It used to be three screens for everybody: a permission switch, a model prompt and where the 分身
 * finds its material. Each has a safe default or belongs to the task that needs it, and together
 * they stood between a new person and their first message (Feng, 2026-12-26). What always asks is
 * said on the home page now, the switch is in 设置 › 审批与安全, and the material is on the 分身's
 * own page. Somebody whose name is known never comes here (`needsOnboarding`).
 */
export const Route = createFileRoute("/_authed/onboarding")({
  /*
   * `next`: where the person was going when the gate sent them here (`_authed.tsx`), so a link
   * opened before the first sign-in still ends on its page. Old `?step=` links are ignored.
   */
  validateSearch: (search: Record<string, unknown>): { next?: string } => ({
    // Named even when absent: the router lays this over the raw search, so a key left out would
    // keep whatever was typed into the address.
    next: nextPage(search.next),
  }),
  beforeLoad: async ({ context, search }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    // Somebody who has finished, or whose deployment tracks no onboarding, has no business here.
    if (!user || !needsOnboarding(user)) {
      throw redirect({ href: search.next ?? "/" });
    }
  },
  component: RouteComponent,
});

function RouteComponent() {
  const navigate = useNavigate();
  const { next } = Route.useSearch();
  // Read once: saving the name makes it known, and the address may change under the finish.
  const [destination] = React.useState(next ?? "/");
  const complete = useMutation(completeOnboardingMutationOptions(queryClient));

  /*
   * Get started saves the name first. Then completion is saved, the orb plays its finish, the page
   * fades, and the app opens. A completion that fails is said here, and either button can be
   * pressed again.
   */
  const reduced = useReducedMotion() === true;
  const [finished, setFinished] = React.useState(false);
  const [leaving, setLeaving] = React.useState(false);
  // Why skipping didn't work. A failure while saving a name is said under the field instead.
  const [skipError, setSkipError] = React.useState<string | null>(null);
  const leavingBy = React.useRef(false);
  const finish = async () => {
    if (leavingBy.current) return;
    leavingBy.current = true;
    try {
      await complete.mutateAsync(undefined);
    } catch (error) {
      leavingBy.current = false;
      throw error;
    }
    setFinished(true);
    await new Promise((resolve) =>
      setTimeout(resolve, reduced ? 150 : FINISH_MS),
    );
    setLeaving(true);
  };
  React.useEffect(() => {
    if (!leaving) return;
    // Navigation must also complete in a background tab, where animation frames may pause.
    const timer = setTimeout(
      () => navigate({ href: destination, replace: true }),
      reduced ? 0 : 300,
    );
    return () => clearTimeout(timer);
  }, [leaving, navigate, reduced, destination]);

  const name = useNameStep({ finish, finished });

  return (
    // Outside `_app` on purpose: no sidebar and no chrome until onboarding is done.
    // The fade runs only after the completion is saved, so a failed save never fades a page the
    // person still needs, and navigation waits for the fade, so the next screen never pops in over
    // a half-faded onboarding.
    <motion.div
      animate={{ opacity: leaving ? 0 : 1 }}
      className={`min-h-svh w-full ${leaving ? "pointer-events-none" : ""}`}
      initial={false}
      transition={{ duration: reduced ? 0 : 0.3, ease: "easeOut" }}
    >
      <OnboardingWizard
        steps={[
          {
            ...name,
            // A name is nice to have, not a condition for the first message.
            secondary: {
              label: "以后再说",
              onClick: () => {
                if (leavingBy.current || complete.isPending || finished) return;
                setSkipError(null);
                void finish().catch((error: unknown) =>
                  setSkipError(
                    (error instanceof Error && error.message) ||
                      "没能完成设置，请重试。",
                  ),
                );
              },
            },
            notice: skipError ? (
              <p
                className="text-sm text-center text-destructive lg:text-left"
                role="alert"
              >
                {skipError}
              </p>
            ) : undefined,
          },
        ]}
      />
    </motion.div>
  );
}
