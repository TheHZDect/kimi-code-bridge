import type { ChatApi, ChatTarget } from "../bridge/platform.js";
import { defangUrls, sanitizeQqMarkdown } from "./markdown.js";

const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const PASSIVE_WINDOW_MS = 60 * 60_000;
const PASSIVE_REPLY_LIMIT = 4;
const MSG_TYPE_TEXT = 0;
const MSG_TYPE_MARKDOWN = 2;
const MSG_TYPE_TYPING = 6;
const MSG_TYPE_MEDIA = 7;
const STREAM_GENERATING = 1;
const STREAM_DONE = 10;
const URL_REJECT_CODE = 304003;

export interface QqApiOptions {
  /** true 时使用 https://sandbox.api.sgroup.qq.com */
  sandbox?: boolean;
  apiBaseUrl?: string;
  /** 测试注入用：覆盖默认的 getAppAccessToken 地址 */
  tokenUrl?: string;
}

export class QqApiError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "QqApiError";
  }
}

interface ReplyAnchor {
  msgId: string;
  eventId?: string;
  receivedAt: number;
  used: number;
}

interface StreamState {
  target: ChatTarget;
  basePath: string;
  anchorMsgId: string;
  eventId?: string;
  msgSeq: number;
  streamMsgId: string | null;
  lastRaw: string;
  nextIndex: number;
  closed: boolean;
  broken?: boolean;
}

export function qqP2pChatId(openid: string): string {
  return `qq:c2c:${openid}`;
}

export function qqGroupChatId(groupOpenid: string): string {
  return `qq:group:${groupOpenid}`;
}

export function isQqChatId(chatId: string): boolean {
  return chatId.startsWith("qq:c2c:") || chatId.startsWith("qq:group:");
}

export function qqTargetFromChatId(chatId: string, messageId = ""): ChatTarget {
  const isGroup = chatId.startsWith("qq:group:");
  return { chatId, messageId, chatType: isGroup ? "group" : "p2p" };
}

/**
 * QQ 官方 Bot OpenAPI v2 封装：access_token 自动刷新（QQBot 头）、被动回复锚点（msg_id + msg_seq 预算）、
 * 原生流式消息（stream_messages）、正在输入（msg_type=6）、富媒体上传发送。
 */
