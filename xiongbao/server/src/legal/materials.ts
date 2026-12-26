import { createHash } from "node:crypto";
import {
  checkLegalMaterials,
  type LegalMaterials,
  readLegalFiles,
  TEST_ONLY,
} from "@xiongbao/shared/legal-materials";
import { resolveTenantPackageDirectory } from "../tenant-package-path";

/**
 * What somebody agrees to: the version and the texts themselves. Screens send it back as they got it, so
 * that a text changed without a new version is never agreed to by a page that still showed the old one.
 */
export const revisionOf = ({
  version,
  contentDigest,
}: Pick<PublishedLegal, "version" | "contentDigest">): string =>
  `${version}-${contentDigest.slice(0, 12)}`;

/** The words, whichever way the file ends its lines: a checkout on Windows must not ask everybody again. */
const words = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/** What this deployment publishes, or everything that still keeps it from publishing anything. */
export type PublishedLegal = LegalMaterials & {
  /** SHA-256 of both texts, kept with each agreement: another text is asked for again, whatever the version says. */
  contentDigest: string;
};

export type LegalState = {
  published: PublishedLegal | null;
  /** What is missing, or, with a test set published, that it is one. */
  problems: readonly string[];
};

/** Read once at start, as the rest of the tenant package is: a new text takes a restart. */
export function loadLegalMaterials(packageDirectory: string): LegalState {
  const { materials, problems } = checkLegalMaterials(
    readLegalFiles(resolveTenantPackageDirectory(packageDirectory)),
  );
  if (!materials) return { published: null, problems };
  return {
    published: {
      ...materials,
      contentDigest: createHash("sha256")
        .update(
          JSON.stringify([words(materials.terms), words(materials.privacy)]),
        )
        .digest("hex"),
    },
    problems: materials.testOnly ? [TEST_ONLY] : [],
  };
}
