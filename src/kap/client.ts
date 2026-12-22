import { discoverKimiServer, type KimiServerRef } from "./discovery.js";

/** KAP REST 返回的统一信封 */
export interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
  request_id?: string;
}

export interface Session {
  id: string;
  workspace_id: string;
  workspace_root?: string;
  cwd?: string;
  title?: string;
  activity: "idle" | "turn" | "background";
  pending_interaction?: "none" | "approval" | "question";
  last_turn_outcome?: "completed" | "interrupted" | "failed";
  last_prompt?: string;
  archived?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface Workspace {
  id: string;
  root: string;
  name?: string;
  kind: "managed" | "implicit";
  visibility?: string[];
  last_opened_at?: string;
}

export interface TurnItem {
  type:
    | "user_message"
    | "assistant_message"
    | "reasoning"
    | "tool_call"
    | "notification"
    | "system";
  text?: string;
  name?: string;
  stage?: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

export interface Turn {
  turn_id: string;
  ordinal: number;
  status: "running" | "ended";
  outcome?: "completed" | "interrupted" | "failed";
  items: TurnItem[];
}

export interface Interaction {
  interaction_id: string;
  kind: "approval" | "question";
  status?: "pending" | "ended";
  request: {
    tool_name?: string;
    action?: string;
    tool_input_display?: unknown;
    expires_at?: string;
    questions?: Array<{
      id: string;
      text?: string;
      options?: Array<{ id: string; label: string; description?: string }>;
    }>;
  };
}

export type PermissionMode = "manual" | "auto" | "yolo";

export interface ModelInfo {
  provider: string;
  model: string;
  display_name?: string;
  capabilities?: string[];
  support_efforts?: string[];
  default_effort?: string;
}

export type PromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { kind: "file"; file_id: string }; name?: string }
  | { type: "video"; source: { kind: "file"; file_id: string }; name?: string }
  | { type: "file"; file_id: string; name?: string; media_type?: string; size?: number };

export interface AgentState {
  status?: string;
  model?: string;
  thinking?: string;
  permission_mode?: PermissionMode;
  plan_mode?: boolean;
}

export class KapClient {
  constructor(private server: KimiServerRef) {}

  get origin(): string {
    return this.server.origin;
  }

  /** 桌面版重启换端口后重新探测 KAP 服务；返回 origin 是否发生变化 */
  async refreshServer(): Promise<boolean> {
    const fresh = await discoverKimiServer();
    const changed = fresh.origin !== this.server.origin;
    this.server = fresh;
    return changed;
  }

  private async doFetch(url: string, init: RequestInit, timeoutMs = 60_000): Promise<Response> {
    const run = (): Promise<Response> => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    try {
      return await run();
    } catch (err) {
      const changed = await this.refreshServer().catch(() => false);
      if (!changed) throw err;
      const retryUrl = url.replace(/^http:\/\/[^/]+/, this.server.origin);
      url = retryUrl;
      return run();
    }
  }