export class QQApi implements ChatApi {
  readonly maxTextLength = 3500;
  readonly lazyStream = true;
  private readonly apiBase: string;
  private readonly tokenUrl: string;
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private refreshing: Promise<string> | null = null;
  private readonly anchors = new Map<string, ReplyAnchor>();
  private readonly streams = new Map<string, StreamState>();
  private readonly sentOwners = new Map<string, string>(); // messageId -> basePath（撤回用）
  private readonly attachmentMeta = new Map<string, { name: string; mime: string }>();
  private readonly typingTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    opts: QqApiOptions = {},
  ) {
    const base = opts.apiBaseUrl?.trim() || (opts.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com");
    this.apiBase = base.replace(/\/+$/, "");
    this.tokenUrl = opts.tokenUrl || TOKEN_URL;
  }

  get authorizationTokenPrefix(): string {
    return "QQBot ";
  }

  async getAuthorizationHeader(): Promise<string> {
    return `QQBot ${await this.accessToken()}`;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const res = await fetch(this.tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
          signal: AbortSignal.timeout(30_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          access_token?: string;
          expires_in?: number | string;
          code?: number;
          message?: string;
        };
        if (!res.ok || !data.access_token) {
          throw new QqApiError(data.code ?? res.status, `获取 QQ access_token 失败：${data.message ?? res.status}（请检查 AppID/AppSecret 是否正确）`, res.status);
        }
        this.token = data.access_token;
        this.tokenExpiresAt = Date.now() + Number(data.expires_in || 7200) * 1000;
        return data.access_token;
      })().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private basePathFor(chatId: string, chatType?: "p2p" | "group"): string {
    const isGroup = chatId.startsWith("qq:group:") || (chatType === "group" && !chatId.startsWith("qq:c2c:"));
    const raw = chatId.replace(/^qq:(c2c|group):/, "");
    return isGroup ? `/v2/groups/${encodeURIComponent(raw)}` : `/v2/users/${encodeURIComponent(raw)}`;
  }

  private async request<T = Record<string, any>>(
    method: string,
    path: string,
    body?: unknown,
    retryAuth = true,
    netAttempt = 0,
  ): Promise<T> {
    const token = await this.accessToken();
    const res = await fetch(`${this.apiBase}${path}`, {
      method,
      headers: {
        Authorization: `QQBot ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data: Record<string, any> = {};
    try {
      data = text.trim() ? (JSON.parse(text) as Record<string, any>) : {};
    } catch {
      if (!res.ok) throw new QqApiError(res.status, `QQ API ${method} ${path} HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
    }

    const code = typeof data.code === "number" ? data.code : res.status >= 400 ? res.status : 0;
    if (!res.ok || (typeof data.code === "number" && data.code !== 0)) {
      if (res.status === 401 && retryAuth) {
        this.token = null;
        return this.request<T>(method, path, body, false, netAttempt);
      }
      if ((res.status === 429 || res.status >= 500) && netAttempt < 2) {
        await new Promise((r) => setTimeout(r, netAttempt === 0 ? 1000 : 2500));
        return this.request<T>(method, path, body, retryAuth, netAttempt + 1);
      }
      const msg = data.message ?? data.msg ?? text.slice(0, 200);
      const safePath = path.replace(/\/(users|groups)\/[^/]+/, "/$1/**");
      throw new QqApiError(code || res.status, `QQ API ${method} ${safePath} 失败 code=${code}: ${msg}`, res.status);
    }
    return data as T;
  }

  async getGatewayUrl(): Promise<string> {
    const data = await this.request<{ url?: string }>("GET", "/gateway");
    if (!data.url) throw new Error("QQ /gateway 响应缺少 url");
    return data.url;
  }

  /** 记录一条入站消息的被动回复锚点（1 小时内最多 4 条普通被动消息，流式帧共用一条 msg_seq） */
  noteInboundAnchor(chatId: string, msgId: string, eventId?: string): void {
    this.anchors.set(chatId, {
      msgId,
      ...(eventId ? { eventId } : {}),
      receivedAt: Date.now(),
      used: 0,
    });
  }

  private reserveAnchor(chatId: string): { msgId: string; eventId?: string; seq: number } | null {
    const a = this.anchors.get(chatId);
    if (!a) return null;
    if (Date.now() - a.receivedAt > PASSIVE_WINDOW_MS || a.used >= PASSIVE_REPLY_LIMIT) return null;
    a.used += 1;
    return { msgId: a.msgId, ...(a.eventId ? { eventId: a.eventId } : {}), seq: a.used };
  }

  private rememberSent(id: unknown, basePath: string): string {
    const mid = typeof id === "string" && id ? id : `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.sentOwners.set(mid, basePath);
    if (this.sentOwners.size > 2000) {
      const first = this.sentOwners.keys().next().value;
      if (first) this.sentOwners.delete(first);
    }
    return mid;
  }

  registerAttachmentMeta(fileKey: string, name: string, mime: string): void {
    this.attachmentMeta.set(fileKey, { name, mime });
  }

  async sendText(chatId: string, text: string): Promise<string> {
    const target = qqTargetFromChatId(chatId);
    return this.sendPlain(target, text);
  }

  async toChatText(target: ChatTarget, text: string): Promise<string> {
    return this.sendPlain(target, text);
  }

  private async sendPlain(target: ChatTarget, text: string): Promise<string> {
    const base = this.basePathFor(target.chatId, target.chatType);
    const parts = text.match(/[\s\S]{1,3500}/g) ?? [""];
    let firstId = "";
    for (const part of parts) {
      const id = await this.sendOnePlain(base, target.chatId, part);
      if (!firstId) firstId = id;
    }
    return firstId || this.rememberSent(undefined, base);
  }

  private async sendOnePlain(base: string, chatId: string, rawText: string): Promise<string> {
    const sendBody = async (body: Record<string, unknown>): Promise<Record<string, any>> =>
      this.request<Record<string, any>>("POST", `${base}/messages`, body);

    const reserved = this.reserveAnchor(chatId);
    const withAnchor = (useAnchor: boolean): Record<string, unknown> =>
      useAnchor && reserved
        ? {
            msg_id: reserved.msgId,
            msg_seq: reserved.seq,
            ...(reserved.eventId ? { event_id: reserved.eventId } : {}),
          }
        : {};

    // 优先 Markdown；不支持/权限不足/被动额度耗尽时回退纯文本或去锚点重发
    const attempt = async (markdown: boolean, useAnchor: boolean): Promise<string> => {
      const payload: Record<string, unknown> = markdown
        ? { msg_type: MSG_TYPE_MARKDOWN, markdown: { content: sanitizeQqMarkdown(rawText) } }
        : { msg_type: MSG_TYPE_TEXT, content: rawText };
      Object.assign(payload, withAnchor(useAnchor));
      try {
        const data = await sendBody(payload);
        return this.rememberSent(data.id, base);
      } catch (err) {
        if (err instanceof QqApiError && err.code === URL_REJECT_CODE) {
          if (markdown) {
            (payload.markdown as { content: string }).content = defangUrls(
              String((payload.markdown as { content: string }).content),
            );
          } else {
            payload.content = defangUrls(String(payload.content));
          }
          const data = await sendBody(payload);
          return this.rememberSent(data.id, base);
        }
        throw err;
      }
    };

    try {
      return await attempt(true, true);
    } catch (err1) {
      try {
        return await attempt(false, true);
      } catch (err2) {
        try {
          return await attempt(false, false);
        } catch {
          throw err2 ?? err1;
        }
      }
    }
  }

  /** 原地编辑：仅对仍打开的原生流式气泡有效 */
  async editText(messageId: string, text: string): Promise<void> {
    const state = this.streams.get(messageId);
    if (!state || state.closed) throw new Error("QQ 流式气泡已关闭或非流式消息");
    if (state.broken) return;
    const clean = sanitizeQqMarkdown(text.slice(0, this.maxTextLength)).slice(0, 4600);
    if (clean === state.lastRaw) return;
    // QQ 规则：已下发内容前缀不可修改（40111001），只允许在已有前缀上累加扩展
    if (!clean.startsWith(state.lastRaw)) {
      state.broken = true;
      return;
    }
    try {
      await this.pushStreamFrame(state, STREAM_GENERATING, clean, true);
    } catch (err) {
      state.broken = true;
      throw err;
    }
  }

  async openStream(target: ChatTarget, initialText: string): Promise<string | null> {
    const anchor = this.reserveAnchor(target.chatId);
    if (!anchor) return null;
    const base = this.basePathFor(target.chatId, target.chatType);
    const raw = sanitizeQqMarkdown(initialText.slice(0, this.maxTextLength));
    const body: Record<string, unknown> = {
      input_mode: "replace",
      input_state: STREAM_GENERATING,
      content_type: "markdown",
      content_raw: raw,
      msg_id: anchor.msgId,
      msg_seq: anchor.seq,
      index: 0,
      ...(anchor.eventId ? { event_id: anchor.eventId } : {}),
    };
    try {
      let data: Record<string, any>;
      try {
        data = await this.request("POST", `${base}/stream_messages`, body);
      } catch (err) {
        if (err instanceof QqApiError && err.code === URL_REJECT_CODE) {
          const defanged = defangUrls(raw);
          body.content_raw = defanged;
          data = await this.request("POST", `${base}/stream_messages`, body);
          const sid = this.rememberSent(data.id, base);
          this.streams.set(sid, {
            target,
            basePath: base,
            anchorMsgId: anchor.msgId,
            ...(anchor.eventId ? { eventId: anchor.eventId } : {}),
            msgSeq: anchor.seq,
            streamMsgId: typeof data.id === "string" ? data.id : sid,
            lastRaw: defanged,
            nextIndex: 1,
            closed: false,
          });
          return sid;
        }
        throw err;
      }
      const id = this.rememberSent(data.id, base);
      this.streams.set(id, {
        target,
        basePath: base,
        anchorMsgId: anchor.msgId,
        ...(anchor.eventId ? { eventId: anchor.eventId } : {}),
        msgSeq: anchor.seq,
        streamMsgId: typeof data.id === "string" ? data.id : id,
        lastRaw: String(body.content_raw ?? raw),
        nextIndex: 1,
        closed: false,
      });
      return id;
    } catch (err) {
      console.warn("[qq] 开启原生流式失败，本轮降级为输入中提示 + 最终一次性发送：", err instanceof Error ? err.message : err);
      return null;
    }
  }

  private async pushStreamFrame(
    state: StreamState,
    inputState: number,
    contentRaw: string,
    trackText: boolean,
  ): Promise<void> {
    const sendWith = async (raw: string): Promise<void> => {
      const body: Record<string, unknown> = {
        input_mode: "replace",
        input_state: inputState,
        content_type: "markdown",
        content_raw: raw,
        msg_id: state.anchorMsgId,
        msg_seq: state.msgSeq,
        index: state.nextIndex,
        ...(state.eventId ? { event_id: state.eventId } : {}),
        ...(state.streamMsgId ? { stream_msg_id: state.streamMsgId } : {}),
      };
      const data = await this.request("POST", `${state.basePath}/stream_messages`, body);
      if (!state.streamMsgId && typeof data.id === "string") state.streamMsgId = data.id;
      state.nextIndex += 1;
      if (trackText) state.lastRaw = raw;
    };
    try {
      await sendWith(contentRaw);
    } catch (err) {
      if (err instanceof QqApiError && err.code === URL_REJECT_CODE) {
        await sendWith(defangUrls(contentRaw));
        return;
      }
      throw err;
    }
  }

  async finishStream(messageId: string, finalText: string): Promise<boolean> {
    const state = this.streams.get(messageId);
    if (!state || state.closed) return false;
    state.closed = true;
    this.streams.delete(messageId);
    await this.stopTyping(state.target).catch(() => undefined);

    const clean = sanitizeQqMarkdown(finalText.slice(0, this.maxTextLength)).slice(0, 4600);
    if (state.streamMsgId) {
      // 情况 1：最终文本能自然延伸已发前缀（正常流式场景）→ 直接发 DONE 原地收尾
      if (!state.broken && clean.startsWith(state.lastRaw)) {
        try {
          await this.pushStreamFrame(state, STREAM_DONE, clean + "​", false);
          return true;
        } catch (err) {
          console.warn("[qq] 流式 DONE 帧失败，尝试兜底补发：", err instanceof Error ? err.message : err);
        }
      }
      // 情况 2：前缀变化或流式中断 → 先合法关闭旧流、撤回半截气泡，再发完整普通消息
      try {
        if (!state.broken && state.lastRaw) {
          await this.pushStreamFrame(state, STREAM_DONE, state.lastRaw + "​", false);
        }
      } catch {
        // 关闭旧流失败也继续尝试撤回
      }
      await this.recallMessage(messageId).catch(() => undefined);
    }
    try {
      await this.sendPlain(state.target, clean);
      return true;
    } catch (err) {
      console.warn("[qq] 最终文本兜底发送失败：", err instanceof Error ? err.message : err);
      return false;
    }
  }
  private async sendTypingPacket(target: ChatTarget): Promise<void> {
    const base = this.basePathFor(target.chatId, target.chatType);
    const a = this.anchors.get(target.chatId);
    const body: Record<string, unknown> = {
      msg_type: MSG_TYPE_TYPING,
      input_notify: { input_type: 1, input_second: 60 },
      ...(a ? { msg_id: a.msgId } : {}),
    };
    await this.request("POST", `${base}/messages`, body);
  }

  async startTyping(target: ChatTarget): Promise<void> {
    if (this.typingTimers.has(target.chatId)) return;
    await this.sendTypingPacket(target).catch((err) => {
      console.warn("[qq] 发送正在输入状态失败：", err instanceof Error ? err.message : err);
    });
    const timer = setInterval(() => {
      void this.sendTypingPacket(target).catch(() => undefined);
    }, 45_000);
    timer.unref();
    this.typingTimers.set(target.chatId, timer);
  }

  async stopTyping(target: ChatTarget): Promise<void> {
    const timer = this.typingTimers.get(target.chatId);
    if (timer) {
      clearInterval(timer);
      this.typingTimers.delete(target.chatId);
    }
  }

  async addReaction(_messageId: string, _emojiType: string): Promise<string | null> {
    return null;
  }

  async removeReaction(_messageId: string, _reactionId: string): Promise<void> {}

  async recallMessage(messageId: string): Promise<void> {
    const basePath = this.sentOwners.get(messageId);
    if (!basePath) throw new Error("QQ 消息来源未知，跳过撤回");
    await this.request("DELETE", `${basePath}/messages/${encodeURIComponent(messageId)}`);
  }

  async getBotOpenId(): Promise<string | null> {
    return "__qq_bot__";
  }

  async downloadResource(
    _messageId: string,
    fileKey: string,
    _type: "image" | "file",
  ): Promise<{ data: Buffer; contentType: string; fileName?: string }> {
    const url = fileKey.startsWith("//") ? `https:${fileKey}` : fileKey;
    const loopback = url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost");
    if (!url.startsWith("https://") && !loopback) throw new Error("QQ 附件地址非 HTTPS，已拒绝下载");
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: "follow" });
    if (!res.ok) throw new Error(`QQ 附件下载失败 HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    const meta = this.attachmentMeta.get(fileKey) ?? this.attachmentMeta.get(url);
    const contentType = meta?.mime || res.headers.get("content-type") || "application/octet-stream";
    return { data, contentType: contentType.split(";")[0].trim(), ...(meta?.name ? { fileName: meta.name } : {}) };
  }

  async sendMediaBuffer(
    target: ChatTarget,
    buf: Buffer,
    fileName: string,
    mimeType: string,
    isImage: boolean,
  ): Promise<void> {
    const base = this.basePathFor(target.chatId, target.chatType);
    const fileType = isImage ? 1 : mimeType === "video/mp4" ? 2 : 4;
    let upload = await this.uploadMedia(base, fileType, buf, fileName);
    let effectiveType = fileType;
    if (!upload?.file_info && fileType === 1) {
      upload = await this.uploadMedia(base, 4, buf, fileName);
      effectiveType = 4;
    }
    const fileInfo = upload?.file_info;
    if (typeof fileInfo !== "string" || !fileInfo) throw new Error(`QQ 文件上传响应缺少 file_info：${JSON.stringify(upload).slice(0, 200)}`);
    void effectiveType;

    const sendMedia = async (useAnchor: boolean): Promise<void> => {
      const body: Record<string, unknown> = { msg_type: MSG_TYPE_MEDIA, media: { file_info: fileInfo } };
      const a = useAnchor ? this.reserveAnchor(target.chatId) : null;
      if (a) Object.assign(body, { msg_id: a.msgId, msg_seq: a.seq, ...(a.eventId ? { event_id: a.eventId } : {}) });
      const data = await this.request("POST", `${base}/messages`, body);
      this.rememberSent(data.id, base);
    };
    try {
      await sendMedia(true);
    } catch {
      await sendMedia(false);
    }
  }

  private async uploadMedia(base: string, fileType: number, buf: Buffer, fileName: string): Promise<Record<string, any>> {
    return this.request("POST", `${base}/files`, {
      file_type: fileType,
      srv_send_msg: false,
      file_data: buf.toString("base64"),
      file_name: fileName,
    });
  }

  async listPanels(scope: "c2c" | "group"): Promise<Array<Record<string, any>>> {
    const data = await this.request<{ records?: Array<Record<string, any>> }>("GET", `/v2/panels?scope=${scope}&limit=50`);
    return Array.isArray(data.records) ? data.records : [];
  }

  async updatePanel(panelId: string, items: Array<Record<string, unknown>>, remark?: string): Promise<unknown> {
    return this.request("PUT", `/v2/panels/${encodeURIComponent(panelId)}`, {
      panel: { items, ...(remark ? { remark } : {}) },
    });
  }

  async createPanel(scope: "c2c" | "group", items: Array<Record<string, unknown>>, remark?: string): Promise<string> {
    const data = await this.request<{ panel_id?: string }>("POST", "/v2/panels", {
      scope,
      target_type: "all",
      panel: { items, ...(remark ? { remark } : {}) },
    });
    if (!data.panel_id) throw new Error("创建指令面板未返回 panel_id");
    return data.panel_id;
  }

  stop(): void {
    for (const timer of this.typingTimers.values()) clearInterval(timer);
    this.typingTimers.clear();
    for (const s of this.streams.values()) s.closed = true;
    this.streams.clear();
  }
}
