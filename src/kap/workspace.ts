import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { KapClient, PermissionMode, Session, Workspace } from "./client.js";

export function normalizeRoot(root: string): string {
  const isUnc = root.trim().replace(/\\/g, "/").startsWith("//");
  let cleaned = root.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:$/.test(cleaned)) return `${cleaned}/`;
  if (isUnc && cleaned.startsWith("/")) cleaned = `/${cleaned}`;
  return cleaned;
}

export function samePath(a: string, b: string): boolean {
  return normalizeRoot(a).toLowerCase() === normalizeRoot(b).toLowerCase();
}

function isDesktopVisible(w: Workspace): boolean {
  return !Array.isArray(w.visibility) || w.visibility.includes("desktop");
}

async function findWorkspaceAtRoot(kap: KapClient, root: string): Promise<Workspace | undefined> {
  const norm = normalizeRoot(root).toLowerCase();
  const { items } = await kap.listWorkspaces().catch(() => ({ items: [] as Workspace[] }));
  return items
    .filter((w) => w.root && normalizeRoot(w.root).toLowerCase() === norm && isDesktopVisible(w))
    .sort((a, b) => (a.kind === "managed" ? 0 : 1) - (b.kind === "managed" ? 0 : 1))[0];
}

/**
 * 按 KAP 规则在目标目录建会话：已有工作区（优先 managed 正式项目）传 workspace_id + 匹配的 workspace_root，
 * 只有全新目录才仅传 workspace_root，避免新建会话落进 implicit 临时工作区而非桌面版项目。
 */
export async function createSessionInRoot(
  kap: KapClient,
  root: string,
  opts: {
    title?: string;
    agentConfig?: {
      permission_mode?: PermissionMode;
      model?: string;
      thinking?: string;
      plan_mode?: boolean;
    };
  } = {},
): Promise<Session> {
  const norm = normalizeRoot(root);
  const existing = await findWorkspaceAtRoot(kap, norm);
  if (existing) {
    return kap.createSession({
      workspaceId: existing.id,
      workspaceRoot: existing.root,
      ...opts,
    });
  }
  return kap.createSession({ workspaceRoot: norm, ...opts });
}

let cachedAutoDefault: { root: string; at: number } | null = null;

/** 未显式配置 defaultWorkspace 时，取最近使用过的已存在工作区，不再自动造一个隐藏的 ./workspace 目录 */
export async function effectiveDefaultWorkspace(kap: KapClient, configured: string): Promise<string> {
  if (configured.trim()) return normalizeRoot(configured);
  if (cachedAutoDefault && Date.now() - cachedAutoDefault.at < 60_000) return cachedAutoDefault.root;
  const { items } = await kap.listWorkspaces().catch(() => ({ items: [] as Workspace[] }));
  const candidates = items
    .filter((w) => w.root && isDesktopVisible(w) && existsSync(w.root))
    .sort((a, b) => String(b.last_opened_at ?? "").localeCompare(String(a.last_opened_at ?? "")));
  const chosen = candidates.find((w) => w.kind === "managed")?.root ?? candidates[0]?.root ?? process.cwd();
  cachedAutoDefault = { root: normalizeRoot(chosen), at: Date.now() };
  return cachedAutoDefault.root;
}

/** 裸名字建工作区的默认父目录：取当前工作区的父目录（如 D:/AI/workspace → D:/AI） */
export function defaultBaseDirFor(currentRoot: string): string {
  const norm = normalizeRoot(currentRoot || "D:/AI/workspace");
  const parent = path.posix.dirname(norm);
  return parent && parent !== "." ? parent : norm;
}

function assertSafeWorkspaceTarget(target: string): void {
  const norm = normalizeRoot(target);
  const lower = norm.toLowerCase();
  if (!/^[A-Za-z]:\/.+/.test(lower) && !lower.startsWith("//")) {
    throw new Error(`路径格式不对：${target}（请用 D:\\AI\\项目名 这样的绝对路径，或只发文件夹名字）`);
  }
  if (/^[a-z]:\/$/.test(lower)) throw new Error("不能把整个磁盘根目录设为工作区，请指定具体的子文件夹。");
  const forbidden = [process.env.SystemRoot || "C:/Windows", "C:/Program Files", "C:/Program Files (x86)", homedir()];
  if (forbidden.some((f) => samePath(lower, f))) {
    throw new Error(`出于安全考虑不能把系统目录设为工作区：${norm}`);
  }
  if (existsSync(norm) && !statSync(norm).isDirectory()) {
    throw new Error(`目标位置已有一个同名文件，不是文件夹：${norm}`);
  }
}

/** 把用户输入解析成合法的工作区目录：支持完整路径、带引号路径，或相对于 baseDir 的名字 */
export function resolveWorkspaceTarget(rawInput: string, baseDir: string): string {
  const cleaned = rawInput
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  if (!cleaned) throw new Error("工作区路径不能为空。");

  let target: string;
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || /^[\\/]{2}/.test(cleaned)) {
    target = normalizeRoot(cleaned);
  } else {
    const base = normalizeRoot(baseDir).replace(/\/+$/, "");
    const rel = cleaned.replace(/\\/g, "/");
    const out: string[] = [];
    for (const seg of `${base}/${rel}`.split("/").filter(Boolean)) {
      if (seg === ".") continue;
      if (seg === "..") {
        out.pop();
        continue;
      }
      out.push(seg);
    }
    const full = out.join("/");
    const basePrefix = base.toLowerCase() + "/";
    if (!full.toLowerCase().startsWith(basePrefix)) {
      throw new Error(`相对名字不能跳出默认目录（${base}）。如果要建在别处，请发送完整路径（如 D:\\AI\\名字）。`);
    }
    target = full;
  }
  assertSafeWorkspaceTarget(target);
  return target;
}
