import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Session } from "../kap/client.js";
import type { KapClient } from "../kap/client.js";
import type { SessionMap } from "../bridge/sessionMap.js";
import type { TextConsoleController } from "../bridge/textConsole.js";
import type { InboundMessage } from "../bridge/platform.js";
import { effectiveDefaultWorkspace, normalizeRoot, samePath } from "../kap/workspace.js";
import type { QQApi } from "./api.js";

interface SlotTarget {
  kind: "session" | "model" | "ws";
  id: string;
}

/** QQ 后台宽度计算：ASCII 算 1，非 ASCII（汉字/全角符号）算 2 */
function charWidth(ch: string): number {
  return (ch.codePointAt(0) ?? 0) > 0x7f ? 2 : 1;
}

function widthOf(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

/** 按宽度截断，保证结果总宽度不超过 maxWidth */
function fitWidth(text: string, maxWidth: number): string {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  if (widthOf(clean) <= maxWidth) return clean;
  let w = 0;
  let out = "";
  const budget = maxWidth - 2; // 给结尾省略号留 2 宽度
  for (const ch of clean) {
    const cw = charWidth(ch);
    if (w + cw > budget) break;
    w += cw;
    out += ch;
  }
  return out + "…";
}

const FIXED_ITEMS = [
  { type: "command", name: "会话", desc: "会话列表并刷新下方会话按钮" },
  { type: "command", name: "新建会话", desc: "立即新建一个会话并切换" },
  { type: "command", name: "工作区", desc: "查看工作区并切换为工作区面板" },
  { type: "command", name: "模型", desc: "查看模型并切换为模型面板" },
  { type: "command", name: "思考", desc: "查看当前模型的思考档位" },
  { type: "command", name: "停止", desc: "停止当前正在执行的任务" },
  { type: "command", name: "状态", desc: "查看当前会话与工作区状态" },
];

/**
 * QQ 原生指令面板动态同步：
 * 群里 `/` 指令面板只认后台注册过的固定指令，点击固定按钮时自动发送 "/" + name。
 * 这里把面板下半部分动态刷成 13 个可点的会话/工作区/模型按钮，桥接按持久化的 name->ID 映射精确执行切换。
 */
export class QqPanelMenu {
  private panelId: string | null = null;
  private map: Record<string, SlotTarget> = {};
  private lastItemsJson = "";
  private syncChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: QQApi,
    private readonly kap: KapClient,
    private readonly consoleCtl: TextConsoleController,
    private readonly defaultWorkspace: string,
    private readonly mapFile: string,
  ) {
    if (existsSync(mapFile)) {
      try {
        const m = JSON.parse(readFileSync(mapFile, "utf8")) as Record<string, SlotTarget>;
        if (m && typeof m === "object") this.map = m;
      } catch {
        // 忽略损坏映射文件
      }
    }
  }

  private saveMap(): void {
    try {
      const keys = Object.keys(this.map);
      if (keys.length > 400) {
        for (const k of keys.slice(0, keys.length - 400)) delete this.map[k];
      }
      const tmp = `${this.mapFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.map, null, 2), "utf8");
      renameSync(tmp, this.mapFile);
    } catch {
      // 映射持久化失败不影响当前内存使用
    }
  }

  private async ensurePanelId(): Promise<string> {
    if (this.panelId) return this.panelId;
    const records = await this.api.listPanels("group");
    const globalRec = records.find((r) => r.target_type === "all") ?? records[0];
    if (globalRec?.panel_id) {
      this.panelId = String(globalRec.panel_id);
      return this.panelId;
    }
    this.panelId = await this.api.createPanel("group", FIXED_ITEMS, "Kimi Code Bridge 动态指令面板");
    return this.panelId;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.syncChain.then(task).catch((err) => {
      console.warn("[qq-panel] 面板同步失败：", err instanceof Error ? err.message : err);
    });
    this.syncChain = next.then(() => undefined, () => undefined);
    return next;
  }

  onListShown(
    kind: "session" | "model" | "ws",
    _msg: InboundMessage,
    items: Array<{ id: string; label: string }>,
  ): Promise<void> {
    return this.enqueue(() => this.writePanel(kind, items));
  }

  private async writePanel(kind: SlotTarget["kind"], items: Array<{ id: string; label: string }>): Promise<void> {
    const letter = kind === "session" ? "S" : kind === "model" ? "M" : "W";
    const slotDesc = kind === "session" ? "点击直接切换到该会话" : kind === "model" ? "点击直接切换到该模型" : "点击直接切换到该工作区";
    const slotItems: Array<Record<string, unknown>> = [];

    void letter;
    for (const [i, item] of items.slice(0, 13).entries()) {
      const prefix = `${i + 1}·`;
      const cleanLabel = item.label.replace(/[\r\n]+/g, " ").trim() || item.id.slice(-6);
      const shortLabel = fitWidth(cleanLabel, 12 - widthOf(prefix));
      const name = `${prefix}${shortLabel}`;
      const desc = `${slotDesc}｜${fitWidth(cleanLabel, 26)}`.slice(0, 60);
      const fittedDesc = widthOf(desc) <= 28 ? desc : fitWidth(cleanLabel, 22);
      slotItems.push({ type: "command", name, desc: fittedDesc });
      this.map[name] = { kind, id: item.id };
    }

    const panelItems = [...FIXED_ITEMS, ...slotItems];
    const json = JSON.stringify(panelItems);
    const pid = await this.ensurePanelId();
    if (json === this.lastItemsJson) {
      this.saveMap();
      return;
    }

    try {
      await this.api.updatePanel(pid, panelItems, `Kimi Code Bridge 自动同步（${kind}）`);
    } catch (err) {
      // 面板并发更新冲突时退避重试一次
      if (err instanceof Error && err.message.includes("40030009")) {
        await new Promise((r) => setTimeout(r, 1500));
        await this.api.updatePanel(pid, panelItems, `Kimi Code Bridge 自动同步（${kind}）`);
      } else {
        throw err;
      }
    }
    this.lastItemsJson = json;
    this.saveMap();
    console.log(`[qq-panel] 已同步原生指令面板：固定按钮 ${FIXED_ITEMS.length} 个 + ${kind} 快捷按钮 ${slotItems.length} 个`);
  }

  async handleText(msg: InboundMessage, text: string): Promise<boolean> {
    const t = text.trim();
    const stripped = t.startsWith("/") ? t.slice(1).trim() : t;
    const target = this.map[t] ?? this.map[stripped];
    if (!target) return false;

    const key = `${msg.chatType === "group" ? "group" : "p2p"}:${msg.chatId}`;
    try {
      const reply = await this.consoleCtl.executeSelection(target.kind, target.id, key);
      await this.api.toChatText(msg, reply);
    } catch (err) {
      await this.api.toChatText(msg, `切换失败：${err instanceof Error ? err.message : String(err)}`).catch(() => undefined);
    }
    return true;
  }

  /** 启动后预热一次会话按钮面板，让用户进群不用先打字也能直接点会话 */
  warmup(sessionMap: SessionMap): void {
    this.enqueue(async () => {
      const { items: allSessions } = await this.kap.listSessions({ pageSize: 100, archived: false }).catch(() => ({ items: [] as Session[] }));
      const wsRoot = normalizeRoot(await effectiveDefaultWorkspace(this.kap, this.defaultWorkspace));
      const here = allSessions
        .filter((s) => samePath(s.workspace_root || s.cwd || "", wsRoot))
        .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
      const items = here.map((s) => ({ id: s.id, label: (s.title || "").trim() || "未命名会话" }));
      void sessionMap;
      await this.writePanel("session", items);
    });
  }
}
