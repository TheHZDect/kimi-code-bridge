import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { loadConfig, resolveDataDir } from "./config.js";
import { discoverKimiServer } from "./kap/discovery.js";
import { KapClient } from "./kap/client.js";
import { KapWs } from "./kap/ws.js";
import { FeishuChannel } from "./feishu/channel.js";
import { FeishuApi } from "./feishu/api.js";
import { QQApi } from "./qq/api.js";
import { QQChannel } from "./qq/channel.js";
import { QqPanelMenu } from "./qq/panelMenu.js";
import { SessionMap } from "./bridge/sessionMap.js";
import { Router } from "./bridge/router.js";
import { ConsoleCardManager } from "./bridge/consoleCard.js";
import { ApprovalCardManager } from "./bridge/approvalCard.js";
import { TextConsoleController } from "./bridge/textConsole.js";
import { TextApprovalController } from "./bridge/textApproval.js";
import pkg from "../package.json" with { type: "json" };

const VERSION = pkg.version;

function listenLocal(server: ReturnType<typeof createServer>, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      if (err.code === "EADDRINUSE") {
        console.log(`[bridge] 端口 ${port} 已有桥接实例监听，本实例直接退出（避免多实例抢消息）`);
        resolve(false);
      } else {
        rejectError(err);
      }
    };
    const rejectError = (err: Error): void => {
      console.error("[bridge] 守护端口监听失败:", err.message);
      resolve(false);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve(true);
    });
  });
}

