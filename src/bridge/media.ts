import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { KapClient, ModelInfo, PromptContentBlock } from "../kap/client.js";
import type { ChatTarget, FeishuApi } from "../feishu/api.js";
import type { InboundMessage } from "../feishu/channel.js";
import type { SpeechConfig } from "../config.js";

const MAX_INBOUND_BYTES = 40 * 1024 * 1024;
const MAX_OUTBOUND_BYTES = 30 * 1024 * 1024;
const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_OUTBOUND_COUNT = 5;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
const MEDIA_EXTS = new Set([
  ...IMAGE_EXTS,
  "svg", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "csv", "zip", "rar", "7z", "mp3", "wav", "ogg", "opus", "mp4", "mov",
]);

const MIME_MAP: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
  txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv",
  pdf: "application/pdf", zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg", wav: "audio/wav", opus: "audio/opus", mp4: "video/mp4",
};

export function extOf(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

export function mimeFromName(name: string, fallback = "application/octet-stream"): string {
  return MIME_MAP[extOf(name)] ?? fallback;
}

let cachedModels: { at: number; items: ModelInfo[] } | null = null;

async function modelSupportsVideo(kap: KapClient, sessionId: string): Promise<boolean> {
  try {
    const agent = await kap.getAgentState(sessionId);
    if (!cachedModels || Date.now() - cachedModels.at > 5 * 60_000) {
      const { items } = await kap.listModels();
      cachedModels = { at: Date.now(), items };
    }
    const info = cachedModels.items.find((m) => m.model === agent.model);
    return !!info?.capabilities?.includes("video_in");
  } catch {
    return false;
  }
}

async function tryExternalStt(buf: Buffer, fileName: string, mimeType: string, cfg: SpeechConfig): Promise<string> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`;
  const fd = new FormData();
  fd.append("model", cfg.model);
  if (cfg.language) fd.append("language", cfg.language);
  fd.append("file", new Blob([new Uint8Array(buf)], { type: mimeType }), fileName);
  const res = await fetch(url, {
    method: "POST",
    headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {},
    body: fd,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`外部 STT HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = (await res.json()) as { text?: string };
  return (j.text ?? "").trim();
}

export async function transcribeSpeech(
  feishu: FeishuApi,
  cfg: SpeechConfig,
  buf: Buffer,
  fileName: string,
  mimeType: string,
): Promise<string> {
  if (cfg.provider === "off") throw new Error("语音转文字功能已关闭（bridge.speech.provider=off）。");

  const reasons: string[] = [];
  if (cfg.provider === "auto" || cfg.provider === "feishu") {
    try {
      const text = await feishu.asrRecognize(buf, "opus");
      if (text) return text;
      reasons.push("飞书 ASR 返回了空文本");
    } catch (err) {
      reasons.push(`飞书 ASR 不可用（${err instanceof Error ? err.message.slice(0, 80) : err}）`);
    }
  }
  if (cfg.provider === "auto" || cfg.provider === "openai") {
    if (cfg.baseUrl && cfg.model) {
      try {
        const text = await tryExternalStt(buf, fileName, mimeType || "audio/opus", cfg);
        if (text) return text;
        reasons.push("外部 STT 返回了空文本");
      } catch (err) {
        reasons.push(`外部 STT 失败（${err instanceof Error ? err.message.slice(0, 80) : err}）`);
      }
    } else if (cfg.provider === "openai") {
      reasons.push("未配置 bridge.speech.baseUrl 和 model");
    }
  }
  throw new Error(
    `语音暂时无法转成文字：${reasons.join("；")}。可以直接发文字；若要启用语音，可在 data/config.json 的 bridge.speech 里配置 OpenAI 兼容的 baseUrl/model（如本地 Whisper 或硅基流动 SenseVoiceSmall）。`,
  );
}

export interface BuiltPrompt {
  content: PromptContentBlock[];
  /** 用于会话命名、命令判断或日志的文本（语音转写后的文字、附件说明等） */
  plainText: string;
}