  private async req<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 65_000,
  ): Promise<T> {
    const res = await this.doFetch(`${this.server.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.server.token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, timeoutMs);
    if (!res.ok) {
      throw new Error(`KAP ${method} ${path} -> HTTP ${res.status}: ${await res.text()}`);
    }
    const env = (await res.json()) as Envelope<T>;
    if (env.code !== 0) {
      throw new Error(`KAP ${method} ${path} -> code ${env.code}: ${env.msg}`);
    }
    return env.data;
  }

  get wsUrl(): string {
    return `${this.server.origin.replace(/^http/, "ws")}/api/v1/ws`;
  }

  get token(): string {
    return this.server.token;
  }

  listWorkspaces(): Promise<{ items: Workspace[] }> {
    return this.req("GET", "/api/v1/workspaces");
  }

  createWorkspace(input: {
    root: string;
    name?: string;
    idempotency_key?: string;
  }): Promise<Workspace> {
    return this.req("POST", "/api/v1/workspaces", input);
  }

  createSession(input: {
    workspaceId?: string;
    workspaceRoot?: string;
    title?: string;
    agentConfig?: {
      permission_mode?: PermissionMode;
      model?: string;
      thinking?: string;
      plan_mode?: boolean;
    };
  }): Promise<Session> {
    return this.req("POST", "/api/v1/sessions", {
      ...(input.workspaceId ? { workspace_id: input.workspaceId } : {}),
      ...(input.workspaceRoot ? { workspace_root: input.workspaceRoot } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.agentConfig ? { agent_config: input.agentConfig } : {}),
    });
  }

  getSession(sessionId: string): Promise<Session> {
    return this.req("GET", `/api/v1/sessions/${sessionId}`);
  }

  listSessions(query?: {
    workspaceId?: string;
    query?: string;
    pageSize?: number;
    archived?: boolean;
  }): Promise<{ items: Session[]; next_page_token?: string }> {
    const p = new URLSearchParams();
    if (query?.workspaceId) p.set("workspace_id", query.workspaceId);
    if (query?.query) p.set("query", query.query);
    if (query?.archived !== undefined) p.set("archived", String(query.archived));
    p.set("page_size", String(query?.pageSize ?? 50));
    return this.req("GET", `/api/v1/sessions?${p.toString()}`);
  }

  /** 推荐用 PUT：幂等，重试不会重复发；返回 accepted_as 和 turn_id */
  submitPrompt(
    sessionId: string,
    promptId: string,
    content: string | PromptContentBlock[],
    delivery?: "queue" | "steer",
  ): Promise<{ prompt_id?: string; accepted_as: "turn" | "steer" | "queue"; turn_id?: string }> {
    const blocks: PromptContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;
    return this.req("PUT", `/api/v1/sessions/${sessionId}/prompts/${encodeURIComponent(promptId)}`, {
      content: blocks,
      ...(delivery ? { delivery } : {}),
    });
  }

  async uploadFile(
    data: Uint8Array,
    name: string,
    mediaType: string,
  ): Promise<{ id: string; name: string; media_type: string; size: number }> {
    const fd = new FormData();
    const copy = new Uint8Array(data);
    fd.append("file", new Blob([copy], { type: mediaType || "application/octet-stream" }), name);
    if (name) fd.append("name", name);
    const res = await this.doFetch(`${this.server.origin}/api/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.server.token}` },
      body: fd,
    });
    if (!res.ok) {
      throw new Error(`KAP POST /api/v1/files -> HTTP ${res.status}: ${await res.text()}`);
    }
    const env = (await res.json()) as Envelope<{
      id: string;
      name: string;
      media_type: string;
      size: number;
    }>;
    if (env.code !== 0) {
      throw new Error(`KAP uploadFile -> code ${env.code}: ${env.msg}`);
    }
    return env.data;
  }

  /** 阻塞等待会话离开 turn、出现待处理交互或超时 */
  wait(sessionId: string, timeoutMs = 15_000): Promise<{
    session: Session;
    pending_interactions: Array<{ interaction_id: string }>;
    timed_out: boolean;
  }> {
    return this.req(
      "POST",
      `/api/v1/sessions/${sessionId}:wait`,
      { timeout_ms: timeoutMs },
      timeoutMs + 10_000,
    );
  }

  listTurns(sessionId: string, pageSize = 10): Promise<{ turns: Turn[] }> {
    return this.req(
      "GET",
      `/api/v1/sessions/${sessionId}/agents/main/turns?page_size=${pageSize}`,
    );
  }

  listInteractions(sessionId: string): Promise<{ items: Interaction[] }> {
    return this.req("GET", `/api/v1/sessions/${sessionId}/interactions`);
  }

  answerApproval(
    sessionId: string,
    interactionId: string,
    decision: "approved" | "rejected" | "cancelled",
    feedback?: string,
    scope?: "session",
  ): Promise<unknown> {
    return this.req(
      "POST",
      `/api/v1/sessions/${sessionId}/interactions/${interactionId}`,
      {
        kind: "approval",
        decision,
        ...(scope ? { scope } : {}),
        ...(feedback ? { feedback } : {}),
      },
    );
  }

  answerQuestion(
    sessionId: string,
    interactionId: string,
    answers: Record<string, unknown>,
  ): Promise<unknown> {
    return this.req(
      "POST",
      `/api/v1/sessions/${sessionId}/interactions/${interactionId}`,
      { kind: "question", answers },
    );
  }

  cancel(sessionId: string): Promise<unknown> {
    return this.req("POST", `/api/v1/sessions/${sessionId}:cancel`, {});
  }

  generateTitle(sessionId: string): Promise<unknown> {
    return this.req("POST", `/api/v1/sessions/${sessionId}/title/generate`, {});
  }

  renameSession(sessionId: string, title: string): Promise<unknown> {
    return this.req("POST", `/api/v1/sessions/${sessionId}/profile`, { title });
  }

  updateProfile(
    sessionId: string,
    agentConfig: { model?: string; thinking?: string; permission_mode?: PermissionMode },
  ): Promise<{ session: Session; agent: AgentState }> {
    return this.req("POST", `/api/v1/sessions/${sessionId}/profile`, {
      agent_config: agentConfig,
    });
  }

  async getAgentState(sessionId: string): Promise<AgentState> {
    const data = await this.req<{ agent?: AgentState }>(
      "POST",
      `/api/v1/sessions/${sessionId}/profile`,
      {},
    );
    return data.agent ?? {};
  }

  listModels(): Promise<{ items: ModelInfo[] }> {
    return this.req("GET", "/api/v1/models");
  }
}
