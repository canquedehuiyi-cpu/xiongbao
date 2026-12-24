import { useQuery } from "@tanstack/react-query";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { cn } from "@/lib/utils";

/**
 * The XiongBao release the server runs, in tiny type: to the right of the person's name in the
 * default sidebar, and under it in the OpenDots skin. The server's own answer, so it names what is
 * deployed rather than what this bundle was built from. Said to be the server's, because the desktop
 * app that shows this page has a version of its own in its tray, and the two are released apart.
 * Nothing at all when the server has no version to give, as in development.
 */
export function XiongBaoVersion({
  className,
  stacked = false,
}: {
  className?: string;
  /** The word over the number, where there is no room for one line. */
  stacked?: boolean;
}) {
  const { data: user } = useQuery(currentUserQueryOptions());
  const version = user?.xiongbaoVersion;
  if (!version) return null;
  return (
    <span
      className={cn("block truncate tabular-nums", className)}
      data-slot="xiongbao-version"
    >
      服务器{stacked ? <br /> : " "}
      {/^\d/.test(version) ? `v${version}` : version}
    </span>
  );
}
