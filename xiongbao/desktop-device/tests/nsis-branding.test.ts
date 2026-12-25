/**
 * Windows NSIS 安装向导品牌配置与 24-bit BMP 素材契约检查。
 * NSIS MUI2 要求侧栏与顶栏图片为无压缩 24-bit RGB BMP（不允许带 Alpha 通道）。
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const tauri = join(import.meta.dir, "..", "src-tauri");

function inspectBmp24(filePath: string) {
  const buf = readFileSync(filePath);
  expect(buf.subarray(0, 2).toString("ascii")).toBe("BM");
  const width = buf.readInt32LE(18);
  const height = Math.abs(buf.readInt32LE(22));
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  return { width, height, bpp, compression };
}

test("tauri.conf.json configures Simplified Chinese NSIS branding without language picker", () => {
  const conf = JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8"));
  const nsis = conf.bundle?.windows?.nsis;
  expect(nsis).toEqual({
    languages: ["SimpChinese"],
    displayLanguageSelector: false,
    installerIcon: "icons/icon.ico",
    headerImage: "installer/header.bmp",
    sidebarImage: "installer/sidebar.bmp",
    installMode: "currentUser",
    installerHooks: "installer/hooks.nsh",
  });
  expect(existsSync(join(tauri, nsis.installerIcon))).toBe(true);
  // Tauri finds a hook by its name and says nothing about one it does not find: a missing file or a
  // renamed macro would build an installer that replaces files the old version still has open.
  const hooks = join(tauri, nsis.installerHooks);
  expect(existsSync(hooks)).toBe(true);
  const macros = readFileSync(hooks, "utf8");
  for (const hook of ["PREINSTALL", "POSTINSTALL", "PREUNINSTALL"])
    expect(macros).toMatch(new RegExp(`^!macro NSIS_HOOK_${hook}$`, "m"));
});

test("the installer looks after the runner under the name it ships and the one it replaces", () => {
  const read = (file: string) => readFileSync(join(tauri, file), "utf8");
  const shipped = JSON.parse(read("tauri.windows-runner.conf.json")).bundle
    .externalBin;
  expect(shipped).toEqual([
    "binaries/xiongbao-device-runner",
    "binaries/agent-desktop",
  ]);
  expect(read("src/sidecar.rs")).toContain(
    'if cfg!(windows) {\n    "xiongbao-device-runner"',
  );
  const hooks = read("installer/hooks.nsh");
  // Installers up to 0.2.28 write xiongbao-runner.exe without waiting for it: no version since may run
  // a file of that name.
  for (const file of [
    "xiongbao-device-runner.exe",
    "xiongbao-runner.exe",
    "agent-desktop.exe",
  ])
    expect(hooks).toContain(`!insertmacro XIONGBAO_COUNT_HELD "${file}"`);
  // Refused during the app's own update, which nobody watches: the app is opened again and the installer
  // ends. After Abort it would stay open, waiting for a click.
  expect(hooks).toMatch(
    /\/R"[\s\S]*RunAsUser "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"[^\n]*\n\s*Quit\n/,
  );
  // A version up to 0.2.28 does not remember the refusal: opened again each time, it would start this
  // installer again every few minutes. Once only, and forgotten when an install works.
  expect(hooks).toMatch(
    /\$\{If\} \$\{FileExists\} "\$INSTDIR\\xiongbao-runner\.exe"\n\s*ReadRegStr \$R3 [^\n]*"UpdateRefused"\n\s*WriteRegStr [^\n]*"UpdateRefused" "1"\n\s*\$\{EndIf\}\n\s*\$\{If\} \$R3 == ""\n/,
  );
  expect(hooks).toMatch(
    /!macro NSIS_HOOK_POSTINSTALL\n[\s\S]*?DeleteRegValue HKCU "\$\{MANUPRODUCTKEY\}" "UpdateRefused"\n!macroend/,
  );
});

test("NSIS sidebar and header assets are valid uncompressed 24-bit BMPs with exact dimensions", () => {
  const sidebar = inspectBmp24(join(tauri, "installer/sidebar.bmp"));
  expect(sidebar).toEqual({
    width: 164,
    height: 314,
    bpp: 24,
    compression: 0,
  });

  const header = inspectBmp24(join(tauri, "installer/header.bmp"));
  expect(header).toEqual({
    width: 150,
    height: 57,
    bpp: 24,
    compression: 0,
  });

  expect(existsSync(join(tauri, "installer/sidebar.png"))).toBe(true);
  expect(existsSync(join(tauri, "installer/header.png"))).toBe(true);
});
