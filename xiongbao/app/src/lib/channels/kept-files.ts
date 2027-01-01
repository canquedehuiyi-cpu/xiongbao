/**
 * 新对话第一句话带的文件，对话建好之前没有地方可传，只在这个浏览器里。那句话没发成、页面却走了（断开、刷新、
 * 关掉），文件得和字一起留得住，所以按发送时存一份：`localStorage` 放不下文件，放在 IndexedDB 里。
 *
 * 键里有账号，换了账号的人手里没有这把键。内存里另留一份，同一次打开里不用等磁盘，存不进去（隐私窗口、满了）时
 * 也还能用；那样关掉页面就没了，`readFiles` 交回来的比记下的少，由调用的人照实说少了哪几个。
 */

const DATABASE = "xiongbao-unsent-files";
const STORE = "files";
/** 和没发出去的话留的时间一样长（`unsent.ts`）。 */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

type Kept = { at: number; files: File[] };

const memory = new Map<string, readonly File[]>();
let opening: Promise<IDBDatabase | null> | undefined;

/**
 * 先把存的地方打开。账号断开时存下文件紧接着就整页跳走，那时才去开就来不及了；开着的时候，交出去就能存下
 * （真浏览器里试过，15 MB 的也是）。
 */
export const readyFiles = (): void => void open();

export function keepFiles(key: string, files: readonly File[]): void {
  if (files.length === 0) return;
  memory.set(key, files);
  void change((store) => {
    store.put({ at: Date.now(), files: [...files] } satisfies Kept, key);
  });
}

export async function readFiles(key: string): Promise<readonly File[]> {
  const here = memory.get(key);
  if (here) return here;
  const database = await open();
  if (!database) return [];
  return new Promise((resolve) => {
    try {
      const asked = database
        .transaction(STORE, "readonly")
        .objectStore(STORE)
        .get(key);
      asked.onsuccess = () => {
        const kept = asked.result as Kept | undefined;
        resolve(
          Array.isArray(kept?.files) && Date.now() - kept.at <= KEEP_MS
            ? kept.files
            : [],
        );
      };
      asked.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export function dropFiles(key: string): void {
  memory.delete(key);
  void change((store) => {
    store.delete(key);
  });
}

async function change(make: (store: IDBObjectStore) => void): Promise<void> {
  const database = await open();
  try {
    if (database)
      make(database.transaction(STORE, "readwrite").objectStore(STORE));
  } catch {
    // 存不进去：内存里的那一份还在。
  }
}

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    try {
      const asked = indexedDB.open(DATABASE, 1);
      asked.onupgradeneeded = () => asked.result.createObjectStore(STORE);
      asked.onsuccess = () => {
        // 别的窗口要换版本、要清掉数据时让开；下次用到再开。
        asked.result.onversionchange = () => {
          asked.result.close();
          opening = undefined;
        };
        purge(asked.result);
        resolve(asked.result);
      };
      asked.onerror = () => resolve(null);
      asked.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

/** 过期的、读不懂的删掉。一次打开做一遍就够。 */
function purge(database: IDBDatabase): void {
  try {
    const walking = database
      .transaction(STORE, "readwrite")
      .objectStore(STORE)
      .openCursor();
    walking.onsuccess = () => {
      const cursor = walking.result;
      if (!cursor) return;
      const at = (cursor.value as Partial<Kept> | undefined)?.at;
      if (typeof at !== "number" || Date.now() - at > KEEP_MS) cursor.delete();
      cursor.continue();
    };
  } catch {
    // 下次再清。
  }
}
