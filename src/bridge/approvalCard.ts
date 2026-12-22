import type { Interaction, KapClient } from "../kap/client.js";
import type { CardJson, ChatTarget, FeishuApi } from "../feishu/api.js";
import type { ApprovalController, CardAction } from "./platform.js";

interface InteractionHandle {
  interactionId: string;
  sessionId: string;
  contextKey: string;
  kind: "approval" | "question";
  cardId: string;
  messageId: string;
  sequence: number;
  request: Interaction["request"];
  answers: Record<string, unknown>;
  answered: boolean;
}

const fmt = (v: unknown): string => {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
};

/**
 * 审批 / 提问交互卡片：Kimi 跑到需要人拍板的节点时弹出。
 * 点按钮后写回 KAP，并把卡片原地更新成结果状态（防重复点击）。
 */
export class ApprovalCardManager implements ApprovalController {
  private readonly handles = new Map<string, InteractionHandle>(); // messageId -> handle
  private readonly activeByInteraction = new Map<string, InteractionHandle>();

  constructor(
    private readonly kap: KapClient,
    private readonly feishu: FeishuApi,
  ) {}

  /** 把当前所有待处理交互呈现为卡片（已呈现的跳过） */
  async present(sessionId: string, contextKey: string, target: ChatTarget): Promise<void> {
    const { items } = await this.kap.listInteractions(sessionId);
    // /interactions 返回的就是待处理列表（条目无 status 字段）
    for (const it of items) {
      const existing = this.activeByInteraction.get(it.interaction_id);
      if (existing) continue;
      const cardJson = this.buildCard(it.kind, it.request, false);
      const cardId = await this.feishu.createCard(cardJson);
      const messageId = await this.feishu.toChatCard(target, cardId);
      const handle: InteractionHandle = {
        interactionId: it.interaction_id,
        sessionId,
        contextKey,
        kind: it.kind,
        cardId,
        messageId,
        sequence: 1,
        request: it.request,
        answers: {},
        answered: false,
      };
      this.handles.set(messageId, handle);
      this.activeByInteraction.set(it.interaction_id, handle);
    }
  }

  /** 用户在对话里直接打字时，若该对话恰好有未答的提问，视为对提问的回答 */
  async answerByText(contextKey: string, text: string): Promise<boolean> {
    const pending = [...this.activeByInteraction.values()].find(
      (h) => h.kind === "question" && !h.answered && h.contextKey === contextKey,
    );
    if (!pending) return false;

    const questions = pending.request.questions ?? [];
    // 只有一个问题时整段文字作为 other 答案；多问题时按行对应
    if (questions.length === 1) {
      pending.answers[questions[0].id] = { kind: "other", text };
    } else {
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      questions.forEach((q, i) => {
        pending.answers[q.id] = { kind: "other", text: lines[i] ?? text };
      });
    }
    await this.submitQuestion(pending);
    return true;
  }

  async handleAction(action: CardAction): Promise<void> {
    const handle = this.handles.get(action.messageId);
    if (!handle || handle.answered) return;

    const v = (action.value ?? {}) as Record<string, unknown>;
    const act = String(v.a ?? "");

    if (act === "approve" || act === "reject") {
      const decision = act === "approve" ? "approved" : "rejected";
      await this.kap.answerApproval(
        handle.sessionId,
        handle.interactionId,
        decision,
        undefined,
        act === "approve" && v.scope === "session" ? "session" : undefined,
      );
      handle.answered = true;
      await this.finishCard(
        handle,
        handle.kind === "approval" ? this.buildApprovalDone(v) : this.buildCard(handle.kind, handle.request, true),
      );
      return;
    }

    if (act === "answer_q") {
      const qid = String(v.qid ?? "");
      const oid = String(v.oid ?? "");
      const label = String(v.label ?? "");
      const kind = String(v.kind ?? "single");
      handle.answers[qid] = kind === "other" ? { kind: "other", text: label } : { kind, option_id: oid };
      const qs = handle.request.questions ?? [];
      if (qs.every((q) => handle.answers[q.id])) {
        await this.submitQuestion(handle);
      } else {
        handle.sequence += 1;
        await this.feishu
          .updateCard(handle.cardId, this.buildCard(handle.kind, handle.request, true, handle.answers), handle.sequence)
          .catch(() => undefined);
      }
    }
  }

