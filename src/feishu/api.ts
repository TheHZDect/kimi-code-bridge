import type { ChatApi, ChatTarget } from "../bridge/platform.js";

const FEISHU_API = "https://open.feishu.cn/open-apis";

export type { ChatTarget } from "../bridge/platform.js";

/** Card 2.0 卡片 JSON（schema 2.0 的宽松结构，按需扩展） */
export interface CardJson {
  schema?: string;
  config?: Record<string, unknown>;
  header?: Record<string, unknown>;
  body?: { elements?: unknown[] };
  [key: string]: unknown;
}

/**
 * 飞书 REST 轻封装：tenant_access_token 自动获取与缓存（提前 5 分钟过期），
 * 消息发送/原地编辑、reaction、CardKit 卡片操作。
 */
export class FeishuApi implements ChatApi {
  readonly maxTextLength = 3500;
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private botOpenId: string | null = null;

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
  ) {}

  private async tenantToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt - 5 * 60_000) return this.token;
    const res = await fetch(`${FEISHU_API}/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    const data = (await res.json()) as {
      code: number;
      tenant_access_token?: string;
      expire?: number;
      msg?: string;
    };
    if (data.code !== 0 || !data.tenant_access_token) {
      throw new Error(`获取 tenant_access_token 失败: ${JSON.stringify(data)}`);
    }
    this.token = data.tenant_access_token;
    this.tokenExpiresAt = Date.now() + (data.expire ?? 7200) * 1000;
    return this.token;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.tenantToken();
    const res = await fetch(`${FEISHU_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const rawText = await res.text();
    let data: { code: number; msg: string; data?: T };
    try {
      data = rawText.trim() ? (JSON.parse(rawText) as typeof data) : { code: 0, msg: "empty", data: undefined };
    } catch {
      throw new Error(`飞书 API ${method} ${path} 响应非 JSON (HTTP ${res.status}): ${rawText.slice(0, 200)}`);
    }
    if (data.code !== 0) {
      throw new Error(`飞书 API ${method} ${path} 失败 code=${data.code}: ${data.msg}`);
    }
    return data.data as T;
  }

  async sendText(chatId: string, text: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      "/im/v1/messages?receive_id_type=chat_id",
      { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
    );
    return data.message_id;
  }

  /** 回复某条消息（回复会继承所在话题） */
  async replyText(messageId: string, text: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      `/im/v1/messages/${messageId}/reply`,
      { msg_type: "text", content: JSON.stringify({ text }) },
    );
    return data.message_id;
  }

  /** 原地编辑文本消息（PUT /im/v1/messages/{id}），用于流式输出 */
  async editText(messageId: string, text: string): Promise<void> {
    await this.call<unknown>("PUT", `/im/v1/messages/${messageId}`, {
      msg_type: "text",
      content: JSON.stringify({ text }),
    });
  }

  /** 给消息打表情（如 Typing = 小黄人敲电脑） */
  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    try {
      const data = await this.call<{ reaction_id: string }>(
        "POST",
        `/im/v1/messages/${messageId}/reactions`,
        { reaction_type: { emoji_type: emojiType } },
      );
      return data.reaction_id;
    } catch (err) {
      console.warn("[feishu] 添加表情失败", err);
      return null;
    }
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.call<unknown>("DELETE", `/im/v1/messages/${messageId}/reactions/${reactionId}`);
  }

  /** 撤回机器人自己发的消息（清理自测残留用） */
  async recallMessage(messageId: string): Promise<void> {
    await this.call<unknown>("DELETE", `/im/v1/messages/${messageId}`);
  }

  async replyCard(messageId: string, cardId: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      `/im/v1/messages/${messageId}/reply`,
      { msg_type: "interactive", content: JSON.stringify({ type: "card", data: { card_id: cardId } }) },
    );
    return data.message_id;
  }

  async sendCard(chatId: string, cardId: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      "/im/v1/messages?receive_id_type=chat_id",
      {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
      },
    );
    return data.message_id;
  }

  async createCard(cardJson: CardJson): Promise<string> {
    const data = await this.call<{ card_id: string }>("POST", "/cardkit/v1/cards", {
      type: "card_json",
      data: JSON.stringify(cardJson),
    });
    return data.card_id;
  }

  async updateCard(cardId: string, cardJson: CardJson, sequence: number): Promise<void> {
    await this.call<unknown>("PUT", `/cardkit/v1/cards/${cardId}`, {
      card: { type: "card_json", data: JSON.stringify(cardJson) },
      sequence,
    });
  }

  private async callMultipart<T>(path: string, fields: Record<string, string>, fileField: string, buf: Buffer, fileName: string, mimeType: string): Promise<T> {
    const token = await this.tenantToken();
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const bytes = new Uint8Array(buf);
    fd.append(fileField, new Blob([bytes], { type: mimeType }), fileName);
    const res = await fetch(`${FEISHU_API}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: fd,
    });
    const data = (await res.json()) as { code: number; msg: string; data?: T } & T;
    if (data.code !== 0) {
      throw new Error(`飞书上传 ${path} 失败 code=${data.code}: ${data.msg}`);
    }
    return (data.data ?? data) as T;
  }

  async getBotOpenId(): Promise<string | null> {
    if (this.botOpenId) return this.botOpenId;
    try {
      const token = await this.tenantToken();
      const res = await fetch(`${FEISHU_API}/bot/v3/info`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const j = (await res.json()) as {
        code?: number;
        data?: { bot?: { open_id?: string } };
        bot?: { open_id?: string };
      };
      const id = j.data?.bot?.open_id ?? j.bot?.open_id ?? null;
      if (id) this.botOpenId = id;
      return id;
    } catch (err) {
      console.warn("[feishu] 获取机器人 open_id 失败", err);
      return null;
    }
  }

  /** 下载消息里的图片/文件/语音二进制资源 */
  async downloadResource(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
  ): Promise<{ data: Buffer; contentType: string; fileName?: string }> {
    const token = await this.tenantToken();
    const res = await fetch(
      `${FEISHU_API}/im/v1/messages/${messageId}/resources/${encodeURIComponent(fileKey)}?type=${type}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || contentType.includes("application/json")) {
      throw new Error(`飞书下载资源失败 HTTP ${res.status}: ${buf.toString("utf8").slice(0, 300)}`);
    }
    let fileName: string | undefined;
    const cd = res.headers.get("content-disposition") ?? "";
    const starMatch = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const plainMatch = /filename="?([^";]+)"?/i.exec(cd);
    if (starMatch?.[1]) fileName = decodeURIComponent(starMatch[1]);
    else if (plainMatch?.[1]) fileName = plainMatch[1];
    return { data: buf, contentType: contentType.split(";")[0].trim(), ...(fileName ? { fileName } : {}) };
  }

  async uploadImage(buf: Buffer, fileName: string, mimeType = "image/png"): Promise<string> {
    const data = await this.callMultipart<{ image_key: string }>(
      "/im/v1/images",
      { image_type: "message" },
      "image",
      buf,
      fileName,
      mimeType,
    );
    return data.image_key;
  }

  /** 飞书自带语音识别（需 speech_to_text:speech 权限且租户支持） */
  async asrRecognize(buf: Buffer, format = "opus"): Promise<string> {
    const token = await this.tenantToken();
    const res = await fetch(`${FEISHU_API}/speech_to_text/v1/speech/file_recognize`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        speech: { speech: buf.toString("base64") },
        config: {
          file_id: crypto.randomUUID(),
          format,
          engine_type: "16k_auto",
        },
      }),
    });
    const j = (await res.json()) as { code?: number; msg?: string; data?: { recognition_text?: string } };
    if (j.code !== 0) throw new Error(`飞书 ASR code=${j.code}: ${j.msg}`);
    return (j.data?.recognition_text ?? "").trim();
  }

  async uploadFile(buf: Buffer, fileName: string, fileType = "stream"): Promise<string> {
    const data = await this.callMultipart<{ file_key: string }>(
      "/im/v1/files",
      { file_type: fileType, file_name: fileName },
      "file",
      buf,
      fileName,
      "application/octet-stream",
    );
    return data.file_key;
  }

  async replyImage(messageId: string, imageKey: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      `/im/v1/messages/${messageId}/reply`,
      { msg_type: "image", content: JSON.stringify({ image_key: imageKey }) },
    );
    return data.message_id;
  }

  async replyFile(messageId: string, fileKey: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      `/im/v1/messages/${messageId}/reply`,
      { msg_type: "file", content: JSON.stringify({ file_key: fileKey }) },
    );
    return data.message_id;
  }

  async sendImage(chatId: string, imageKey: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      "/im/v1/messages?receive_id_type=chat_id",
      { receive_id: chatId, msg_type: "image", content: JSON.stringify({ image_key: imageKey }) },
    );
    return data.message_id;
  }

  async sendFile(chatId: string, fileKey: string): Promise<string> {
    const data = await this.call<{ message_id: string }>(
      "POST",
      "/im/v1/messages?receive_id_type=chat_id",
      { receive_id: chatId, msg_type: "file", content: JSON.stringify({ file_key: fileKey }) },
    );
    return data.message_id;
  }

  async sendMediaBuffer(
    target: ChatTarget,
    buf: Buffer,
    fileName: string,
    _mimeType: string,
    isImage: boolean,
  ): Promise<void> {
    if (isImage) {
      const key = await this.uploadImage(buf, fileName);
      await this.toChatImage(target, key);
    } else {
      const key = await this.uploadFile(buf, fileName, "stream");
      await this.toChatFile(target, key);
    }
  }

  /** 单聊直接发言，群聊回复指定消息 */
  async toChatText(target: ChatTarget, text: string): Promise<string> {
    return target.chatType === "group" ? this.replyText(target.messageId, text) : this.sendText(target.chatId, text);
  }

  async toChatCard(target: ChatTarget, cardId: string): Promise<string> {
    return target.chatType === "group" ? this.replyCard(target.messageId, cardId) : this.sendCard(target.chatId, cardId);
  }

  async toChatImage(target: ChatTarget, imageKey: string): Promise<string> {
    return target.chatType === "group" ? this.replyImage(target.messageId, imageKey) : this.sendImage(target.chatId, imageKey);
  }

  async toChatFile(target: ChatTarget, fileKey: string): Promise<string> {
    return target.chatType === "group" ? this.replyFile(target.messageId, fileKey) : this.sendFile(target.chatId, fileKey);
  }
}
