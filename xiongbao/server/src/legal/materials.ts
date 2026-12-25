import { createHash } from "node:crypto";
import {
  checkLegalMaterials,
  type LegalMaterials,
  readLegalFiles,
} from "@xiongbao/shared/legal-materials";
import { resolveTenantPackageDirectory } from "../tenant-package-path";

/** What this deployment publishes, or everything that still keeps it from publishing anything. */
export type PublishedLegal = LegalMaterials & {
  /** SHA-256 of both texts, kept with each agreement: what was agreed to, whatever the version says. */
  contentDigest: string;
};

export type LegalState = {
  published: PublishedLegal | null;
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
        .update(JSON.stringify([materials.terms, materials.privacy]))
        .digest("hex"),
    },
    problems: [],
  };
}
