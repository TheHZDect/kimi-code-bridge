import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import type { KapClient, PermissionMode, PromptContentBlock } from "../kap/client.js";
import { createSessionInRoot, effectiveDefaultWorkspace, normalizeRoot } from "../kap/workspace.js";
import type { KapWs, KapWsEvent } from "../kap/ws.js";
import type {
  ApprovalController,
  CardAction,
  ChatApi,
  ConsoleController,
  InboundMessage,
} from "./platform.js";
import type { SpeechConfig } from "../config.js";
import { SessionMap } from "./sessionMap.js";
import { StreamingText } from "./streamingText.js";
import { buildInboundPrompt, extractOutboundFiles, sendOutboundFiles } from "./media.js";

export interface RouterDeps {
  kap: KapClient;
  kapWs: KapWs;
  /** 平台消息通道（飞书 FeishuApi 或 QQ QQApi） */
  feishu: ChatApi;
  sessionMap: SessionMap;
  consoleCard: ConsoleController;
  approvalCard: ApprovalController;
  defaultWorkspace: string;
  permissionMode: PermissionMode;
  speech?: SpeechConfig;
  queueFilePath?: string;
}

interface QueueEntry {
  msg: InboundMessage;
  text: string;
  enqueuedAt: number;
  noticeMessageId?: string;
}

const APPROVAL_ACTIONS = new Set(["approve", "reject", "answer_q"]);

const DEFAULT_SPEECH: SpeechConfig = {
  provider: "auto",
  baseUrl: "",
  apiKey: "",
  model: "",
  language: "zh",
};

function stripRaw(msg: InboundMessage): InboundMessage {
  return { ...msg, raw: null };
}

/**
 * 消息管道（日常：流式文本 + Typing 表情；卡片仅在显式调用时出现）。
 * 每个对话内部串行执行；忙时新消息自动排队并落盘（重启后可恢复）。
 */
export class Router {
  private readonly queues = new Map<string, QueueEntry[]>();
  private readonly workers = new Set<string>();

  constructor(private readonly deps: RouterDeps) {
    this.loadQueue();
    if (this.queues.size > 0) {
      setTimeout(() => {
        for (const key of [...this.queues.keys()]) this.kick(key);
      }, 2000);
    }
  }

  isBusy(): boolean {
    return this.workers.size > 0;
  }

  async handle(msg: InboundMessage): Promise<void> {
    if (msg.senderType !== "user") return;

    let text = msg.text;
    if (msg.chatType === "group") {
      const botOpenId = await this.deps.feishu.getBotOpenId().catch(() => null);
      if (botOpenId) {
        const botMentions = msg.mentions.filter((m) => m.openId === botOpenId);
        if (botMentions.length === 0) return;
        for (const m of botMentions) {
          if (m.key) text = text.split(m.key).join(" ");
        }
        if (!botMentions.some((m) => m.key)) text = text.replace(/@_user_\d+/g, "");
      } else {
        if (msg.mentions.length === 0) return;
        text = text.replace(/@_user_\d+/g, "");
      }
      text = text.trim();
    } else {
      text = text.trim();
    }

    const hasAttachments = (msg.attachments?.length ?? 0) > 0;
    if (!text && !hasAttachments) return;

    if (text.startsWith("/")) {
      try {
        const cmd = text.split(/\s+/, 1)[0];
        // 先取消旧的输入接力再执行新命令：避免 /改名、/新建工作区 等刚发起的输入接力被立即清掉
        if (cmd !== "/取消") {
          await this.deps.consoleCard.cancelPending(SessionMap.conversationKey(msg));
        }
        if (await this.handleCommand(msg, text)) {
          return;
        }
      } catch (err) {
        console.error("[bridge] 命令处理失败", err);
        await this.deps.feishu
          .toChatText(msg, `命令失败：${err instanceof Error ? err.message : err}`)
          .catch(() => undefined);
        return;
      }
    }

    // 卡片发起的命名/新建工作区聊天接力优先于审批回答与普通入队
    if (await this.deps.consoleCard.tryHandleInputReply(msg, text)) return;

    // 未开始斜杠命令的纯文字，优先视为对当前待答问题的回答
    if (text && !text.startsWith("/")) {
      const answered = await this.deps.approvalCard
        .answerByText(SessionMap.conversationKey(msg), text)
        .catch((err) => {
          console.warn("[approval] 文字回答提交失败", err);
          return false;
        });
      if (answered) return;
    }

    await this.enqueue(msg, text);
  }

