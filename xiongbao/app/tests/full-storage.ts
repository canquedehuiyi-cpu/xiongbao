/** 浏览器的存储满了：读得到、删得掉，写不进去。答复的函数恢复原样。 */
export function fillStorage(): () => void {
  const real = globalThis.localStorage;
  const use = (value: Partial<Storage>) =>
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value,
    });
  use({
    getItem: (key) => real.getItem(key),
    key: (index) => real.key(index),
    get length() {
      return real.length;
    },
    removeItem: (key) => real.removeItem(key),
    setItem: () => {
      throw new DOMException("full", "QuotaExceededError");
    },
  });
  return () => use(real);
}
