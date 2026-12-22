/**
 * 这个模型看不看得了图片：桌面截图要不要当图片交给它（`tool-images.ts`）。
 *
 * 来源是模型目录（`model-catalogue.ts` 的 `acceptsImagesFor`：厂商文档核对过的小表，再到缓存的 models.dev 数据），
 * 开机时由 `index.ts` 接上；没接上、或目录里没有这个模型时回答空。目录从不等网络，每一步问一次也不慢。
 */

type Source = (
  providerId: string,
  modelName: string,
  /** 部署把这个提供方指到的地址（中转、DeepSeek 自己的接口），知道时才有。 */
  baseUrl?: string,
) => Promise<boolean | undefined>;

let source: Source | undefined;

/** 开机时接上目录；不传就拆掉（测试用）。 */
export function configureImageInputSource(next?: Source): void {
  source = next;
}

/** 这个模型收不收图片；目录里没有就是空。 */
export async function acceptsImages(
  ...asked: Parameters<Source>
): Promise<boolean | undefined> {
  return source?.(...asked);
}
