/**
 * 这个模型看不看得了图片：桌面截图要不要当图片交给它（`tool-images.ts`）。
 *
 * 来源是模型目录（`model-catalogue.ts` 的 `acceptsImagesFor`：厂商文档核对过的小表，再到缓存的 models.dev 数据），
 * 开机时由 `index.ts` 接上；没接上、或目录里没有这个模型时回答空。目录从不等网络，每一步问一次也不慢。
 */

type Source = (
  providerId: string,
  modelName: string,
) => Promise<boolean | undefined>;

let source: Source | undefined;

/** 开机时接上目录；不传就拆掉（测试用）。 */
export function configureImageInputSource(next?: Source): void {
  source = next;
}

/** 这个模型收不收图片；目录里没有就是空。 */
export async function acceptsImages(
  providerId: string,
  modelName: string,
): Promise<boolean | undefined> {
  return source?.(providerId, modelName);
}
