/**
 * 一个文件链接指的是哪一版。
 *
 * 员工保存或交出的文件之后还可能被改、被换、被删。链接如果只写路径，点开拿到的永远是工作区里「现在」
 * 的那一份，旧消息里的链接会悄悄给出新内容（审计 F05）。所以知道版本的链接带上内容的 SHA-256
 * （`?sha256=`）：下载路由先核对，一样才给；不一样、不在了，都如实回答，不给新的一版。
 * 不带版本的链接就是「当前版本」。
 */

/** 链接里放版本的参数名。 */
export const FILE_VERSION_PARAM = "sha256";

/**
 * 记版本、核版本时最多读多少字节。比它大的文件不记版本（员工电脑在轮末不为它算摘要），
 * 所以核对时读到超过这个大小，就一定不是记下的那一版。
 */
export const FILE_VERSION_MAX_BYTES = 16 * 1024 * 1024;

/** 一个版本：64 位小写十六进制的 SHA-256。 */
export function isFileVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** 带版本的链接核对不上时，服务器答的状态：内容变了，或文件不在了。 */
export type FileVersionMismatch = "changed" | "missing";
