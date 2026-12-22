import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

export interface ConversationBinding {
  /** 当前绑定的 Kimi 会话 */
  sessionId: string;
  workspaceRoot: string;
  title: string;
  model?: string;
  thinking?: string;
  permissionMode?: "manual" | "auto" | "yolo";
  createdAt: number;
  updatedAt: number;
  /** 该对话历史上绑定过的所有会话（切回用），新的在前 */
  history: Array<{ sessionId: string; title: string; workspaceRoot: string; boundAt: number }>;
}

interface StateFile {
  conversations: Record<string, ConversationBinding>;
}

/**
 * 飞书对话 → Kimi 会话的映射持久化（JSON 原子写入）。
 * key 规则：p2p:{chatId} / group:{chatId}（群主会话）/ group:{chatId}:{threadId}（话题）
 */
export class SessionMap {
  private state: StateFile = { conversations: {} };

  constructor(private readonly filePath: string) {
    if (existsSync(filePath)) {
      this.state = JSON.parse(readFileSync(filePath, "utf8")) as StateFile;
    }
  }

  static conversationKey(input: { chatType: "p2p" | "group"; chatId: string; threadId?: string }): string {
    if (input.chatType === "p2p") return `p2p:${input.chatId}`;
    return input.threadId ? `group:${input.chatId}:${input.threadId}` : `group:${input.chatId}`;
  }

  get(key: string): ConversationBinding | undefined {
    const b = this.state.conversations[key];
    return b && b.sessionId ? b : undefined;
  }

  /** 绑定（或切换到）一个 Kimi 会话；旧会话进 history 可随时切回 */
  bind(
    key: string,
    session: { sessionId: string; workspaceRoot: string; title: string },
  ): ConversationBinding {
    const now = Date.now();
    const prev = this.state.conversations[key];
    const history = (prev?.history ?? []).filter((h) => h.sessionId !== session.sessionId);
    if (prev && prev.sessionId !== session.sessionId) {
      history.unshift({
        sessionId: prev.sessionId,
        title: prev.title,
        workspaceRoot: prev.workspaceRoot,
        boundAt: prev.updatedAt,
      });
    }
    const sameSession = prev?.sessionId === session.sessionId;
    const binding: ConversationBinding = {
      sessionId: session.sessionId,
      workspaceRoot: session.workspaceRoot,
      title: session.title,
      model: sameSession ? prev?.model : undefined,
      thinking: sameSession ? prev?.thinking : undefined,
      permissionMode: sameSession ? prev?.permissionMode : undefined,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      history: history.slice(0, 50),
    };
    this.state.conversations[key] = binding;
    this.save();
    return binding;
  }

  unbind(key: string): void {
    const prev = this.state.conversations[key];
    if (!prev) return;
    if (prev.sessionId && !prev.history.some((h) => h.sessionId === prev.sessionId)) {
      prev.history.unshift({
        sessionId: prev.sessionId,
        title: prev.title,
        workspaceRoot: prev.workspaceRoot,
        boundAt: prev.updatedAt,
      });
    }
    prev.sessionId = "";
    this.save();
  }

  saveAll(): void {
    this.save();
  }

  touch(key: string): void {
    const b = this.state.conversations[key];
    if (b) {
      b.updatedAt = Date.now();
      this.save();
    }
  }

  private save(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.filePath);
    void dirname(this.filePath);
  }
}
