import { productName } from "../../brand";
import type { InteractiveCard } from "../cards";

/**
 * 将平台无关的 `InteractiveCard` 渲染为飞书交互卡片 JSON（路线图 T-11）。
 *
 * 安全铁律：
 * - 所有按钮回调载荷仅包含 `{ xb_action: <不透明加密令牌> }`，不暴露内部审批 ID 或任务 ID。
 * - 底线操作或 `hand_off` 操作（`offerConversation === false`）绝不渲染「这次对话里都允许」按钮。
 * - 已处理卡片（`resolved`）不渲染任何交互按钮，避免二次点击或状态错乱。
 */

export type FeishuCardJson = Record<string, unknown>;

function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function actionButton(
  label: string,
  token: string,
  type: "primary" | "default" | "danger" = "default",
): Record<string, unknown> {
  return {
    tag: "button",
    type,
    text: { tag: "plain_text", content: label },
    value: { xb_action: token },
  };
}

function linkButton(label: string, url: string): Record<string, unknown> {
  return {
    tag: "button",
    type: "default",
    text: { tag: "plain_text", content: label },
    url,
  };
}

function cardEnvelope(
  title: string,
  template: "blue" | "orange" | "green" | "grey" | "red",
  elements: Record<string, unknown>[],
): FeishuCardJson {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template,
      title: { tag: "plain_text", content: title },
    },
    elements,
  };
}

export function renderFeishuCard(card: InteractiveCard): FeishuCardJson {
  switch (card.kind) {
    case "approval": {
      const where = card.conversationTitle
        ? `\n所在对话：**${card.conversationTitle}**`
        : "";
      const unshown = card.unshown ? `\n${card.unshown}` : "";
      const body = card.handedOff
        ? `**【${card.botName}】**需要你亲自完成：\n${card.phrase}${where}${unshown}`
        : `**【${card.botName}】**请求许可：\n${card.phrase}${where}${unshown}`;
      const buttons: Record<string, unknown>[] = card.handedOff
        ? [
            actionButton("我已完成", card.actions.primaryToken, "primary"),
            actionButton("不做", card.actions.denyToken, "danger"),
          ]
        : [
            actionButton("批准一次", card.actions.primaryToken, "primary"),
            actionButton("拒绝", card.actions.denyToken, "danger"),
            ...(card.offerConversation && card.actions.conversationToken
              ? [
                  actionButton(
                    "这次对话里都允许",
                    card.actions.conversationToken,
                    "default",
                  ),
                ]
              : []),
          ];
      if (card.detailUrl) {
        buttons.push(linkButton(`在${productName()}里看详情`, card.detailUrl));
      }
      return cardEnvelope("等你确认", "orange", [
        md(body),
        { tag: "action", actions: buttons },
      ]);
    }

    case "handin": {
      const lines = [
        `**【${card.botName}】**已提交「**${card.taskTitle}**」，待你验收。`,
      ];
      if (card.summary) lines.push(card.summary);
      const primaryActions: Record<string, unknown>[] = [
        actionButton("验收通过", card.actions.acceptToken, "primary"),
      ];
      if (card.detailUrl) {
        primaryActions.push(linkButton("打开卡片", card.detailUrl));
      }
      return cardEnvelope("交付待验收", "blue", [
        md(lines.join("\n")),
        { tag: "action", actions: primaryActions },
        {
          tag: "form",
          name: "handin_return_form",
          elements: [
            {
              tag: "input",
              name: "return_reason",
              placeholder: {
                tag: "plain_text",
                content: "如需退回，请填写退回原因后点击退回",
              },
            },
            {
              tag: "button",
              name: "return_submit",
              action_type: "form_submit",
              type: "danger",
              text: { tag: "plain_text", content: "退回修改" },
              value: { xb_action: card.actions.returnToken },
            },
          ],
        },
      ]);
    }

    case "overdue": {
      const due = card.dueLabel ? `\n原定时间：**${card.dueLabel}**` : "";
      const actions: Record<string, unknown>[] = [
        actionButton("再催一下", card.actions.nudgeToken, "primary"),
        actionButton("取消任务", card.actions.cancelToken, "danger"),
      ];
      if (card.detailUrl) {
        actions.push(linkButton("打开卡片", card.detailUrl));
      }
      return cardEnvelope("任务逾期提醒", "red", [
        md(
          `**【${card.botName}】**负责的「**${card.taskTitle}**」已逾期。${due}`,
        ),
        { tag: "action", actions },
        {
          tag: "form",
          name: "overdue_extend_form",
          elements: [
            {
              tag: "input",
              name: "extend_when",
              placeholder: {
                tag: "plain_text",
                content: "准许延期的新时间，如：明早10点、今晚18点",
              },
            },
            {
              tag: "button",
              name: "extend_submit",
              action_type: "form_submit",
              type: "default",
              text: { tag: "plain_text", content: "准许延期" },
              value: { xb_action: card.actions.extendToken },
            },
          ],
        },
      ]);
    }

    case "briefing": {
      const elements: Record<string, unknown>[] = [md(card.body)];
      if (card.boardUrl) {
        elements.push({
          tag: "action",
          actions: [linkButton("打开看板", card.boardUrl)],
        });
      }
      return cardEnvelope(card.title, "blue", elements);
    }

    case "pick_agent": {
      const actions = card.choices.map((choice) =>
        actionButton(
          choice.title ? `${choice.name} · ${choice.title}` : choice.name,
          choice.token,
          "default",
        ),
      );
      return cardEnvelope(card.title, "blue", [
        md(card.hint),
        { tag: "action", actions },
      ]);
    }

    case "resolved": {
      const template =
        card.tone === "success"
          ? "green"
          : card.tone === "danger"
            ? "red"
            : "grey";
      const elements: Record<string, unknown>[] = [md(card.summary)];
      if (card.detailUrl) {
        elements.push({
          tag: "action",
          actions: [linkButton(`在${productName()}里查看`, card.detailUrl)],
        });
      }
      return cardEnvelope(card.title, template, elements);
    }
  }
}
