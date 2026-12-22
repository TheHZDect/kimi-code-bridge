import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentState, KapClient, ModelInfo, PermissionMode, Session } from "../kap/client.js";
import {
  createSessionInRoot,
  defaultBaseDirFor,
  effectiveDefaultWorkspace,
  normalizeRoot,
  resolveWorkspaceTarget,
  samePath,
} from "../kap/workspace.js";
import type { CardJson, FeishuApi } from "../feishu/api.js";
import type { CardAction, InboundMessage, ConsoleController } from "./platform.js";
import { SessionMap, type ConversationBinding } from "./sessionMap.js";

interface ConsoleHandle {
  messageId: string;
  cardId: string;
  sequence: number;
  contextKey: string;
  workspaceRoot: string; // 卡片当前浏览的工作区
  chatId: string;
  chatType: "p2p" | "group";
  lastOperatorOpenId?: string;
}

type InputKind = "rename_session" | "new_session" | "new_workspace";

interface PendingInput {
  kind: InputKind;
  contextKey: string;
  chatId: string;
  chatType: "p2p" | "group";
  operatorOpenId: string;
  workspaceRoot: string;
  baseDir: string;
  promptMessageId: string;
  createdAt: number;
}

const NEW_WS_VALUE = "__new_ws__";
const NEW_SESSION_VALUE = "__new_session__";
const RENAME_SESSION_VALUE = "__rename_session__";
const PENDING_TTL_MS = 5 * 60_000;

function plain(content: string): { tag: "plain_text"; content: string } {
  return { tag: "plain_text", content };
}

function cols(
  items: Record<string, unknown>[],
  weights?: number[],
): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: items.map((el, i) => ({
      tag: "column",
      width: "weighted",
      weight: weights?.[i] ?? 1,
      vertical_align: "center",
      elements: [el],
    })),
  };
}

/** 会话名：直接用 Kimi Code 的真实会话标题；未起名的兜底用首条提问，绝不拿提问盖掉标题 */
function sessionName(s: { title?: string; last_prompt?: string }): string {
  const t = (s.title ?? "").trim();
  if (t && !t.startsWith("飞书 ")) return t;
  const fallback = (s.last_prompt || "未命名会话").replace(/\s+/g, " ").trim();
  return fallback.slice(0, 14) || "未命名会话";
}

function shortName(root: string): string {
  const parts = root.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || root;
}

function thinkingOptions(
  modelInfo: ModelInfo | undefined,
  currentThinking: string,
): Array<{ text: ReturnType<typeof plain>; value: string }> {
  if (modelInfo?.support_efforts?.length) {
    return modelInfo.support_efforts.map((e) => ({ text: plain(e), value: e }));
  }
  const fixed = currentThinking || (modelInfo?.capabilities?.includes("thinking") ? "on" : "off");
  return [{ text: plain(fixed), value: fixed }];
}

/**
 * 精简控制台卡片：状态行 + 工作区下拉（末项＋新建工作区）+ 会话下拉（底部重命名/新建）+ 模型思考 + 权限停止。
 * 命名类输入走聊天框回复，完成后自动撤回提示语并原地刷新卡片，不在卡片里放常驻输入框。
 */
export class ConsoleCardManager implements ConsoleController {
  private readonly handles = new Map<string, ConsoleHandle>();
  private readonly pendingInputs = new Map<string, PendingInput>();

  constructor(
    private readonly kap: KapClient,
    private readonly feishu: FeishuApi,
    private readonly sessionMap: SessionMap,
    private readonly defaultPermissionMode: PermissionMode,
    private readonly defaultWorkspace: string,
    private readonly handlesFile?: string,
  ) {
    if (handlesFile && existsSync(handlesFile)) {
      try {
        const list = JSON.parse(readFileSync(handlesFile, "utf8")) as ConsoleHandle[];
        for (const h of list.slice(-100)) {
          if (h?.messageId && h?.cardId) this.handles.set(h.messageId, h);
        }
      } catch {
        // 句柄文件损坏时忽略
      }
    }
  }

