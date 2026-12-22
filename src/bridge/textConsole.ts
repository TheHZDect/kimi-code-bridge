import { mkdirSync } from "node:fs";
import type { AgentState, KapClient, ModelInfo, PermissionMode, Session } from "../kap/client.js";
import {
  createSessionInRoot,
  defaultBaseDirFor,
  effectiveDefaultWorkspace,
  normalizeRoot,
  resolveWorkspaceTarget,
  samePath,
} from "../kap/workspace.js";
import { SessionMap } from "./sessionMap.js";
import type {
  CardAction,
  ChatApi,
  ConsoleController,
  ConsoleInputKind,
  InboundMessage,
} from "./platform.js";

type InputKind = ConsoleInputKind;

interface PendingInput {
  kind: InputKind;
  workspaceRoot: string;
  baseDir: string;
  operatorOpenId: string;
  createdAt: number;
}

interface PendingChoice {
  kind: "ws" | "session" | "model";
  ids: string[];
  operatorOpenId: string;
  expiresAt: number;
}

const PENDING_TTL_MS = 5 * 60_000;

function shortName(root: string): string {
  const parts = root.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || root;
}

function sessionName(s: { title?: string; last_prompt?: string }): string {
  const t = (s.title ?? "").trim();
  if (t) return t;
  return (s.last_prompt || "未命名会话").replace(/\s+/g, " ").trim().slice(0, 14) || "未命名会话";
}

const PERM_LABEL: Record<string, string> = {
  manual: "始终询问",
  auto: "必要时询问",
  yolo: "完全自动",
};

/**
 * QQ 等不支持复杂下拉卡片的平台使用的文本控制台。
 * 工作区/会话/模型列表编号实时生成，指令如「/工作区 2」「/模型 1」「/权限 auto」直接生效。
 */
export class TextConsoleController implements ConsoleController {
  /** 平台扩展钩子（如 QQ 原生指令面板动态同步） */
  hooks?: {
    onListShown?: (kind: "session" | "model" | "ws", msg: InboundMessage, items: Array<{ id: string; label: string }>) => Promise<void>;
    onCustomText?: (msg: InboundMessage, text: string) => Promise<boolean>;
  };

  private readonly pending = new Map<string, PendingInput>();
  private readonly pendingChoices = new Map<string, PendingChoice>();

  constructor(
    private readonly kap: KapClient,
    private readonly chat: ChatApi,
    private readonly sessionMap: SessionMap,
    private readonly defaultPermissionMode: PermissionMode,
    private readonly defaultWorkspace: string,
  ) {}

  private async resolveDefaultRoot(): Promise<string> {
    return effectiveDefaultWorkspace(this.kap, this.defaultWorkspace);
  }

  async open(msg: InboundMessage): Promise<void> {
    const key = SessionMap.conversationKey(msg);
    const binding = this.sessionMap.get(key);
    const workspaceRoot = binding?.workspaceRoot ?? (await this.resolveDefaultRoot());
    let name = binding ? sessionName(binding) : "未绑定";
    let activity = "空闲";
    let agent: AgentState = {};
    if (binding?.sessionId) {
      const [s, a] = await Promise.all([
        this.kap.getSession(binding.sessionId).catch(() => null),
        this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState),
      ]);
      if (s) {
        name = sessionName(s);
        activity = s.activity === "turn" ? "运行中" : "空闲";
      }
      agent = a;
    }
    const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
    const modelId = agent.model ?? binding?.model;
    const modelLabel = models.find((m) => m.model === modelId)?.display_name ?? modelId;
    const thinking = agent.thinking ?? binding?.thinking;
    const perm = agent.permission_mode ?? binding?.permissionMode ?? this.defaultPermissionMode;
    const shortTitle = name.length > 12 ? `${name.slice(0, 12)}…` : name;
    const wsShort = shortName(workspaceRoot);