export async function buildInboundPrompt(
  kap: KapClient,
  feishu: FeishuApi,
  speechCfg: SpeechConfig,
  msg: InboundMessage,
  cleanText: string,
  sessionId: string,
): Promise<BuiltPrompt> {
  const mediaBlocks: PromptContentBlock[] = [];
  const transcripts: string[] = [];
  const labels: string[] = [];
  const attachments = msg.attachments ?? [];

  for (const att of attachments) {
    const res = await feishu.downloadResource(msg.messageId, att.fileKey, att.resourceType);
    if (res.data.length > MAX_INBOUND_BYTES) {
      throw new Error(`附件「${att.name}」超过 40MB 上限，暂时无法处理。`);
    }
    if (att.kind === "audio") {
      const text = await transcribeSpeech(feishu, speechCfg, res.data, att.name, res.contentType || "audio/opus");
      if (text) transcripts.push(text);
      labels.push(`[语音转写：${text}]`);
      continue;
    }
    const up = await kap.uploadFile(res.data, att.name, res.contentType || mimeFromName(att.name));
    if (att.kind === "image") {
      mediaBlocks.push({ type: "image", source: { kind: "file", file_id: up.id }, name: att.name });
      labels.push(`[图片：${att.name}]`);
    } else if (att.kind === "video" && (await modelSupportsVideo(kap, sessionId))) {
      mediaBlocks.push({ type: "video", source: { kind: "file", file_id: up.id }, name: att.name });
      labels.push(`[视频：${att.name}]`);
    } else {
      mediaBlocks.push({
        type: "file",
        file_id: up.id,
        name: att.name,
        media_type: res.contentType || mimeFromName(att.name),
        size: res.data.length,
      });
      labels.push(`[文件：${att.name}]`);
    }
  }

  const userText = [...(cleanText ? [cleanText] : []), ...transcripts].join("\n").trim();
  const content: PromptContentBlock[] = [];
  const textBlock = userText || (mediaBlocks.length > 0 ? "请查看我发来的附件。" : "");
  if (textBlock) content.push({ type: "text", text: textBlock });
  content.push(...mediaBlocks);

  if (content.length === 0) throw new Error("这条消息没有可处理的内容。");

  const plainText = (userText || labels.join(" ") || "附件消息").slice(0, 120);
  return { content, plainText };
}

interface Candidate {
  raw: string;
  explicitLink: boolean;
}

/** 从最终回复中提取工作区内的交付文件路径（严格限制在 workspaceRoot 内） */
export function extractOutboundFiles(text: string, workspaceRoot: string): string[] {
  if (!text || !workspaceRoot) return [];
  const candidates: Candidate[] = [];

  for (const m of text.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const p = (m[2] ?? "").trim().replace(/^<|>$/g, "");
    if (p && !/^https?:\/\//i.test(p)) candidates.push({ raw: safeDecode(p), explicitLink: true });
  }
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const p = (m[1] ?? "").trim();
    if (p && !p.includes("\n") && !/^https?:\/\//i.test(p) && p.length < 300) {
      candidates.push({ raw: p, explicitLink: false });
    }
  }

  const rootAbs = path.resolve(workspaceRoot);
  const found: string[] = [];
  for (const c of candidates) {
    const resolved = path.isAbsolute(c.raw) ? path.resolve(c.raw) : path.resolve(rootAbs, c.raw);
    if (resolved !== rootAbs && !resolved.startsWith(rootAbs + path.sep)) continue;
    const ext = extOf(resolved);
    // 代码/文本文件只有显式用 Markdown 链接给出才发，避免普通代码讨论被刷屏
    if (!c.explicitLink && !MEDIA_EXTS.has(ext)) continue;
    if (found.includes(resolved)) continue;
    try {
      if (!existsSync(resolved)) continue;
      const st = statSync(resolved);
      if (!st.isFile() || st.size === 0) continue;
      const limit = IMAGE_EXTS.has(ext) ? MAX_OUTBOUND_IMAGE_BYTES : MAX_OUTBOUND_BYTES;
      if (st.size > limit) continue;
    } catch {
      continue;
    }
    found.push(resolved);
    if (found.length >= MAX_OUTBOUND_COUNT) break;
  }
  return found;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export async function sendOutboundFiles(
  feishu: FeishuApi,
  target: ChatTarget,
  files: string[],
): Promise<void> {
  for (const filePath of files) {
    try {
      const name = path.basename(filePath);
      const buf = readFileSync(filePath);
      const ext = extOf(name);
      if (IMAGE_EXTS.has(ext)) {
        const key = await feishu.uploadImage(buf, name, mimeFromName(name));
        await feishu.toChatImage(target, key);
      } else {
        const key = await feishu.uploadFile(buf, name, "stream");
        await feishu.toChatFile(target, key);
      }
    } catch (err) {
      console.warn("[media] 回传文件到飞书失败", filePath, err);
    }
  }
}
