// Kimi Code plugin hook: ensure the Kimi Code Bridge daemon is running and alive.
// Pure Node built-ins + ASCII only so encoding/codepage never matters on Windows.
// Never write to stdout (stdout on exit 0 would be appended to model context).

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kimiHome = process.env.KIMI_CODE_HOME || path.join(os.homedir(), ".kimi-code");
const dataDir = process.env.KIMI_BRIDGE_DATA_DIR || path.join(kimiHome, "kimi-code-bridge");
const logDir = path.join(dataDir, "logs");

function appendLog(line) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, "hook.log"), `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    // ignore logging failures
  }
}

function reqJson(method, url, timeoutMs) {
  return new Promise((resolve) => {
    const r = http.request(url, { method, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode || 0, json: JSON.parse(body || "{}") }); }
        catch { resolve({ status: res.statusCode || 0, json: {} }); }
      });
    });
    r.on("timeout", () => r.destroy());
    r.on("error", () => resolve(null));
    r.on("close", () => resolve(r.destroyed ? null : { status: 0, json: {} }));
    r.end();
  });
}

async function isHealthy(port) {
  const r = await reqJson("GET", `http://127.0.0.1:${port}/health`, 1500);
  return !!(r && r.status === 200 && r.json && r.json.ok);
}

function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    const t = setTimeout(() => { process.stdin.pause(); resolve(data); }, timeoutMs);
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => { clearTimeout(t); resolve(data); });
    process.stdin.on("error", () => { clearTimeout(t); resolve(data); });
  });
}

async function main() {
  const rawInput = await readStdin(1500);
  let eventName = "unknown";
  let sessionId = "";
  try {
    const j = JSON.parse(rawInput || "{}");
    eventName = j.hook_event_name || "unknown";
    sessionId = j.session_id || "";
  } catch {
    // tolerate non-JSON stdin
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const touchFile = path.join(dataDir, "heartbeat.touch");
  fs.writeFileSync(touchFile, String(Date.now()), "utf8");

  let port = 17891;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
    if (cfg?.bridge?.daemonPort) port = Number(cfg.bridge.daemonPort);
  } catch {
    // config not created yet; daemon will fail fast with clear log and exit
  }

  if (await isHealthy(port)) {
    await reqJson("POST", `http://127.0.0.1:${port}/touch`, 800);
    appendLog(`touch ok event=${eventName} session=${sessionId.slice(-8)}`);
    return;
  }

  // Avoid spawning a second candidate while the first one is still booting (2s window).
  const lockFile = path.join(dataDir, "starting.lock");
  try {
    const st = fs.statSync(lockFile);
    if (Date.now() - st.mtimeMs < 5000) {
      appendLog(`startup already in progress, skip event=${eventName}`);
      return;
    }
  } catch {
    // no recent lock
  }
  fs.writeFileSync(lockFile, String(Date.now()), "utf8");

  fs.mkdirSync(logDir, { recursive: true });
  const outFd = fs.openSync(path.join(logDir, "bridge.out.log"), "a");
  const errFd = fs.openSync(path.join(logDir, "bridge.err.log"), "a");
  const child = spawn(process.execPath, [path.join(pluginRoot, "dist", "kimi-code-bridge.cjs")], {
    detached: true,
    stdio: ["ignore", outFd, errFd],
    windowsHide: true,
    cwd: dataDir,
    env: {
      ...process.env,
      KIMI_BRIDGE_DATA_DIR: dataDir,
      KIMI_BRIDGE_PORT: String(port),
      KIMI_BRIDGE_IDLE_EXIT_MS: process.env.KIMI_BRIDGE_IDLE_EXIT_MS || String(5 * 60 * 1000),
    },
  });
  child.unref();
  try { fs.closeSync(outFd); fs.closeSync(errFd); } catch { /* ignore */ }
  appendLog(`spawned daemon pid=${child.pid} event=${eventName} session=${sessionId.slice(-8)}`);
}

main()
  .catch((err) => appendLog(`hook error: ${err?.message || err}`))
  .finally(() => process.exit(0));
