export function agreedTerms(origin: string): Promise<{ legalVersion?: string }>;

/** A Playwright page, as far as this needs one. */
export function agreeOnPage(page: {
  getByRole(
    role: "checkbox",
    options: { name: RegExp },
  ): { count(): Promise<number>; check(): Promise<unknown> };
}): Promise<void>;
