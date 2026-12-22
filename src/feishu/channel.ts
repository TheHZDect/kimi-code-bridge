import * as Lark from "@larksuiteoapi/node-sdk";
import { EventEmitter } from "node:events";

export interface InboundAttachment {
  kind: "image" | "file" | "video" | "audio";
  fileKey: string;
  resourceType: "image" | "file";
  name: string;
  mimeType?: string;
}

export interface InboundMessage {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  threadId?: string;
  senderOpenId: string;
  senderType: string; // "user" | "app"
  messageType: string; // text / image / file / post / audio ...
  text: string;
  attachments?: InboundAttachment[];
  mentions: Array<{ openId: string; name?: string; key?: string }>;
  raw: unknown;
}

export interface CardAction {
  messageId: string;
  chatId: string;
  operatorOpenId: string;
  value: unknown;
  option?: string;
  formValue?: Record<string, unknown>;
  raw: unknown;
}

/**
 * 飞书通道：官方 SDK 长连接（WSClient）接收消息与卡片回调。
 * 无需公网回调地址。
 */
export class FeishuChannel extends EventEmitter {
  private wsClient: Lark.WSClient | null = null;

  constructor(private readonly appId: string, private readonly appSecret: string) {
    super();
    this.setMaxListeners(50);
  }

  start(): void {
    const handles = {
      "im.message.receive_v1": async (data: unknown) => {
        // 长连接与回调两种投递路径的外层结构不同：优先取 event，缺失时整个 payload 就是事件体
        const d = data as Record<string, unknown>;
        const event = (d.event ?? d) as Record<string, unknown>;
        const msg = this.parseInbound(event);
        if (msg) {
          console.log(`[feishu] 收到消息 ${msg.chatType} ${msg.messageType} from ${msg.senderOpenId}: ${msg.text.slice(0, 50)}${msg.attachments?.length ? ` [附件x${msg.attachments.length}]` : ""}`);
          this.emit("message", msg);
        } else {
          console.warn("[feishu] 无法解析的消息事件", JSON.stringify(event).slice(0, 300));
        }
      },
      // 飞书后台订阅了表情事件，桥只忽略不处理（避免 SDK 告警刷屏）
      "im.message.reaction.created_v1": async () => undefined,
      "im.message.reaction.deleted_v1": async () => undefined,
      "card.action.trigger": async (data: unknown) => {
        const wrapper = data as { event?: Record<string, unknown> } & Record<string, unknown>;
        const e = (wrapper.event ?? wrapper) as Record<string, any>;
        const act = (e.action ?? {}) as Record<string, unknown>;

        // Card 2.0 回调值优先级：behaviors[type=callback].value（新版）> action.value（旧版）> form_value
        let value: unknown = act.value;
        const behaviors = Array.isArray(act.behaviors) ? (act.behaviors as Array<Record<string, unknown>>) : [];
        for (const b of behaviors) {
          if (b && b.type === "callback" && b.value !== undefined) {
            value = b.value;
            break;
          }
        }
        const formValue = (act.form_value ?? e.form_value) as Record<string, unknown> | undefined;
        if (value === undefined && formValue) value = formValue;

        const ctx = (e.context ?? {}) as Record<string, unknown>;
        const operator = (e.operator ?? {}) as Record<string, unknown>;
        const openId =
          (operator.open_id as string) ??
          ((operator.operator_id as Record<string, unknown> | undefined)?.open_id as string) ??
          "";

        const action: CardAction = {
          messageId: (ctx.open_message_id as string) ?? (e.open_message_id as string) ?? "",
          chatId: (ctx.open_chat_id as string) ?? (e.open_chat_id as string) ?? "",
          operatorOpenId: openId,
          value,
          option:
            (act.option as string | undefined) ??
            (typeof act.input_value === "string" ? (act.input_value as string) : undefined),
          formValue,
          raw: data,
        };
        if (action.messageId) this.emit("cardAction", action);
      },
    };
    const dispatcher = new Lark.EventDispatcher({});
    // IHandles 的类型展开过于复杂，这里以运行时结构为准
    dispatcher.register(handles as never);

    this.wsClient = new Lark.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: Lark.LoggerLevel.warn,
    });
    void this.wsClient.start({ eventDispatcher: dispatcher }).catch((err) => {
      this.emit("error", err);
    });
  }

  stop(): void {
    this.wsClient?.close();
    this.wsClient = null;
  }

  private parseInbound(event: Record<string, unknown>): InboundMessage | null {
    const message = event.message as
      | {
          message_id?: string;
          chat_id?: string;
          chat_type?: string;
          thread_id?: string;
          message_type?: string;
          content?: string;
          mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>;
        }
      | undefined;
    const sender = event.sender as
      | { sender_id?: { open_id?: string }; sender_type?: string }
      | undefined;
    if (!message?.message_id || !message.chat_id || !sender?.sender_id?.open_id) return null;

    let text = "";
    const attachments: InboundAttachment[] = [];
    const msgType = message.message_type ?? "";
    let parsed: Record<string, any> = {};
    if (message.content) {
      try {
        parsed = JSON.parse(message.content) as Record<string, any>;
      } catch {
        parsed = {};
      }
    }

    if (msgType === "text") {
      text = typeof parsed.text === "string" ? parsed.text : "";
    } else if (msgType === "image" && typeof parsed.image_key === "string") {
      attachments.push({
        kind: "image",
        fileKey: parsed.image_key,
        resourceType: "image",
        name: `image_${Date.now()}.png`,
      });
    } else if (msgType === "file" && typeof parsed.file_key === "string") {
      const name = typeof parsed.file_name === "string" && parsed.file_name ? parsed.file_name : "file";
      attachments.push({
        kind: "file",
        fileKey: parsed.file_key,
        resourceType: "file",
        name,
      });
    } else if (msgType === "media" && typeof parsed.file_key === "string") {
      const name = typeof parsed.file_name === "string" && parsed.file_name ? parsed.file_name : "video.mp4";
      attachments.push({
        kind: "video",
        fileKey: parsed.file_key,
        resourceType: "file",
        name,
      });
    } else if (msgType === "audio" && typeof parsed.file_key === "string") {
      attachments.push({
        kind: "audio",
        fileKey: parsed.file_key,
        resourceType: "file",
        name: `voice_${Date.now()}.opus`,
        mimeType: "audio/opus",
      });
    } else if (msgType === "post") {
      const { text: pt, imageKeys } = extractPost(parsed);
      text = pt;
      for (const imageKey of imageKeys) {
        attachments.push({
          kind: "image",
          fileKey: imageKey,
          resourceType: "image",
          name: `post_${Date.now()}_${imageKeys.indexOf(imageKey)}.png`,
        });
      }
    }

    const supported = ["text", "image", "file", "media", "audio", "post"].includes(msgType);
    if (!supported) return null;

    return {
      messageId: message.message_id,
      chatId: message.chat_id,
      chatType: message.chat_type === "group" ? "group" : "p2p",
      threadId: message.thread_id || undefined,
      senderOpenId: sender.sender_id.open_id,
      senderType: sender.sender_type ?? "user",
      messageType: msgType,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      mentions: (message.mentions ?? []).map((m) => ({
        openId: m.id?.open_id ?? "",
        name: m.name,
        ...(m.key ? { key: m.key } : {}),
      })),
      raw: event,
    };
  }
}

