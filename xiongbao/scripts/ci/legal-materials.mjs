// Legal materials gate for .github/workflows/release.yml and device-release.yml.
//
//   bun scripts/ci/legal-materials.mjs <tag> [package directory]
//
// Run from xiongbao/. A tag without -rc.N is a commercial release: it stops here while the tenant package's
// legal/ directory (examples/xiongbao by default) is missing a real privacy policy, terms, or who operates
// the service. For an -rc tag the same list is printed and nothing stops. Without a tag, for a person
// filling the files in, it checks the way a commercial release does.
//
// There is no switch to turn it off: what is missing is a document, and only the company can write it.
// It runs in the first job, before `bun install`, so it imports nothing that has to be installed.
import { join } from "node:path";
import {
  checkLegalMaterials,
  readLegalFiles,
  TEST_ONLY,
} from "../../shared/legal-materials.ts";

export const DEFAULT_PACKAGE = join("examples", "xiongbao");

/** Anything that is not an -rc counts as commercial, a tag this script does not know included. */
export const isCommercial = (tag) => !/-rc\.[1-9]\d*$/.test(tag ?? "");

/** What to print and whether to stop. One annotation per missing item, each on its own line. */
export function legalReport(tag, problems) {
  if (problems.length === 0)
    return { code: 0, lines: ["法律材料齐全，可以构建正式版。"] };
  const commercial = isCommercial(tag);
  const kind = commercial ? "error" : "warning";
  return {
    code: commercial ? 1 : 0,
    lines: [
      ...problems.map(
        // A value somebody typed may hold a line break, and the rest would read as a second command.
        (problem) => `::${kind}::法律材料 ${problem.replace(/\s+/g, " ")}`,
      ),
      commercial
        ? `${problems.length} 项法律材料缺失或不合格，不能构建正式版。要求见 docs/legal-materials.md；内测请用 -rc 标签。`
        : `${problems.length} 项法律材料缺失或不合格。内测版不受影响，正式版会在这里停下。`,
    ],
  };
}

if (import.meta.main) {
  const [tag, directory = DEFAULT_PACKAGE] = process.argv.slice(2);
  const { materials, problems } = checkLegalMaterials(
    readLegalFiles(directory),
  );
  const { code, lines } = legalReport(
    tag,
    materials?.testOnly ? [TEST_ONLY] : problems,
  );
  for (const line of lines) console.log(line);
  process.exit(code);
}
