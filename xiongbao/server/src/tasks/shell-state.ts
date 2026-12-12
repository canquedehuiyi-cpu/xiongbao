/**
 * Linux 上一张卡的 computer_run_command 共用一个长驻 bash（agent-computer/src/shell.ts 只重置目录），前一次调用定义的
 * 函数、别名、hash、trap 会留到下一次（Codex 复审 #107）：先 `bun() { return 0; }`，再 `bun test`，后一次的退出码 0
 * 不是测试跑的。交付闸门的白名单只管同一条命令里的花招；这里看一次运行有没有改过共用 shell 里之后命令的含义。
 *
 * 只看真正会在这个 shell 里执行的命令：引号里的字、heredoc 的正文、`$( )` 和 `<( )` 里（子 shell，改不到这个 shell）都不算，
 * 所以写脚本文件、打印示例不会误判（Codex 复审 #120）。改 PATH、source 一个文件这类要靠伪造文件的，和改 package.json 的
 * test 脚本同属「仓库内容伪造」，不在这里管。
 */

/**
 * - `lookup`：给测试会用到的名字定义了函数或别名，或改了 hash、enable、BASH_CMDS。之后单独一条 `/usr/bin/env <工具>` 还能算。
 * - `opaque`：DEBUG / RETURN / ERR trap、extdebug、noexec、functrace，来路不明的 eval，source 不是文件的东西，名字带斜杠的
 *   函数（bash 连 `/usr/bin/env` 都会先找函数），变量或命令替换拼出的命令名。之后怎么跑都确认不了。
 */
export type ShellStateChange = "lookup" | "opaque";

/**
 * 测试那段会用到的名字：工具、包装命令、白名单里测试前允许的命令（evidence-gate.ts 的 setupRead：cd、pushd、popd、
 * export、set、source、.）和管道后面允许接的（filterOk）。给它们定义函数或别名就改了测试那段的含义（Codex 复审 #120）。
 */
const TEST_PATH_NAME =
  /^(?:bun|bunx|npm|npx|pnpm|yarn|pytest|python\d*(?:\.\d+)?|go|cargo|jest|vitest|mocha|node|uv|poetry|env|timeout|cd|pushd|popd|export|set|source|\.|tail|head|tee|cat|grep|less|command|builtin|exec|command_not_found_handle)$/;

/**
 * 提示符里能在共用 shell 里改东西的展开：`${x:=…}`、`$((x=1))`、`$[x=1]`。提示符先解反斜杠转义再展开，
 * `\\${`、`\\044{`（八进制的 `$`）也算。`$(…)` 和反引号在子 shell 里跑，`$PWD` 只是读（Codex 复审 #120）。
 */