  async handleCardAction(action: CardAction): Promise<void> {
    const a = String((action.value as Record<string, unknown> | undefined)?.a ?? "");
    try {
      if (APPROVAL_ACTIONS.has(a)) await this.deps.approvalCard.handleAction(action);
      else await this.deps.consoleCard.handleAction(action);
    } catch (err) {
      console.error("[bridge] 卡片回调处理失败", err);
    }
  }

  private async enqueue(msg: InboundMessage, text: string): Promise<void> {
    const key = SessionMap.conversationKey(msg);
    const q = this.queues.get(key) ?? [];
    const entry: QueueEntry = { msg: stripRaw(msg), text, enqueuedAt: Date.now() };
    q.push(entry);
    this.queues.set(key, q);

    this.kick(key);

    // 同步 kick 会立刻把队首取走开始执行；仍留在队列里的才是排在后面的
    const currentQ = this.queues.get(key) ?? [];
    const idx = currentQ.indexOf(entry);
    if (idx >= 0) {
      try {
        entry.noticeMessageId = await this.deps.feishu.toChatText(
          msg,
          `已加入排队（第 ${idx + 1} 位），轮到后自动处理。/插队 可立即插入，/队列 查看，/停止全部 取消排队。`,
        );
        this.saveQueue();
      } catch {
        // 提示发送失败不影响排队本身
      }
    }
  }

  private kick(key: string): void {
    if (this.workers.has(key)) return;
    this.workers.add(key);
    void this.runWorker(key);
  }

  private async runWorker(key: string): Promise<void> {
    try {
      for (;;) {
        const q = this.queues.get(key);
        if (!q || q.length === 0) break;
        const entry = q.shift()!;
        this.saveQueue();
        if (entry.noticeMessageId) {
          await this.deps.feishu.recallMessage(entry.noticeMessageId).catch(() => undefined);
        }
        try {
          await this.processOne(key, entry);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error("[bridge] 处理队列消息失败:", message);
          await this.deps.feishu
            .toChatText(entry.msg, `出错了：${message}`)
            .catch(() => undefined);
        }
      }
    } finally {
      this.workers.delete(key);
      if ((this.queues.get(key)?.length ?? 0) > 0) this.kick(key);
    }
  }

