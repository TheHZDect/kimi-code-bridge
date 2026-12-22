# Kimi Code Bridge

把本机正在运行的 **Kimi Code 会话** 接入聊天软件（支持 **飞书** 与 **QQ**，可同时启用），已包装为 **Kimi Code 官方插件** 格式。

核心特点：
- **接管桌面版原生会话**：直接连本机 Kimi Code 本地 KAP 服务（REST + WebSocket），聊天软件里看到和切换的就是桌面版里的同一批会话；改标题、改模型实时互通。
- **飞书 + QQ 双通道并存**：在 `config.json` 中只配飞书、只配 QQ 或两者同时配置均可。飞书端拥有完整下拉控制台卡片；QQ 端使用原生流式消息、原生“对方正在输入”状态与轻量文本/数字指令控制台。
- **随 Kimi 自动启停**：通过插件官方 `hooks`（`SessionStart` + `SessionHeartbeat`）拉起守护进程；超过 5 分钟没有任何会话心跳且无任务运行时自动退出，不留孤儿进程。
- **单例保护**：守护进程绑定固定回环端口（默认 `127.0.0.1:17891`）作为互斥锁，多会话同时触发 hook 也只会运行一个实例，不会开多个飞书长连接抢消息。
- **免 `npm install` 安装**：仓库已提交 `esbuild` 打好的单文件 `dist/kimi-code-bridge.cjs`（CommonJS，内联 `ws` 与飞书 SDK，脱离 `node_modules` 也能跑），安装插件即用。
- **切会话不丢上下文**：会话绑定与历史记录持久化，随时切回旧会话（不像部分同类工具切走就回不来）。

## 安装（给别人/群友用）

### 前置要求
1. **Kimi Code**（桌面版推荐；或 CLI Web 宿主）已安装、已登录 Kimi 账号，并保持运行。
2. **Node.js ≥ 20 在系统 PATH 上**（开发环境在 Node 22 上验证）。
   - 注意：如果你只用 Kimi Code 桌面版、电脑没装过 Node，请先到 https://nodejs.org 安装 LTS 版（插件 hook 通过 `node` 命令启动脚本）。
3. 一个**飞书自建应用**或 **QQ 开放平台机器人**的 `App ID` 和 `App Secret`（两者可只配一个，也可都配）。

### 飞书后台配置（使用飞书时需要）
在 https://open.feishu.cn/app 创建企业自建应用：
1. 「添加应用能力」开启 **机器人**。
2. 「权限管理」开通所需权限（可用右上角 **批量导入** 直接粘贴）：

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

3. 「事件与回调」：
   - 订阅方式选择 **使用长连接接收事件**（无需公网 IP / 域名）；
   - 添加事件 **`im.message.receive_v1`**；
   - 「回调配置」添加回调 **`card.action.trigger`**。
4. **创建新版本并发布**（每次改权限后都必须发布新版本才生效！）。
5. 安全建议：「应用可用范围」只放你自己（或信任的人）。**能跟这个机器人说话的人就能让本机 Kimi 执行命令/改文件**，权限大小取决于会话权限模式。

### 安装插件

**方式一：在线安装（推荐）**
- **桌面版图形界面（最省事）**：打开 **设置 → 插件 → 安装自定义插件**，粘贴下面的地址点「安装」，装好后确保开关打开：
  ```text
  https://github.com/TheHZDect/kimi-code-bridge
  ```
- **或在对话框输入命令**：
  ```text
  /plugins install https://github.com/TheHZDect/kimi-code-bridge
  /plugins enable kimi-code-bridge
  ```

> 网络提示：在线安装需要下载 GitHub 上的仓库压缩包（一般网络可直接安装，已实测通过）。如果你的网络环境直连 `github.com` / `codeload.github.com` 不稳定、报 `aborted due to timeout`，改用下面的方式二本地安装即可。

**方式二：下载 ZIP 本地安装（离线可用）**：
1. 在本仓库 GitHub 页面点击 **`Code` → `Download ZIP`**，下载后解压到本地某个目录。
2. 在 Kimi Code 对话框里运行下面两行（第一行替换为你解压出来的目录绝对路径，里面应有 `kimi.plugin.json`）：

```text
/plugins install <解压后的本地目录路径>
/plugins enable kimi-code-bridge
```

