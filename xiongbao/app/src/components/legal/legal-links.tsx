import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import {
  LEGAL_TITLES,
  type LegalDocument,
  legalSummaryQueryOptions,
} from "@/lib/legal/queries";

/** One of the two texts, in a new tab: whoever reads it comes back to a form that is still filled in. */
export function LegalLink({ document }: { document: LegalDocument }) {
  return (
    <Link
      className="text-foreground underline underline-offset-4"
      params={{ document }}
      rel="noopener"
      target="_blank"
      to="/legal/$document"
    >
      《{LEGAL_TITLES[document]}》
    </Link>
  );
}

/**
 * What somebody ticked, by the texts it was ticked for. The page reads what is in force again on its own (a
 * laptop that comes back online), and a tick for the texts from before says nothing about the new ones.
 */
export function useConsentTick(revision: string | undefined) {
  const [ticked, setTicked] = useState<string>();
  const [read, setRead] = useState(revision);
  if (read === undefined && revision !== undefined) setRead(revision);
  const agreed = revision !== undefined && ticked === revision;
  return {
    agreed,
    /** The texts changed while the page was open. Said until the new ones are ticked. */
    outdated: revision !== undefined && read !== undefined && read !== revision,
    setAgreed: (next: boolean) => {
      setTicked(next ? revision : undefined);
      setRead(revision);
    },
  };
}

/** Agreeing is a choice somebody makes: the box starts empty, every time. */
export function LegalConsentCheckbox({
  tick: { agreed, outdated, setAgreed },
}: {
  tick: ReturnType<typeof useConsentTick>;
}) {
  return (
    <div className="flex flex-col gap-1">
      {outdated ? (
        <p className="px-1 text-destructive text-sm" role="alert">
          《用户协议》和《隐私政策》刚刚更新过，请阅读新的版本后再同意。
        </p>
      ) : null}
      <div className="flex items-start gap-2 px-1 text-[13px] text-muted-foreground leading-relaxed">
        <Checkbox
          aria-label="我已阅读并同意《用户协议》和《隐私政策》"
          checked={agreed}
          className="mt-[3px]"
          onCheckedChange={(next) => setAgreed(next === true)}
        />
        <span>
          我已阅读并同意
          <LegalLink document="terms" />和<LegalLink document="privacy" />
        </span>
      </div>
    </div>
  );
}

/** Where a filing number is looked up. The rules ask for the number to link there. */
export const ICP_LOOKUP = "https://beian.miit.gov.cn/";
export const POLICE_LOOKUP = "https://beian.mps.gov.cn/";

/**
 * Under the sign-in card, for anybody: the two texts, who runs this, and the filing numbers. The texts open in
 * a new tab, as {@link LegalLink} does, so the form and the invitation in this address stay where they are.
 */
export function LegalFooter() {
  const { data: legal } = useQuery(legalSummaryQueryOptions());
  if (!legal?.published) return null;
  return (
    <footer className="mt-6 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center text-[12px] text-muted-foreground">
      <Link
        params={{ document: "terms" }}
        rel="noopener"
        target="_blank"
        to="/legal/$document"
      >
        用户协议
      </Link>
      <Link
        params={{ document: "privacy" }}
        rel="noopener"
        target="_blank"
        to="/legal/$document"
      >
        隐私政策
      </Link>
      <span>{legal.operator.name}</span>
      <a href={ICP_LOOKUP} rel="noreferrer" target="_blank">
        {legal.icpNumber}
      </a>
      {legal.policeNumber ? (
        <a href={POLICE_LOOKUP} rel="noreferrer" target="_blank">
          {legal.policeNumber}
        </a>
      ) : null}
    </footer>
  );
}
