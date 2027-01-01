/*
 * The words for what always asks and for the two choices of 「什么时候先问你」, shared by the newcomer's
 * home page and Settings → 审批与安全 so the two never say different things.
 *
 * Each sentence is what server/src/approvals/policy.ts does:
 * - Deleting, sending, sharing and posting in an app or on a website are safety asks, decided before
 *   any rule or the switch is read, so they ask with the switch off, and only Allow once is offered
 *   (this deployment's floor; opening them to "for a conversation" and "always"
 *   is not taken here).
 * - Payments and credential or security-setting changes are hand-offs, not asks: the person does
 *   them, the Bot never does.
 * - 「改动前先问我」 asks before every change that isn't a read, a Bot's own workspace included, unless a
 *   rule allows it.
 * - A Bot's own workspace (`computer_write_file`, `computer_run_command`) is left out of the safety
 *   asks, so deleting a file there asks only when 「改动前先问我」, Auto-review or a rule says so.
 * - On the person's own computer: a dangerous command and a file that holds keys always ask
 *   (`dangerous_command`, `sensitive_path`), and operating the desktop needs a session they allow there
 *   and then (desktop-policy.ts). An ordinary command or edit there does NOT ask by default, which
 *   this page used to promise.
 */

export const ALWAYS_ASKS =
  "员工在你的应用或网站上删除、发送、分享或发布内容之前，总会先征得你的同意。";

export const HANDED_TO_YOU = "付款和账号安全设置的改动，员工会留给你亲自处理。";

export const ASKS_ON_YOUR_COMPUTER =
  "在你的电脑上，危险的命令、存着密钥的文件，每次都先问你；操作桌面要你当场允许，你一动鼠标就停。";

export const ASK_IMPORTANT_TITLE = "只在重要的事上问我";

export const ASK_IMPORTANT_DESCRIPTION =
  "日常的事员工直接做完，下面这几件一定先问你。";

export const ASK_FIRST_TITLE = "改动前先问我";

export const ASK_FIRST_DESCRIPTION =
  "除了查看，每一处改动都等你点「允许」，日常的编辑和更新也不例外。确认会多很多。";