如果你是用 `git clone` 拉取的仓库，同样直接把克隆目录路径传给 `/plugins install` 即可：
```text
/plugins install <本地仓库目录的绝对路径>
/plugins enable kimi-code-bridge
```

也可以在 `/plugins` 面板按 `Tab` 切到 `Custom`，按提示填入仓库地址安装。安装完成后插件位于 `~/.kimi-code/plugins/managed/kimi-code-bridge/`。

### 首次填入飞书凭证
把 `App ID` 和 `App Secret` 直接告诉 Kimi（例如：“帮我配置 kimi-code-bridge，App ID 是… App Secret 是…”），插件自带的 `kimi-code-bridge-setup` 技能会帮你写入并重启守护进程。

也可以手动创建/编辑配置文件 **`~/.kimi-code/kimi-code-bridge/config.json`**（位于 `$KIMI_CODE_HOME/kimi-code-bridge/`，**不在插件目录里**，升级/重装插件不会覆盖）：

```json
{
  "feishu": {
    "appId": "cli_xxxxxxxxxxxxxxxx",
    "appSecret": "你的AppSecret"
  },
  "bridge": {
    "defaultWorkspace": "D:/path/to/your-project",
    "permissionMode": "auto",
    "replyStreaming": true,
    "daemonPort": 17891
  }
}
```

- `bridge.defaultWorkspace`（可选，**必须放在 `bridge` 对象内，写到配置根级会被忽略**）：飞书会话首次创建 Kimi 会话时的默认工作区，填已存在的项目绝对路径（示例里的 `D:/path/to/your-project` 请换成你自己的目录）。**不填时自动选桌面版最近使用过的已有工作区**，不会自动创建隐藏的 `./workspace` 目录或多余同名项目。在控制台卡片切换工作区后按所选工作区走。
- `permissionMode`：新会话默认权限模式——`manual`（始终询问）、`auto`（必要时询问）、`yolo`（完全自动）。

填好后在任意新开会话中插件 `SessionStart` hook 会自动拉起桥接；当前已开的旧会话可发 `/reload` 或 `/new` 使插件规则完整生效。

### QQ 机器人接入（v0.3.0 起，官方 Bot API）

采用腾讯官方 QQ 机器人开放平台（`api.sgroup.qq.com`）协议，**不需要注册新 QQ 号当机器人**，也不使用模拟客户端登录（无小号封号风险）。

