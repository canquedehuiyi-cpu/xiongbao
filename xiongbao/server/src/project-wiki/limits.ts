/**
 * 生成和更新项目说明书的预算（规格 §7 留给实现定的默认值）。
 *
 * 一轮的上限是工具调用段数、超时和 `filesPerRound`；一本的上限是 `filesPerBook` 和 `tokensPerBook`。
 * 到上限就停，书标「未完成」，下次「更新」接着补。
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

export type ProjectWikiLimits = typeof PROJECT_WIKI_LIMITS;
