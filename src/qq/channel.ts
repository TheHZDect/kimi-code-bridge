import { EventEmitter } from "node:events";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import WebSocket from "ws";
import type { InboundAttachment, InboundMessage } from "../bridge/platform.js";
import { QQApi, qqGroupChatId, qqP2pChatId } from "./api.js";

const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

/** GROUP_AND_C2C_EVENT（1 << 25）：C2C 私聊 + 群 @ 消息事件 */
export const GROUP_AND_C2C_EVENT_INTENT = 1 << 25;

export interface QQChannelOptions {
  allowedUsers?: string[];
  /** 自动绑定首位私聊机主的 openid 持久化文件路径 */
  ownerFile?: string;
  /** 非机主授权用户每日对话条数上限（0=不限） */
  dailyQuota?: number;
  /** 每日计数持久化文件路径 */
  quotaFile?: string;
}

export class QQChannel extends EventEmitter {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1500;
  private lastSeq: number | null = null;
  private sessionId: string | null = null;
  private lastAckAt = 0;
  private stopped = false;
  private readonly allowedUsers: string[];
  private ownerOpenId: string | null = null;
  private readonly seenIds = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly rejectNoticeAt = new Map<string, number>();
  private readonly dailyQuota: number;
  private quotaState: { date: string; counts: Record<string, number> } = { date: "", counts: {} };

  constructor(
    private readonly api: QQApi,
    private readonly opts: QQChannelOptions = {},
  ) {
    super();
    this.setMaxListeners(50);
    // 防止 EventEmitter 在无监听者时因 error 事件直接抛崩进程
    this.on("error", () => undefined);
    this.allowedUsers = (opts.allowedUsers ?? []).map((s) => s.trim()).filter(Boolean);
    this.dailyQuota = Math.max(0, Math.floor(Number(opts.dailyQuota) || 0));
    if (opts.ownerFile && existsSync(opts.ownerFile)) {
      try {
        const j = JSON.parse(readFileSync(opts.ownerFile, "utf8")) as { ownerOpenId?: string };
        if (typeof j.ownerOpenId === "string" && j.ownerOpenId) this.ownerOpenId = j.ownerOpenId;
      } catch {
        // 文件损坏忽略，后续首位用户重新绑定
      }
    }
    if (opts.quotaFile && existsSync(opts.quotaFile)) {
      try {
        const q = JSON.parse(readFileSync(opts.quotaFile, "utf8")) as { date?: string; counts?: Record<string, number> };
        if (q.date && q.counts && typeof q.counts === "object") this.quotaState = { date: q.date, counts: q.counts };
      } catch {
        // 忽略损坏计数文件
      }
    }
  }

