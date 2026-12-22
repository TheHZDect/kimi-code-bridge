import type { Interaction, Session } from "../kap/client.js";

export interface InboundAttachment {
  kind: "image" | "file" | "video" | "audio";
  fileKey: string;
  resourceType: "image" | "file";
  name: string;
  mimeType?: string;
  /** 平台已给出的语音转写文本（如 QQ 语音附件的 asr_refer_text），有则直接采用 */
  transcript?: string;
}

export interface InboundMessage {
  /** 来源平台标识（缺省视为飞书） */
  platform?: "feishu" | "qq";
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

export interface ChatTarget {
  chatId: string;
  messageId: string;
  chatType: "p2p" | "group";
}

/**
 * 消息通道最小接口：日常流式文本、Typing 状态、撤回、附件下载与回传。
 * FeishuApi 与 QQApi 均实现此接口。
 */
export interface ChatApi {
  readonly maxTextLength: number;
  toChatText(target: ChatTarget, text: string): Promise<string>;
  sendText(chatId: string, text: string): Promise<string>;
  editText(messageId: string, text: string): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string | null>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  recallMessage(messageId: string): Promise<void>;
  getBotOpenId(): Promise<string | null>;
  downloadResource(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
  ): Promise<{ data: Buffer; contentType: string; fileName?: string }>;
  sendMediaBuffer(
    target: ChatTarget,
    buf: Buffer,
    fileName: string,
    mimeType: string,
    isImage: boolean,
  ): Promise<void>;
  asrRecognize?(buf: Buffer, format?: string): Promise<string>;

  /** 流式气泡（QQ 原生 stream_messages；飞书走普通占位消息 + editText） */
  /** true 表示推迟到第一段真实文本到达时再开流（用于不支持修改已发前缀的平台，如 QQ） */
  readonly lazyStream?: boolean;
  openStream?(target: ChatTarget, initialText: string): Promise<string | null>;
  finishStream?(messageId: string, finalText: string): Promise<boolean>;
  startTyping?(target: ChatTarget): Promise<void>;
  stopTyping?(target: ChatTarget): Promise<void>;
}

export type ConsoleInputKind = "rename_session" | "new_session" | "new_workspace";

/** 控制台抽象：飞书卡片控制台与 QQ 文本控制台实现同一接口 */
export interface ConsoleController {
  open(msg: InboundMessage): Promise<void>;
  renameCurrent(contextKey: string, newTitle: string): Promise<boolean>;
  createSessionAndBind(contextKey: string, workspaceRoot: string, title?: string): Promise<Session>;
  createWorkspaceAndBind(contextKey: string, rawInput: string): Promise<{ root: string; session: Session }>;
  startPromptForMessage(msg: InboundMessage, kind: ConsoleInputKind): Promise<boolean>;
  cancelPending(contextKey: string): Promise<boolean>;
  tryHandleInputReply(msg: InboundMessage, text: string): Promise<boolean>;
  handleAction(action: CardAction): Promise<void>;
  /** 额外斜杠指令（如 QQ 文本控制台的 /工作区、/会话、/模型 等） */
  quickCommand?(msg: InboundMessage, text: string): Promise<boolean>;
  /** 可选平台扩展钩子（如 QQ 原生指令面板同步） */
  hooks?: {
    onListShown?: (kind: "session" | "model" | "ws", msg: InboundMessage, items: Array<{ id: string; label: string }>) => Promise<void>;
    onCustomText?: (msg: InboundMessage, text: string) => Promise<boolean>;
  };
}

/** 审批与提问抽象 */
export interface ApprovalController {
  present(sessionId: string, contextKey: string, target: ChatTarget): Promise<void>;
  answerByText(contextKey: string, text: string): Promise<boolean>;
  handleAction(action: CardAction): Promise<void>;
}

export type { Interaction };
