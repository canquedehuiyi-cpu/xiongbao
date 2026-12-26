/**
 * The device app is built and released as if there were no trial.
 *
 * The only test here that the device app's own checks run (`bun test` in `desktop-device`): a trial that
 * no longer fits a changed device app is the trial's trouble, and stops no release. The others are named
 * `check-*.ts` and run by device-trial.yml.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DEVICE = join(import.meta.dir, "..", "..");
const REPO = join(DEVICE, "..", "..");

/**
 * The tracked files with a line like this, other than the trial's own, the workflow that builds it, and
 * the server it talks to (`scripts/ci/trial-server.ts`), which is there without it.
 */
function files(pattern: string, ...where: string[]): string[] {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [
      ...["git", "grep", "-l", "-I", "-i", "-E", pattern, "--", ...where],
      ":!xiongbao/desktop-device/trial",
      ":!.github/workflows/device-trial.yml",
    ],
    { cwd: REPO },
  );
  // 1 is "none". Anything else is no answer, and must not be taken for one.
  if (exitCode > 1) throw new Error(`git grep: ${stderr}`);
  return stdout
    .toString()
    .split("\n")
    .filter((path) => path && !path.includes("trial-server"));
}

test("nothing that builds or releases the device app knows of the trial", () => {
  expect(files("desktop-device/trial|xiongbao[.-]trial\\b", ".")).toEqual([]);
  // Nor by a path from where they are.
  expect(
    files(
      "(^|[^A-Za-z0-9_-])trial[/\\\\]|[\"']trial[\"']",
      ".github",
      "xiongbao/desktop-device",
      "xiongbao/scripts",
    ),
  ).toEqual([]);
});

test("the device app keeps its own name and folder", () => {
  expect(
    JSON.parse(
      readFileSync(join(DEVICE, "src-tauri", "tauri.conf.json"), "utf8"),
    ),
  ).toMatchObject({
    productName: "熊宝数字员工 设备端",
    mainBinaryName: "xiongbao-device",
    identifier: "com.xiongbao.device",
    build: { frontendDist: "../ui" },
  });
});
