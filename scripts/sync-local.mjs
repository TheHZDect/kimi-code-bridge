// Dev helper: install/update this local source folder via official KAP plugin API,
// then strip node_modules and local secret/state files from the managed copy so we
// verify the prebuilt dist/kimi-bridge.cjs runs self-contained.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = process.env.KIMI_CODE_HOME || path.join(os.homedir(), ".kimi-code");
const token = fs.readFileSync(path.join(home, "server.token"), "utf8").trim();
const instDir = path.join(home, "server", "instances");

const instances = fs.readdirSync(instDir)
  .filter((f) => f.endsWith(".json"))
  .flatMap((f) => { try { return [JSON.parse(fs.readFileSync(path.join(instDir, f), "utf8"))]; } catch { return []; } })
  .sort((a, b) => (a.product === "kimi-code-desktop" ? -1 : 1) - (b.product === "kimi-code-desktop" ? -1 : 1));

let origin = "";
for (const inst of instances) {
  const host = inst.host === "0.0.0.0" ? "127.0.0.1" : inst.host;
  const o = `http://${host}:${inst.port}`;
  try {
    const r = await fetch(`${o}/api/v1/kap.md`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (r.ok) { origin = o; break; }
  } catch { /* try next */ }
}
if (!origin) throw new Error("No reachable Kimi KAP server");

// Gracefully stop running daemon so its files/cwd never block replacing managed dir on Windows
try { await fetch("http://127.0.0.1:17891/shutdown", { method: "POST", signal: AbortSignal.timeout(3000) }); } catch { /* not running */ }
await new Promise((r) => setTimeout(r, 1500));

const res = await fetch(`${origin}/api/v1/plugins`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ source: root }),
});
const j = await res.json();
if (j.code !== 0) throw new Error(`Install failed: ${JSON.stringify(j)}`);
console.log("Installed plugin:", j.data.id, "enabled=", j.data.enabled, "state=", j.data.state, "hooks=", j.data.hook_count, "skills=", j.data.skill_count);

const managed = path.join(home, "plugins", "managed", j.data.id);
for (const rel of ["node_modules", "logs", "_tmp", path.join("data", "config.json"), path.join("data", "state.json"), path.join("data", "queue.json"), path.join("data", "console_handles.json")]) {
  fs.rmSync(path.join(managed, rel), { recursive: true, force: true });
}
console.log("Cleaned managed copy (self-contained bundle + no local secrets).");

// Bring daemon back up through the installed plugin's own hook script
const { spawnSync } = await import("node:child_process");
spawnSync(process.execPath, [path.join(managed, "hooks", "ensure.mjs")], {
  input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "sync_local_manual" }),
  encoding: "utf8",
  cwd: managed,
  timeout: 15000,
});
await new Promise((r) => setTimeout(r, 4000));
const health = await (await fetch("http://127.0.0.1:17891/health")).json();
console.log("Daemon restarted via managed hook:", health);