  private async handleCommand(msg: InboundMessage, text: string): Promise<boolean> {
    const key = SessionMap.conversationKey(msg);
    const [rawCmd] = text.split(/\s+/, 1);
    const cmd = rawCmd.toLowerCase();
    const binding = this.deps.sessionMap.get(key);
    const queueLen = this.queues.get(key)?.length ?? 0;

    switch (cmd) {
      case "/控制台":
      case "/卡片":
      case "/card":
        await this.deps.consoleCard.open(msg);
        return true;

      case "/帮助":
      case "/help":
        // 卡片自解释，不再单独提供“帮助”入口，静默忽略避免误入模型提示
        return true;

      case "/取消": {
        const cancelled = await this.deps.consoleCard.cancelPending(key);
        if (!cancelled) await this.deps.feishu.toChatText(msg, "当前没有待输入的操作。");
        return true;
      }

      case "/停止":
      case "/stop":
        if (binding) {
          await this.deps.kap.cancel(binding.sessionId).catch(() => undefined);
          await this.deps.feishu.toChatText(
            msg,
            `已请求停止当前任务。${queueLen > 0 ? `（队列还有 ${queueLen} 条会继续执行；发 /停止全部 可全部取消）` : ""}`,
          );
        } else {
          await this.deps.feishu.toChatText(msg, "当前没有正在跑的任务。");
        }
        return true;

      case "/停止全部":
      case "/stopall": {
        if (binding) await this.deps.kap.cancel(binding.sessionId).catch(() => undefined);
        const q = this.queues.get(key) ?? [];
        this.queues.set(key, []);
        this.saveQueue();
        for (const item of q) {
          if (item.noticeMessageId) {
            await this.deps.feishu.recallMessage(item.noticeMessageId).catch(() => undefined);
          }
        }
        await this.deps.feishu.toChatText(
          msg,
          `已停止当前任务并清空排队（移除了 ${q.length} 条排队消息）。`,
        );
        return true;
      }

      case "/队列":
      case "/queue": {
        const q = this.queues.get(key) ?? [];
        if (q.length === 0) {
          await this.deps.feishu.toChatText(msg, "当前没有排队的消息。");
        } else {
          const lines = q.slice(0, 10).map((it, i) => {
            const preview = it.text || it.msg.attachments?.[0]?.name || "[附件]";
            return `${i + 1}. ${preview.replace(/\s+/g, " ").slice(0, 40)}`;
          });
          await this.deps.feishu.toChatText(
            msg,
            `排队中 ${q.length} 条：\n${lines.join("\n")}\n\n发 /停止全部 取消当前任务和全部排队。`,
          );
        }
        return true;
      }

      case "/插队":
      case "/steer": {
        const arg = text.slice(rawCmd.length).trim();
        if (!binding || !arg) {
          await this.deps.feishu.toChatText(msg, "用法：/插队 <要马上插入当前任务的话>（当前正在跑任务时生效）。");
          return true;
        }
        const s = await this.deps.kap.getSession(binding.sessionId).catch(() => null);
        if (!s || s.activity !== "turn") {
          await this.deps.feishu.toChatText(msg, "当前没有在跑的任务，直接发消息即可。");
          return true;
        }
        await this.deps.kap.submitPrompt(
          binding.sessionId,
          `steer_${crypto.randomUUID().replace(/-/g, "")}`,
          arg,
          "steer",
        );
        await this.deps.feishu.toChatText(msg, "已插入当前正在执行的任务。");
        return true;
      }

      case "/改名":
      case "/rename": {
        const newTitle = text.slice(rawCmd.length).trim();
        if (!newTitle) {
          await this.deps.consoleCard.startPromptForMessage(msg, "rename_session");
          return true;
        }
        const ok = await this.deps.consoleCard.renameCurrent(key, newTitle).catch(() => false);
        await this.deps.feishu.toChatText(msg, ok ? `已改名为：${newTitle.replace(/\s+/g, " ").slice(0, 60)}` : "当前尚未绑定会话，无法改名。");
        return true;
      }

      case "/新建工作区": {
        const arg = text.slice(rawCmd.length).trim();
        if (!arg) {
          await this.deps.consoleCard.startPromptForMessage(msg, "new_workspace");
          return true;
        }
        const created = await this.deps.consoleCard.createWorkspaceAndBind(key, arg);
        await this.deps.feishu.toChatText(msg, `已创建工作区并切换到新会话：\n${created.root}`);
        return true;
      }

      case "/新建会话": {
        const arg = text.slice(rawCmd.length).trim();
        const wsRoot = binding?.workspaceRoot || (await effectiveDefaultWorkspace(this.deps.kap, this.deps.defaultWorkspace));
        const s = await this.deps.consoleCard.createSessionAndBind(key, wsRoot, arg || undefined);
        await this.deps.feishu.toChatText(msg, `已新建并切换到会话：${s.title || arg || "新会话"}`);
        return true;
      }

      case "/新会话":
      case "/new":
      case "/新建":
      case "/clear":
        this.deps.sessionMap.unbind(key);
        await this.deps.feishu.toChatText(
          msg,
          "已切换到全新会话，下一条消息将开始新对话（旧会话可在控制台切回）。",
        );
        return true;

      case "/状态":
      case "/status": {
        if (!binding) {
          await this.deps.feishu.toChatText(msg, "尚未绑定会话，直接发一句话就会开始。");
        } else {
          const s = await this.deps.kap.getSession(binding.sessionId).catch(() => null);
          await this.deps.feishu.toChatText(
            msg,
            [
              `当前会话：${s?.title || binding.title}`,
              `工作区：${binding.workspaceRoot}`,
              `状态：${s?.activity ?? "未知"}${s?.last_turn_outcome ? `（上轮 ${s.last_turn_outcome}）` : ""}`,
              `排队消息：${queueLen} 条`,
            ].join("\n"),
          );
        }
        return true;
      }

      default:
        if (this.deps.consoleCard.quickCommand) {
          return this.deps.consoleCard.quickCommand(msg, text);
        }
        return false;
    }
  }

