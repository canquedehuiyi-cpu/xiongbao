/** 每个单位多少毫秒。 */
const UNIT_MS: Record<string, number> = {
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
  ms: 1,
};

/** 单个「整数 + 单位」片段；`ms` 必须排在 `m` 前面，否则会被拆成 `m` + 残留的 `s`。 */
const PART = /(\d+)(ms|h|m|s)/y;

/** 把 `1h30m`、`90s`、`1m500ms` 这样的时长解析成毫秒数。 */
export function parseDuration(input: string): number {
  const text = input.trim();
  if (text === "") throw new Error(`无法解析时长：${input}`);

  let total = 0;
  let index = 0;
  while (index < text.length) {
    PART.lastIndex = index;
    const match = PART.exec(text);
    if (match === null) throw new Error(`无法解析时长：${input}`);
    total += Number(match[1]) * (UNIT_MS[match[2] ?? ""] ?? 0);
    index = PART.lastIndex;
  }
  return total;
}

const FORMAT_UNITS: ReadonlyArray<readonly [string, number]> = [
  ["h", 3_600_000],
  ["m", 60_000],
  ["s", 1_000],
  ["ms", 1],
];

/** 把毫秒数格式化成 `1h30m`、`1m1s`、`250ms` 这样的写法。 */
export function formatDuration(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0) {
    throw new Error(`无法格式化时长：${ms}`);
  }
  if (ms === 0) return "0ms";

  let rest = ms;
  let output = "";
  for (const [unit, size] of FORMAT_UNITS) {
    const count = Math.floor(rest / size);
    if (count > 0) {
      output += `${count}${unit}`;
      rest -= count * size;
    }
  }
  return output;
}
