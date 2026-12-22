import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface KimiServerRef {
  origin: string;
  token: string;
}

interface InstanceInfo {
  pid: number;
  host: string;
  port: number;
  started_at?: number;
  product?: string;
}

function kimiHome(): string {
  return process.env.KIMI_CODE_HOME ?? join(homedir(), ".kimi-code");
}

/**
 * 发现本机正在运行的 Kimi Code 服务（桌面版优先，其次 CLI web），
 * 逻辑与 KAP kap.md §1 一致：桌面版实例优先、按 started_at 倒序探测。
 */
export async function discoverKimiServer(timeoutMs = 3000): Promise<KimiServerRef> {
  const home = kimiHome();
  const tokenPath = join(home, "server.token");
  if (!existsSync(tokenPath)) {
    throw new Error(`未找到 ${tokenPath}，请先登录并启动 Kimi Code 桌面版或 kimi web`);
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  const instancesDir = join(home, "server", "instances");
  const instanceFiles = existsSync(instancesDir) ? readdirSync(instancesDir) : [];
  const instances: InstanceInfo[] = instanceFiles
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(instancesDir, f), "utf8")) as InstanceInfo];
      } catch {
        return []; // 空文件/损坏的实例记录直接跳过
      }
    })
    .filter((i) => i.port > 0)
    .sort((a, b) => {
      const rank = (i: InstanceInfo) => (i.product === "kimi-code-desktop" ? 0 : 1);
      return rank(a) - rank(b) || (b.started_at ?? 0) - (a.started_at ?? 0);
    });

  for (const inst of instances) {
    const host = inst.host === "0.0.0.0" ? "127.0.0.1" : inst.host;
    const origin = `http://${host}:${inst.port}`;
    try {
      const res = await fetch(`${origin}/api/v1/kap.md`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { origin, token };
    } catch {
      // 探测下一个实例
    }
  }
  throw new Error("没有找到可用的 Kimi Code 本地服务（桌面版或 kimi web）");
}
