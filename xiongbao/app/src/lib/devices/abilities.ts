import type { RegisteredDevice } from "./queries";

/** 系统名，人认得的写法。运行器报的是 Node 的 `process.platform`。 */
const PLATFORM_NAMES: Record<string, string> = {
  win32: "Windows",
  darwin: "Mac",
  linux: "Linux",
};

/** 认不出的系统不写（`null`），不把 `freebsd` 这种标识摆到页面上。 */
export function platformName(platform: string | null): string | null {
  return platform ? (PLATFORM_NAMES[platform] ?? null) : null;
}

export type DeviceAbilities = {
  /** 这台电脑连着的时候，员工能用它做什么。 */
  can: string[];
  /** 还没有的，以及要了能干什么。都不影响聊天，所以只说清楚，不催。 */
  missing: string[];
};

const names = (list: readonly { name: string }[]) =>
  list.map((one) => one.name).join("、");

/**
 * 一台配对的电脑能给员工用什么，按服务器真知道的写：共享了哪些文件夹、登记了哪些本机应用，和这个部署让员工
 * 在哪儿干活（`employeesRunOn`）。设备端的版本和系统权限服务器都不知道，所以操作桌面只写「要操作时先问」，
 * 不说一定操作得了。
 */
export function deviceAbilities(
  device: Pick<RegisteredDevice, "roots" | "apps">,
  employeesRunOn: "cloud" | "device" | undefined,
): DeviceAbilities {
  const roots = device.roots ?? [];
  const apps = device.apps ?? [];
  const can: string[] = [];
  if (employeesRunOn === "device")
    can.push("在这台电脑上打开网页、运行命令、处理工作文件");
  can.push(
    "看你打开的窗口。要替你点击或输入时，每个任务都先请你当场允许，你一动鼠标就停",
  );
  if (roots.length > 0)
    can.push(
      `用你共享的文件夹：${roots
        .map((root) =>
          root.mode === "write"
            ? `${root.name}（可以改）`
            : `${root.name}（只能读）`,
        )
        .join("、")}`,
    );
  if (apps.length > 0) can.push(`用你添加的本机应用：${names(apps)}`);
  return {
    can,
    missing:
      roots.length > 0
        ? []
        : [
            "还没有共享文件夹。要让员工读这台电脑上的文件时，在它的设备端里添加，一次一个文件夹",
          ],
  };
}