async function main(): Promise<void> {
  const config = loadConfig(process.env.KIMI_BRIDGE_CONFIG || undefined);
  const dataDir = config.dataDir || resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  const port = Number(process.env.KIMI_BRIDGE_PORT || config.bridge.daemonPort || 17891);
  const touchFile = join(dataDir, "heartbeat.touch");
  const pidFile = join(dataDir, "daemon.pid");

  let lastTouchAt = Date.now();
  const touchMtime = (): number => {
    try {
      return statSync(touchFile).mtimeMs;
    } catch {
      return 0;
    }
  };

  let closing = false;
  const activeRouters: Router[] = [];
  const stoppers: Array<() => void> = [];
  const startedChannels: string[] = [];

  const ctrl = createServer((req, res) => {
    const url = req.url?.split("?")[0] ?? "";
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (req.method === "GET" && url === "/health") {
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          version: VERSION,
          port,
          dataDir,
          channels: [...startedChannels],
        }),
      );
      return;
    }
    if (req.method === "POST" && url === "/touch") {
      lastTouchAt = Date.now();
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && url === "/shutdown") {
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => void shutdown(0), 150);
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });

  if (!(await listenLocal(ctrl, port))) {
    process.exit(0);
  }

  writeFileSync(pidFile, String(process.pid));
  lastTouchAt = Math.max(lastTouchAt, touchMtime());

  const server = await discoverKimiServer();
  console.log(`[kimi] 已连接本地服务 ${server.origin}`);

  const kap = new KapClient(server);
  const kapWs = new KapWs(kap);
  kapWs.on("error", (err) => console.warn("[kimi] WS 错误（将自动重连）", err instanceof Error ? err.message : err));
  kapWs.start();
  kapWs.on("reconnecting", (info) => console.warn("[kimi] WS 重连中", info));

  const sessionMap = new SessionMap(join(dataDir, "state.json"));

  if (config.feishu) {
    const feishuApi = new FeishuApi(config.feishu.appId, config.feishu.appSecret);
    const consoleCard = new ConsoleCardManager(
      kap,
      feishuApi,
      sessionMap,
      config.bridge.permissionMode,
      config.bridge.defaultWorkspace,
      join(dataDir, "console_handles.json"),
    );
    const approvalCard = new ApprovalCardManager(kap, feishuApi);
    const router = new Router({
      kap,
      kapWs,
      feishu: feishuApi,
      sessionMap,
      consoleCard,
      approvalCard,
      defaultWorkspace: config.bridge.defaultWorkspace,
      permissionMode: config.bridge.permissionMode,
      speech: config.bridge.speech,
      queueFilePath: join(dataDir, "queue.json"),
    });
    activeRouters.push(router);

    const channel = new FeishuChannel(config.feishu.appId, config.feishu.appSecret);
    channel.on("message", (msg) => {
      void router.handle(msg).catch((err) => console.error("[bridge] 处理飞书消息失败", err));
    });
    channel.on("cardAction", (action) => {
      const detail: Record<string, unknown> = { value: action.value };
      if (action.option) detail.option = action.option;
      if (action.formValue && Object.keys(action.formValue).length > 0) detail.form = action.formValue;
      console.log(`[feishu] 卡片回调 ${action.messageId} ${JSON.stringify(detail)}`);
      void router.handleCardAction(action);
    });
    channel.on("error", (err) => console.error("[feishu] 通道错误", err));
    channel.start();
    stoppers.push(() => channel.stop());
    startedChannels.push("feishu");
    console.log(`[feishu] 长连接已启动（pid=${process.pid}，端口 ${port}），等待消息…`);
  }

  if (config.qq) {
    const qqApi = new QQApi(config.qq.appId, config.qq.appSecret, {
      sandbox: config.qq.sandbox,
      apiBaseUrl: config.qq.apiBaseUrl,
    });
    const qqConsole = new TextConsoleController(
      kap,
      qqApi,
      sessionMap,
      config.bridge.permissionMode,
      config.bridge.defaultWorkspace,
    );
    const qqApproval = new TextApprovalController(kap, qqApi);
    const qqPanel = new QqPanelMenu(
      qqApi,
      kap,
      qqConsole,
      config.bridge.defaultWorkspace,
      join(dataDir, "qq_panel_map.json"),
    );
    qqConsole.hooks = {
      onListShown: (kind, msg, items) => qqPanel.onListShown(kind, msg, items),
      onCustomText: (msg, text) => qqPanel.handleText(msg, text),
    };
    const router = new Router({
      kap,
      kapWs,
      feishu: qqApi,
      sessionMap,
      consoleCard: qqConsole,
      approvalCard: qqApproval,
      defaultWorkspace: config.bridge.defaultWorkspace,
      permissionMode: config.bridge.permissionMode,
      speech: config.bridge.speech,
      queueFilePath: join(dataDir, "queue.qq.json"),
    });
    activeRouters.push(router);

    const channel = new QQChannel(qqApi, {
      allowedUsers: config.qq.allowedUsers,
      ownerFile: join(dataDir, "qq_owner.json"),
      dailyQuota: config.qq.dailyQuota,
      quotaFile: join(dataDir, "qq_quota.json"),
    });
    channel.on("message", (msg) => {
      void router.handle(msg).catch((err) => console.error("[bridge] 处理 QQ 消息失败", err));
    });
    channel.on("error", (err) => console.warn("[qq] 通道连接异常（将自动重连）", err instanceof Error ? err.message : err));
    channel.start();
    setTimeout(() => qqPanel.warmup(sessionMap), 5000).unref();
    stoppers.push(() => {
      channel.stop();
      qqApi.stop();
    });
    startedChannels.push("qq");
    console.log(`[qq] 网关长连接已启动（pid=${process.pid}，端口 ${port}），等待消息…`);
  }

  const idleExitMs = Number(process.env.KIMI_BRIDGE_IDLE_EXIT_MS ?? 0);
  const watchdog = idleExitMs > 0
    ? setInterval(() => {
        if (closing) return;
        const lastSeen = Math.max(lastTouchAt, touchMtime());
        const busy = activeRouters.some((r) => r.isBusy());
        if (Date.now() - lastSeen > idleExitMs && !busy) {
          console.log(`[bridge] 超过 ${Math.round(idleExitMs / 60_000)} 分钟无会话心跳且无任务运行，自动退出`);
          void shutdown(0);
        }
      }, 15_000)
    : null;
  watchdog?.unref();

  async function shutdown(code: number): Promise<void> {
    if (closing) return;
    closing = true;
    if (watchdog) clearInterval(watchdog);
    try {
      for (const stop of stoppers) stop();
      kapWs.stop();
      ctrl.close();
    } catch {
      // 忽略关闭异常
    }
    try {
      if (existsSync(pidFile) && readFileSync(pidFile, "utf8") === String(process.pid)) rmSync(pidFile);
    } catch {
      // 忽略清理失败
    }
    setTimeout(() => process.exit(code), 300).unref();
  }

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
}

process.on("unhandledRejection", (reason) => {
  console.error("[bridge] 未处理的 Promise 异常（不退出进程）:", reason);
});

main().catch((err) => {
  console.error("启动失败:", err instanceof Error ? err.message : err);
  process.exit(1);
});
