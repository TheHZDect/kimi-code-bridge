import type { Interaction, KapClient } from "../kap/client.js";
import type { ApprovalController, CardAction, ChatApi, ChatTarget } from "./platform.js";

interface PendingHandle {
  interaction: Interaction;
  sessionId: string;
  contextKey: string;
  target: ChatTarget;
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
 * 纯文本审批 / 提问（QQ 等无下拉卡片平台）：
 * - 审批回复 1（允许）/ 2（总是允许）/ 3（拒绝），也支持中文「同意」「拒绝」
 * - 提问回复选项数字或自由文字
 */
export class TextApprovalController implements ApprovalController {
  private readonly active = new Map<string, PendingHandle>(); // interaction_id -> handle

  constructor(
    private readonly kap: KapClient,
    private readonly chat: ChatApi,
  ) {}

  async present(sessionId: string, contextKey: string, target: ChatTarget): Promise<void> {
    const { items } = await this.kap.listInteractions(sessionId);
    const liveIds = new Set(items.map((it) => it.interaction_id));
    for (const [id, h] of [...this.active.entries()]) {
      if (h.contextKey === contextKey && (!liveIds.has(id) || h.answered)) this.active.delete(id);
    }
    for (const it of items) {
      if (this.active.has(it.interaction_id)) continue;
      this.active.set(it.interaction_id, {
        interaction: it,
        sessionId,
        contextKey,
        target: { ...target },
        answered: false,
      });
      await this.chat.toChatText(target, this.renderPrompt(it)).catch((err) => {
        console.warn("[approval] 发送文本审批提示失败", err);
      });
    }
  }

  private renderPrompt(it: Interaction): string {
    if (it.kind === "approval") {
      const detail = it.request.tool_input_display ? fmt(it.request.tool_input_display).slice(0, 600) : "";
      return [
        "【Kimi 请求审批】",
        `工具：${it.request.tool_name ?? "未知"}`,
        `操作：${it.request.action ?? "执行工具"}`,
        ...(detail ? [`参数：${detail}`] : []),
        "",
        "直接回复：1 允许本次 ｜ 2 本会话内总是允许 ｜ 3 拒绝",
      ].join("\n");
    }
    const lines: string[] = ["【Kimi 想问你】"];
    (it.request.questions ?? []).forEach((q, qi) => {
      lines.push(`${qi + 1}. ${q.text ?? q.id}`);
      (q.options ?? []).slice(0, 8).forEach((o, oi) => {
        lines.push(`   ${oi + 1}) ${o.label || o.id}${o.description ? `（${o.description}）` : ""}`);
      });
    });
    lines.push("", "回复选项编号（如 1）或直接输入文字答案；多个问题请按顺序换行回答。");
    return lines.join("\n");
  }

  async answerByText(contextKey: string, text: string): Promise<boolean> {
    const t = text.trim();
    if (!t) return false;
    const candidates = [...this.active.values()].filter(
      (h) => !h.answered && h.contextKey === contextKey,
    );
    const pending = candidates.at(-1);
    if (!pending) return false;

    try {
      if (pending.interaction.kind === "approval") {
        const key = t.toLowerCase();
        if (["1", "允许", "同意", "批准", "approve", "ok", "yes", "y"].includes(key)) {
          await this.kap.answerApproval(pending.sessionId, pending.interaction.interaction_id, "approved");
          pending.answered = true;
          this.active.delete(pending.interaction.interaction_id);
          await this.chat.toChatText(pending.target, "已允许本次操作。");
          return true;
        }
        if (["2", "总是允许", "本会话允许", "always", "approve_all"].includes(key)) {
          await this.kap.answerApproval(pending.sessionId, pending.interaction.interaction_id, "approved", undefined, "session");
          pending.answered = true;
          this.active.delete(pending.interaction.interaction_id);
          await this.chat.toChatText(pending.target, "已允许（本会话内同类操作不再询问）。");
          return true;
        }
        if (["3", "拒绝", "不同意", "reject", "no", "n"].includes(key)) {
          await this.kap.answerApproval(pending.sessionId, pending.interaction.interaction_id, "rejected");
          pending.answered = true;
          this.active.delete(pending.interaction.interaction_id);
          await this.chat.toChatText(pending.target, "已拒绝本次操作。");
          return true;
        }
        return false;
      }

      const questions = pending.interaction.request.questions ?? [];
      const answers: Record<string, unknown> = {};
      if (questions.length === 1) {
        answers[questions[0].id] = resolveAnswer(questions[0].options ?? [], t);
      } else {
        const lines = t.split("\n").map((l) => l.trim()).filter(Boolean);
        questions.forEach((q, i) => {
          answers[q.id] = resolveAnswer(q.options ?? [], lines[i] ?? t);
        });
      }
      await this.kap.answerQuestion(pending.sessionId, pending.interaction.interaction_id, answers);
      pending.answered = true;
      this.active.delete(pending.interaction.interaction_id);
      await this.chat.toChatText(pending.target, "已提交回答，继续执行。");
      return true;
    } catch (err) {
      console.warn("[approval] 文本审批提交失败：", err instanceof Error ? err.message : err);
      await this.chat.toChatText(pending.target, `提交审批结果失败：${err instanceof Error ? err.message : err}`).catch(() => undefined);
      return true;
    }
  }

  async handleAction(_action: CardAction): Promise<void> {}
}

function resolveAnswer(
  options: Array<{ id: string; label: string }>,
  input: string,
): Record<string, unknown> {
  const t = input.trim();
  if (/^\d+$/.test(t)) {
    const opt = options[Number(t) - 1];
    if (opt) return { kind: "single", option_id: opt.id };
  }
  const byLabel = options.find((o) => o.label.toLowerCase() === t.toLowerCase() || o.id.toLowerCase() === t.toLowerCase());
  if (byLabel) return { kind: "single", option_id: byLabel.id };
  return { kind: "other", text: t };
}
