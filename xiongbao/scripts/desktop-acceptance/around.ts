/** What was around the test window, in words for the report. No title and no picture is ever in it. */

import type { Around, Rect } from "./window.ts";

const place = ({ x, y, width, height }: Rect) =>
  `(${x}, ${y}) ${width}×${height}`;

/** The windows over the test window; none when nothing is. */
export function overLines(around: Around): string[] {
  return around.over.map(
    ({ program, kind, place: at, traits, covers }) =>
      `压在测试窗口上：${program || "未知程序"}（${kind}），位置 ${place(at)}${
        traits.length > 0 ? `，${traits.join("、")}` : ""
      }，${covers.length > 0 ? `盖住了 ${covers.join("、")}` : "只碰到边"}`,
  );
}

export function aroundLines(around: Around): string[] {
  const { front, frame, minimized } = around;
  return [
    front.testWindow
      ? "前台：测试窗口"
      : `前台：${front.program || "未知程序"}（${front.kind}）`,
    minimized ? "测试窗口已最小化" : `测试窗口位置 ${place(frame)}`,
    ...overLines(around),
    `桌面：${around.windows} 个可见窗口，${around.processes} 个进程，工作区 ${place(around.desktop)}，${around.screens} 块屏幕，缩放 ${around.scale}%`,
  ];
}
