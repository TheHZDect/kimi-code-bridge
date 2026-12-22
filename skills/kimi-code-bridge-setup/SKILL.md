---
name: kimi-code-bridge-setup
description: 配置、排查和维护 kimi-code-bridge 聊天桥接插件（支持飞书、QQ 机器人连接 Kimi Code 会话）。当用户提到配置飞书/QQ 机器人、App ID / App Secret、kimi-code-bridge 连不上、查看桥接状态或日志、重启桥接时使用。
---

# Kimi Code Bridge 配置与维护

kimi-code-bridge 是一个随 Kimi Code 会话自动拉起/回收的后台桥接进程：飞书/QQ 长连接 → 本机 Kimi Code 本地 KAP 服务 → 原聊天软件回复。

## 关键路径

- 数据与配置目录（不在插件目录下，升级插件不会覆盖）：
  - 默认 `~/.kimi-code/kimi-code-bridge/`
  - 若环境变量 `KIMI_BRIDGE_DATA_DIR` 或 `KIMI_CODE_HOME` 被设置，以它们为准（`$KIMI_CODE_HOME/kimi-code-bridge`）。
- 配置文件：`<数据目录>/config.json`
- 日志：
  - `<数据目录>/logs/bridge.out.log`（桥接主日志）
  - `<数据目录>/logs/bridge.err.log`（桥接错误日志）
  - `<数据目录>/logs/hook.log`（插件 hook 拉起/心跳记录）
- 插件安装位置：通常是 `$KIMI_CODE_HOME/plugins/managed/kimi-code-bridge/`（其中 `hooks/ensure.mjs` 和 `dist/kimi-code-bridge.cjs` 是运行入口）。

## 首次配置飞书机器人

1. 让用户提供飞书自建应用的 `App ID` 和 `App Secret`（在 https://open.feishu.cn/app 对应应用「凭证与基础信息」页）。
2. 若 `<数据目录>/config.json` 不存在，参考插件目录或仓库里的 `data/config.example.json` 创建；已存在则**合并修改**，不要覆盖用户其他字段（尤其是原有的会话状态文件 `state.json` 不要动）。
3. 最小配置结构：

```json
{
  "feishu": { "appId": "cli_xxx", "appSecret": "用户提供的secret" },
  "bridge": {
    "permissionMode": "auto",
    "replyStreaming": true
  }
}
```

- `bridge.defaultWorkspace`（可选，**必须放在 `bridge` 对象内，写配置根级会被静默忽略**）：写用户指定的已存在项目绝对路径（如 `D:/AI/workspace`）；不填时自动取桌面版最近使用的已有工作区，**不要写 `./workspace`**（那会相对数据目录建一个隐藏空目录并多出一个同名工作区）。
- `permissionMode` 三档对应：`manual`（始终询问）、`auto`（必要时询问）、`yolo`（完全自动）。新会话默认用 `auto`。
4. 修改配置后重启桥接守护进程使配置生效：
   - 先请求关闭旧进程（若正在运行）：用 Node 或 PowerShell 对 `http://127.0.0.1:<port>/shutdown` 发 `POST`（默认端口 `17891`，若 `config.json` 的 `bridge.daemonPort` 改过则用对应端口）。PowerShell 示例：
     `Invoke-RestMethod -Method Post -Uri http://127.0.0.1:17891/shutdown -TimeoutSec 5`
   - 等待 2 秒后，执行插件根目录下的拉起脚本（或直接 `node <插件根目录>/hooks/ensure.mjs`）重新拉起。