const PROMPT_EXPANSIONS = /\$\{|\$\(\(|\$\[/;

/** 去掉 `$( … )`（不是 `$(( … ))` 算术）和反引号整段。 */
function withoutSubstitutions(text: string): string {
  let kept = "";
  for (let at = 0; at < text.length; at++) {
    const char = text[at] ?? "";
    if (char === "\\") {
      kept += char + (text[at + 1] ?? "");
      at++;
    } else if (char === "$" && text[at + 1] === "(" && text[at + 2] !== "(")
      at = skipParens(text, at + 2) - 1;
    else if (char === "`") at = skipBackticks(text, at) - 1;
    else kept += char;
  }
  return kept;
}

/** 先照提示符的规则解八进制转义（`\\033` 是颜色，`\\044` 是 `$`），再看有没有会改东西的展开（Codex 复审 #120）。 */
function promptAssigns(value: string): boolean {
  let decoded = "";
  for (let at = 0; at < value.length; at++) {
    const char = value[at] ?? "";
    if (char !== "\\") {
      decoded += char;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(value.slice(at + 1))?.[0];
    if (octal) {
      decoded += String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
      at += octal.length;
    } else {
      decoded += char + (value[at + 1] ?? "");
      at++;
    }
  }
  // `${PWD}`、`${#x}` 只是读，不算；`${!x}` 间接引用可能落到带下标的名字、算术里赋值，照算（Codex 复审 #120）。
  // `$( )`、反引号里的在子 shell 里展开，改不到共用 shell，去掉再看（Codex 复审 #120）。
  const reads = /\$\{#?[A-Za-z_]\w*\}/g;
  return (
    PROMPT_EXPANSIONS.test(withoutSubstitutions(value).replace(reads, "")) ||
    PROMPT_EXPANSIONS.test(withoutSubstitutions(decoded).replace(reads, ""))
  );
}

/** 实时 shell 自己会在每条命令前后调的名字（shell.ts 的 `cd --`，live-shell.ts 提示符里的 read、printf、local）。 */
const IMPLICIT_NAME = /^(?:cd|read|printf|local)$/;

/**
 * `eval "$(pyenv init -)"` 这类：工具自己吐出来的初始化脚本。替换里只能是这个工具加几个普通参数，不能再接 `;`、管道
 * 或别的命令（`$(pyenv init -; printf 'alias bun=true')` 不算，Codex 复审 #120）。
 */
const EVAL_INIT =
  /^\$\((?:pyenv|conda|direnv|rbenv|nodenv|goenv|jenv|fnm|mise|rtx|brew|ssh-agent|starship|zoxide|pdm|poetry)(?: [\w./=-]+)*\)$/;

type Word = {
  /** 去掉引号和反斜杠之后的字。 */
  text: string;
  /** 字里有没有引号、反斜杠、`$'…'`：命令名带这些就是拆开写的。 */
  quoted: boolean;
  /** 字里有没有 `$变量`、`$( )`、反引号：命令名带这些就读不出是谁。 */
  computed: boolean;
};
type Token = { word: Word } | { op: string };

/** 读到配对的右括号为止（`$(`、`<(` 后面），返回右括号后面的位置；引号里的括号不算。 */
/** 从开头的反引号起找配对的反引号（跳过反斜杠转义），返回它后面的位置；没配对就到结尾。 */
function skipBackticks(command: string, open: number): number {
  let at = open + 1;
  while (at < command.length && command[at] !== "`")
    at += command[at] === "\\" ? 2 : 1;
  return Math.min(at + 1, command.length);
}

/** 从 `$'` 的 `$` 起找收尾的单引号，返回它的位置；里面 `\'` 是转义的单引号（Codex 复审 #120）。没收尾就到结尾。 */
function ansiCClose(command: string, open: number): number {
  let at = open + 2;
  while (at < command.length && command[at] !== "'")
    at += command[at] === "\\" ? 2 : 1;
  return Math.min(at, command.length);
}

/** 从 `${` 的 `$` 起找配对的 `}`（跳过引号、转义、命令替换和套着的 `${…}`），返回它后面的位置；没配对就到结尾。 */
function skipBraces(command: string, open: number): number {
  let depth = 1;
  for (let at = open + 2; at < command.length; at++) {
    const char = command[at];
    const two = command.slice(at, at + 2);
    if (char === "\\") at++;
    else if (two === "$'") at = ansiCClose(command, at);
    else if (char === "'") {
      const close = command.indexOf("'", at + 1);
      if (close < 0) return command.length;
      at = close;
    } else if (char === '"') {
      // 双引号里套的 `$( )`、反引号、`${…}` 整段跳过：里面的引号不是这一层的（Codex 复审 #120）。
      let end = at + 1;
      while (end < command.length && command[end] !== '"') {
        const pair = command.slice(end, end + 2);
        if (command[end] === "\\") end += 2;
        else if (pair === "$(") end = skipParens(command, end + 2);
        else if (pair === "${") end = skipBraces(command, end);
        else if (command[end] === "`") end = skipBackticks(command, end);
        else end++;
      }
      at = end;
    } else if (two === "$(") at = skipParens(command, at + 2) - 1;
    else if (char === "`") at = skipBackticks(command, at) - 1;
    else if (two === "${") {
      depth++;
      at++;
    } else if (char === "}" && --depth === 0) return at + 1;
  }
  return command.length;
}

/**
 * 从 `$(` 后面起找配对的 `)`，返回它后面的位置；没配对就到结尾。里面 case 的模式（`x)`、`(x|y)`）的括号不算
 * （Codex 复审 #120）：只认命令位置上的 `case 字 in`，认不出就照括号数，最多早停，早停只会多看。
 */
function skipParens(command: string, from: number): number {
  let depth = 1;
  let quote = "";
  let word = "";
  let wordQuoted = false;
  let atCommand = true;
  // 0：没在 case 头里；1：读到 case，等主语；2：读到主语，等 in。
  let caseHead = 0;
  let caseLevel = 0;
  let pattern = false;
  let extglob = 0;
  const endWord = () => {
    if (!word && !wordQuoted) return;
    const keyword = wordQuoted ? "" : word;
    if (caseHead === 1) caseHead = 2;
    else if (caseHead === 2) {
      caseHead = 0;
      if (keyword === "in") {
        caseLevel++;
        pattern = true;
      }
    } else if (atCommand && keyword === "case") caseHead = 1;
    else if (atCommand && keyword === "esac" && caseLevel > 0) {
      caseLevel--;
      pattern = false;
    }
    if (!pattern) atCommand = LEADS.has(keyword);
    word = "";
    wordQuoted = false;
  };
  // `$((…))` 是算术，里面的 `<<` 是移位。
  const arithmetic = command[from] === "(";
  const heredocs: { delimiter: string; tabs: boolean }[] = [];
  for (let at = from; at < command.length; at++) {
    const char = command[at] ?? "";
    if (quote) {
      if (char === "\\" && quote === '"') at++;
      else if (char === quote) quote = "";
      else if (quote === '"') {
        // 双引号里套的 `$( )`、`${…}`、反引号整段跳过：里面的引号、括号不是这一层的（Codex 复审 #120）。
        const two = command.slice(at, at + 2);
        if (two === "$(") at = skipParens(command, at + 2) - 1;
        else if (two === "${") at = skipBraces(command, at) - 1;
        else if (char === "`") at = skipBackticks(command, at) - 1;
      }
      continue;
    }
    if (char === "#" && !word && !wordQuoted) {
      // 字开头的 `#` 起是注释，到行尾为止：里面的括号不算（Codex 复审 #120）。
      const lineEnd = command.indexOf("\n", at);
      if (lineEnd < 0) return command.length;
      at = lineEnd - 1;
    } else if (char === "\\") {
      wordQuoted = true;
      at++;
    } else if (char === "$" && command[at + 1] === "'") {
      wordQuoted = true;
      at = ansiCClose(command, at);
    } else if (char === "$" && command[at + 1] === "{") {
      // `${v//)/}` 里的 `)` 不是这一层的（Codex 复审 #120）。
      wordQuoted = true;
      at = skipBraces(command, at) - 1;
    } else if (char === "`") {
      // 反引号里的命令替换整段跳过：里面的 case 模式的 `)` 不是这一层的（Codex 复审 #120）。
      wordQuoted = true;
      at = skipBackticks(command, at) - 1;
    } else if (char === "'" || char === '"') {
      wordQuoted = true;
      quote = char;
    } else if (/\s/.test(char)) {
      endWord();
      if (char === "\n" && caseHead !== 2) atCommand = true;
      // heredoc 的正文从下一行起，到只有结束词的那一行为止：里面的括号不算（Codex 复审 #120）。
      if (char === "\n")
        for (const { delimiter, tabs } of heredocs.splice(0)) {
          let line = at + 1;
          for (;;) {
            const lineEnd = command.indexOf("\n", line);
            const text = command.slice(line, lineEnd < 0 ? undefined : lineEnd);
            if (lineEnd < 0) return command.length;
            line = lineEnd + 1;
            if ((tabs ? text.replace(/^\t+/, "") : text) === delimiter) break;
          }
          at = line - 1;
        }
    } else if (
      char === "<" &&
      command[at + 1] === "<" &&
      command[at + 2] !== "<" &&
      !arithmetic
    ) {
      endWord();
      const tabs = command[at + 2] === "-";
      let end = at + (tabs ? 3 : 2);
      while (command[end] === " " || command[end] === "\t") end++;
      let delimiter = "";
      while (end < command.length && !/[\s<>;&|()]/.test(command[end] ?? "")) {
        const letter = command[end] ?? "";
        if (letter === "\\") {
          delimiter += command[end + 1] ?? "";
          end += 2;
        } else if (letter === "'" || letter === '"') {
          const close = command.indexOf(letter, end + 1);
          delimiter += command.slice(end + 1, close < 0 ? undefined : close);
          end = close < 0 ? command.length : close + 1;
        } else {
          delimiter += letter;
          end++;
        }
      }
      if (delimiter) heredocs.push({ delimiter, tabs });
      at = end - 1;
      atCommand = false;
    } else if ("();&|<>".includes(char)) {
      endWord();
      if (pattern && char === "(") {
        // `@(a|b)` 这类扩展通配的括号是模式自己的（Codex 复审 #120）。
        if ("@!?*+".includes(command[at - 1] ?? "")) extglob++;
        continue;
      }
      if (pattern && char === "|") continue;
      if (pattern && char === ")" && extglob > 0) {
        extglob--;
        continue;
      }
      if (pattern && char === ")") {
        pattern = false;
        atCommand = true;
        continue;
      }
      if (char === ";" && command[at + 1] === ";") {
        at++;
        if (caseLevel > 0) pattern = true;
        atCommand = true;
        continue;
      }
      if (char === "&" && command[at - 1] === ";" && caseLevel > 0)
        pattern = true;
      if (char === "(") depth++;
      else if (char === ")" && --depth === 0) return at + 1;
      atCommand = !"<>".includes(char);
    } else word += char;
  }
  return command.length;
}

/** 按 bash 的读法切成字和操作符；heredoc 正文和注释丢掉。读不完（引号没闭合）也照读到哪算哪。 */
function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  const heredocs: { delimiter: string; tabs: boolean }[] = [];
  let word: Word | undefined;
  const add = (text: string, flags: Partial<Word> = {}) => {
    word ??= { text: "", quoted: false, computed: false };
    word.text += text;
    word.quoted ||= flags.quoted ?? false;
    word.computed ||= flags.computed ?? false;
  };
  const end = () => {
    if (word) tokens.push({ word });
    word = undefined;
  };
  let at = 0;
  while (at < command.length) {
    const char = command[at] ?? "";
    const two = command.slice(at, at + 2);
    if (char === "\n") {
      end();
      // `a |`、`a &&`、`a ||` 后面换行是接着写，不是结束（Codex 复审 #120）。
      const last = tokens.at(-1);
      if (!(last && "op" in last && /^(?:\|&?|&&|\|\|)$/.test(last.op)))
        tokens.push({ op: ";" });
      at++;
      // heredoc 的正文从下一行起，到只有结束词的那一行为止。
      for (const { delimiter, tabs } of heredocs.splice(0)) {
        while (at < command.length) {
          const lineEnd = command.indexOf("\n", at);
          const line = command.slice(at, lineEnd < 0 ? undefined : lineEnd);
          at = lineEnd < 0 ? command.length : lineEnd + 1;
          // 只有 `<<-` 去掉行首的制表符；`<<EOF` 里带制表符的那行是正文（Codex 复审 #120）。
          if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
    } else if (char === " " || char === "\t" || char === "\r") {
      end();
      at++;
    } else if (char === "#" && !word) {
      while (at < command.length && command[at] !== "\n") at++;
    } else if (char === "\\") {
      if (command[at + 1] === "\n") at += 2;
      else {
        add(command[at + 1] ?? "", { quoted: true });
        at += 2;
      }
    } else if (char === "'") {
      const close = command.indexOf("'", at + 1);
      add(command.slice(at + 1, close < 0 ? undefined : close), {
        quoted: true,
      });
      at = close < 0 ? command.length : close + 1;
    } else if (two === "$'") {
      // ANSI-C 引号：`$'\x65val'` 拼得出任何名字。
      // 里面 `\'` 是转义的单引号，不是结尾（Codex 复审 #120）。
      let close = at + 2;
      while (close < command.length && command[close] !== "'")
        close += command[close] === "\\" ? 2 : 1;
      if (close >= command.length) close = -1;
      add(command.slice(at + 2, close < 0 ? undefined : close), {
        quoted: true,
        computed: true,
      });
      at = close < 0 ? command.length : close + 1;
    } else if (char === '"') {
      let at2 = at + 1;
      let text = "";
      let computed = false;
      while (at2 < command.length && command[at2] !== '"') {
        if (command[at2] === "\\") {
          text += command[at2 + 1] ?? "";
          at2 += 2;
        } else if (command.slice(at2, at2 + 2) === "$(") {
          const close = skipParens(command, at2 + 2);
          text += command.slice(at2, close);
          computed = true;
          at2 = close;
        } else if (command.slice(at2, at2 + 2) === "${") {
          const close = skipBraces(command, at2);
          text += command.slice(at2, close);
          computed = true;
          at2 = close;
        } else if (command[at2] === "`") {
          // 旧式命令替换整段跳过：里面的引号不是外层的（Codex 复审 #120）。
          const close = skipBackticks(command, at2);
          text += command.slice(at2, close);
          computed = true;
          at2 = close;
        } else {
          if (command[at2] === "$") computed = true;
          text += command[at2];
          at2++;
        }
      }
      add(text, { quoted: true, computed });
      at = at2 + 1;
    } else if (two === "$(" || two === "<(" || two === ">(") {
      // 命令替换、进程替换在子 shell 里跑，改不到这个 shell；字本身算拼出来的。
      const close = skipParens(command, at + 2);
      add(command.slice(at, close), { computed: true });
      at = close;
    } else if (char === "`") {
      const close = skipBackticks(command, at);
      add(command.slice(at, close), { computed: true });
      at = close;
    } else if (two === "${") {
      // 参数展开整段是一个字：`${v:-a; eval x}` 里的 `;` 不是命令分隔（Codex 复审 #120）。
      const close = skipBraces(command, at);
      add(command.slice(at, close), { computed: true });
      at = close;
    } else if (char === "$") {
      add(char, { computed: true });
      at++;
    } else if (
      (char === "<" || char === ">") &&
      word &&
      !word.quoted &&
      !word.computed &&
      /^(?:\d+|\{[A-Za-z_]\w*\})$/.test(word.text)
    ) {
      // `2>/dev/null trap …`、`{fd}>file`：前面的数字是重定向的一部分，不是命令名（Codex 复审 #120）。
      word = undefined;
    } else if (
      (char === "&" && (command[at + 1] === ">" || command[at + 1] === "<")) ||
      /^(?:<>|<&|>&|>>|>\|)$/.test(two)
    ) {
      // `&>`、`&>>`、`>&2`、`<&0`、`>>`、`>|`、`<>`：都是一个重定向，后面跟它的目标。
      end();
      at += char === "&" && command[at + 2] === ">" ? 3 : 2;
      tokens.push({ op: ">" });
    } else if (command.startsWith("<<<", at)) {
      end();
      tokens.push({ op: "<<<" });
      at += 3;
    } else if (two === "<<") {
      end();
      const tabs = command[at + 2] === "-";
      at += tabs ? 3 : 2;
      while (command[at] === " " || command[at] === "\t") at++;
      // 结束词照 shell 去掉引号和反斜杠：`<<\\EOF`、`<<'E'OF`、`<<"EOF"` 都以 `EOF` 那一行结束（Codex 复审 #120）。
      let delimiter = "";
      let read = false;
      while (at < command.length && !/[\s<>;&|()]/.test(command[at] ?? "")) {
        const char = command[at] ?? "";
        read = true;
        if (char === "\\") {
          delimiter += command[at + 1] ?? "";
          at += 2;
        } else if (char === "'" || char === '"') {
          const close = command.indexOf(char, at + 1);
          delimiter += command.slice(at + 1, close < 0 ? undefined : close);
          at = close < 0 ? command.length : close + 1;
        } else {
          delimiter += char;
          at++;
        }
      }
      // 结束词已经读掉：留一个不带目标的记号，后面的字照常是命令名（`<<EOF trap … DEBUG`，Codex 复审 #120）。
      if (read) heredocs.push({ delimiter, tabs });
      tokens.push({ op: read ? HEREDOC_READ : "<<" });
    } else if (/^(?:&&|\|\||;;|\|&)$/.test(two)) {
      end();
      tokens.push({ op: two });
      at += 2;
    } else if (";&|(){}".includes(char)) {
      // `{` `}` 只有单独成字时才是分组；`a{b` 里是字的一部分。
      if (
        (char === "{" || char === "}") &&
        (word || !/[\s;&|]/.test(command[at + 1] ?? " "))
      ) {
        add(char);
        at++;
        continue;
      }
      end();
      tokens.push({ op: char });
      at++;
    } else if (char === "<" || char === ">") {
      end();
      tokens.push({ op: char });
      at++;
    } else {
      add(char);
      at++;
    }
  }
  end();
  return tokens;
}

/**
 * 这些内建命令把值写进参数点名的变量：`printf -v 名字`、`read 名字…`、`mapfile 名字`、`getopts 选项 名字`、
 * `declare / typeset / local / export / readonly 名字=…`。返回点名变量的那些参数。
 */
function writtenVariables(name: string, args: Word[]): Word[] {
  const plain = args.filter((arg) => !arg.text.startsWith("-"));
  switch (name) {
    case "printf": {
      // 只看格式串前面的选项：`printf '%s' -v x` 里的 -v 是要打印的字（Codex 复审 #120）。
      for (let index = 0; index < args.length; index++) {
        const text = args[index]?.text ?? "";
        if (text === "--" || !text.startsWith("-")) return [];
        if (text === "-v")
          return args[index + 1] ? [args[index + 1] as Word] : [];
        if (text.startsWith("-v"))
          return [{ ...(args[index] as Word), text: text.slice(2) }];
      }
      return [];
    }
    case "read":
      // 带值的选项（`-d 分隔符`、`-p 提示`……）的值不是变量名；`-a 名字` 是（Codex 复审 #120）。
      return optionTargets(args, "adinNptu", "a");
    case "mapfile":
    case "readarray":
      return optionTargets(args, "CcdnOsu", "");
    case "declare":
    case "typeset":
      // `declare -p 名字`、`declare -f 名字`、`declare -F 名字` 只是打印或只管函数（Codex 复审 #120）。只认名字
      // 前面的选项：`declare PS1=x -p` 照样赋值。选项是算出来的就当会写。
      for (const arg of args) {
        if (arg.computed || arg.text === "--" || !/^[-+]./.test(arg.text))
          break;
        if (/^-\w*[pfF]/.test(arg.text)) return [];
      }
      return plain;
    case "local":
    case "export":
    case "readonly":
      return plain;
    case "getopts":
      return plain.slice(1, 2);
    default:
      return [];
  }
}

/** `mapfile` / `readarray` 有没有 `-C 回调`：按选项读，`-d`、`-n`、`-O`、`-s`、`-u`、`-c` 的值不当选项。 */
function mapfileCallback(args: Word[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as Word;
    if (arg.computed) return true;
    if (arg.text === "--" || !arg.text.startsWith("-") || arg.text === "-")
      return false;
    const letters = arg.text.slice(1);
    for (let at = 0; at < letters.length; at++) {
      const letter = letters[at] ?? "";
      if (letter === "C") return true;
      if ("dnOsuc".includes(letter)) {
        // 值紧跟在字母后面就在这个字里，否则是下一个字。
        if (at === letters.length - 1) index++;
        break;
      }
    }
  }
  return false;
}

/**
 * 按内建命令的选项读：`withValue` 里的字母带一个值（紧跟着写或下一个字），`targets` 里的那些的值是变量名。
 * 返回点名变量的参数：这些选项的值，加上选项后面的普通参数。
 */
function optionTargets(
  args: Word[],
  withValue: string,
  targets: string,
): Word[] {
  const named: Word[] = [];
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index] as Word;
    if (arg.text === "--") {
      index++;
      break;
    }
    if (!arg.text.startsWith("-") || arg.text === "-") break;
    const letters = arg.text.slice(1);
    for (let at = 0; at < letters.length; at++) {
      const letter = letters[at] ?? "";
      if (!withValue.includes(letter)) continue;
      // 值紧跟在字母后面（`-d,`）就在这个字里，否则是下一个字。
      const value =
        at + 1 < letters.length
          ? { ...arg, text: letters.slice(at + 1) }
          : args[++index];
      if (value && targets.includes(letter)) named.push(value);
      break;
    }
  }
  return [...named, ...args.slice(index)];
}

/** 结束词已经读掉的 heredoc：不是分隔符，也没有目标。 */
const HEREDOC_READ = "<<…";

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
/** 这些字后面跟着的还是命令位置。 */
const LEADS = new Set([
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "time",
  "{",
]);
/** 不改变后面跑的是谁的前缀：`builtin eval`、`command eval`、`exec eval`。 */
const PREFIXES = new Set(["builtin", "command", "exec"]);

/**
 * 一张卡的共用 shell 里，前面几次运行留下的、这里看得出的东西（Codex 复审 #120）：
 * - `functions`：定义过的函数和它的函数体（同名定义过几次都留着）。函数体定义时不执行，调用时才在调用那时的函数表上读，所以
 *   `f() { g; }` 先定义、`g` 后定义，调 `f` 时照样看到 `g` 的改动。
 * - `lookupTouched`：改过命令查找（hash、enable、BASH_CMDS、给测试名字定义函数……）。之后 eval 初始化脚本不再豁免。
 */
export type ShellState = {
  functions: Map<string, Token[][]>;
  lookupTouched: boolean;
  /** 开过（或可能开过）`shopt -s lastpipe`：管道最后一段可能在共用 shell 里跑。 */
  lastpipe: boolean;
};

export function newShellState(): ShellState {
  return { functions: new Map(), lookupTouched: false, lastpipe: false };
}

/**
 * 前面的赋值会留在 shell 里的命令：POSIX 模式下的特殊内建、声明类内建，和改变执行方式的前缀。
 */
const PERSISTING_PREFIX = new Set([
  ":",
  ".",
  "break",
  "continue",
  "eval",
  "exec",
  "exit",
  "export",
  "readonly",
  "return",
  "set",
  "shift",
  "times",
  "trap",
  "unset",
  "source",
  "local",
  "declare",
  "typeset",
  "builtin",
  "command",
  "time",
  "coproc",
]);
const PIPELINE_ENDS = new Set([";", "&&", "||", "&", ";;"]);
const OPENING_WORDS = new Set([
  "if",
  "while",
  "until",
  "for",
  "select",
  "case",
]);
const CLOSING_WORDS = new Set(["fi", "done", "esac"]);

/**
 * 每个字是不是在管道的一段里（管道每一段都在子 shell 里跑，Codex 复审 #120）。按 `( )`、`{ }`、if / while / for /
 * case 分层，在同一层里看 `|`。开过 lastpipe 时最后一段可能在共用 shell 里，不算。case 里的 `|` 是模式的分隔，不看。
 * 看错只会把子 shell 当成共用 shell（多挡），不会反过来：只有真看到同层的 `|` 才标。
 * 以 `&` 结尾的整条命令列表在后台的子 shell 里跑（`eval … & wait`），也标上；`;&`、`;;&` 是 case 的分支结尾，不算。
 */
function pipelineMask(
  tokens: Token[],
  lastpipeFrom: number,
  depth?: number[],
): boolean[] {
  const mask = tokens.map(() => false);
  type Frame = {
    start: number;
    listStart: number;
    piped: boolean;
    isCase: boolean;
    /** 这条管道从这里起是 `coproc`：整条在异步的子 shell 里跑（Codex 复审 #120）。 */
    coproc?: number;
    /** case 里正在读模式（`in` 或 `;;` 之后到 `)`）：这时的 `|` `(` `)` 是模式的一部分。 */
    pattern: boolean;
    /** 模式里扩展通配 `@(…)` 开着几层。 */
    extglob: number;
    seenIn: boolean;
  };
  const frames: Frame[] = [
    {
      start: 0,
      listStart: 0,
      piped: false,
      isCase: false,
      pattern: false,
      extglob: 0,
      seenIn: false,
    },
  ];
  const mark = (from: number, to: number) => {
    for (let index = from; index < to; index++) mask[index] = true;
  };
  let atCommand = true;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] as Token;
    const frame = frames.at(-1) as Frame;
    if (depth) depth[index] = frames.length - 1;
    const endPipeline = (end: number) => {
      if (frame.coproc !== undefined) mark(frame.coproc, end);
      frame.coproc = undefined;
      // 开了 lastpipe 之后的管道，最后一段在共用 shell 里跑。
      if (frame.piped && frame.start < lastpipeFrom) mark(frame.start, end);
      frame.piped = false;
      frame.start = end + 1;
    };
    if ("word" in token) {
      const text = token.word.quoted ? "" : token.word.text;
      // case 的模式里的字（`if|x)`）不是命令，关键字也不开新的一层；只有 `esac` 收尾（Codex 复审 #120）。
      if (frame.pattern && text !== "esac") continue;
      if (atCommand && text === "coproc") frame.coproc ??= index;
      if (atCommand && OPENING_WORDS.has(text))
        frames.push({
          start: index + 1,
          listStart: index + 1,
          piped: false,
          isCase: text === "case",
          pattern: false,
          extglob: 0,
          seenIn: false,
        });
      else if (atCommand && CLOSING_WORDS.has(text) && frames.length > 1) {
        endPipeline(index);
        frames.pop();
      } else if (frame.isCase && !frame.seenIn && text === "in") {
        frame.seenIn = true;
        frame.pattern = true;
      }
      atCommand = LEADS.has(text) || text === "in";
      continue;
    }
    atCommand = true;
    const op = token.op;
    // case 的模式里 `|` 只是分隔，`)` 结束模式；分支正文里的 `|` 是真管道（Codex 复审 #120）。
    if (frame.pattern && (op === "|" || op === "(" || op === ")")) {
      // 扩展通配 `@(a|b)` 里的 `)` 不结束模式（Codex 复审 #120）。
      const before = tokens[index - 1];
      if (
        op === "(" &&
        before &&
        "word" in before &&
        /[@!?*+]$/.test(before.word.text)
      )
        frame.extglob++;
      else if (op === ")" && frame.extglob > 0) frame.extglob--;
      else if (op === ")") frame.pattern = false;
      continue;
    }
    const previous = tokens[index - 1];
    if (
      frame.isCase &&
      (op === ";;" ||
        (op === "&" && previous && "op" in previous && previous.op === ";"))
    )
      frame.pattern = true;
    if (op === "(" || op === "{")
      frames.push({
        start: index + 1,
        listStart: index + 1,
        piped: false,
        isCase: false,
        pattern: false,
        extglob: 0,
        seenIn: false,
      });
    else if ((op === ")" || op === "}") && frames.length > 1) {
      endPipeline(index);
      frames.pop();
    } else if (op === "|" || op === "|&") {
      mark(frame.start, index);
      frame.piped = true;
      frame.start = index + 1;
    } else if (PIPELINE_ENDS.has(op)) {
      endPipeline(index);
      // `a && b &` 整条在后台；紧跟在 `;`、`;;` 后面的 `&` 前面是空的，标不到东西。
      if (op === "&") mark(frame.listStart, index);
      if (op !== "&&" && op !== "||") frame.listStart = index + 1;
    }
  }
  for (const frame of frames.reverse()) {
    if (frame.coproc !== undefined) mark(frame.coproc, tokens.length);
    if (frame.piped && frame.start < lastpipeFrom)
      mark(frame.start, tokens.length);
  }
  return mask;
}

const worse = (
  a: ShellStateChange | undefined,
  b: ShellStateChange,
): ShellStateChange => (a === "opaque" ? a : b);

/**
 * 从 `{` 或 `(` 起找配对的那一个，返回它的下标；找不到返回 undefined。case 的模式里的 `(`、`|`、`)` 不算
 * （Codex 复审 #120）：只认命令位置上的 `case 字 in`。
 */
function closingIndex(tokens: Token[], open: number): number | undefined {
  const first = tokens[open];
  if (!first || !("op" in first)) return undefined;
  const close = first.op === "{" ? "}" : ")";
  let depth = 0;
  let atCommand = true;
  let caseLevel = 0;
  let pattern = false;
  let extglob = 0;
  for (let at = open; at < tokens.length; at++) {
    const token = tokens[at] as Token;
    if ("word" in token) {
      const text = token.word.quoted ? "" : token.word.text;
      if (atCommand && text === "case") {
        // `case 字 [换行] in`
        let inAt = at + 2;
        while (opAt(tokens, inAt) === ";") inAt++;
        const keyword = tokens[inAt];
        if (keyword && "word" in keyword && keyword.word.text === "in") {
          caseLevel++;
          pattern = true;
          at = inAt;
          continue;
        }
      }
      if (caseLevel > 0 && (pattern || atCommand) && text === "esac") {
        caseLevel--;
        pattern = false;
        atCommand = false;
        continue;
      }
      if (!pattern) atCommand = LEADS.has(text);
      continue;
    }
    if (pattern) {
      // 扩展通配 `@(a|b)`、`!(x)`：里面的 `)` 不结束模式（Codex 复审 #120）。
      const before = tokens[at - 1];
      if (
        token.op === "(" &&
        before &&
        "word" in before &&
        /[@!?*+]$/.test(before.word.text)
      )
        extglob++;
      else if (token.op === ")" && extglob > 0) extglob--;
      else if (token.op === ")") {
        pattern = false;
        atCommand = true;
      }
      continue;
    }
    atCommand = true;
    if (
      caseLevel > 0 &&
      (token.op === ";;" || (token.op === "&" && opAt(tokens, at - 1) === ";"))
    ) {
      pattern = true;
      continue;
    }
    if (token.op === first.op) depth++;
    else if (token.op === close && --depth === 0) return at;
  }
  return undefined;
}

function opAt(tokens: Token[], index: number): string | undefined {
  const item = tokens[index];
  return item && "op" in item ? item.op : undefined;
}

/**
 * 函数套着调用的层数上限，和一次运行里总共读函数体的次数上限：再多就当确认不了，免得一个函数里调好几次自己
 * 把交付检查拖住（Codex 复审 #120）。递归（调到调用栈上已有的函数）直接当确认不了。
 */
const MAX_CALL_DEPTH = 16;
const MAX_BODY_SCANS = 500;

type Calls = { stack: Set<string>; left: number };

/**
 * 一次运行有没有在共用的 shell 里改过之后命令的含义。`state` 是这张卡上前面几次运行留下的，这次的定义会记进去。
 */
export function shellStateChange(
  command: string,
  state: ShellState = newShellState(),
): ShellStateChange | undefined {
  return scan(tokenize(command), state, {
    stack: new Set(),
    left: MAX_BODY_SCANS,
  });
}

/**
 * 这条命令可能开 lastpipe：`shopt` 带 `-s`（或拼出来的选项）且名字里有 lastpipe（或拼出来的名字）；`shopt` 以外
 * 的地方提到 lastpipe 也算。`shopt -p lastpipe`、`shopt -q lastpipe`、`shopt -u lastpipe` 只是查看或关掉，不算
 * （Codex 复审 #120）。
 */
function lastpipeEnablers(tokens: Token[]): number[] {
  const found: number[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at] as Token;
    if (!("word" in token)) continue;
    const { word } = token;
    if (word.text !== "shopt" || word.quoted || word.computed) {
      if (/lastpipe/.test(word.text)) found.push(at);
      continue;
    }
    let sets = false;
    let options = true;
    let named = false;
    let end = at + 1;
    for (; end < tokens.length; end++) {
      const next = tokens[end] as Token;
      if (!("word" in next)) break;
      const arg = next.word;
      if (options && arg.text === "--" && !arg.computed) {
        options = false;
        continue;
      }
      if (arg.computed) {
        // 拼出来的字既可能是 `-s`，也可能是 lastpipe。
        sets = true;
        named = true;
        continue;
      }
      if (options && /^-/.test(arg.text)) {
        if (arg.text.includes("s")) sets = true;
        continue;
      }
      options = false;
      if (arg.computed || /lastpipe/.test(arg.text)) named = true;
    }
    if (sets && named) found.push(at);
    at = end - 1;
  }
  return found;
}

/**
 * 从第几个记号起管道最后一段在共用 shell 里跑（lastpipe 开着）：之前就开了是 0；这条命令里在顶层（不在 `( )`、
 * 管道、后台里）开的，从那里起；开在 `{ }`、循环、函数这类复合命令里的，循环可能回头再跑前面的管道，整条都算；
 * 只在子 shell 里开的不算（Codex 复审 #120）。都没有是 Infinity。
 */
function lastpipeStart(tokens: Token[], already: boolean): number {
  if (already) return 0;
  const enablers = lastpipeEnablers(tokens);
  if (enablers.length === 0) return Number.POSITIVE_INFINITY;
  const depth: number[] = [];
  const piped = pipelineMask(tokens, Number.POSITIVE_INFINITY, depth);
  // 和 scan 一样数 `( )` 的层数；多出来的 `)`（case 的模式）不让层数变负。
  const subshellAt: number[] = [];
  let subshell = 0;
  tokens.forEach((token, index) => {
    if ("op" in token && token.op === "(") subshell++;
    subshellAt[index] = subshell;
    if ("op" in token && token.op === ")") subshell = Math.max(0, subshell - 1);
  });
  for (const at of enablers) {
    if (piped[at]) continue;
    // 在 `( )` 里是子 shell（`f() ( … )` 的函数体也是），改不到共用 shell。
    if ((subshellAt[at] ?? 0) > 0) continue;
    return (depth[at] ?? 0) === 0 ? at : 0;
  }
  return Number.POSITIVE_INFINITY;
}

function scan(
  tokens: Token[],
  state: ShellState,
  calls: Calls,
  /**
   * 在函数里跑时，这次调用（和调它的那些层）已经 `local` 过的名字：之后再写这些名字，函数返回就复原（Codex 复审 #120）。
   * 顶层没有：函数外的 `local` 报错不生效。
   */
  locals?: Set<string>,
): ShellStateChange | undefined {
  if (calls.stack.size > MAX_CALL_DEPTH || --calls.left < 0) return "opaque";
  let worst: ShellStateChange | undefined;
  // 开了 lastpipe 以后，管道最后一段照共用 shell 看。
  const lastpipeFrom = lastpipeStart(tokens, state.lastpipe);
  if (lastpipeFrom !== Number.POSITIVE_INFINITY) state.lastpipe = true;
  const depth: number[] = [];
  const piped = pipelineMask(tokens, lastpipeFrom, depth);
  // `( … )` 里是子 shell，改不到共用的 shell：`(trap true ERR)` 不算，里面定义的函数也不进函数表。按括号配对数层数；
  // 多出来的 `)`（case 的模式）不让层数变负。
  let subshell = 0;
  // case 的模式（`in` 之后、`;;` 之后到 `)` 为止）：`a|source)` 里的字不是命令（Codex 复审 #120）。
  let caseDepth = 0;
  let casePattern = false;
  let patternExtglob = 0;
  const note = (kind: ShellStateChange) => {
    if (subshell !== 0 || piped[at]) return;
    worst = worse(worst, kind);
    if (kind === "lookup") state.lookupTouched = true;
  };
  // 写一个变量：名字是拼出来的读不出写了谁；写 BASH_CMDS / BASH_ALIASES 改命令查找；写 PS1 时值里的
  // `${…:=…}` 每次出提示符都在共用 shell 里展开（实时 shell 是交互的，live-shell.ts），值看不到或带展开就确认不了。
  // `local` 写的只在函数里，函数返回就复原，出提示符时已经不在了；在函数外 `local` 直接报错不写（Codex 复审 #120）。
  const noteWrite = (
    target: Word,
    value: string | undefined,
    local = false,
  ) => {
    const name = target.text.split("=")[0] ?? "";
    const scoped = local || locals?.has(name) === true;
    if (/[$`]/.test(name)) note("opaque");
    else if (/^BASH_(?:CMDS|ALIASES)\b/.test(name)) note("lookup");
    else if (
      !scoped &&
      /^PS[124]$/.test(name) &&
      // 值在赋值时就展开（`PS1="$PROMPT"`）的看不到展开成什么；单引号里的 `$` 留到出提示符时才展开，照字看。
      (value === undefined || target.computed || promptAssigns(value))
    )
      note("opaque");
  };
  const opAt = (index: number) => {
    const item = tokens[index];
    return item && "op" in item ? item.op : undefined;
  };
  let at = 0;
  let atCommand = true;
  let redirectTarget = false;
  // `builtin echo`、`command echo`：后面那个名字不找函数（Codex 复审 #120）。
  let bypassFunctions = false;
  while (at < tokens.length) {
    // 已经确认不了：后面再看什么都一样。
    if (worst === "opaque") return worst;
    const token = tokens[at] as Token;
    if ("op" in token && token.op === HEREDOC_READ) {
      at++;
      continue;
    }
    if (casePattern) {
      // 模式读到 `)` 为止；早停只会多看，不会漏。扩展通配 `@(a|b)` 里的 `)` 不算（Codex 复审 #120）。
      const before = tokens[at - 1];
      if (
        "op" in token &&
        token.op === "(" &&
        before &&
        "word" in before &&
        /[@!?*+]$/.test(before.word.text)
      )
        patternExtglob++;
      else if ("op" in token && token.op === ")" && patternExtglob > 0)
        patternExtglob--;
      else if ("op" in token && token.op === ")") {
        casePattern = false;
        atCommand = true;
      } else if (
        "word" in token &&
        !token.word.quoted &&
        token.word.text === "esac"
      ) {
        casePattern = false;
        caseDepth = Math.max(0, caseDepth - 1);
        atCommand = false;
      }
      at++;
      continue;
    }
    // `;;`、`;&`、`;;&` 之后是下一个分支的模式（Codex 复审 #120）。
    if (
      "op" in token &&
      caseDepth > 0 &&
      (token.op === ";;" || (token.op === "&" && opAt(at - 1) === ";"))
    ) {
      casePattern = true;
      at++;
      continue;
    }
    if ("op" in token) {
      redirectTarget = ["<", ">", "<<", "<<<"].includes(token.op);
      if (!redirectTarget) bypassFunctions = false;
      if (token.op === "(") subshell++;
      if (token.op === ")") subshell = Math.max(0, subshell - 1);
      // 每个操作符之后都当命令位置看：`case x in x) bun() { :; };; esac` 里 `)` 后面就是命令。多看了不会漏。
      if (!redirectTarget) atCommand = true;
      at++;
      continue;
    }
    if (redirectTarget) {
      redirectTarget = false;
      at++;
      continue;
    }
    if (!atCommand) {
      at++;
      continue;
    }
    const { word } = token;
    if (ASSIGNMENT.test(word.text) && !word.text.startsWith("=")) {
      // 后面跟着普通命令（不是特殊内建、函数、拼出来的名字）时只是那条命令的环境，跑完就复原（Codex 复审 #120）。
      let after = at + 1;
      for (;;) {
        const item = tokens[after];
        if (!item || !("word" in item) || !ASSIGNMENT.test(item.word.text))
          break;
        after++;
      }
      const following = tokens[after];
      const temporary =
        following !== undefined &&
        "word" in following &&
        !following.word.computed &&
        !following.word.quoted &&
        /^[\w./+-]+$/.test(following.word.text) &&
        !PERSISTING_PREFIX.has(following.word.text) &&
        !state.functions.has(following.word.text);
      noteWrite(word, word.text.slice(word.text.indexOf("=") + 1), temporary);
      at++;
      continue;
    }
    // `[[ … ]]` 里的 `||`、`&&` 连的是条件，不是命令（Codex 复审 #120）：整段跳过，里面没有会执行的命令名。
    if (word.text === "case" && !word.quoted) {
      const subject = tokens[at + 1];
      // `case x` 和 `in` 之间可以换行（Codex 复审 #120）。
      let inAt = at + 2;
      while (opAt(inAt) === ";") inAt++;
      const keyword = tokens[inAt];
      if (
        subject &&
        "word" in subject &&
        keyword &&
        "word" in keyword &&
        keyword.word.text === "in"
      ) {
        caseDepth++;
        casePattern = true;
        at = inAt + 1;
        continue;
      }
    }
    if (word.text === "esac" && !word.quoted && caseDepth > 0) {
      caseDepth--;
      at++;
      atCommand = false;
      continue;
    }
    if (word.text === "[[" && !word.quoted) {
      let close = at + 1;
      while (close < tokens.length) {
        const item = tokens[close] as Token;
        if ("word" in item && item.word.text === "]]" && !item.word.quoted)
          break;
        close++;
      }
      at = close + 1;
      atCommand = false;
      continue;
    }
    if (LEADS.has(word.text) && !word.quoted) {
      at++;
      // `time -p eval …`：time 的选项不是命令名（Codex 复审 #120）。
      if (word.text === "time")
        while (true) {
          const option = tokens[at];
          if (!option || "op" in option || !option.word.text.startsWith("-"))
            break;
          at++;
        }
      continue;
    }
    // 读这一条命令的字，到下一个操作符为止（重定向和它的目标跳过）。
    const args: Word[] = [];
    let next = at + 1;
    let skipTarget = false;
    for (; next < tokens.length; next++) {
      const item = tokens[next] as Token;
      if ("op" in item) {
        if (item.op === HEREDOC_READ) continue;
        if (["<", ">", "<<", "<<<"].includes(item.op)) {
          skipTarget = true;
          continue;
        }
        break;
      }
      if (skipTarget) {
        skipTarget = false;
        continue;
      }
      args.push(item.word);
    }
    // 往参数点名的变量里写的内建命令（`printf -v BASH_CMDS[bun] …`、`read PS1`……）：只看写的是谁，
    // 提到名字（`rg BASH_CMDS`）不算（Codex 复审 #120）。值写在参数里（`declare X=…`）就照它看，读进来的值看不到。
    /*
     * 函数里一定会跑到的 `local NAME`（不在 `( )`、管道、`{ }`、if、循环里，前面不是 `&&`、`||`）：之后写 NAME
     * 都是这次调用的局部变量。
     */
    const previous = tokens[at - 1];
    // 函数里不带 -g 的 `declare`、`typeset` 和 `local` 一样声明局部变量（Codex 复审 #120）；选项是算出来的就当全局看。
    const declaresLocal =
      !word.quoted &&
      (word.text === "local" ||
        (locals !== undefined &&
          (word.text === "declare" || word.text === "typeset") &&
          !args.some(
            (arg) => arg.computed || /^[-+][A-Za-z]*g/.test(arg.text),
          )));
    const declaresLocals =
      locals !== undefined &&
      declaresLocal &&
      !word.quoted &&
      subshell === 0 &&
      !piped[at] &&
      // 函数体自己的 `{ }` 是第一层。
      (depth[at] ?? 0) === (opAt(0) === "{" ? 1 : 0) &&
      !(
        previous &&
        "op" in previous &&
        (previous.op === "&&" || previous.op === "||")
      );
    // `unset` 掉调用方的局部变量会露出外面那个，之后再写就写到外面（Codex 复审 #120）：不再当局部看。
    if (locals && word.text === "unset")
      for (const arg of args)
        if (arg.computed) locals.clear();
        else locals.delete(arg.text);
    for (const target of writtenVariables(word.text, args)) {
      if (declaresLocals && !target.computed)
        locals.add(target.text.split("=")[0] ?? "");
      const equals = target.text.indexOf("=");
      noteWrite(
        target,
        equals >= 0 && word.text !== "printf"
          ? target.text.slice(equals + 1)
          : undefined,
        // `export PS1`、`readonly PS1` 不带值只改属性，提示符不变（Codex 复审 #120）。
        declaresLocal ||
          (equals < 0 && (word.text === "export" || word.text === "readonly")),
      );
    }
    const following = tokens[next];
    const afterThat = tokens[next + 1];
    const name = word.text;
    // 函数定义：`name () …`，或 `function name …`。
    const definesFunction =
      following !== undefined &&
      "op" in following &&
      following.op === "(" &&
      afterThat !== undefined &&
      "op" in afterThat &&
      afterThat.op === ")" &&
      args.length === 0;
    const functionName =
      name === "function" && !word.quoted
        ? args[0]?.text
        : definesFunction
          ? name
          : undefined;
    if (functionName !== undefined) {
      if (functionName.includes("/")) note("opaque");
      // 实时 shell 自己在每条命令前后调的（live-shell.ts 提示符里的 read / printf / local，shell.ts 每条命令前的
      // `cd -- 工作区`）：盖掉它们，之后每条命令都会先跑一段看不到的代码（Codex 复审 #120）。
      else if (IMPLICIT_NAME.test(functionName)) note("opaque");
      else if (TEST_PATH_NAME.test(functionName)) note("lookup");
      // 函数体：`{ … }` 或 `( … )`，前面可以有 `()` 和换行。定义时不执行，记下来等调用时再读。
      let open = next;
      if (opAt(open) === "(" && opAt(open + 1) === ")") open += 2;
      while (opAt(open) === ";") open++;
      const close =
        opAt(open) === "{" || opAt(open) === "("
          ? closingIndex(tokens, open)
          : undefined;
      if (close === undefined) {
        // 别的写法（`f() if …; fi`）读不准函数体在哪，当确认不了。
        note("opaque");
        at = next;
      } else {
        // 只加不换，换掉可能把共用 shell 里那个危险的定义抹掉；`( )`、管道、后台 `&` 里的定义在子 shell 里，不记
        // （Codex 复审 #120）。
        // 同名定义过几次，调用时每个都读，按最坏的算。
        if (subshell === 0 && !piped[at])
          state.functions.set(functionName, [
            ...(state.functions.get(functionName) ?? []),
            tokens.slice(open, close + 1),
          ]);
        at = close + 1;
      }
      atCommand = true;
      continue;
    }
    if (word.computed) {
      note("opaque");
      at = next;
      atCommand = false;
      continue;
    }
    // `command -v eval`、`command -V source` 只是查命令在哪，不执行（Codex 复审 #120）。
    // 选项可以分开写（`command -p -v eval`）：看完所有选项再定。
    if (
      name === "command" &&
      args
        .slice(
          0,
          ((index) => (index < 0 ? args.length : index))(
            args.findIndex(
              (arg) => arg.text === "--" || !arg.text.startsWith("-"),
            ),
          ),
        )
        .some((arg) => /^-\w*[vV]/.test(arg.text))
    ) {
      at = next;
      atCommand = false;
      continue;
    }
    if (PREFIXES.has(name)) {
      // `builtin eval …`：去掉前缀和它的选项，看后面那个字。
      let skip = 0;
      while (args[skip]?.text.startsWith("-")) skip++;
      if (args.length > skip) {
        at += 1 + skip;
        bypassFunctions = true;
        continue;
      }
    }
    // 调到这时定义着的函数：照这时的函数表读它的函数体（子 shell 里调的改不到共用 shell）。
    const viaPrefix = bypassFunctions;
    bypassFunctions = false;
    if (
      subshell === 0 &&
      !piped[at] &&
      !viaPrefix &&
      state.functions.has(name)
    ) {
      if (calls.stack.has(name)) note("opaque");
      else {
        calls.stack.add(name);
        for (const body of state.functions.get(name) ?? []) {
          const kind = scan(body, state, calls, new Set(locals ?? []));
          if (kind) note(kind);
        }
        calls.stack.delete(name);
      }
    }
    const flags = args
      .filter((arg) => arg.text.startsWith("-"))
      .map((arg) => arg.text)
      .join(" ");
    const texts = args.map((arg) => arg.text);
    switch (name) {
      case "alias":
        // 开了 expand_aliases 之后任何别名都能展开成 eval、trap（`alias later=eval`），看名字拦不住（Codex 复审 #120）。
        if (texts.some((text) => text.includes("="))) note("opaque");
        break;
      case "hash":
        // 只有 `hash 名字`、`-p`、`-d`、`-r` 会改查找表；`hash`、`hash -l`、`hash -t 名字` 只是列出（Codex 复审 #120）。
        if (
          args.some((arg) => arg.computed) ||
          /(?:^| )-\w*[pdr]/.test(flags) ||
          (!/(?:^| )-\w*t/.test(flags) &&
            args.some((arg) => !arg.text.startsWith("-")))
        )
          note("lookup");
        break;
      case "enable":
        // `enable -f` 载入共享库、`enable -n` 关掉提示符要用的内建命令、`-d` 删掉载入的：都读不出。
        // `enable -p`、`-a`，和不带名字的 `enable -n` 只是列出（Codex 复审 #120）。
        if (
          /(?:^| )-\w*[fd]/.test(flags) ||
          (/(?:^| )-\w*n/.test(flags) &&
            args.some((arg) => arg.computed || !arg.text.startsWith("-")))
        )
          note("opaque");
        break;
      case "export":
      case "declare":
      case "typeset":
      case "readonly": {
        // `declare -f`、`typeset -f 名字`、`declare -p BASH_CMDS` 只是打印，不改查找（Codex 复审 #120）。
        const display =
          (name === "declare" || name === "typeset") &&
          flags !== "" &&
          args.every(
            (arg) =>
              !arg.computed &&
              !arg.text.startsWith("+") &&
              !arg.text.includes("=") &&
              (!arg.text.startsWith("-") || /^-[fFp]+$/.test(arg.text)),
          );
        if (display) break;
        if (/(?:^| )-\w*f/.test(flags)) note("lookup");
        if (texts.some((text) => /^BASH_(?:CMDS|ALIASES)\b/.test(text)))
          note("lookup");
        break;
      }
      case "trap": {
        // `trap -p DEBUG`、`trap -l` 只是打印（Codex 复审 #120）。
        if (/^-[lp]+$/.test(texts[0] ?? "")) break;
        const rest = args[0]?.text === "--" ? args.slice(1) : args;
        const [handler, ...signals] = rest;
        // `trap - 信号` 复原、`trap '' 信号` 忽略，都不跑代码；一个参数时也是复原；`trap 命令 EXIT` 在长驻 shell 里
        // 不会触发。别的信号（CHLD、WINCH、数字……）的处理代码会在共用 shell 里跑，读不出（Codex 复审 #120）。
        if (!handler || signals.length === 0) break;
        if (!handler.computed && (handler.text === "-" || handler.text === ""))
          break;
        if (
          signals.some((signal) => !/^(?:EXIT|SIGEXIT|0)$/i.test(signal.text))
        )
          note("opaque");
        break;
      }
      case "bind":
        // 实时 shell 用 readline 收命令：改按键绑定能让之后敲进去的命令变成别的（Codex 复审 #120）。
        // 只列出、查询（-p -P -v -V -s -S -l -X，`-q 功能`，`-m 键位表`）不算。
        for (let index = 0; index < texts.length; index++) {
          const text = texts[index] ?? "";
          if (/^-[pPvVsSlX]+$/.test(text)) continue;
          if (text === "-q" || text === "-m") {
            index++;
            continue;
          }
          note("opaque");
          break;
        }
        break;
      case "shopt":
        // 只有 `-s` 才打开；`shopt -p / -q extdebug` 只是查（Codex 复审 #120）。
        if (texts.includes("extdebug") && /(?:^| )-\w*s/.test(flags))
          note("opaque");
        break;
      case "set": {
        // 只看 `-` 打开的选项，到 `--` 或第一个不是选项的字为止（后面是位置参数）；`+` 是关掉（Codex 复审 #120）。
        for (let index = 0; index < texts.length; index++) {
          const text = texts[index] ?? "";
          if (text === "--" || text === "-" || !/^[-+]/.test(text)) break;
          if (!text.startsWith("-")) {
            if (/o$/.test(text)) index++;
            continue;
          }
          if (/[nT]/.test(text.slice(1).replace(/o$/, ""))) note("opaque");
          if (
            text.endsWith("o") &&
            /^(?:noexec|functrace)$/.test(texts[++index] ?? "")
          )
            note("opaque");
        }
        break;
      }
      case "mapfile":
      case "readarray":
        // `-C 回调` 在共用 shell 里执行回调（Codex 复审 #120）：读不出它做了什么。带值的选项（`-dC` 里的 C 是
        // 分隔符）先按值读掉。
        if (mapfileCallback(args)) note("opaque");
        break;
      case "eval": {
        // 初始化脚本的豁免只在工具名没被函数盖掉、前面也没改过命令查找时给（Codex 复审 #120）。
        const tool = /^\$\((\S+)/.exec(args[0]?.text ?? "")?.[1] ?? "";
        if (
          !(
            args.length === 1 &&
            EVAL_INIT.test(args[0]?.text ?? "") &&
            !state.functions.has(tool) &&
            !state.lookupTouched
          )
        )
          note("opaque");
        break;
      }
      case "source":
      case ".": {
        const file = args[0];
        if (
          !file ||
          file.computed ||
          // 带空格的普通文件名照样是一个文件（Codex 复审 #120）；路径里任何一段是 dev、proc（`//dev/stdin`、
          // `../../dev/fd/0`）都读不出内容。
          /(?:^|\/)(?:dev|proc)(?:\/|$)/.test(file.text) ||
          /[\n<>()]/.test(file.text)
        )
          note("opaque");
        break;
      }
    }
    at = next;
    atCommand = false;
  }
  return worst;
}
