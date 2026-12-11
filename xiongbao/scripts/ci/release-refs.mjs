// The released version, wherever a customer copies it from (online audit 2026-12-11, P0-1).
//
// README's quick start, the deployment manual's Compose example, delivery.env.example and the chart's
// appVersion (its default image tag) each name a release. They must name package.json's version,
// which release-tag.mjs already requires to equal the tag being released, so a command copied from
// any of them pulls an image that exists. `release-refs.test.mjs` runs this against the tree in CI.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Where a release is named. `line` picks the lines to read; every version on such a line must be the
 * current one. A rule that matches no line is itself reported, so rewording a file cannot quietly
 * switch its check off.
 */
export const RELEASE_REFS = [
  {
    file: "README.md",
    line: /XIONGBAO_TAG|XiongbaoTag|服务端镜像/,
  },
  { file: "xiongbao/docs/deployment-xiongbao.md", line: /^XIONGBAO_TAG=/ },
  {
    file: "xiongbao/docker/delivery.env.example",
    line: /XIONGBAO_(?:TAG|IMAGE)=/,
  },
  { file: "xiongbao/charts/xiongbao/Chart.yaml", line: /^appVersion:/ },
];

// A version, with or without its `v`; not the device's (`device-v0.2.4-rc.1`), which is released on its
// own tags, and not part of a longer number. `${XIONGBAO_TAG:-v0.2.21}` counts.
const VERSION =
  /(?<![\w.])(?<!device-)v?(\d+\.\d+\.\d+(?:-rc\.\d+)?)(?![\w.])/g;

/** Every place under root that names a release other than package.json's, as `file:line` messages. */
export function staleReleaseRefs(root) {
  const { version } = JSON.parse(
    readFileSync(join(root, "xiongbao", "package.json"), "utf8"),
  );
  const stale = [];
  for (const rule of RELEASE_REFS) {
    const lines = readFileSync(join(root, rule.file), "utf8").split(/\r?\n/);
    let seen = false;
    lines.forEach((text, index) => {
      if (!rule.line.test(text)) return;
      for (const match of text.matchAll(VERSION)) {
        seen = true;
        if (match[1] !== version)
          stale.push(
            `${rule.file}:${index + 1} names ${match[1]}, package.json is ${version}`,
          );
      }
    });
    if (!seen)
      stale.push(
        `${rule.file}: no line names the image tag any more; update RELEASE_REFS in scripts/ci/release-refs.mjs`,
      );
  }
  return stale;
}