  private localDay(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** 返回 null 表示放行（并已计数）；返回字符串表示超额时的提示文案 */
  private checkDailyQuota(openid: string): string | null {
    if (this.dailyQuota <= 0 || openid === this.ownerOpenId) return null;
    const today = this.localDay();
    if (this.quotaState.date !== today) this.quotaState = { date: today, counts: {} };
    const used = this.quotaState.counts[openid] ?? 0;
    if (used >= this.dailyQuota) {
      return `你今日的使用次数已达上限（每天 ${this.dailyQuota} 条，次日零点重置）。机主可在配置 qq.dailyQuota 中调整额度。`;
    }
    this.quotaState.counts[openid] = used + 1;
    if (this.opts.quotaFile) {
      try {
        const tmp = `${this.opts.quotaFile}.tmp`;
        writeFileSync(tmp, JSON.stringify(this.quotaState, null, 2), "utf8");
        renameSync(tmp, this.opts.quotaFile);
      } catch {
        // 持久化失败不阻断当次使用
      }
    }
    return null;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    try {
      this.ws?.close();
      this.ws?.terminate();
    } catch {
      // 忽略关闭异常
    }
    this.ws = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    let url: string;
    try {
      url = await this.api.getGatewayUrl();
    } catch (err) {
      console.warn("[qq] 获取网关地址失败，稍后重试：", err instanceof Error ? err.message : err);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;
    console.log(`[qq] 连接网关 ${url}（${this.sessionId ? "断线续传" : "全新握手"}）`);

    const ws = new WebSocket(url, { handshakeTimeout: 20_000 });
    this.ws = ws;

    ws.on("message", (raw: WebSocket.RawData) => {
      let frame: Record<string, any>;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      void this.handleFrame(ws, frame).catch((err) => {
        console.warn("[qq] 处理网关帧失败：", err instanceof Error ? err.message : err);
      });
    });

    ws.on("error", (err: Error) => {
      this.emit("error", err);
    });

    ws.on("close", (code: number, reason: Buffer) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      const hint =
        code === 4004
          ? "（鉴权失败：请核对 QQ AppID/AppSecret）"
          : code === 4013 || code === 4014
            ? "（意图 intents 未在 QQ 开放平台后台开通，请确认已开通群聊和私聊消息权限并保存）"
            : "";
      if (!this.stopped) {
        console.warn(`[qq] 网关连接断开 code=${code} ${reason.toString().slice(0, 120)} ${hint}，稍后重连`);
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 1.8, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private async handleFrame(ws: WebSocket, frame: Record<string, any>): Promise<void> {
    if (typeof frame.s === "number") this.lastSeq = frame.s;
    const op = frame.op as number;

    if (op === OP_HELLO) {
      this.reconnectDelayMs = 1500;
      const hbMs = Number(frame.d?.heartbeat_interval) || 40_000;
      this.lastAckAt = Date.now();
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastAckAt > hbMs * 2.5) {
          console.warn("[qq] 心跳长时间未确认，主动断开重连");
          ws.terminate();
          return;
        }
        ws.send(JSON.stringify({ op: OP_HEARTBEAT, d: this.lastSeq }));
      }, hbMs);
      this.heartbeatTimer.unref();

      const token = await this.api.getAuthorizationHeader();
      if (this.sessionId && this.lastSeq !== null) {
        ws.send(
          JSON.stringify({
            op: OP_RESUME,
            d: { token, session_id: this.sessionId, seq: this.lastSeq },
          }),
        );
      } else {
        ws.send(
          JSON.stringify({
            op: OP_IDENTIFY,
            d: {
              token,
              intents: GROUP_AND_C2C_EVENT_INTENT,
              shard: [0, 1],
              properties: { os: "windows", browser: "kimi-code-bridge", device: "kimi-code-bridge" },
            },
          }),
        );
      }
      return;
    }

    if (op === OP_HEARTBEAT_ACK) {
      this.lastAckAt = Date.now();
      return;
    }
    if (op === OP_HEARTBEAT) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: OP_HEARTBEAT, d: this.lastSeq }));
      return;
    }
    if (op === OP_RECONNECT) {
      ws.close(4000);
      return;
    }
    if (op === OP_INVALID_SESSION) {
      this.sessionId = null;
      this.lastSeq = null;
      setTimeout(() => ws.close(4001), 1000).unref();
      return;
    }

    if (op !== OP_DISPATCH) return;

    // 记录所有非基础噪音事件名，方便排查群权限/消息范围变更类事件
    console.log(`[qq] 网关分发事件 t=${String(frame.t)} s=${frame.s ?? ""}`);

    if (frame.t === "READY") {
      this.sessionId = typeof frame.d?.session_id === "string" ? frame.d.session_id : null;
      console.log("[qq] 网关握手完成（READY）");
      return;
    }
    if (frame.t === "RESUMED") {
      console.log("[qq] 网关断线续传完成（RESUMED）");
      return;
    }
    if (frame.t === "C2C_MESSAGE_CREATE" || frame.t === "GROUP_AT_MESSAGE_CREATE") {
      this.handleMessageEvent(String(frame.t), frame.id, frame.d ?? {});
    }
  }

  private isAuthorized(senderOpenId: string): boolean {
    if (this.allowedUsers.length > 0) {
      return this.allowedUsers.includes(senderOpenId) || senderOpenId === this.ownerOpenId;
    }
    if (this.ownerOpenId) return senderOpenId === this.ownerOpenId;
    // 尚未配置白名单也无绑定机主时，首位私聊用户自动成为机主
    this.ownerOpenId = senderOpenId;
    this.saveOwner();
    console.log(`[qq] 已自动绑定首位私聊用户为机主（openid=${senderOpenId}）。其他用户需加入 qq.allowedUsers 才能使用。`);
    return true;
  }

  private saveOwner(): void {
    if (!this.opts.ownerFile || !this.ownerOpenId) return;
    try {
      const tmp = `${this.opts.ownerFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ownerOpenId: this.ownerOpenId }, null, 2), "utf8");
      renameSync(tmp, this.opts.ownerFile);
    } catch (err) {
      console.warn("[qq] 保存机主绑定文件失败：", err instanceof Error ? err.message : err);
    }
  }

  private handleMessageEvent(eventType: string, eventId: string | undefined, d: Record<string, any>): void {
    const msgId = typeof d.id === "string" ? d.id : "";
    if (!msgId) return;
    if (this.seenIds.has(msgId)) return;
    this.seenIds.add(msgId);
    this.seenOrder.push(msgId);
    if (this.seenOrder.length > 1000) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenIds.delete(oldest);
    }

    const isGroup = eventType === "GROUP_AT_MESSAGE_CREATE";
    const author = (d.author ?? {}) as Record<string, unknown>;
    const senderOpenId = String(
      (isGroup ? (author.member_openid ?? author.user_openid) : author.user_openid) ?? "",
    );
    if (!senderOpenId) return;

    if (!this.isAuthorized(senderOpenId)) {
      console.warn(`[qq] 忽略未授权用户消息（场景=${isGroup ? "group" : "c2c"} senderOpenId=${senderOpenId} group=${String(d.group_openid ?? "")}），可在 config.json 的 qq.allowedUsers 中添加`);
      const last = this.rejectNoticeAt.get(senderOpenId) ?? 0;
      if (Date.now() - last > 10 * 60_000 && !isGroup) {
        this.rejectNoticeAt.set(senderOpenId, Date.now());
        const chatIdTmp = qqP2pChatId(senderOpenId);
        this.api.noteInboundAnchor(chatIdTmp, msgId, eventId);
        void this.api
          .toChatText(
            { chatId: chatIdTmp, messageId: msgId, chatType: "p2p" },
            "本机器人仅对机主开放。如需授权你的 QQ 使用，请把下面这串 openid 发给机主，加入 config.json 的 qq.allowedUsers：\n" + senderOpenId,
          )
          .catch(() => undefined);
      }
      return;
    }

    const groupOpenId = typeof d.group_openid === "string" ? d.group_openid : "";
    if (isGroup && !groupOpenId) return;
    const chatId = isGroup ? qqGroupChatId(groupOpenId) : qqP2pChatId(senderOpenId);

    if (isGroup) {
      console.log(`[qq] 群@原始内容 message_type=${String(d.message_type)} content=${JSON.stringify(d.content)}`);
    }
    let text = typeof d.content === "string" ? d.content : "";
    if (!text.trim() && Array.isArray(d.msg_elements)) {
      const parts = (d.msg_elements as Array<Record<string, unknown>>)
        .map((el) => (typeof el.content === "string" ? el.content : ""))
        .map((s) => s.replace(/^=== 消息 \d+ ===\n\[消息内容\] /, "").trim())
        .filter(Boolean);
      if (parts.length > 0) text = parts[parts.length - 1];
    }
    const attachments = this.parseAttachments(d.attachments);
    if (isGroup) {
      text = text.replace(/<@[^>]+>/g, " ").replace(/^\s*@[^\s@]+\s+/, " ");
    }
    text = text.trim();

    if (!text && attachments.length === 0) return;

    this.api.noteInboundAnchor(chatId, msgId, eventId);

    // 非机主的每日对话限额只统计实际会触发模型运行的消息（纯斜杠查询/控制指令不烧 Token，不计入）
    if (!text.startsWith("/")) {
      const quotaMsg = this.checkDailyQuota(senderOpenId);
      if (quotaMsg) {
        void this.api.toChatText({ chatId, messageId: msgId, chatType: isGroup ? "group" : "p2p" }, quotaMsg).catch(() => undefined);
        return;
      }
    }
    const msg: InboundMessage = {
      platform: "qq",
      messageId: msgId,
      chatId,
      chatType: isGroup ? "group" : "p2p",
      senderOpenId,
      senderType: "user",
      messageType: attachments.length === 0 ? "text" : attachments[0].kind,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      mentions: isGroup ? [{ openId: "__qq_bot__" }] : [],
      raw: null,
    };
    console.log(`[qq] 收到消息 ${msg.chatType} from ${senderOpenId.slice(0, 8)}…: ${text.slice(0, 60)}${attachments.length ? ` [附件x${attachments.length}]` : ""}`);
    this.emit("message", msg);
  }

  private parseAttachments(raw: unknown): InboundAttachment[] {
    if (!Array.isArray(raw)) return [];
    const out: InboundAttachment[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      let url = typeof a.url === "string" ? a.url : "";
      if (!url) continue;
      if (url.startsWith("//")) url = `https:${url}`;
      const loopback = url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost");
      if (!url.startsWith("https://") && !loopback) continue;

      const mime = typeof a.content_type === "string" && a.content_type ? a.content_type : "";
      const rawName = typeof a.filename === "string" && a.filename ? a.filename : "";
      const isVoice = mime === "voice" || mime.startsWith("audio/");
      const isImage = mime.startsWith("image/");
      const isVideo = mime.startsWith("video/");

      let fileKey = url;
      let effectiveMime = mime || "application/octet-stream";
      let name = rawName || `attachment_${Date.now()}`;
      if (isVoice) {
        if (typeof a.voice_wav_url === "string" && a.voice_wav_url) {
          fileKey = a.voice_wav_url.startsWith("//") ? `https:${a.voice_wav_url}` : a.voice_wav_url;
          effectiveMime = "audio/wav";
          name = `${(rawName || "voice").replace(/\.[^.]+$/, "")}.wav`;
        } else if (effectiveMime === "voice") {
          effectiveMime = "audio/silk";
          name = rawName || "voice.silk";
        }
      } else if (!rawName) {
        const ext = effectiveMime.includes("png") ? ".png" : effectiveMime.includes("jpeg") || effectiveMime.includes("jpg") ? ".jpg" : ".bin";
        name = `file_${Date.now()}${ext}`;
      }

      const asr = typeof a.asr_refer_text === "string" && a.asr_refer_text.trim() ? a.asr_refer_text.trim() : undefined;
      this.api.registerAttachmentMeta(fileKey, name, effectiveMime);
      out.push({
        kind: isVoice ? "audio" : isImage ? "image" : isVideo ? "video" : "file",
        fileKey,
        resourceType: isImage ? "image" : "file",
        name,
        mimeType: effectiveMime,
        ...(asr ? { transcript: asr } : {}),
      });
    }
    return out;
  }
}
