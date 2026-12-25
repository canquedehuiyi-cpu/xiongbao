import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  RELEASE_REFS,
  staleDeviceRefs,
  staleReleaseRefs,
} from "./release-refs.mjs";

/*
 * The version a customer copies is the version that was released (online audit 2026-12-11, P0-1).
 *
 * README's quick start, the deployment manual's Compose example and delivery.env.example named
 * v0.2.13 and v0.2.17 long after this repository's first release (v0.2.18): every command a new
 * customer copied failed with "manifest unknown" or a 404, and CI never noticed, because the clean
 * deploy passes its own tag. The chart's default image tag came from appVersion "1.0.0", a tag that
 * never existed. Each of these now has to say package.json's version, which the release workflow
 * already requires to equal the tag being released.
 */

const repo = join(import.meta.dir, "..", "..", "..");
const dirs = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "release-refs-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** One file per rule, each naming `version` where the rule looks. */
function current(version) {
  return {
    "xiongbao/package.json": JSON.stringify({ version }),
    "README.md": [
      `| 服务端镜像 | \`v${version}\` | \`ghcr.io/o/xiongbao:v${version}\` |`,
      `XIONGBAO_TAG=\${XIONGBAO_TAG:-v${version}}`,
      `$XiongbaoTag = if ($env:XIONGBAO_TAG) { $env:XIONGBAO_TAG } else { 'v${version}' }`,
    ].join("\n"),
    "xiongbao/docs/deployment-xiongbao.md": `XIONGBAO_TAG=v${version}\n`,
    "xiongbao/docker/delivery.env.example": [
      `# XIONGBAO_TAG=v${version}`,
      `# XIONGBAO_IMAGE=ghcr.io/o/xiongbao:v${version}`,
    ].join("\n"),
    "xiongbao/charts/xiongbao/Chart.yaml": `version: 0.2.0\nappVersion: "${version}"\n`,
  };
}

test("this repository's quick start, manual, env example and chart name the released version", () => {
  expect(staleReleaseRefs(repo)).toEqual([]);
});

test("a reference to an older release is reported with its file and line", () => {
  const files = current("0.2.21");
  files["xiongbao/docs/deployment-xiongbao.md"] =
    "## 部署\n\nXIONGBAO_TAG=v0.2.17\n";
  files["xiongbao/charts/xiongbao/Chart.yaml"] =
    'version: 0.2.0\nappVersion: "1.0.0"\n';
  expect(staleReleaseRefs(tree(files))).toEqual([
    "xiongbao/docs/deployment-xiongbao.md:3 names 0.2.17, package.json is 0.2.21",
    "xiongbao/charts/xiongbao/Chart.yaml:2 names 1.0.0, package.json is 0.2.21",
  ]);
});

test("every version on a quick-start line counts, not only the first", () => {
  const files = current("0.2.21");
  files["README.md"] = files["README.md"].replace(
    "ghcr.io/o/xiongbao:v0.2.21",
    "ghcr.io/o/xiongbao:v0.2.13",
  );
  expect(staleReleaseRefs(tree(files))).toEqual([
    "README.md:1 names 0.2.13, package.json is 0.2.21",
  ]);
});

test("a shell default (XIONGBAO_TAG:-v…) is read, while a device tag is not the server's", () => {
  const files = current("0.2.21");
  files["README.md"] = [
    "| 服务端镜像 | `v0.2.21` | `ghcr.io/o/xiongbao:v0.2.21` |",
    `XIONGBAO_TAG=\${XIONGBAO_TAG:-v0.2.13}`,
    "$XiongbaoTag = if ($env:XIONGBAO_TAG) { $env:XIONGBAO_TAG } else { 'v0.2.21' }",
    "| 服务端镜像（设备端见下） | `device-v0.2.4-rc.1` 另行发布 | `v0.2.21` |",
  ].join("\n");
  expect(staleReleaseRefs(tree(files))).toEqual([
    "README.md:2 names 0.2.13, package.json is 0.2.21",
  ]);
});

test("a file that no longer has the line a rule reads is reported, not passed", () => {
  const files = current("0.2.21");
  files["xiongbao/docs/deployment-xiongbao.md"] = "## 部署\n\n见 README。\n";
  expect(staleReleaseRefs(tree(files))).toEqual([
    "xiongbao/docs/deployment-xiongbao.md: no line names the image tag any more; update RELEASE_REFS in scripts/ci/release-refs.mjs",
  ]);
});

test("the rules cover the quick start, the manual, the env example and the chart", () => {
  expect(RELEASE_REFS.map((rule) => rule.file)).toEqual([
    "README.md",
    "xiongbao/docs/deployment-xiongbao.md",
    "xiongbao/docker/delivery.env.example",
    "xiongbao/charts/xiongbao/Chart.yaml",
  ]);
});

test("README sends customers to the device release that goes with this version", () => {
  expect(staleDeviceRefs(repo)).toEqual([]);
  const files = (row, step) => ({
    "xiongbao/CHANGELOG.md": [
      "## 0.2.28\n\n配套的是 `device-v0.2.28-rc.1`。",
      "## 0.2.27\n\n照旧用 `device-v0.2.25-rc.1`。",
    ].join("\n\n"),
    "README.md": [
      `| 设备端（Windows / Linux） | \`${row}\` | https://github.com/canquedehuiyi-cpu/xiongbao/releases/tag/${row} |`,
      `   [\`${step}\`](https://github.com/canquedehuiyi-cpu/xiongbao/releases/tag/${step})，配合服务端使用。`,
    ].join("\n"),
  });
  const now = "device-v0.2.28-rc.1";
  expect(staleDeviceRefs(tree(files(now, now)))).toEqual([]);
  expect(staleDeviceRefs(tree(files(now, "device-v0.2.25-rc.1")))).toEqual([
    `README.md:2 does not link https://github.com/canquedehuiyi-cpu/xiongbao/releases/tag/${now}, the device release CHANGELOG names`,
  ]);
  const elsewhere = files(now, now);
  elsewhere["README.md"] = elsewhere["README.md"].replaceAll(
    "/xiongbao/releases/",
    "/xiongbaowork/releases/",
  );
  expect(staleDeviceRefs(tree(elsewhere))).toHaveLength(2);
  expect(
    staleDeviceRefs(tree({ ...files(now, now), "README.md": "无" })),
  ).toHaveLength(2);
});