  private async submitQuestion(handle: InteractionHandle): Promise<void> {
    await this.kap.answerQuestion(handle.sessionId, handle.interactionId, handle.answers);
    handle.answered = true;
    await this.finishCard(handle, this.buildCard(handle.kind, handle.request, true, handle.answers));
  }

  private async finishCard(handle: InteractionHandle, cardJson: CardJson): Promise<void> {
    try {
      handle.sequence += 1;
      await this.feishu.updateCard(handle.cardId, cardJson, handle.sequence);
    } catch (err) {
      console.warn("[approval] 更新卡片状态失败", err);
    }
  }

  private buildApprovalDone(v: Record<string, unknown>): CardJson {
    const ok = String(v.a) === "approve";
    return {
      schema: "2.0",
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: "plain_text", content: ok ? "已允许执行" : "已拒绝执行" } },
      body: {
        elements: [
          { tag: "markdown", content: ok ? (v.scope === "session" ? "已允许（本次会话内同类操作不再询问）" : "已允许本次操作") : "已拒绝本次操作" },
        ],
      },
    };
  }

  private buildCard(
    kind: "approval" | "question",
    req: Interaction["request"],
    done: boolean,
    answers?: Record<string, unknown>,
  ): CardJson {
    const elements: Record<string, unknown>[] = [];

    if (kind === "approval") {
      const detail = req.tool_input_display ? fmt(req.tool_input_display).slice(0, 500) : "";
      elements.push({
        tag: "markdown",
        content: [`**操作**：${req.action ?? "执行工具"}`, `**工具**：${req.tool_name ?? "未知"}`, detail ? `**参数**：\n${detail}` : ""]
          .filter(Boolean)
          .join("\n"),
      });
      if (done) {
        elements.push({ tag: "markdown", content: "<font color='grey'>已处理</font>" });
      } else {
        const b = (label: string, value: Record<string, unknown>, type = "default") => ({
          tag: "button",
          text: { tag: "plain_text", content: label },
          type,
          width: "fill",
          behaviors: [{ type: "callback", value }],
        });
        const col = (x: Record<string, unknown>) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [x],
        });
        elements.push({
          tag: "column_set",
          flex_mode: "none",
          columns: [
            col(b("允许", { a: "approve" }, "primary")),
            col(b("总是允许", { a: "approve", scope: "session" })),
            col(b("拒绝", { a: "reject" }, "danger")),
          ],
        });
      }
    } else {
      const qs = req.questions ?? [];
      qs.forEach((q) => {
        elements.push({
          tag: "markdown",
          content: done ? `**${q.text ?? q.id}**（已回答）` : `**${q.text ?? q.id}**`,
        });
        if (!done) {
          const opts = (q.options ?? []).slice(0, 5);
          if (opts.length === 0) {
            elements.push({
              tag: "markdown",
              content: "<font color='grey'>请在对话里直接发一句话回答（见下方说明）。</font>",
            });
          }
          for (const o of opts) {
            const selected = answers?.[q.id] && JSON.stringify(answers[q.id]).includes(o.id);
            elements.push({
              tag: "button",
              text: { tag: "plain_text", content: (selected ? "✓ " : "") + (o.label || o.id).slice(0, 30) },
              type: selected ? "primary" : "default",
              width: "fill",
              behaviors: [{ type: "callback", value: { a: "answer_q", qid: q.id, oid: o.id, label: o.label, kind: "single" } }],
            });
          }
          elements.push({
            tag: "markdown",
            content: "<font color='grey'>多个问题需依次点选；也可直接在对话里发文字回答。</font>",
          });
        }
      });
    }

    return {
      schema: "2.0",
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: "plain_text", content: kind === "approval" ? "Kimi 请求审批" : done ? "已提交回答" : "Kimi 想问你" },
      },
      body: { elements },
    };
  }
}