#### 1. 开通机器人并拿凭证
1. 手机 QQ 扫码登录 [QQ 开放平台](https://q.qq.com)，主体选「个人」并完成实名认证。
2. 「创建机器人」填写名称与头像。进入机器人「开发管理 / 开发设置」，复制 **`AppID`** 和 **`AppSecret`**（AppSecret 通常只在创建时完整显示一次，请妥善保存）。
3. 确认「功能配置 / 开发设置」中已开通**私聊（C2C）和群聊 @ 消息**相关权限/场景（插件网关使用 `GROUP_AND_C2C_EVENT` 意图，未授权意图会导致网关断开并报 4014 日志）。消息接收走 WebSocket 长连接，**无需公网域名或 HTTP 回调地址**。
4. 使用 WebSocket 长连接无需公网 IP；正式环境若开启了「IP 白名单」，请把你的公网 IP 加入白名单，或直接在沙箱/内测期使用（沙箱不受 IP 白名单限制）。

#### 2. 填入凭证（可与飞书同时配置）
编辑 `~/.kimi-code/kimi-code-bridge/config.json`（或直接把 AppID/AppSecret 发给 Kimi 让它用 `kimi-code-bridge-setup` 技能配置）：

```json
{
  "feishu": {
    "appId": "cli_xxxxxxxxxxxxxxxx",
    "appSecret": "你的飞书AppSecret"
  },
  "qq": {
    "appId": "你的QQ机器人AppID",
    "appSecret": "你的QQ机器人AppSecret"
  },
  "bridge": {
    "permissionMode": "auto",
    "replyStreaming": true
  }
}
```

`qq` 可选字段：
- `sandbox: true`：REST 请求使用沙箱域名 `https://sandbox.api.sgroup.qq.com`（默认 false，使用正式环境 `api.sgroup.qq.com`；网关地址由 `/gateway` 接口自动下发）。
- `allowedUsers: ["openid1", "openid2"]`：显式指定允许使用的用户 `openid` 白名单。

**安全与机主自动绑定**：QQ 机器人默认只允许本人使用——**第一个私聊机器人的 QQ 用户会被自动绑定为机主**（写入数据目录 `qq_owner.json`），之后其他陌生人私聊或在群里 @ 它都会被忽略（每 10 分钟最多给陌生人回一句提示，附上对方 `openid` 方便你决定是否加进 `allowedUsers`）。重启配置后按 `bridge.permissionMode` 运行，建议不要给不信任的人开放 `yolo`（完全自动）权限。

修改配置后重启守护进程生效：`POST http://127.0.0.1:17891/shutdown`（或告诉 Kimi“重启 kimi-code-bridge”），随后日志出现 `[qq] 网关握手完成（READY）` 即表示连接成功。

#### 3. QQ 私聊与加群
- **私聊（最稳，推荐先测）**：在 QQ 开放平台机器人管理页点「扫码聊天」，用手机 QQ 扫码与机器人对话（或在手机 QQ 搜索机器人名字添加好友）。沙箱配置「个人聊天 / 消息列表」里需包含你的 QQ 号（创建者默认包含）。
- **接入 QQ 群**：
  1. 在 QQ 开放平台该机器人后台进入「沙箱配置」，找到 **「在 QQ 群配置」**（注意不要只选了「在频道配置」），添加一个你担任**群主或管理员**的测试 QQ 群并保存。
  2. 用手机 QQ 进入该群 → 右上角群设置 → **群机器人 → 添加群机器人**（或「我的群机器人 / 测试机器人」列表）→ 选择你的机器人添加进群。
  3. 群里必须 **@ 机器人** 才会收到消息（使用官方群 @ 事件，不 @ 不会收到也不打扰群友）。同一个群里默认共用一个会话上下文（可用 `/会话` 在群内切换）。
  4. **平台限制提示**：个人主体是否开放「QQ 群」沙箱/群聊能力以你的后台实际可勾选项为准；若后台只有「个人聊天 / 频道」而无「QQ 群」，说明当前主体暂未开放群聊场景，只能先私聊使用或按平台要求申请群场景权限。

#### 4. QQ 端日常体验与指令
- **平时聊天**：使用 QQ 原生流式气泡（打字机效果）与原生「对方正在输入…」状态，不用占位卡片。回复在工作区内生成的图片/文件会自动上传发回（图片 png/jpg 发原生图，其他格式发文件卡片）。
- **控制台**：发 `/卡片`、`/控制台` 会收到精简文字菜单。因为 QQ 不支持飞书式下拉框卡片，改用**列表编号 + 斜杠指令**操作：
  - `/工作区` 查看编号列表；`/工作区 2` 切换；`/工作区 新建` 按提示回复路径/名字新建。
  - `/会话` 查看当前工作区会话编号；`/会话 2` 切换；`/会话 新建 [名字]` 直接建会话。
  - `/模型` 查看可选模型；`/模型 2` 或 `/模型 名称关键字` 切换（思考档位不匹配时自动调整）。
  - `/思考` 查看当前模型支持的档位（精确匹配 `support_efforts`）；`/思考 high` 切换。
  - `/权限` 查看权限档位；`/权限 1`（始终询问）/`/权限 2`（必要时询问）/`/权限 3`（完全自动），也可发 `/权限 auto`。
  - 改名、新建等需要输入文字的操作同样支持聊天框直接回复，回复 `取消`（无需斜杠）即可放弃。
- **审批与提问**：Kimi 请求审批或提问时发送纯文本提示，直接回复 `1`（允许本次）、`2`（本会话总是允许）、`3`（拒绝）即可处理审批；提问回复选项数字或直接写文字答案。
- **QQ 平台规则限制（非插件限制）**：
  - 官方机器人主动推送受严格限制（正式环境私聊主动消息月度额度很低、群聊主动消息也有限额），而**被动回复**有「1 小时内同一用户消息最多回 4 条普通消息」的窗口约束（插件会自动分配 `msg_seq`、流式帧共用一条额度，超预算时尝试无锚点兜底发送）。所以日常一问一答很顺畅，但后台长任务在超过窗口后主动弹消息可能受限。
  - QQ 流式消息有长度上限，超长回复会自动分段发普通消息补全；QQ Markdown 不支持行内反引号/复杂表格，插件会自动做兼容清洗。
  - 语音：若附件带腾讯侧转写文本（`asr_refer_text`）会直接采用；否则下载 WAV 走 `bridge.speech` 里配置的外部 STT（不会调飞书 ASR）。

## 日常使用

### 聊天体验
- **平时聊天不用卡片**：回复用普通文本消息原地编辑（流式刷新），处理时在原消息挂 `Typing` 表情（小黄人敲电脑），结束撤掉。
- **发送方式**：单聊里机器人直接发自己的消息（无引用灰条、无“N 条回复”折叠）；群聊里回复触发它的那条消息（标明对象并继承话题，话题之间会话隔离）。
- **群聊触发**：群里必须 **@ 本机器人** 才会响应（@ 别人不会误触发）。

### 控制台卡片
发 **`/控制台`** 或 **`/卡片`** 弹出（自解释，卡片本体只有 5 行组件，无常驻输入框）：
- **工作区下拉**：来自桌面版正式项目工作区（同名自动带父目录区分），最后一项固定为 **`＋ 新建工作区`**。点选已有工作区会切到该工作区最近的会话（无会话则自动新建一个）。
- **会话下拉**：只显示当前工作区下的会话，底部固定为 **`✎ 重命名当前会话`** 和 **`＋ 新建会话`**。
- **命名类输入（聊天接力）**：点上述动作项后，机器人会在聊天里发一句短提示——直接在飞书底部聊天框回复文字即可（改名发名字；新建会话发名字或回复「跳过」直接建；新建工作区发完整路径 `D:\AI\xxx` 或只发名字建在默认目录下）。完成后**提示消息自动撤回、控制台卡片原地刷新**；发 `取消` 或 `/取消` 退出，5 分钟无操作自动失效，发送图片/附件或其他斜杠命令也会自动取消接力，不会误吞正常聊天。
- **模型 / 思考 / 权限 / 停止**：模型选择、思考强度（按所选模型 `support_efforts` 精确列出，如 `low/high/max`）、权限模式（与 Kimi Code 一致：始终询问 / 必要时询问 / 完全自动）、停止任务。
- **建会话落点**：新建会话优先挂到桌面版的 `managed` 正式项目工作区下（按 KAP 规则解析 `workspace_id`），不会错误落进临时隐式工作区。

### 审批与提问
Kimi 遇到需要审批的工具或反问提问时自动弹出审批/选项卡片；提问也可直接发文字回答。卡片在飞书端最长 14 天可更新，卡片句柄已持久化，桥接重启后仍可点击。

### 命令
| 命令 | 作用 |
| --- | --- |
| `/控制台` `/卡片` | 打开控制台卡片（`/帮助` 已精简去掉，不弹多余帮助） |
| `/停止` | 中断当前任务（排队的继续跑） |
| `/停止全部` | 中断当前任务并清空全部排队消息 |
| `/队列` | 查看排队消息列表 |
| `/插队 <内容>` | 用 KAP `steer` 立即插入正在执行的任务 |
| `/改名 [名字]` | 带名字直接改当前会话名；不带参数进入聊天回复改名 |
| `/新建工作区 [路径或名字]` | 新建（或选用已有目录作为）工作区并建会话切过去；不带参数进入聊天回复 |
| `/新建会话 [名字]` | 在当前工作区立即新建一个会话并绑定（名字可省略） |
| `/取消` | 取消正在进行的聊天输入接力（改名/新建会话/新建工作区） |
| `/新会话` | 解绑当前会话，下一条消息在 `bridge.defaultWorkspace`（未配置则为桌面版最近使用的工作区）新建会话；旧会话保留在控制台列表里可随时切回 |
| `/状态` | 查看当前绑定会话、状态与排队数 |

## 媒体与语音收发

- **发给 Kimi**：支持文字、图片、富文本（含截图）、普通文件（PDF/zip/代码等）、视频、语音。
  - 图片作为原生图像附件送入模型；文件经 KAP 上传并落盘到会话附件目录供 `Read` 读取；模型支持 `video_in` 时视频作为视频块发送。
- **Kimi 发回文件**：Kimi 在最终回复中写出**当前工作区内**文件路径时，自动把文件发回飞书（图片发图片消息、其余发文件消息）。
  - 防刷屏规则：图片/文档/压缩包等媒体文件提到路径即发；代码/文本文件只有以 Markdown 链接 `[名字](路径)` 显式给出才发。
  - 限制：仅限当前工作区目录内，每条回复最多 5 个，图片 ≤10MB、其他文件 ≤30MB。
- **语音转文字**：默认 `auto` 先试飞书自带 ASR（需额外开通 `speech_to_text:speech` 权限且飞书非免费版租户），失败自动回退到 OpenAI 兼容 `/audio/transcriptions` 接口。配置 `bridge.speech`：

```json
"speech": {
  "provider": "auto",
  "baseUrl": "https://api.siliconflow.cn/v1",
  "apiKey": "你的Key",
  "model": "FunAudioLLM/SenseVoiceSmall",
  "language": "zh"
}
```

## 生命周期与日志

- **自动拉起**：任何 Kimi 新会话开始（`SessionStart`）或每 60 秒存活心跳（`SessionHeartbeat`）时触发 `hooks/ensure.mjs`，未运行则后台拉起，已运行则刷新存活时间。
- **自动退出**：连续 5 分钟无心跳且无正在处理的消息时自动退出；`POST http://127.0.0.1:17891/shutdown` 也可手动优雅停止（端口被占用时新进程自动退出码 0 退出）。
- **日志位置**（均在 `~/.kimi-code/kimi-code-bridge/` 下）：
  - `logs/bridge.out.log` / `logs/bridge.err.log`：守护进程日志（UTF-8）；
  - `logs/hook.log`：hook 触发与拉起记录。
- **Kimi 桌面版重启**：KAP 换端口时，桥接请求遇到连接失败会自动重新探测新端口，一般无需手动重启桥接。
- **改飞书后台配置后需重启长连接**：飞书长连接在握手时绑定事件路由。新增/修改事件订阅或回调（并发布版本）后，如果守护进程的长连接早已建立，可能收不到新事件——执行一次 `POST http://127.0.0.1:17891/shutdown` 停止守护进程，下一次心跳 hook 会自动拉起新连接（或直接告诉 Kimi“重启 kimi-code-bridge”）。

## Windows 编码说明

- 所有源码与 JSON 配置均由 Node 显式按 UTF-8 读写，hook 脚本为纯 ASCII 且无外部依赖——**不需要开启 Windows“Beta：使用 Unicode UTF-8 提供全球语言支持”**，在默认 GBK（936）中文系统上也能正常运行。
- 日志文件为 UTF-8 编码，用 VS Code 打开查看最稳妥（部分 Windows 记事本在 GBK 环境下直接打开 UTF-8 无 BOM 日志可能乱码）。

## 开发与本地调试

```bash
npm install
npm run typecheck     # TypeScript 类型检查
npm run build         # 用 esbuild 生成 dist/kimi-code-bridge.cjs（提交前需重新 build）
npm run sync-local    # 构建 + 通过官方 KAP /plugins 接口安装/更新本机托管副本 + 清理托管副本的 node_modules 与本地密钥 + 重启守护进程
```

说明：
- **改了 `src/` 或 `hooks/` 或 `kimi.plugin.json` 后**：先 `npm run build`，再 `/plugins install <本地目录>`（或 `npm run sync-local`）刷新托管副本；官方安装的是托管副本，直接改源目录对已安装插件不生效。
- **git 仓库包含 `dist/`**：请勿把 `dist/` 加进 `.gitignore`（官方从 GitHub 安装只下载源码 zip、不执行构建，依赖仓库内已打包的 `dist/kimi-code-bridge.cjs`）。
- **手动独立运行（不走插件）**：`npm start` 前台运行，或双击 `scripts/start.cmd` / `scripts/stop.cmd`（后台隐藏运行，纯 ASCII 脚本、按项目绝对路径匹配进程；此模式下守护进程默认不启用 5 分钟无心跳自动退出）。**手动模式与插件模式不要同时跑**，同端口互斥锁会拦下第二个实例。

## 后续扩展 QQ

见 `docs/QQ_ADAPTER_NOTES.md`：已整理 QQ 官方机器人开放平台（`api.sgroup.qq.com`）网关协议、私聊/群 @ 意图、流式与富媒体接口、扫码绑定方案及参考实现位置。
