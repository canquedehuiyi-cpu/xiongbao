// What a scripted password sign-up has to agree to: the terms and the privacy policy the server has published,
// by their `revision`, or nothing while it publishes none (docs/legal-materials.md). Without it these checks
// would start failing the day the real texts are added. An older server has no such address and asks for
// nothing.
//
//   { name, email, password, ...(await agreedTerms(origin)) }
export async function agreedTerms(origin) {
  const legal = await fetch(`${origin}/api/legal`, {
    signal: AbortSignal.timeout(15_000),
  })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  return legal?.published ? { legalVersion: legal.revision } : {};
}

/** The same on the sign-in page: tick the box, where there is one. */
export async function agreeOnPage(page) {
  const box = page.getByRole("checkbox", { name: /我已阅读并同意/ });
  if ((await box.count()) > 0) await box.check();
}