5. 检查 `http://127.0.0.1:<port>/health` 返回 `{"ok":true}`：
   - 飞书：查看 `bridge.out.log` 出现「`[feishu] 长连接已启动`」。
   - QQ：配置里写 `qq.appId`、`qq.appSecret`（顶层字段名 `qq`，`feishu` 与 `qq` 可同时存在）。结构为 `{"qq": {"appId": "...", "appSecret": "..."}, "bridge": {...}}`；可选 `qq.sandbox`（true 用沙箱 REST 域名）、`qq.allowedUsers`（openid 数组）。重启后 `bridge.out.log` 出现「`[qq] 网关握手完成（READY）`」即连接成功。
     - 若日志出现网关断开 `code=4014` / `4013`：QQ 后台未开通群聊/私聊消息 intents 权限，需在 `q.qq.com` 对应机器人「开发设置/权限」开通并保存。
     - 机主自动绑定：首个私聊机器人的 QQ 用户自动成为机主（存 `<数据目录>/qq_owner.json`）；其他陌生人被拦截属预期安全行为。如需测试其他号或重绑机主，先经用户确认再修改/删除 `qq_owner.json` 或配置 `qq.allowedUsers`，不要擅自清空。
     - 授权非机主用户限额：配置 `qq.dailyQuota`（如 `20`）可限制非机主授权用户每人每天对话消息条数（机主与纯斜杠控制指令不计，计数存 `<数据目录>/qq_quota.json`）。
     - 菜单显示太乱的优化：建议引导用户在 QQ 后台「高级设置 → 菜单与指令」配置原生底部「自定义菜单」（好友场景）与「指令面板」（好友和群聊场景），配完点「保存」，即时生效无需审核，重进聊天窗口即可看到。
     - 加 QQ 群与群推送排查：群里发给机器人的每条消息都必须 @ 机器人。注意「服务范围 → 管理白名单群」属于群管理权限测试白名单，不等于群消息推送白名单；个人主体开启「群聊公开使用」需先提交《隐私协议》审核通过（且标注邀请内测中）。判断是平台未推还是插件问题的最准办法：看 `bridge.out.log` 里发消息时有没有新增 `[qq] 网关分发事件 t=...` 和 `[qq] 群@原始内容`——只有 `READY` 而没有任何新 `t=` 行即为腾讯未投递。群内切列表时提醒用户用“先 `@机器人 /会话` 出列表，再 `@机器人 2`（@+纯数字）”两步法，不要用 `/会话 2` 参数格式。详细实测规则见仓库 README 末尾「附录 B」。

## 确认飞书后台已正确配置（排错时核对）

如果发消息没反应，按以下顺序核对飞书开放平台后台，**每改一次权限都要发布新版本**：
1. 已添加「机器人」应用能力，并且用户是在跟**这个自建应用**对话（不是别的同名应用）。
2. 「事件与回调」→ 订阅方式选择「使用长连接接收事件」，已订阅事件 `im.message.receive_v1`，回调已订阅 `card.action.trigger`。
3. 「权限管理」已开通（可在后台「批量导入」粘贴 JSON）：

```json
{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message:send_as_bot",
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:resource",
      "im:message.reactions:write_only",
      "im:message:update",
      "im:message:recall",
      "cardkit:card:write",
      "application:bot.basic_info:read"
    ]
  }
}
```
4. 检查是否有**另一个桥接进程**也在用同一套 App ID 连接（例如旧的手动启动实例）。若 `bridge.out.log` 显示连接成功但消息时有时无，多半是有第二个实例在抢长连接消息。

## 查看状态与日常排错

- 健康检查：访问 `GET http://127.0.0.1:<port>/health`（默认 17891）应返回 `{"ok":true,"pid":...}`。
- 生命周期：插件在 `SessionStart` 和 `SessionHeartbeat`（每 60 秒）调用 `hooks/ensure.mjs` 保持守护进程在线；若超过 5 分钟没有任何心跳且没有在跑的任务，守护进程会自动退出（例如 Kimi Code 已关闭）。
- 重启桥接前注意：正在流式回复中途重启会丢掉当轮回复推送，优先让用户在会话空闲时重启。
- **飞书后台改了事件/回调后收不到消息**：长连接只在握手时绑定事件路由，飞书后台新增/修改事件或回调并发布后，必须重启桥接守护进程重连长连接才能收到新事件。