  private async processOne(key: string, entry: QueueEntry): Promise<void> {
    const { kap, sessionMap, feishu } = this.deps;
    const speechCfg = this.deps.speech ?? DEFAULT_SPEECH;

    let binding = sessionMap.get(key);
    let isNewSession = false;
    if (!binding || !binding.sessionId) {
      isNewSession = true;
      const fallbackLabel = entry.msg.platform === "qq" ? "QQ会话" : "飞书会话";
      const firstLabel = entry.text || entry.msg.attachments?.[0]?.name || fallbackLabel;
      const shortTitle = firstLabel.replace(/\s+/g, " ").slice(0, 20);
      const wsRoot = await effectiveDefaultWorkspace(kap, this.deps.defaultWorkspace);
      const session = await createSessionInRoot(kap, wsRoot, {
        title: shortTitle || fallbackLabel,
        agentConfig: { permission_mode: this.deps.permissionMode },
      });
      const boundRoot = normalizeRoot(session.workspace_root || session.cwd || wsRoot);
      binding = sessionMap.bind(key, {
        sessionId: session.id,
        workspaceRoot: boundRoot,
        title: session.title ?? shortTitle,
      });
    }
    const sessionId = binding.sessionId;

    // 若该会话上有桌面端或其他客户端发起的任务在跑，先等它空闲再提交，避免抢占
    await this.waitSessionIdle(sessionId, 15 * 60_000);

    // 下载飞书媒体、上传 KAP、语音转文字；失败时直接告知用户，不进入模型
    const built = await buildInboundPrompt(kap, feishu, speechCfg, entry.msg, entry.text, sessionId).catch(
      (err) => ({ error: err instanceof Error ? err.message : String(err) }) as { error: string },
    );
    if ("error" in built) {
      await feishu.toChatText(entry.msg, built.error);
      return;
    }

    await this.process(key, entry, binding.sessionId, built.content, built.plainText, isNewSession);
  }

