import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AgentState, KapClient, ModelInfo, PermissionMode } from "../kap/client.js";
import type { CardJson, FeishuApi } from "../feishu/api.js";
import type { CardAction, InboundMessage } from "../feishu/channel.js";
import { SessionMap, type ConversationBinding } from "./sessionMap.js";

interface ConsoleHandle {
  messageId: string;
  cardId: string;
  sequence: number;
  contextKey: string;
  workspaceRoot: string; // 卡片当前浏览的工作区
  chatId: string;
  chatType: "p2p" | "group";
}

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
 * 控制台卡片：工作区下拉 + 会话下拉 + 重命名一行表单 + 模型/思考/权限下拉。
 * 模型/思考/权限始终回显 KAP 实时 agent 状态，思考档位按当前模型 support_efforts 精确列出。
 */
export class ConsoleCardManager {
  private readonly handles = new Map<string, ConsoleHandle>();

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

  async open(msg: InboundMessage): Promise<void> {
    const contextKey = SessionMap.conversationKey(msg);
    const binding = this.sessionMap.get(contextKey);
    const workspaceRoot = binding?.workspaceRoot ?? this.defaultWorkspace;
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
    const title = newTitle.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!binding || !title) return false;
    await this.kap.renameSession(binding.sessionId, title);
    binding.title = title;
    this.sessionMap.saveAll();
    return true;
  }

  async handleAction(action: CardAction): Promise<void> {
    const handle = this.handles.get(action.messageId);
    if (!handle) {
      console.warn("[console] 未找到对应的控制台卡片句柄（可能重启过），忽略回调");
      return;
    }
    const rawValue = (action.value ?? {}) as Record<string, unknown>;
    const fv = action.formValue ?? {};
    const act = String(rawValue.a ?? ("title" in fv ? "rename_session" : ""));
    const optionValue =
      (typeof rawValue.value === "string" ? rawValue.value : undefined) ?? action.option ?? "";

    const contextKey = handle.contextKey;

    try {
      const binding = this.sessionMap.get(contextKey);

      switch (act) {
        case "switch_ws": {
          if (!optionValue) break;
          handle.workspaceRoot = optionValue;
          break;
        }
        case "switch_session": {
          const sid = String(optionValue || rawValue.sid || "");
          if (!sid) break;
          const session = await this.kap.getSession(sid).catch(() => null);
          if (!session) break;
          const wsRoot = session.workspace_root ?? session.cwd ?? handle.workspaceRoot;
          handle.workspaceRoot = wsRoot;
          this.sessionMap.bind(contextKey, {
            sessionId: session.id,
            workspaceRoot: wsRoot,
            title: sessionName(session),
          });
          break;
        }
        case "rename_session": {
          const fv = action.formValue ?? {};
          const ok = await this.renameCurrent(contextKey, String(fv.title ?? "")).catch(() => false);
          void ok;
          break;
        }
        case "new_session": {
          const wsRoot = handle.workspaceRoot || this.defaultWorkspace;
          const session = await this.kap.createSession({
            workspaceRoot: wsRoot,
            title: `会话 ${new Date().toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })}`,
            agentConfig: { permission_mode: binding?.permissionMode ?? this.defaultPermissionMode },
          });
          this.sessionMap.bind(contextKey, {
            sessionId: session.id,
            workspaceRoot: wsRoot,
            title: session.title ?? "新会话",
          });
          break;
        }
        case "set_model": {
          if (!binding || !optionValue) break;
          const { items: models } = await this.kap.listModels().catch(() => ({ items: [] }));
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
          const { items: models } = await this.kap.listModels().catch(() => ({ items: [] }));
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
      await this.refresh(handle);
    }
  }

  private syncBinding(binding: ConversationBinding, agent: AgentState): void {
    if (agent.model) binding.model = agent.model;
    if (agent.thinking) binding.thinking = agent.thinking;
    if (agent.permission_mode) binding.permissionMode = agent.permission_mode;
    this.sessionMap.saveAll();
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

  private async buildCard(contextKey: string, workspaceRoot: string): Promise<CardJson> {
    const binding = this.sessionMap.get(contextKey);
    const elements: Record<string, unknown>[] = [];

    let activity = "空闲";
    let currentName = binding ? sessionName(binding) : "未绑定";
    let agent: AgentState = {};
    if (binding) {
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

    elements.push({
      tag: "markdown",
      content: `**${currentName}** (${binding ? binding.sessionId.slice(-4) : "----"}) · ${activity} · ${shortName(workspaceRoot)}`,
    });

    // 工作区下拉（按 root 去重）
    const { items: allSessions } = await this.kap
      .listSessions({ pageSize: 100, archived: false })
      .catch(() => ({ items: [] }));
    const roots = new Map<string, string>();
    for (const s of allSessions) {
      const root = (s.workspace_root || s.cwd || "").replace(/[\\/]+$/, "");
      if (root) roots.set(root.toLowerCase(), root);
    }
    roots.set(workspaceRoot.toLowerCase(), workspaceRoot);

    const wsOptions = [...roots.values()].map((r) => ({
      text: plain(shortName(r).slice(0, 24)),
      value: r,
    }));
    elements.push({
      tag: "select_static",
      width: "fill",
      placeholder: plain(`工作区：${shortName(workspaceRoot)}`),
      ...(wsOptions.some((o) => o.value === workspaceRoot) ? { initial_option: workspaceRoot } : {}),
      behaviors: [{ type: "callback", value: { a: "switch_ws" } }],
      options: wsOptions,
    });

    // 当前所选工作区下的会话下拉
    const sessionsHere = allSessions
      .filter((s) => (s.workspace_root || s.cwd || "").replace(/[\\/]+$/, "").toLowerCase() === workspaceRoot.toLowerCase())
      .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));

    const sessionOptions = sessionsHere.slice(0, 40).map((s) => ({
      text: plain(`${sessionName(s)} · #${s.id.slice(-4)}`.slice(0, 40)),
      value: s.id,
    }));
    elements.push({
      tag: "select_static",
      width: "fill",
      placeholder: plain(`会话：${currentName.slice(0, 18)}`),
      ...(binding && sessionOptions.some((o) => o.value === binding.sessionId)
        ? { initial_option: binding.sessionId }
        : {}),
      behaviors: [{ type: "callback", value: { a: "switch_session" } }],
      options: sessionOptions.length > 0 ? sessionOptions : [{ text: plain("（无会话）"), value: "" }],
    });

    elements.push({
      tag: "button",
      text: plain("＋ 在此工作区新建会话"),
      type: "default",
      width: "fill",
      behaviors: [{ type: "callback", value: { a: "new_session" } }],
    });

    // 重命名：一行（输入框 + 小号改名按钮）
    elements.push({
      tag: "form",
      name: "rename_form",
      elements: [
        cols(
          [
            {
              tag: "input",
              name: "title",
              width: "fill",
              required: true,
              max_length: 60,
              placeholder: plain("新会话名称"),
            },
            {
              tag: "button",
              text: plain("改名"),
              type: "primary",
              size: "small",
              width: "fill",
              form_action_type: "submit",
              name: "rename_submit_btn",
              value: { a: "rename_session" },
            },
          ],
          [3, 1],
        ),
      ],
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
