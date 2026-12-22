import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { KapClient } from "./client.js";

/** WS 下行帧（kap.md §4 与 asyncapi.json 的子集，按需扩展字段） */
export interface WsFrame {
  type: string;
  request_id?: string;
  session_id?: string;
  agent_id?: string;
  turn_id?: string;
  item_id?: string;
  field?: string;
  delta?: string;
  status?: string;
  kind?: string;
  interaction_id?: string;
  request?: unknown;
  response?: unknown;
  outcome?: string;
  error?: { code?: number; message?: string };
  [key: string]: unknown;
}

export type KapWsEvent = { sessionId: string; frame: WsFrame };

/**
 * Kimi KAP WebSocket 客户端。
 * 协议要求（asyncapi ping 定义）：服务端每 10s 发 ping，客户端回 pong；
 * 20s 无客户端数据服务端会断开，客户端 25s 收不到任何帧应重连。
 */
export class KapWs extends EventEmitter {
  private ws: WebSocket | null = null;
  private readonly subscriptions = new Map<string, number>(); // sessionId -> refCount
  private seq = 0;
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastFrameAt = 0;

  constructor(private readonly kap: KapClient) {
    super();
    this.setMaxListeners(100);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.close();
    this.ws = null;
  }

  subscribe(sessionId: string): void {
    const count = (this.subscriptions.get(sessionId) ?? 0) + 1;
    this.subscriptions.set(sessionId, count);
    if (this.isOpen()) this.sendSubscribe(sessionId);
  }

  unsubscribe(sessionId: string): void {
    const count = (this.subscriptions.get(sessionId) ?? 0) - 1;
    if (count <= 0) this.subscriptions.delete(sessionId);
    else this.subscriptions.set(sessionId, count);
  }

  private isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private connect(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    const ws = new WebSocket(this.kap.wsUrl, {
      headers: { Authorization: `Bearer ${this.kap.token}` },
    });
    this.ws = ws;
    this.lastFrameAt = Date.now();

    ws.on("open", () => {
      this.reconnectAttempt = 0;
      for (const sessionId of this.subscriptions.keys()) this.sendSubscribe(sessionId);
      this.emit("open");
    });

    ws.on("message", (raw: WebSocket.RawData) => {
      this.lastFrameAt = Date.now();
      let frame: WsFrame;
      try {
        frame = JSON.parse(raw.toString()) as WsFrame;
      } catch {
        return;
      }
      if (frame.type === "ping") {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (frame.type === "pong") return;
      if (frame.session_id) {
        this.emit(`session:${frame.session_id}`, { sessionId: frame.session_id, frame });
      }
      this.emit("frame", { sessionId: frame.session_id ?? "", frame });
    });

    ws.on("close", () => this.scheduleReconnect());
    ws.on("error", (err) => this.emit("error", err));

    this.watchdog = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastFrameAt > 25_000) {
        ws.terminate(); // 触发 close -> scheduleReconnect
      }
    }, 5_000);
  }

  private sendSubscribe(sessionId: string): void {
    this.seq += 1;
    this.ws?.send(
      JSON.stringify({
        type: "subscribe",
        request_id: `sub-${this.seq}`,
        session_id: sessionId,
      }),
    );
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.reconnectAttempt += 1;
    const delay = Math.min(1000 * 2 ** (this.reconnectAttempt - 1), 30_000);
    this.reconnectTimer = setTimeout(() => {
      void (async () => {
        // 桌面版重启导致 KAP 端口变化时，重试几次后主动刷新服务地址再重连
        if (this.reconnectAttempt >= 2) {
          await this.kap.refreshServer().catch(() => false);
        }
        if (!this.stopped) this.connect();
      })();
    }, delay);
    this.emit("reconnecting", { attempt: this.reconnectAttempt, delayMs: delay });
  }
}
