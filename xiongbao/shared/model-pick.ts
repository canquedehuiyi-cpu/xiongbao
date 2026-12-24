/**
 * 模型列表里的一项写成一个字符串（用户 2026-12-24：「默认所有模型，无论哪个列表都可以选，让用户自由搭配」）。
 *
 * 能选的模型有三处：部署的模型目录、自己的模型库、平台体验模型。目录里的用模型名本身（`deepseek-flash`），
 * 另外两处带前缀和编号（`own:<uuid>`、`pool:<uuid>`），所以只存一个模型名的地方（难任务模型、这次对话选的
 * 模型）不用改存法就能存三处里的任何一个。前缀后面不是 uuid 的按模型名算，不会把某个厂商的模型名认错。
 */
const LIBRARY_PREFIX = "own:";
const POOL_PREFIX = "pool:";
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** 模型库里的一条，或平台体验模型的一条。 */
export type ModelPickRef =
  | { kind: "library"; modelRef: string }
  | { kind: "pool"; poolId: string };

/** 这个值指的是模型库或平台体验模型里的哪一条；是部署目录里的模型名时为 null。 */
export function modelPickRef(value: string): ModelPickRef | null {
  const library = value.startsWith(LIBRARY_PREFIX);
  if (!library && !value.startsWith(POOL_PREFIX)) return null;
  const id = value.slice((library ? LIBRARY_PREFIX : POOL_PREFIX).length);
  if (!UUID.test(id)) return null;
  return library
    ? { kind: "library", modelRef: id }
    : { kind: "pool", poolId: id };
}

export const libraryPick = (id: string): string => `${LIBRARY_PREFIX}${id}`;
export const poolPick = (id: string): string => `${POOL_PREFIX}${id}`;

/**
 * 员工设置里的「模型」选了部署目录里的一个时，模型名存在 `agents.configuration` 的这个键里（和难任务模型一样，
 * 不动表结构）。绑了模型库或平台体验模型时没有它：三处只选一个，存的时候互相清掉。
 */
export const EMPLOYEE_MODEL_KEY = "deploymentModel";

/** 从员工的 `agents.configuration` 读出它：非空的字符串才算，别的都当没设置。 */
export function employeeModelOf(configuration: unknown): string | undefined {
  if (!configuration || typeof configuration !== "object") return undefined;
  const value = (configuration as Record<string, unknown>)[EMPLOYEE_MODEL_KEY];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