  private saveHandles(): void {
    if (!this.handlesFile) return;
    try {
      const list = [...this.handles.values()].slice(-100);
      const tmp = `${this.handlesFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(list, null, 2));
      renameSync(tmp, this.handlesFile);
    } catch {
      // 持久化失败不影响当次刷新
    }
  }

  private async resolveDefaultRoot(): Promise<string> {
    return effectiveDefaultWorkspace(this.kap, this.defaultWorkspace);
  }

  async open(msg: InboundMessage): Promise<void> {
    const contextKey = SessionMap.conversationKey(msg);
    const binding = this.sessionMap.get(contextKey);
    const workspaceRoot = binding?.workspaceRoot ?? (await this.resolveDefaultRoot());
    const cardJson = await this.buildCard(contextKey, workspaceRoot);
    const cardId = await this.feishu.createCard(cardJson);
    const messageId = await this.feishu.toChatCard(msg, cardId);
    this.handles.set(messageId, {
      messageId,
      cardId,
      sequence: 1,
      contextKey,
      workspaceRoot,
      chatId: msg.chatId,
      chatType: msg.chatType,
    });
    this.saveHandles();
  }

  async renameCurrent(contextKey: string, newTitle: string): Promise<boolean> {
    const binding = this.sessionMap.get(contextKey);
    const title = newTitle.replace(/\s+/g, " ").trim().slice(0, 60);
    if (!binding || !binding.sessionId || !title) return false;
    await this.kap.renameSession(binding.sessionId, title);
    binding.title = title;
    this.sessionMap.saveAll();
    await this.refreshForContext(contextKey, binding.workspaceRoot);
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
    await this.refreshForContext(contextKey, boundRoot);
    return session;
  }

  async createWorkspaceAndBind(
    contextKey: string,
    rawInput: string,
  ): Promise<{ root: string; session: Session }> {
    const binding = this.sessionMap.get(contextKey);
    const curRoot = binding?.workspaceRoot || (await this.resolveDefaultRoot());
    const baseDir = defaultBaseDirFor(curRoot);
    const target = resolveWorkspaceTarget(rawInput, baseDir);
    mkdirSync(target, { recursive: true });
    const agentConfig = { permission_mode: (binding?.permissionMode ?? this.defaultPermissionMode) as PermissionMode };
    const ws = await this.kap
      .createWorkspace({ root: target, name: shortName(target) })
      .catch(() => null);
    const session = ws?.id
      ? await this.kap.createSession({ workspaceId: ws.id, workspaceRoot: target, agentConfig })
      : await createSessionInRoot(this.kap, target, { agentConfig });
    const boundRoot = normalizeRoot(session.workspace_root || session.cwd || target);
    this.sessionMap.bind(contextKey, {
      sessionId: session.id,
      workspaceRoot: boundRoot,
      title: session.title || sessionName(session),
    });
    await this.refreshForContext(contextKey, boundRoot);
    return { root: boundRoot, session };
  }

  async handleAction(action: CardAction): Promise<void> {
    const handle = this.handles.get(action.messageId);
    if (!handle) {
      console.warn("[console] 未找到对应的控制台卡片句柄（可能重启过），忽略回调");
      return;
    }
    handle.lastOperatorOpenId = action.operatorOpenId;
    const rawValue = (action.value ?? {}) as Record<string, unknown>;
    const fv = action.formValue ?? {};
    const act = String(rawValue.a ?? ("title" in fv ? "rename_session" : ""));
    const optionValue =
      (typeof rawValue.value === "string" ? rawValue.value : undefined) ?? action.option ?? "";

    const contextKey = handle.contextKey;
    let alreadyRefreshed = false;

    try {
      const binding = this.sessionMap.get(contextKey);

      switch (act) {
        case "switch_ws": {
          if (!optionValue) break;
          if (optionValue === NEW_WS_VALUE) {
            await this.startPrompt(handle, "new_workspace");
            break;
          }
          const targetRoot = normalizeRoot(optionValue);
          handle.workspaceRoot = targetRoot;
          if (!binding || !binding.sessionId || !samePath(binding.workspaceRoot, targetRoot)) {
            const { items: allSessions } = await this.kap
              .listSessions({ pageSize: 100, archived: false })
              .catch(() => ({ items: [] as Session[] }));
            const latest = allSessions
              .filter((s) => samePath(s.workspace_root || s.cwd || "", targetRoot))
              .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0];
            if (latest) {
              const wsRoot = normalizeRoot(latest.workspace_root || latest.cwd || targetRoot);
              this.sessionMap.bind(contextKey, {
                sessionId: latest.id,
                workspaceRoot: wsRoot,
                title: sessionName(latest),
              });
              handle.workspaceRoot = wsRoot;
            } else {
              await this.createSessionAndBind(contextKey, targetRoot);
              alreadyRefreshed = true;
            }
          }
          break;
        }
        case "switch_session": {
          if (optionValue === NEW_SESSION_VALUE) {
            await this.startPrompt(handle, "new_session");
            break;
          }
          if (optionValue === RENAME_SESSION_VALUE) {
            await this.startPrompt(handle, "rename_session");
            break;
          }
          const sid = String(optionValue || rawValue.sid || "");
          if (!sid) break;
          const session = await this.kap.getSession(sid).catch(() => null);
          if (!session) break;
          const wsRoot = normalizeRoot(session.workspace_root ?? session.cwd ?? handle.workspaceRoot);
          handle.workspaceRoot = wsRoot;
          this.sessionMap.bind(contextKey, {
            sessionId: session.id,
            workspaceRoot: wsRoot,
            title: sessionName(session),
          });
          break;
        }
        case "new_session": {
          await this.startPrompt(handle, "new_session");
          break;
        }
        case "rename_session": {
          const formTitle = String(fv.title ?? "").trim();
          if (formTitle) {
            const ok = await this.renameCurrent(contextKey, formTitle).catch(() => false);
            alreadyRefreshed = ok;
          } else {
            await this.startPrompt(handle, "rename_session");
          }
          break;
        }
        case "set_model": {
          if (!binding || !optionValue) break;
          const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
          const target = models.find((m) => m.model === optionValue);
          const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
          const patch: { model: string; thinking?: string } = { model: optionValue };
          const curThinking = cur.thinking ?? binding.thinking;
          if (
            target?.support_efforts?.length &&
            curThinking &&
            !target.support_efforts.includes(curThinking)
          ) {
            patch.thinking =
              target.default_effort && target.support_efforts.includes(target.default_effort)
                ? target.default_effort
                : target.support_efforts[0];
          }
          const res = await this.kap.updateProfile(binding.sessionId, patch);
          this.syncBinding(binding, res.agent);
          break;
        }
        case "set_thinking": {
          if (!binding || !optionValue) break;
          const cur = await this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState);
          const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
          const modelInfo = models.find((m) => m.model === (cur.model ?? binding.model));
          if (
            modelInfo?.support_efforts?.length &&
            !modelInfo.support_efforts.includes(optionValue)
          ) {
            break;
          }
          const res = await this.kap.updateProfile(binding.sessionId, { thinking: optionValue });
          this.syncBinding(binding, res.agent);
          break;
        }
        case "set_perm": {
          if (!binding || !optionValue) break;
          const mode = optionValue as PermissionMode;
          const res = await this.kap.updateProfile(binding.sessionId, { permission_mode: mode });
          this.syncBinding(binding, res.agent);
          break;
        }
        case "stop_task": {
          if (binding) await this.kap.cancel(binding.sessionId).catch(() => undefined);
          break;
        }
        default:
          break;
      }
    } catch (err) {
      console.warn(`[console] 操作失败 a=${act}:`, err instanceof Error ? err.message : err);
    } finally {
      this.saveHandles();
      if (!alreadyRefreshed) await this.refresh(handle);
    }
  }

  private syncBinding(binding: ConversationBinding, agent: AgentState): void {
    if (agent.model) binding.model = agent.model;
    if (agent.thinking) binding.thinking = agent.thinking;
    if (agent.permission_mode) binding.permissionMode = agent.permission_mode;
    this.sessionMap.saveAll();
  }

  private async refreshForContext(contextKey: string, workspaceRoot?: string): Promise<void> {
    const list = [...this.handles.values()].filter((h) => h.contextKey === contextKey).slice(-5);
    for (const h of list) {
      if (workspaceRoot) h.workspaceRoot = workspaceRoot;
      await this.refresh(h);
    }
  }

  private async refresh(handle: ConsoleHandle): Promise<void> {
    try {
      const cardJson = await this.buildCard(handle.contextKey, handle.workspaceRoot);
      handle.sequence += 1;
      await this.feishu.updateCard(handle.cardId, cardJson, handle.sequence);
      this.saveHandles();
    } catch (err) {
      console.warn("[console] 刷新卡片失败", err);
    }
  }

  private async startPrompt(handle: ConsoleHandle, kind: InputKind): Promise<boolean> {
    const contextKey = handle.contextKey;
    const binding = this.sessionMap.get(contextKey);
    if (kind === "rename_session" && (!binding || !binding.sessionId)) {
      await this.feishu.sendText(handle.chatId, "当前还没有绑定会话，无法改名。先在会话下拉里选一个会话吧。").catch(() => undefined);
      return false;
    }

    await this.cancelPending(contextKey);

    const workspaceRoot = normalizeRoot(
      handle.workspaceRoot || binding?.workspaceRoot || (await this.resolveDefaultRoot()),
    );
    const baseDir = defaultBaseDirFor(workspaceRoot);

    let promptText = "";
    if (kind === "rename_session") {
      promptText = `重命名会话（当前：${binding?.title || "未命名"}）\n直接回复新名称即可；回复「取消」退出，5 分钟内有效。`;
    } else if (kind === "new_session") {
      promptText = `新建会话（在 ${shortName(workspaceRoot)} 下）\n直接回复新会话名称；想不填名字直接建，回复「跳过」。回复「取消」退出，5 分钟内有效。`;
    } else {
      promptText = `新建工作区\n请回复完整目录路径（如 D:\\AI\\MyProject），或只发名字（将建在 ${baseDir} 下）。回复「取消」退出，5 分钟内有效。`;
    }

    const promptMessageId = await this.feishu.sendText(handle.chatId, promptText);
    this.pendingInputs.set(contextKey, {
      kind,
      contextKey,
      chatId: handle.chatId,
      chatType: handle.chatType,
      operatorOpenId: handle.lastOperatorOpenId ?? "",
      workspaceRoot,
      baseDir,
      promptMessageId,
      createdAt: Date.now(),
    });
    return true;
  }

  async startPromptForMessage(msg: InboundMessage, kind: InputKind): Promise<boolean> {
    const contextKey = SessionMap.conversationKey(msg);
    const binding = this.sessionMap.get(contextKey);
    const workspaceRoot = binding?.workspaceRoot || (await this.resolveDefaultRoot());
    await this.cancelPending(contextKey);

    const baseDir = defaultBaseDirFor(workspaceRoot);
    let promptText = "";
    if (kind === "rename_session") {
      if (!binding || !binding.sessionId) {
        await this.feishu.toChatText(msg, "当前还没有绑定会话，无法改名。");
        return false;
      }
      promptText = `重命名会话（当前：${binding.title || "未命名"}）\n直接回复新名称即可；回复「取消」退出，5 分钟内有效。`;
    } else if (kind === "new_session") {
      promptText = `新建会话（在 ${shortName(workspaceRoot)} 下）\n直接回复新会话名称；想不填名字直接建，回复「跳过」。回复「取消」退出，5 分钟内有效。`;
    } else {
      promptText = `新建工作区\n请回复完整目录路径（如 D:\\AI\\MyProject），或只发名字（将建在 ${baseDir} 下）。回复「取消」退出，5 分钟内有效。`;
    }
    const promptMessageId = await this.feishu.sendText(msg.chatId, promptText);
    this.pendingInputs.set(contextKey, {
      kind,
      contextKey,
      chatId: msg.chatId,
      chatType: msg.chatType,
      operatorOpenId: msg.senderOpenId,
      workspaceRoot,
      baseDir,
      promptMessageId,
      createdAt: Date.now(),
    });
    return true;
  }

  async cancelPending(contextKey: string): Promise<boolean> {
    const pending = this.pendingInputs.get(contextKey);
    if (!pending) return false;
    this.pendingInputs.delete(contextKey);
    await this.feishu.recallMessage(pending.promptMessageId).catch(() => undefined);
    return true;
  }

  /** 返回 true 表示这条消息已被待输入流程消费（不会发给模型） */
  async tryHandleInputReply(msg: InboundMessage, text: string): Promise<boolean> {
    const key = SessionMap.conversationKey(msg);
    const pending = this.pendingInputs.get(key);
    if (!pending) return false;

    if (Date.now() - pending.createdAt > PENDING_TTL_MS) {
      await this.cancelPending(key);
      return false;
    }
    if (pending.chatType === "group" && pending.operatorOpenId && msg.senderOpenId !== pending.operatorOpenId) {
      return false;
    }

    const hasAttachments = (msg.attachments?.length ?? 0) > 0;
    if (msg.messageType !== "text" || hasAttachments) {
      await this.cancelPending(key);
      return false;
    }

    const t = text.trim();
    if (!t) return false;
    if (t === "取消" || t.toLowerCase() === "cancel") {
      await this.cancelPending(key);
      return true;
    }

    pending.createdAt = Date.now();
    const recallPrompt = async () => {
      this.pendingInputs.delete(key);
      await this.feishu.recallMessage(pending.promptMessageId).catch(() => undefined);
    };
    const retryPrompt = async (reason: string) => {
      await this.feishu
        .editText(pending.promptMessageId, `${reason}\n请重新回复，或发「取消」退出。`)
        .catch(() => undefined);
    };

    try {
      if (pending.kind === "rename_session") {
        const title = t.replace(/\s+/g, " ").slice(0, 60);
        const ok = await this.renameCurrent(key, title);
        if (!ok) {
          await retryPrompt("当前没有可改名的会话或名称无效。");
          return true;
        }
        await recallPrompt();
        return true;
      }

      if (pending.kind === "new_session") {
        const title = t === "跳过" || t.toLowerCase() === "auto" ? undefined : t.replace(/\s+/g, " ").slice(0, 60);
        await this.createSessionAndBind(key, pending.workspaceRoot, title);
        await recallPrompt();
        return true;
      }

      const created = await this.createWorkspaceAndBind(key, t);
      await recallPrompt();
      const notice = `已创建工作区并切换到新会话：\n${created.root}`;
      if (pending.chatType === "group") {
        await this.feishu.replyText(msg.messageId, notice).catch(() => undefined);
      } else {
        await this.feishu.sendText(pending.chatId, notice).catch(() => undefined);
      }
      return true;
    } catch (err) {
      await retryPrompt(err instanceof Error ? err.message : String(err));
      return true;
    }
  }

  private async buildCard(contextKey: string, workspaceRoot: string): Promise<CardJson> {
    const binding = this.sessionMap.get(contextKey);
    const elements: Record<string, unknown>[] = [];

    let activity = "空闲";
    let currentName = binding ? sessionName(binding) : "未绑定";
    let agent: AgentState = {};
    if (binding?.sessionId) {
      const [s, a] = await Promise.all([
        this.kap.getSession(binding.sessionId).catch(() => null),
        this.kap.getAgentState(binding.sessionId).catch(() => ({}) as AgentState),
      ]);
      activity = s?.activity === "turn" ? "运行中" : "空闲";
      if (s) currentName = sessionName(s);
      agent = a;
    }

    const { items: models } = await this.kap.listModels().catch(() => ({ items: [] as ModelInfo[] }));
    const currentModelId = agent.model ?? binding?.model;
    const currentModelInfo = models.find((m) => m.model === currentModelId);
    const currentThinking = agent.thinking ?? binding?.thinking ?? "";
    const currentPerm = agent.permission_mode ?? binding?.permissionMode ?? this.defaultPermissionMode;

    const wsLabel = workspaceRoot ? shortName(workspaceRoot) : "未选择";
    elements.push({
      tag: "markdown",
      content: `**${currentName}** (${binding?.sessionId ? binding.sessionId.slice(-4) : "----"}) · ${activity} · ${wsLabel}`,
    });

    const [{ items: allSessions }, { items: allWorkspaces }] = await Promise.all([
      this.kap.listSessions({ pageSize: 100, archived: false }).catch(() => ({ items: [] as Session[] })),
      this.kap.listWorkspaces().catch(() => ({ items: [] })),
    ]);

    // 工作区下拉：直接来自 KAP 工作区列表（按 root 去重、优先 managed 桌面正式项目），末项固定为新建入口
    const wsMap = new Map<string, { root: string; label: string; kind: string }>();
    for (const w of allWorkspaces) {
      if (!w.root) continue;
      if (Array.isArray(w.visibility) && !w.visibility.includes("desktop")) continue;
      const root = normalizeRoot(w.root);
      const key = root.toLowerCase();
      const prev = wsMap.get(key);
      if (!prev || (prev.kind !== "managed" && w.kind === "managed")) {
        wsMap.set(key, { root, label: (w.name ?? "").trim() || shortName(root), kind: w.kind });
      }
    }
    if (workspaceRoot && !wsMap.has(normalizeRoot(workspaceRoot).toLowerCase())) {
      const root = normalizeRoot(workspaceRoot);
      wsMap.set(root.toLowerCase(), { root, label: shortName(root), kind: "current" });
    }

    const entries = [...wsMap.values()];
    const labelCounts = new Map<string, number>();
    for (const e of entries) {
      const k = e.label.toLowerCase();
      labelCounts.set(k, (labelCounts.get(k) ?? 0) + 1);
    }
    const wsOptions = entries.map((e) => {
      const parent = path.posix.basename(path.posix.dirname(e.root));
      const label = (labelCounts.get(e.label.toLowerCase()) ?? 0) > 1 && parent
        ? `${e.label}（${parent}）`
        : e.label;
      return { text: plain(label.slice(0, 28)), value: e.root };
    });
    wsOptions.push({ text: plain("＋ 新建工作区"), value: NEW_WS_VALUE });

    const currentWsOption = wsOptions.find((o) => o.value !== NEW_WS_VALUE && samePath(o.value, workspaceRoot));
    elements.push({
      tag: "select_static",
      width: "fill",
      placeholder: plain(`工作区：${wsLabel}`),
      ...(currentWsOption ? { initial_option: currentWsOption.value } : {}),
      behaviors: [{ type: "callback", value: { a: "switch_ws" } }],
      options: wsOptions,
    });

    // 会话下拉：只列当前工作区的会话，底部放重命名与新建动作项
    const sessionsHere = allSessions
      .filter((s) => samePath(s.workspace_root || s.cwd || "", workspaceRoot))
      .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));

    const sessionOptions = sessionsHere.slice(0, 40).map((s) => ({
      text: plain(`${sessionName(s)} · #${s.id.slice(-4)}`.slice(0, 40)),
      value: s.id,
    }));
    if (binding?.sessionId) {
      sessionOptions.push({ text: plain("✎ 重命名当前会话"), value: RENAME_SESSION_VALUE });
    }
    sessionOptions.push({ text: plain("＋ 新建会话"), value: NEW_SESSION_VALUE });

    const hasCurrentSession = sessionOptions.some((o) => o.value === binding?.sessionId);
    elements.push({
      tag: "select_static",
      width: "fill",
      placeholder: plain(`会话：${currentName.slice(0, 18)}`),
      ...(binding?.sessionId && hasCurrentSession ? { initial_option: binding.sessionId } : {}),
      behaviors: [{ type: "callback", value: { a: "switch_session" } }],
      options: sessionOptions,
    });

    // 模型 / 思考（模型下拉值直接用 m.model；思考档位按模型 support_efforts 精确列出）
    const modelOptions = models.slice(0, 20).map((m) => ({
      text: plain((m.display_name || m.model).slice(0, 24)),
      value: m.model,
    }));
    const tOptions = thinkingOptions(currentModelInfo, currentThinking);
    elements.push(
      cols([
        {
          tag: "select_static",
          placeholder: plain(`模型：${currentModelInfo?.display_name ?? currentModelId ?? "默认"}`),
          ...(currentModelId && modelOptions.some((o) => o.value === currentModelId)
            ? { initial_option: currentModelId }
            : {}),
          behaviors: [{ type: "callback", value: { a: "set_model" } }],
          options: modelOptions,
        },
        {
          tag: "select_static",
          placeholder: plain(`思考：${currentThinking || "默认"}`),
          ...(currentThinking && tOptions.some((o) => o.value === currentThinking)
            ? { initial_option: currentThinking }
            : {}),
          behaviors: [{ type: "callback", value: { a: "set_thinking" } }],
          options: tOptions,
        },
      ]),
    );

    // 权限 / 停止
    elements.push(
      cols([
        {
          tag: "select_static",
          placeholder: plain(`权限：${currentPerm}`),
          initial_option: currentPerm,
          behaviors: [{ type: "callback", value: { a: "set_perm" } }],
          options: [
            { text: plain("始终询问"), value: "manual" },
            { text: plain("必要时询问"), value: "auto" },
            { text: plain("完全自动"), value: "yolo" },
          ],
        },
        {
          tag: "button",
          text: plain("停止当前任务"),
          type: "danger",
          width: "fill",
          behaviors: [{ type: "callback", value: { a: "stop_task" } }],
        },
      ]),
    );

    return {
      schema: "2.0",
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: plain("Kimi 控制台"),
        template: "blue",
      },
      body: { elements },
    };
  }
}