  private async waitSessionIdle(sessionId: string, maxMs: number): Promise<void> {
    const { kap } = this.deps;
    const deadline = Date.now() + maxMs;
    for (;;) {
      const s = await kap.getSession(sessionId).catch(() => null);
      if (!s || s.activity !== "turn") return;
      if (Date.now() > deadline) throw new Error("会话长时间处于运行状态，本次排队消息未执行。");
      await kap.wait(sessionId, 10_000).catch(() => null);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  private async process(
    key: string,
    entry: QueueEntry,
    sessionId: string,
    content: PromptContentBlock[],
    titleSeed: string,
    isNewSession: boolean,
  ): Promise<void> {
    const { kap, kapWs, sessionMap } = this.deps;

    const reply = new StreamingText(this.deps.feishu, entry.msg);
    await reply.start();

    const assistantItemIds = new Set<string>();
    const onEvent = ({ sessionId: sid, frame }: KapWsEvent): void => {
      if (sid !== sessionId) return;
      if (frame.type === "item" && (frame as unknown as { item?: { id?: string; type?: string; stage?: string } }).item) {
        const item = (frame as unknown as { item: { id?: string; type?: string; stage?: string } }).item;
        if (item.type === "assistant_message" && item.id) assistantItemIds.add(item.id);
        if (item.type === "tool_call" && item.stage === "input") reply.noteToolCall();
      }
      if (frame.type === "item.delta" && frame.field === "text" && frame.delta) {
        if (!frame.item_id || assistantItemIds.has(frame.item_id)) reply.appendDelta(frame.delta);
      }
    };
    kapWs.on(`session:${sessionId}`, onEvent);
    kapWs.subscribe(sessionId);

    try {
      const promptId = `prompt-${crypto.randomUUID()}`;
      const sub = await kap.submitPrompt(sessionId, promptId, content, "queue");

      let pendingSince: number | null = null;
      for (;;) {
        const w = await kap.wait(sessionId, 15_000);
        if (w.session.pending_interaction && w.session.pending_interaction !== "none") {
          await this.deps.approvalCard.present(sessionId, key, entry.msg);
          pendingSince ??= Date.now();
          if (Date.now() - pendingSince > 15 * 60_000) {
            console.warn("[bridge] 待处理交互超过 15 分钟未处理，退出本轮等待");
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        pendingSince = null;

        if (sub.turn_id) {
          const { turns } = await kap.listTurns(sessionId, 10).catch(() => ({ turns: [] as any[] }));
          const mine = turns.find((t: { turn_id?: string }) => t.turn_id === sub.turn_id);
          if (mine) {
            if (mine.status === "ended") break;
          } else if (w.session.activity !== "turn") {
            // turn_id 尚未出现在分页里且会话空闲时兜底退出
            break;
          }
        } else if (w.session.activity !== "turn") {
          break;
        }
      }

      const session = await kap.getSession(sessionId).catch(() => null);
      const outcome =
        session?.last_turn_outcome === "failed"
          ? "failed"
          : session?.last_turn_outcome === "interrupted"
            ? "cancelled"
            : "completed";

      const { turns } = await kap.listTurns(sessionId, 10);
      const target = (sub.turn_id ? turns.find((t) => t.turn_id === sub.turn_id) : undefined) ?? turns.at(-1);
      const replies = (target?.items ?? [])
        .filter((i) => i.type === "assistant_message" && i.text)
        .map((i) => i.text ?? "");
      const finalText = replies.join("\n\n").trim();
      await reply.finalize(outcome, finalText);

      // 把工作区内生成的图片/文档等文件发回飞书
      const files = extractOutboundFiles(finalText, session?.workspace_root ?? sessionMap.get(key)?.workspaceRoot ?? "");
      if (files.length > 0) {
        await sendOutboundFiles(this.deps.feishu, entry.msg, files);
      }

      if (isNewSession) {
        void titleSeed;
        kap
          .generateTitle(sessionId)
          .then(() => kap.getSession(sessionId))
          .then((s) => {
            const b = sessionMap.get(key);
            if (b && s.title) {
              b.title = s.title;
              sessionMap.saveAll();
            }
          })
          .catch(() => undefined);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // 直接在同一回复气泡里写出错误原因并结束，避免产生“无文本输出”幽灵气泡和第二条重复报错消息
      await reply.finalize("failed", `执行出错：${reason}`).catch(() => undefined);
      return;
    } finally {
      kapWs.unsubscribe(sessionId);
      kapWs.off(`session:${sessionId}`, onEvent);
      sessionMap.touch(key);
    }
  }

  private queueFile(): string {
    return this.deps.queueFilePath ?? path.join(process.cwd(), "data", "queue.json");
  }

  private saveQueue(): void {
    const file = this.queueFile();
    const records: Array<QueueEntry & { key: string }> = [];
    for (const [key, q] of this.queues) {
      for (const entry of q) records.push({ ...entry, key });
    }
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(records, null, 2));
      renameSync(tmp, file);
    } catch (err) {
      console.warn("[bridge] 队列持久化失败", err);
    }
  }

  private loadQueue(): void {
    const file = this.queueFile();
    if (!existsSync(file)) return;
    try {
      const records = JSON.parse(readFileSync(file, "utf8")) as Array<QueueEntry & { key: string }>;
      for (const r of records) {
        if (!r.key || !r.msg?.messageId) continue;
        const q = this.queues.get(r.key) ?? [];
        q.push({
          msg: r.msg,
          text: r.text ?? "",
          enqueuedAt: r.enqueuedAt ?? Date.now(),
          ...(r.noticeMessageId ? { noticeMessageId: r.noticeMessageId } : {}),
        });
        this.queues.set(r.key, q);
      }
      if (records.length > 0) console.log(`[bridge] 已从磁盘恢复 ${records.length} 条排队消息`);
    } catch (err) {
      console.warn("[bridge] 读取队列持久化文件失败，忽略", err);
    }
  }
}