    const lines = ["【Kimi 控制台】"];
    if (binding?.sessionId) {
      lines.push(`会话：${shortTitle}（${binding.sessionId.slice(-4)}）`);
      lines.push(`状态：${activity} · 工作区：${wsShort}`);
      if (modelLabel) lines.push(`模型：${modelLabel}（${thinking || "默认"}）`);
    } else {
      lines.push("会话：未绑定（发句话自动建）");
    }
    lines.push(`权限：${PERM_LABEL[perm] ?? perm}`);
    lines.push("", "常用指令（或点底部菜单）：", "/工作区 /会话 /模型", "/思考 /权限 /新会话 /停止", "提示：出列表后直接回数字即可选择");
    await this.chat.toChatText(msg, lines.join("\n"));
  }

  async quickCommand(msg: InboundMessage, text: string): Promise<boolean> {
    const key = SessionMap.conversationKey(msg);
    const [rawCmd] = text.split(/\s+/, 1);
    const cmd = rawCmd.toLowerCase();
    const arg = text.slice(rawCmd.length).trim();

    switch (cmd) {
      case "/工作区":
      case "/ws":
        await this.handleWorkspaces(msg, key, arg);
        return true;
      case "/会话":
      case "/sess":
      case "/s":
        await this.handleSessions(msg, key, arg);
        return true;
      case "/模型":
      case "/model":
      case "/m":
        await this.handleModels(msg, key, arg);
        return true;
      case "/思考":
      case "/think":
        await this.handleThinking(msg, key, arg);
        return true;
      case "/权限":
      case "/perm":
        await this.handlePerms(msg, key, arg);
        return true;
      default:
        if (this.hooks?.onCustomText) return this.hooks.onCustomText(msg, text);
        return false;
    }
  }

  private async workspaceEntries(currentRoot: string): Promise<Array<{ root: string; label: string }>> {
    const { items } = await this.kap.listWorkspaces().catch(() => ({ items: [] as any[] }));
    const map = new Map<string, { root: string; label: string; kind: string }>();
    for (const w of items) {
      if (!w.root) continue;
      if (Array.isArray(w.visibility) && !w.visibility.includes("desktop")) continue;
      const root = normalizeRoot(w.root);
      const k = root.toLowerCase();
      const prev = map.get(k);
      if (!prev || (prev.kind !== "managed" && w.kind === "managed")) {
        map.set(k, { root, label: (w.name ?? "").trim() || shortName(root), kind: w.kind });
      }
    }
    if (currentRoot && !map.has(normalizeRoot(currentRoot).toLowerCase())) {
      const root = normalizeRoot(currentRoot);
      map.set(root.toLowerCase(), { root, label: shortName(root), kind: "current" });
    }
    return [...map.values()].sort((a, b) => a.root.localeCompare(b.root)).map(({ root, label }) => ({ root, label }));
  }

  private async handleWorkspaces(msg: InboundMessage, key: string, arg: string): Promise<void> {
    const binding = this.sessionMap.get(key);
    const currentRoot = binding?.workspaceRoot ?? (await this.resolveDefaultRoot());
    if (arg === "新建") {
      await this.startPromptForMessage(msg, "new_workspace");
      return;
    }
    const entries = await this.workspaceEntries(currentRoot);
    if (!arg) {
      const shown = entries.slice(0, 20);
      const lines = shown.map((e, i) => `${i + 1}）${e.label}${samePath(e.root, currentRoot) ? " ✓" : ""}（${e.root}）`);
      this.setChoice(key, "ws", shown.map((e) => e.root), msg.senderOpenId);
      await this.chat.toChatText(
        msg,
        `【工作区列表】\n${lines.join("\n")}\n\n直接回复序号数字（如 2）即可切换；5 分钟内有效。`,
      );
      if (this.hooks?.onListShown) {
        await this.hooks.onListShown("ws", msg, shown.map((e) => ({ id: e.root, label: e.label }))).catch((err) =>
          console.warn("[console] 同步原生指令面板失败：", err instanceof Error ? err.message : err),
        );
      }
      return;
    }
    this.pendingChoices.delete(key);
    let target: { root: string; label: string } | undefined;
    if (/^\d+$/.test(arg)) target = entries[Number(arg) - 1];
    else target = entries.find((e) => e.label.toLowerCase() === arg.toLowerCase()) ?? entries.find((e) => e.label.toLowerCase().includes(arg.toLowerCase()));
    if (!target) {
      await this.chat.toChatText(msg, `没找到工作区「${arg}」，发 /工作区 查看编号。`);
      return;
    }
    const { items: allSessions } = await this.kap
      .listSessions({ pageSize: 100, archived: false })
      .catch(() => ({ items: [] as Session[] }));
    const latest = allSessions
      .filter((s) => samePath(s.workspace_root || s.cwd || "", target!.root))
      .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0];
    if (latest) {
      const wsRoot = normalizeRoot(latest.workspace_root || latest.cwd || target.root);
      this.sessionMap.bind(key, { sessionId: latest.id, workspaceRoot: wsRoot, title: sessionName(latest) });
      await this.chat.toChatText(msg, `已切换到工作区 ${target.label} 的会话：${sessionName(latest)}`);
    } else {
      await this.createSessionAndBind(key, target.root);
      await this.chat.toChatText(msg, `已在工作区 ${target.label} 新建并绑定会话。`);
    }
  }

  private async handleSessions(msg: InboundMessage, key: string, arg: string): Promise<void> {
    const binding = this.sessionMap.get(key);
    const wsRoot = binding?.workspaceRoot || (await this.resolveDefaultRoot());
    const { items: allSessions } = await this.kap
      .listSessions({ pageSize: 100, archived: false })
      .catch(() => ({ items: [] as Session[] }));
    const here = allSessions
      .filter((s) => samePath(s.workspace_root || s.cwd || "", wsRoot))
      .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));

    if (arg.startsWith("新建")) {
      const title = arg.slice(2).trim();
      const s = await this.createSessionAndBind(key, wsRoot, title || undefined);
      await this.chat.toChatText(msg, `已新建并切换到会话：${sessionName(s)}`);
      return;
    }
    if (!arg) {
      if (here.length === 0) {
        await this.chat.toChatText(msg, "当前工作区还没有会话，发 /会话 新建 创建一个。");
        return;
      }
      const shown = here.slice(0, 20);
      const lines = shown.map(
        (s, i) => `${i + 1}）${sessionName(s)} · #${s.id.slice(-4)}${s.id === binding?.sessionId ? " ✓" : ""}`,
      );
      this.setChoice(key, "session", shown.map((s) => s.id), msg.senderOpenId);
      await this.chat.toChatText(
        msg,
        `【会话列表】（${shortName(wsRoot)}）\n${lines.join("\n")}\n\n直接回复序号数字（如 2）即可切换会话；也可重新点开「/」面板点按钮直接切，5 分钟内有效。`,
      );
      if (this.hooks?.onListShown) {
        await this.hooks.onListShown("session", msg, shown.map((s) => ({ id: s.id, label: sessionName(s) }))).catch((err) =>
          console.warn("[console] 同步原生指令面板失败：", err instanceof Error ? err.message : err),
        );
      }
      return;
    }
    this.pendingChoices.delete(key);
    let target: Session | undefined;
    if (/^\d+$/.test(arg)) target = here[Number(arg) - 1];
    else target = here.find((s) => sessionName(s).toLowerCase().includes(arg.toLowerCase()));
    if (!target) {
      await this.chat.toChatText(msg, `没找到会话「${arg}」，发 /会话 查看编号。`);
      return;
    }
    const root = normalizeRoot(target.workspace_root || target.cwd || wsRoot);
    this.sessionMap.bind(key, { sessionId: target.id, workspaceRoot: root, title: sessionName(target) });
    await this.chat.toChatText(msg, `已切换到会话：${sessionName(target)}（#${target.id.slice(-4)}）`);
  }

  private async handleModels(msg: InboundMessage, key: string, arg: string): Promise<void> {
    const binding = this.sessionMap.get(key);
    if (!binding?.sessionId) {
      await this.chat.toChatText(msg, "当前尚未绑定会话，直接发一句话开始后再切换模型。");
      return;
    }
    const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
    if (!arg) {
      const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
      const shown = models.slice(0, 20);
      const lines = shown.map((m, i) => `${i + 1}）${m.display_name || m.model}${m.model === cur.model ? " ✓" : ""}`);
      this.setChoice(key, "model", shown.map((m) => m.model), msg.senderOpenId);
      await this.chat.toChatText(msg, `【模型列表】\n${lines.join("\n")}\n\n直接回复序号数字（如 2）即可切换模型；也可重新点开「/」面板点按钮直接切，5 分钟内有效。`);
      if (this.hooks?.onListShown) {
        await this.hooks.onListShown("model", msg, shown.map((m) => ({ id: m.model, label: m.display_name || m.model }))).catch((err) =>
          console.warn("[console] 同步原生指令面板失败：", err instanceof Error ? err.message : err),
        );
      }
      return;
    }
    this.pendingChoices.delete(key);
    let target: ModelInfo | undefined;
    if (/^\d+$/.test(arg)) target = models[Number(arg) - 1];
    else {
      const q = arg.toLowerCase();
      target =
        models.find((m) => m.model.toLowerCase() === q) ??
        models.find((m) => (m.display_name ?? "").toLowerCase() === q) ??
        models.find((m) => m.model.toLowerCase().includes(q) || (m.display_name ?? "").toLowerCase().includes(q));
    }
    if (!target) {
      await this.chat.toChatText(msg, `没找到模型「${arg}」，发 /模型 查看列表。`);
      return;
    }
    const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
    const patch: { model: string; thinking?: string } = { model: target.model };
    const curThinking = cur.thinking ?? binding.thinking;
    if (target.support_efforts?.length && curThinking && !target.support_efforts.includes(curThinking)) {
      patch.thinking =
        target.default_effort && target.support_efforts.includes(target.default_effort)
          ? target.default_effort
          : target.support_efforts[0];
    }
    const res = await this.kap.updateProfile(binding.sessionId, patch);
    if (res.agent?.model) binding.model = res.agent.model;
    if (res.agent?.thinking) binding.thinking = res.agent.thinking;
    this.sessionMap.saveAll();
    await this.chat.toChatText(
      msg,
      `已切换模型为：${target.display_name || target.model}${patch.thinking ? `（思考档位自动调整为 ${patch.thinking}）` : ""}`,
    );
  }

  private async handleThinking(msg: InboundMessage, key: string, arg: string): Promise<void> {
    const binding = this.sessionMap.get(key);
    if (!binding?.sessionId) {
      await this.chat.toChatText(msg, "当前尚未绑定会话。");
      return;
    }
    const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
    const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
    const info = models.find((m) => m.model === (cur.model ?? binding.model));
    const options = info?.support_efforts?.length ? info.support_efforts : ["on", "off"];
    if (!arg) {
      await this.chat.toChatText(msg, `当前思考档位：${cur.thinking ?? binding.thinking ?? "默认"}，可选：${options.join(" / ")}\n发送 /思考 档位 切换（也可发 /思考 ${options[0] ?? ""}）。`);
      return;
    }
    if (!options.includes(arg.toLowerCase())) {
      await this.chat.toChatText(msg, `该模型不支持思考档位「${arg}」，可选：${options.join(" / ")}`);
      return;
    }
    const value = options.find((o) => o.toLowerCase() === arg.toLowerCase()) ?? arg;
    await this.kap.updateProfile(binding.sessionId, { thinking: value });
    binding.thinking = value;
    this.sessionMap.saveAll();
    await this.chat.toChatText(msg, `思考强度已切换为：${value}`);
  }

  private async handlePerms(msg: InboundMessage, key: string, arg: string): Promise<void> {
    const binding = this.sessionMap.get(key);
    if (!binding?.sessionId) {
      await this.chat.toChatText(msg, "当前尚未绑定会话。");
      return;
    }
    if (!arg) {
      const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
      const mode = cur.permission_mode ?? binding.permissionMode ?? this.defaultPermissionMode;
      await this.chat.toChatText(
        msg,
        `当前权限模式：${PERM_LABEL[mode] ?? mode}\n1 始终询问（manual）\n2 必要时询问（auto）\n3 完全自动（yolo）\n\n发送 /权限 1、/权限 2 或 /权限 3 切换。`,
      );
      return;
    }
    const map: Record<string, PermissionMode> = {
      "1": "manual", manual: "manual", 始终询问: "manual",
      "2": "auto", auto: "auto", 必要时询问: "auto",
      "3": "yolo", yolo: "yolo", 完全自动: "yolo",
    };
    const mode = map[arg.toLowerCase()] ?? map[arg];
    if (!mode) {
      await this.chat.toChatText(msg, "无法识别权限档位，可选 1（始终询问）/ 2（必要时询问）/ 3（完全自动）。");
      return;
    }
    await this.kap.updateProfile(binding.sessionId, { permission_mode: mode });
    binding.permissionMode = mode;
    this.sessionMap.saveAll();
    await this.chat.toChatText(msg, `权限模式已切换为：${PERM_LABEL[mode]}`);
  }

  async renameCurrent(contextKey: string, newTitle: string): Promise<boolean> {
    const binding = this.sessionMap.get(contextKey);
    const title = newTitle.replace(/\s+/g, " ").trim().slice(0, 60);
    if (!binding || !binding.sessionId || !title) return false;
    await this.kap.renameSession(binding.sessionId, title);
    binding.title = title;
    this.sessionMap.saveAll();
    return true;
  }

  async createSessionAndBind(contextKey: string, workspaceRoot: string, title?: string): Promise<Session> {
    const binding = this.sessionMap.get(contextKey);
    const session = await createSessionInRoot(this.kap, workspaceRoot, {
      ...(title?.trim() ? { title: title.trim() } : {}),
      agentConfig: { permission_mode: binding?.permissionMode ?? this.defaultPermissionMode },
    });
    const boundRoot = normalizeRoot(session.workspace_root || session.cwd || workspaceRoot);
    this.sessionMap.bind(contextKey, {
      sessionId: session.id,
      workspaceRoot: boundRoot,
      title: session.title || title || sessionName(session),
    });
    return session;
  }

  async createWorkspaceAndBind(contextKey: string, rawInput: string): Promise<{ root: string; session: Session }> {
    const binding = this.sessionMap.get(contextKey);
    const curRoot = binding?.workspaceRoot || (await this.resolveDefaultRoot());
    const target = resolveWorkspaceTarget(rawInput, defaultBaseDirFor(curRoot));
    mkdirSync(target, { recursive: true });
    const agentConfig = { permission_mode: (binding?.permissionMode ?? this.defaultPermissionMode) as PermissionMode };
    const ws = await this.kap.createWorkspace({ root: target, name: shortName(target) }).catch(() => null);
    const session = ws?.id
      ? await this.kap.createSession({ workspaceId: ws.id, workspaceRoot: target, agentConfig })
      : await createSessionInRoot(this.kap, target, { agentConfig });
    const boundRoot = normalizeRoot(session.workspace_root || session.cwd || target);
    this.sessionMap.bind(contextKey, {
      sessionId: session.id,
      workspaceRoot: boundRoot,
      title: session.title || sessionName(session),
    });
    return { root: boundRoot, session };
  }

  async startPromptForMessage(msg: InboundMessage, kind: InputKind): Promise<boolean> {
    const key = SessionMap.conversationKey(msg);
    const binding = this.sessionMap.get(key);
    const workspaceRoot = binding?.workspaceRoot || (await this.resolveDefaultRoot());
    this.pending.delete(key);
    const baseDir = defaultBaseDirFor(workspaceRoot);

    let text: string;
    if (kind === "rename_session") {
      if (!binding?.sessionId) {
        await this.chat.toChatText(msg, "当前还没有绑定会话，无法改名。");
        return false;
      }
      text = `重命名会话（当前：${binding.title || "未命名"}）\n直接回复新名称即可；回复「取消」退出，5 分钟内有效。`;
    } else if (kind === "new_session") {
      text = `新建会话（在 ${shortName(workspaceRoot)} 下）\n直接回复新名称；回复「跳过」自动命名。回复「取消」退出。`;
    } else {
      text = `新建工作区\n请回复完整目录路径（如 D:\\AI\\MyProject），或只发名字（建在 ${baseDir} 下）。回复「取消」退出。`;
    }
    await this.chat.toChatText(msg, text);
    this.pending.set(key, {
      kind,
      workspaceRoot,
      baseDir,
      operatorOpenId: msg.senderOpenId,
      createdAt: Date.now(),
    });
    return true;
  }

  async cancelPending(contextKey: string): Promise<boolean> {
    this.pendingChoices.delete(contextKey);
    return this.pending.delete(contextKey);
  }

  private setChoice(key: string, kind: PendingChoice["kind"], ids: string[], operatorOpenId: string): void {
    this.pendingChoices.set(key, { kind, ids, operatorOpenId, expiresAt: Date.now() + PENDING_TTL_MS });
  }

  /** 处理“发列表后回复纯数字”的选择接力（群聊里免输 /会话 2 格式） */
  private async tryHandleChoiceReply(msg: InboundMessage, key: string, t: string): Promise<boolean> {
    const pc = this.pendingChoices.get(key);
    if (!pc) return false;
    if (Date.now() > pc.expiresAt) {
      this.pendingChoices.delete(key);
      return false;
    }
    if (msg.chatType === "group" && pc.operatorOpenId && msg.senderOpenId !== pc.operatorOpenId) return false;
    if ((msg.attachments?.length ?? 0) > 0) return false;

    if (t === "取消") {
      this.pendingChoices.delete(key);
      await this.chat.toChatText(msg, "已取消本次选择。");
      return true;
    }
    const m = /^#?\s*(\d+)$/.exec(t);
    if (!m) return false;
    const n = Number(m[1]);
    if (n < 1 || n > pc.ids.length) {
      await this.chat.toChatText(msg, `序号超出范围（共 ${pc.ids.length} 项），请回复 1～${pc.ids.length} 的数字，或回复「取消」放弃。`);
      return true;
    }
    const id = pc.ids[n - 1];
    this.pendingChoices.delete(key);
    try {
      const reply = await this.executeSelection(pc.kind, id, key);
      await this.chat.toChatText(msg, reply);
    } catch (err) {
      await this.chat.toChatText(msg, `切换失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }

  /** 按目标 ID 直接执行切换（列表数字选择与原生面板按钮点击共用） */
  async executeSelection(kind: "ws" | "session" | "model", id: string, key: string): Promise<string> {
    if (kind === "ws") {
      const all = await this.workspaceEntries(id);
      const target = all.find((e) => samePath(e.root, id)) ?? { root: id, label: shortName(id) };
      const { items: allSessions } = await this.kap.listSessions({ pageSize: 100, archived: false }).catch(() => ({ items: [] as Session[] }));
      const latest = allSessions
        .filter((s) => samePath(s.workspace_root || s.cwd || "", target.root))
        .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0];
      if (latest) {
        this.sessionMap.bind(key, {
          sessionId: latest.id,
          workspaceRoot: normalizeRoot(latest.workspace_root || latest.cwd || target.root),
          title: sessionName(latest),
        });
        return `已切换到工作区 ${target.label} 的会话：${sessionName(latest)}`;
      }
      await this.createSessionAndBind(key, target.root);
      return `已在工作区 ${target.label} 新建并绑定会话。`;
    }
    if (kind === "session") {
      const s = await this.kap.getSession(id);
      const root = normalizeRoot(s.workspace_root || s.cwd || "");
      this.sessionMap.bind(key, { sessionId: s.id, workspaceRoot: root, title: sessionName(s) });
      return `已切换到会话：${sessionName(s)}（#${s.id.slice(-4)}）`;
    }
    const binding = this.sessionMap.get(key);
    if (!binding?.sessionId) return "当前尚未绑定会话，请先随便发一句话或选一个会话后再切模型。";
    const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
    const target = models.find((m) => m.model === id);
    const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
    const patch: { model: string; thinking?: string } = { model: id };
    const curThinking = cur.thinking ?? binding.thinking;
    if (target?.support_efforts?.length && curThinking && !target.support_efforts.includes(curThinking)) {
      patch.thinking =
        target.default_effort && target.support_efforts.includes(target.default_effort)
          ? target.default_effort
          : target.support_efforts[0];
    }
    const res = await this.kap.updateProfile(binding.sessionId, patch);
    if (res.agent?.model) binding.model = res.agent.model;
    if (res.agent?.thinking) binding.thinking = res.agent.thinking;
    this.sessionMap.saveAll();
    return `已切换模型为：${target?.display_name || id}`;
  }

  async tryHandleInputReply(msg: InboundMessage, text: string): Promise<boolean> {
    if (this.hooks?.onCustomText && (await this.hooks.onCustomText(msg, text))) return true;
    const key = SessionMap.conversationKey(msg);
    if (await this.tryHandleChoiceReply(msg, key, text.trim())) return true;
    const p = this.pending.get(key);
    if (!p) return false;
    if (Date.now() - p.createdAt > PENDING_TTL_MS) {
      this.pending.delete(key);
      return false;
    }
    if (msg.chatType === "group" && p.operatorOpenId && msg.senderOpenId !== p.operatorOpenId) return false;

    if ((msg.attachments?.length ?? 0) > 0) {
      this.pending.delete(key);
      return false;
    }
    const t = text.trim();
    if (!t) return false;
    if (t === "取消" || t.toLowerCase() === "cancel") {
      this.pending.delete(key);
      await this.chat.toChatText(msg, "已取消本次输入。");
      return true;
    }

    try {
      if (p.kind === "rename_session") {
        const ok = await this.renameCurrent(key, t);
        this.pending.delete(key);
        await this.chat.toChatText(msg, ok ? `已改名为：${t.replace(/\s+/g, " ").slice(0, 60)}` : "当前没有可改名的会话。");
        return true;
      }
      if (p.kind === "new_session") {
        const title = t === "跳过" || t.toLowerCase() === "auto" ? undefined : t;
        const s = await this.createSessionAndBind(key, p.workspaceRoot, title);
        this.pending.delete(key);
        await this.chat.toChatText(msg, `已新建并切换到会话：${sessionName(s)}`);
        return true;
      }
      const created = await this.createWorkspaceAndBind(key, t);
      this.pending.delete(key);
      await this.chat.toChatText(msg, `已创建工作区并切换到新会话：\n${created.root}`);
      return true;
    } catch (err) {
      await this.chat.toChatText(
        msg,
        `操作失败：${err instanceof Error ? err.message : String(err)}\n可重新回复内容，或回复「取消」退出。`,
      );
      return true;
    }
  }

  async handleAction(_action: CardAction): Promise<void> {}
}
