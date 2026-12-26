/**
 * Where a refused sign-in comes back to when it named no page of its own (the desktop and mobile apps),
 * or when nobody knows any more which one it was: our sign-in screen, which says why.
 *
 * On this server's own address where it serves the pages itself, which is every image we ship. Otherwise
 * where people open the app. That one is written by hand and nothing has checked it: it can lack its
 * `https://` or be a pattern, which has never stopped anybody from signing in and must not stop the
 * server from starting, so whatever is not a plain address is passed over.
 */
export function signInPage(
  pages: { appDistDir?: string; appUrl?: string },
  baseUrl: string,
): string {
  const apart = pages.appDistDir ? undefined : pages.appUrl;
  const plain =
    apart !== undefined &&
    /^https?:\/\/[^*]+$/i.test(apart) &&
    URL.canParse("/sign", apart);
  return new URL("/sign", plain ? apart : baseUrl).toString();
}
