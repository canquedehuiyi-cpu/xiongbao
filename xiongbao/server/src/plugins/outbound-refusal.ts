import { OutboundRefusedError } from "../net/outbound-guard";

/*
 * 外发检查挡下一个应用的请求时，说给人听的话（规格 §5.4）。
 *
 * 检查本身（`net/outbound-guard.ts`）是模型接口和应用共用的，它的原话说的是「模型接口」「本部署的内部网络」，
 * 写给配置模型接口的管理员看。应用被挡住时，这句话会写进应用的 `lastError`、显示在设置页，也会作为调用错误
 * 交还员工，看到它的是应用的主人，可能是普通用户。所以插件这一层把它换成说应用的话，共用的原话不动。
 */

/** 地址（或名字解析出的地址）在内网、本机、云元数据这类地方。 */
export const APP_ADDRESS_INSIDE =
  "这个应用的地址指向内网、本机这类地址，不能连接。";
/** 地址答了一个跳转，没有跟过去。 */
export const APP_ADDRESS_REDIRECTED =
  "这个应用的地址发生了跳转，为了安全不跟随。";
/** 地址里的名字解析不出来。 */
export const APP_ADDRESS_UNRESOLVED =
  "找不到这个应用的地址。请检查地址有没有填错。";

/**
 * 一个错误要是外发检查的拒绝（直接是，或者被包在 `cause` 里），答说应用的那句话；不是答 null。
 *
 * 按拒绝的种类分，不按原话分：原话是给模型接口写的，改一个字这里就会悄悄认不出来。
 */
export function appAddressRefusal(error: unknown): string | null {
  let at: unknown = error;
  for (let depth = 0; depth < 5 && at instanceof Error; depth += 1) {
    if (at instanceof OutboundRefusedError) {
      if (at.kind === "redirect") return APP_ADDRESS_REDIRECTED;
      if (at.kind === "unresolved") return APP_ADDRESS_UNRESOLVED;
      return APP_ADDRESS_INSIDE;
    }
    at = at.cause;
  }
  return null;
}
