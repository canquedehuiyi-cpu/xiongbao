import { relativeTime } from "@/lib/relative-time";
import { platformName } from "./abilities";
import type { RegisteredDevice } from "./queries";

/** 「12月1日配对」；不是今年的带上年份。旧服务器不说配对时间，就不写。 */
function pairedOn(pairedAt: string | undefined): string | null {
  const at = new Date(pairedAt ?? "");
  if (Number.isNaN(at.getTime())) return null;
  const day = at.toLocaleDateString("zh-CN", {
    ...(at.getFullYear() === new Date().getFullYear()
      ? {}
      : { year: "numeric" }),
    month: "long",
    day: "numeric",
  });
  return `${day}配对`;
}

/** 连没连着；没连着的，最后一次是什么时候。 */
export function devicePresence(
  device: Pick<RegisteredDevice, "online" | "lastSeenAt">,
): string {
  if (device.online) return "已连接";
  return device.lastSeenAt
    ? `不在线，最后在线 ${relativeTime(device.lastSeenAt)}`
    : "还没有连上过";
}

const isNamesake = (
  device: RegisteredDevice,
  list: readonly RegisteredDevice[],
) => list.some((other) => other.id !== device.id && other.name === device.name);

/** 「办公室」；`list` 里有重名的，再加编号尾号，和 `deviceFacts` 写的一样。 */
export function deviceCalled(
  device: RegisteredDevice,
  list: readonly RegisteredDevice[],
): string {
  return isNamesake(device, list)
    ? `「${device.name}」（尾号 ${device.deviceId.slice(-6)}）`
    : `「${device.name}」`;
}

/**
 * 电脑是有的，可是还没有选员工用哪一台（几台都没选过，或者选的那台移除了）。服务器不替人选，要用到电脑的事会停下来问。
 * 每件任务各选各的（设备模式）和旧服务器不说 `inUse`，不算。
 */
export function noneChosen(list: readonly RegisteredDevice[]): boolean {
  return list.length > 0 && list.every((device) => device.inUse === false);
}

/**
 * 认出是哪一台用的几样：连没连着、系统、哪天配对的。电脑的名字常常一样（同一批机器、重装过的系统），`list` 里有
 * 重名的再加编号最后几位，和「技术细节」里的编号对得上。
 */
export function deviceFacts(
  device: RegisteredDevice,
  list: readonly RegisteredDevice[],
): string[] {
  return [
    devicePresence(device),
    platformName(device.platform),
    pairedOn(device.pairedAt),
    isNamesake(device, list) ? `编号尾号 ${device.deviceId.slice(-6)}` : null,
  ].filter((fact) => fact !== null);
}

/**
 * 移除这台电脑会怎样，按服务器真知道的写。正在做的事服务器这边数不准（只有排过队的有数），所以连着的时候一律
 * 提醒会停在半路。排着队的，移除时服务器会作废（`devices/queue.ts` 的 `dropWaiting`）；结果不明的记录跟着这台
 * 电脑从页面上消失，所以请他先去看。
 */
export function removalRisks(
  device: Pick<RegisteredDevice, "inUse" | "online" | "queued" | "uncertain">,
  here: boolean,
): string[] {
  const risks: string[] = [];
  if (here) risks.push("这就是你正在用的这台电脑。");
  if (device.inUse)
    risks.push(
      "员工用的是这台。移除后不会自己换到别的电脑，要用到电脑的事会先停下来问你。",
    );
  if (device.online)
    risks.push(
      "它现在连着，移除后马上断开。员工正在它上面做的事会停在半路，已经做了的不会撤回。",
    );
  if (device.queued)
    risks.push(
      device.online
        ? `有 ${device.queued} 项操作还没做完，没开始的会作废，不再执行。`
        : `有 ${device.queued} 项操作在等它上线，移除后作废，不再执行。`,
    );
  if (device.uncertain)
    risks.push(
      `有 ${device.uncertain} 项操作结果不明，还没核查。移除后这里不再提醒，请先到那台电脑上看清楚。`,
    );
  risks.push("那台电脑上的文件不受影响。以后要再用它，得重新连接。");
  return risks;
}
