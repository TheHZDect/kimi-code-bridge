import type { ChatApi, ChatTarget } from "./platform.js";

export type ReplyOutcome = "completed" | "failed" | "cancelled";

/**
 * 流式文本回复（默认形态，不用卡片）：
 * - 飞书：开始在用户消息上打 Typing 表情，单聊直接发新消息原地编辑；群聊回复触发消息再原地编辑
 * - QQ：开启原生流式气泡（stream_messages）+ 原生“对方正在输入”状态
 * - 结束时落定最终文本；超长自动分段追发
 */
export class StreamingText {
  private text = "";
  private toolCount = 0;
  private placeholderId: string | null = null;
  private reactionId: string | null = null;
  private streamMode = false;
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;
  private disposed = false;
  private failures = 0;
  private failedPermanently = false;

  constructor(
    private readonly chat: ChatApi,
    private readonly target: ChatTarget,
  ) {}

  private get chunkSize(): number {
    return this.chat.maxTextLength || 3500;
  }

  async start(): Promise<void> {
    if (!this.chat.openStream) {
      this.reactionId = await this.chat.addReaction(this.target.messageId, "Typing");
    }
    await this.chat.startTyping?.(this.target).catch(() => undefined);
    try {
      if (this.chat.openStream) {
        this.placeholderId = await this.chat.openStream(this.target, "处理中…");
        this.streamMode = this.placeholderId !== null;
      } else {
        this.placeholderId = await this.chat.toChatText(this.target, "处理中…");
      }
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
    }, 600);
  }

  private async flush(): Promise<void> {
    if (!this.dirty || this.disposed || this.failedPermanently) return;
    this.dirty = false;
    if (!this.placeholderId) return;
    const content = this.displayText(true).slice(0, this.chunkSize);
    try {
      await this.chat.editText(this.placeholderId, content);
      this.failures = 0;
    } catch (err) {
      this.failures += 1;
      if (this.failures >= 3) {
        this.failedPermanently = true;
        console.warn("[reply] 流式更新连续失败，改为结束时一次性发送", err);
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
      await this.chat.removeReaction(this.target.messageId, this.reactionId).catch(() => undefined);
      this.reactionId = null;
    }
    await this.chat.stopTyping?.(this.target).catch(() => undefined);

    const emptyFallback = outcome === "cancelled" ? "（已停止）" : this.displayText(false);
    const body = this.text.trim() || emptyFallback;
    const limit = this.chunkSize;
    const firstChunk = body.slice(0, limit);
    const rest = body.slice(limit);

    if (this.streamMode && this.placeholderId && this.chat.finishStream) {
      const handled = await this.chat
        .finishStream(this.placeholderId, firstChunk)
        .catch(() => false);
      if (!handled) await this.sendExtra(firstChunk);
    } else if (this.placeholderId && !this.failedPermanently && !this.streamMode) {
      await this.chat.editText(this.placeholderId, firstChunk).catch(async () => {
        await this.sendExtra(firstChunk);
      });
    } else {
      await this.sendExtra(firstChunk);
    }

    for (let i = 0; i < rest.length; i += limit) {
      await this.sendExtra(rest.slice(i, i + limit));
    }
  }

  private async sendExtra(text: string): Promise<void> {
    if (this.placeholderId && !this.failedPermanently && !this.streamMode) {
      await this.chat.sendText(this.target.chatId, text).catch(() => undefined);
    } else {
      await this.chat.toChatText(this.target, text).catch(() => undefined);
    }
  }
}
