import type { ChatTarget, FeishuApi } from "../feishu/api.js";

const UPDATE_INTERVAL_MS = 600;
const TEXT_CHUNK = 3500;

export type ReplyOutcome = "completed" | "failed" | "cancelled";

/**
 * 流式文本回复（默认形态，不用卡片）：
 * - 开始在用户消息上打 Typing 表情（小黄人敲电脑 = 正在干活）
 * - 单聊直接发新消息原地编辑；群聊回复触发消息再原地编辑
 * - 结束时去掉 Typing，落定最终文本；超长自动分段追发
 */
export class StreamingText {
  private text = "";
  private toolCount = 0;
  private placeholderId: string | null = null;
  private reactionId: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;
  private disposed = false;
  private failures = 0;
  private failedPermanently = false;

  constructor(
    private readonly feishu: FeishuApi,
    private readonly target: ChatTarget,
  ) {}

  async start(): Promise<void> {
    this.reactionId = await this.feishu.addReaction(this.target.messageId, "Typing");
    try {
      this.placeholderId = await this.feishu.toChatText(this.target, "处理中…");
    } catch (err) {
      console.warn("[reply] 创建占位消息失败，将改为结束时一次性发送", err);
      this.failedPermanently = true;
    }
  }

  appendDelta(delta: string): void {
    if (this.disposed) return;
    this.text += delta;
    this.scheduleUpdate();
  }

  noteToolCall(): void {
    if (this.disposed) return;
    this.toolCount += 1;
    if (!this.text) this.scheduleUpdate();
  }

  private displayText(running: boolean): string {
    if (!this.text) {
      return running ? `处理中…${this.toolCount > 0 ? `（已用 ${this.toolCount} 个工具）` : ""}` : "（无文本输出）";
    }
    return this.text;
  }

  private scheduleUpdate(): void {
    this.dirty = true;
    if (this.timer || this.failedPermanently) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, UPDATE_INTERVAL_MS);
  }

  private async flush(): Promise<void> {
    if (!this.dirty || this.disposed || this.failedPermanently) return;
    this.dirty = false;
    if (!this.placeholderId) return;
    const content = this.displayText(true).slice(0, TEXT_CHUNK);
    try {
      await this.feishu.editText(this.placeholderId, content);
      this.failures = 0;
    } catch (err) {
      this.failures += 1;
      if (this.failures >= 3) {
        this.failedPermanently = true;
        console.warn("[reply] 文本原地编辑连续失败，改为结束时一次性发送", err);
      }
    }
  }

  async finalize(outcome: ReplyOutcome, finalText: string): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (finalText) this.text = finalText;
    if (this.reactionId) {
      await this.feishu.removeReaction(this.target.messageId, this.reactionId).catch(() => undefined);
      this.reactionId = null;
    }

    const body = this.text.trim() || this.displayText(false);
    const firstChunk = body.slice(0, TEXT_CHUNK);
    const rest = body.slice(TEXT_CHUNK);

    if (this.placeholderId && !this.failedPermanently) {
      await this.feishu.editText(this.placeholderId, firstChunk).catch(async () => {
        await this.sendExtra(firstChunk);
      });
    } else {
      await this.sendExtra(firstChunk);
    }

    for (let i = 0; i < rest.length; i += TEXT_CHUNK) {
      await this.sendExtra(rest.slice(i, i + TEXT_CHUNK));
    }
  }

  private async sendExtra(text: string): Promise<void> {
    if (this.placeholderId && !this.failedPermanently) {
      await this.feishu.sendText(this.target.chatId, text).catch(() => undefined);
    } else {
      await this.feishu.toChatText(this.target, text).catch(() => undefined);
    }
  }
}
