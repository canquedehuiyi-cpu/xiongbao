# tiny-text

一组没有依赖的小文本工具：生成网址别名、截断、大小写转换、数词数。

## 安装

```sh
bun add tiny-text
```

## API

所有符号都从包根导出，可以按需引入：

| 符号 | 类型 | 说明 |
| --- | --- | --- |
| `toCamelCase` | 函数 | 把文本转成小驼峰命名 |
| `toKebabCase` | 函数 | 把文本转成连字符命名 |
| `wordCount` | 函数 | 统计词数（汉字按字计） |
| `slugify` | 函数 | 生成网址别名 |
| `truncate` | 函数 | 按最大长度截断文本 |
| `DEFAULT_ELLIPSIS` | 常量 | 默认省略号 `"…"` |
| `TruncateOptions` | 类型 | `truncate` 的选项对象 |

### `toCamelCase(input)`

**用途**：把文本转成小驼峰命名。空格、下划线、连字符等非 ASCII 字母或数字的字符都当作分词符；camelCase 的大小写边界也会被拆开。所有词先转小写，再拼接，数字保留。

**参数**：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `input` | `string` | 要转换的文本 |

**返回值**：`string` —— 小驼峰形式的文本；如果 `input` 中没有字母或数字，返回空字符串。

```ts
import { toCamelCase } from "tiny-text";

const result: string = toCamelCase("hello world");
// "helloWorld"

const fromMixed: string = toCamelCase("user_profile-name");
// "userProfileName"
```

### `toKebabCase(input)`

**用途**：把文本转成连字符（kebab-case）命名。分词规则与 `toCamelCase` 相同：非 ASCII 字母或数字的字符作为分隔符，camelCase 边界也会被拆开，所有词转小写后用 `-` 连接。

**参数**：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `input` | `string` | 要转换的文本 |

**返回值**：`string` —— 连字符形式的文本；如果 `input` 中没有字母或数字，返回空字符串。

```ts
import { toKebabCase } from "tiny-text";

const result: string = toKebabCase("helloWorld");
// "hello-world"

const fromTitle: string = toKebabCase("Hello, World!");
// "hello-world"
```

### `wordCount(text)`

**用途**：统计文本的词数。每个汉字（U+4E00–U+9FFF）算一个词；其余文本先去掉汉字，再按一段或多段空白分词，连续空白不重复计数。标点不会被剔除：紧贴单词的标点算在同一个词内，单独出现的标点（如中文标点）也会算一个词。

**参数**：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `text` | `string` | 要统计的文本 |

**返回值**：`number` —— 词数，空文本返回 `0`。

```ts
import { wordCount } from "tiny-text";

const english: number = wordCount("hello world");
// 2

const chinese: number = wordCount("你好世界");
// 4

const mixed: number = wordCount("你好 tiny text");
// 4
```

### `slugify(input, separator?)`

**用途**：把标题转成网址别名。处理顺序是：NFKD 分解并去掉组合音标（如 `é` → `e`）→ 转小写 → 把连续的「非 `a-z`、`0-9`、汉字」字符替换为 `separator` → 去掉首尾的 `separator`。汉字会被保留。

**参数**：

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `input` | `string` | —— | 要转换的文本 |
| `separator` | `string` | `"-"` | 词与词之间的分隔符 |

**返回值**：`string` —— 网址别名；如果处理后没有可保留的字符，返回空字符串。

```ts
import { slugify } from "tiny-text";

const slug: string = slugify("Hello, World!");
// "hello-world"

const accented: string = slugify("Café au lait");
// "cafe-au-lait"

const chinese: string = slugify("你好，世界", "_");
// "你好_世界"
```

### `TruncateOptions`

**用途**：`truncate` 的选项类型，两个字段都可省略。

**字段**：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ellipsis` | `string` | `DEFAULT_ELLIPSIS`（`"…"`） | 截断后补在末尾的字符串，其长度计入 `max` |
| `wordBoundary` | `boolean` | `false` | 为 `true` 时避免在英文单词中间截断，见 `truncate` |

```ts
import type { TruncateOptions } from "tiny-text";

const options: TruncateOptions = {
  ellipsis: "...",
  wordBoundary: true,
};
```

### `DEFAULT_ELLIPSIS`

**用途**：`truncate` 默认使用的省略号，值为 `"…"`（U+2026，单个字符）。需要和默认行为保持一致时，可以直接把它传给 `ellipsis`。

**类型**：`string`

```ts
import { DEFAULT_ELLIPSIS } from "tiny-text";

const ellipsis: string = DEFAULT_ELLIPSIS;
// "…"
```

### `truncate(text, max, options?)`

**用途**：把文本截断到最多 `max` 个字符，超出部分替换为省略号。字符按 Unicode 码点计数，emoji 等代理对算 1 个字符；省略号自身的长度也计入 `max`。文本本身不超长时原样返回，不做去空白等处理。

**参数**：

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `text` | `string` | —— | 要截断的文本 |
| `max` | `number` | —— | 结果的最大字符数（含省略号） |
| `options` | `TruncateOptions` | `{}` | 省略号与分词选项 |

**返回值**：`string` —— 截断后的文本。

补充说明：

- 开启 `wordBoundary` 后，如果截断位置之前出现过空格，会退到最后一个空格处，也就是舍去最后一个（可能不完整的）词，因此结果可能比 `max` 短。
- 需要截断且 `ellipsis` 本身比 `max` 还长时，只能返回 `ellipsis`。
- `wordBoundary` 只对用空格分词的文本有效，对中文等没有空格的文本不起作用。

```ts
import { truncate } from "tiny-text";

const short: string = truncate("The quick brown fox", 10);
// "The quick…"

const byWord: string = truncate("The quick brown fox", 10, {
  wordBoundary: true,
});
// "The…"

const custom: string = truncate("The quick brown fox", 10, {
  ellipsis: "...",
});
// "The qui..."
```