function extractPost(content: Record<string, any>): { text: string; imageKeys: string[] } {
  // 兼容 {"zh_cn": {title, content}} 与直接 {title, content} 两种结构
  const body =
    content && Array.isArray(content.content)
      ? content
      : content?.zh_cn && Array.isArray(content.zh_cn.content)
        ? content.zh_cn
        : content?.en_us && Array.isArray(content.en_us.content)
          ? content.en_us
          : content;
  const textParts: string[] = [];
  if (typeof body?.title === "string" && body.title.trim()) textParts.push(body.title.trim());
  const imageKeys: string[] = [];
  if (Array.isArray(body?.content)) {
    for (const paragraph of body.content) {
      if (!Array.isArray(paragraph)) continue;
      const line: string[] = [];
      for (const el of paragraph) {
        if (!el || typeof el !== "object") continue;
        if (el.tag === "img" && typeof el.image_key === "string") imageKeys.push(el.image_key);
        else if ((el.tag === "text" || el.tag === "a") && typeof el.text === "string") line.push(el.text);
        else if (el.tag === "at" && typeof el.user_name === "string") line.push(`@${el.user_name}`);
      }
      const joined = line.join("").trim();
      if (joined) textParts.push(joined);
    }
  }
  return { text: textParts.join("\n"), imageKeys };
}
