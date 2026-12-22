import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface SpeechConfig {
  /** auto = 先试飞书 ASR 再试 OpenAI 兼容接口；feishu = 只用飞书 ASR；openai = 只用外部 STT；off = 关闭 */
  provider: "auto" | "feishu" | "openai" | "off";
  baseUrl: string;
  apiKey: string;
  model: string;
  language: string;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
}

export interface QQConfig {
  appId: string;
  appSecret: string;
  /** true 时使用 QQ 沙箱 REST 域名 https://sandbox.api.sgroup.qq.com */
  sandbox?: boolean;
  apiBaseUrl?: string;
  /** 可选：允许使用机器人的 QQ openid 白名单；不填则自动绑定首位私聊用户为机主 */
  allowedUsers?: string[];
  /** 可选：非机主的授权用户每天最多可发起的对话消息条数（默认 0=不限；机主与纯查询斜杠指令不受限） */
  dailyQuota?: number;
}

export interface BridgeConfig {
  feishu?: FeishuCredentials;
  qq?: QQConfig;
  bridge: {
    defaultWorkspace?: string;
    permissionMode: "manual" | "auto" | "yolo";
    replyStreaming: boolean;
    daemonPort?: number;
    speech?: Partial<SpeechConfig>;
  };
}

export type ResolvedBridgeConfig = Omit<
  BridgeConfig["bridge"],
  "speech" | "daemonPort" | "defaultWorkspace"
> & {
  defaultWorkspace: string;
  speech: SpeechConfig;
  daemonPort: number;
};

export function resolveKimiHome(): string {
  return process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
}

export function resolveDataDir(): string {
  return process.env.KIMI_BRIDGE_DATA_DIR || join(resolveKimiHome(), "kimi-code-bridge");
}

/**
 * 读取配置。默认从 ~/.kimi-code/kimi-code-bridge/config.json 读取（插件升级覆盖托管目录也不丢配置）。
 * 首次运行若新目录无配置但当前工作目录下存在旧版 ./data/config.json，则自动迁移配置与状态文件。
 */
export function loadConfig(
  configPath = join(resolveDataDir(), "config.json"),
): {
  dataDir: string;
  configPath: string;
  feishu?: FeishuCredentials;
  qq?: QQConfig;
  bridge: ResolvedBridgeConfig;
} {
  const dataDir = dirname(configPath);
  mkdirSync(dataDir, { recursive: true });

  const legacyDir = join(process.cwd(), "data");
  const legacyConfig = join(legacyDir, "config.json");
  if (!existsSync(configPath) && existsSync(legacyConfig) && resolve(legacyConfig) !== resolve(configPath)) {
    for (const name of ["config.json", "state.json", "queue.json", "console_handles.json"]) {
      const from = join(legacyDir, name);
      if (existsSync(from)) copyFileSync(from, join(dataDir, name));
    }
    console.log(`[bridge] 已将旧配置与状态迁移到 ${dataDir}`);
  }

  if (!existsSync(configPath)) {
    throw new Error(
      `缺少配置文件 ${configPath}。请创建该 JSON 文件，填入 feishu.appId/appSecret 或 qq.appId/appSecret（其余字段可选），或让 Kimi 使用 kimi-code-bridge-setup 技能协助配置。`,
    );
  }

  const raw = JSON.parse(readFileSync(configPath, "utf8")) as BridgeConfig;
  if (raw.feishu && (!raw.feishu.appId || !raw.feishu.appSecret)) {
    throw new Error(`config.json 的 feishu 配置不完整，需同时提供 appId 与 appSecret: ${configPath}`);
  }
  if (raw.qq && (!raw.qq.appId || !raw.qq.appSecret)) {
    throw new Error(`config.json 的 qq 配置不完整，需同时提供 appId 与 appSecret: ${configPath}`);
  }
  const feishu = raw.feishu?.appId && raw.feishu?.appSecret ? raw.feishu : undefined;
  const qq = raw.qq?.appId && raw.qq?.appSecret ? raw.qq : undefined;
  if (!feishu && !qq) {
    throw new Error(`config.json 至少需要配置一组凭证：feishu.appId/appSecret 或 qq.appId/appSecret: ${configPath}`);
  }
  const speech: SpeechConfig = {
    provider: raw.bridge?.speech?.provider ?? "auto",
    baseUrl: raw.bridge?.speech?.baseUrl ?? "",
    apiKey: raw.bridge?.speech?.apiKey ?? "",
    model: raw.bridge?.speech?.model ?? "",
    language: raw.bridge?.speech?.language ?? "zh",
  };
  const rawWs = (raw.bridge?.defaultWorkspace ?? "").trim();
  const defaultWorkspace = rawWs ? (isAbsolute(rawWs) ? rawWs : resolve(dataDir, rawWs)) : "";

  return {
    dataDir,
    configPath,
    ...(feishu ? { feishu } : {}),
    ...(qq ? { qq } : {}),
    bridge: {
      defaultWorkspace,
      permissionMode: raw.bridge?.permissionMode ?? "auto",
      replyStreaming: raw.bridge?.replyStreaming ?? true,
      daemonPort: raw.bridge?.daemonPort ?? 17891,
      speech,
    },
  };
}
