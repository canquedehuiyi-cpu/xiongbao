/**
 * 生成和更新项目说明书的预算（规格 §7 留给实现定的默认值）。
 *
 * 一轮的上限是工具调用段数、超时和 `filesPerRound`；一本的上限是 `filesPerBook` 和 `tokensPerBook`。
 * 到上限就停，书标「未完成」，下次「更新说明书」接着补。
 *
 * 与规格 §5.2 的出入：
 *  - 没有「每轮 token 上限」：一轮用了多少 token 要等这一轮结束才查得到，拦不住；每轮靠工具调用段数、
 *    超时和 `filesPerRound` 兜住，token 只按整本（`tokensPerBook`）算。
 *  - 不判「大仓库」（超过 10,000 个文件只按规划读）：设备一次最多列 500 条，判不准；读取量由
 *    `filesPerRound`、`filesPerBook` 兜住（`read-guard.ts`）。
 */
export const PROJECT_WIKI_LIMITS = {
  /** 一轮最多写几页。 */
  pagesPerRound: 4,
  /** 一轮最多读几个文件。 */
  filesPerRound: 60,
  /** 一本（一次生成或更新）最多读几个文件。 */
  filesPerBook: 600,
  /** 一本（一次生成或更新）最多用多少 token。 */
  tokensPerBook: 3_000_000,
  /** 一次生成或更新最多跑几轮。 */
  maxRounds: 25,
  /** 超过这么大的文件不读。 */
  maxFileBytes: 1024 * 1024,
  /** 一次复盘最多提几条经验。 */
  lessonsPerRetro: 3,
  /** 一个在跑的任务多久没动静就算丢了，可以重新领。 */
  jobLeaseMs: 30 * 60_000,
} as const;

export type ProjectWikiLimits = {
  readonly [K in keyof typeof PROJECT_WIKI_LIMITS]: number;
};
