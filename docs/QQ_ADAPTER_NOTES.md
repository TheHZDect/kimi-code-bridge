# QQ 适配器接入备忘与参考实现出处

> 更新（v0.3.0）：官方 Bot API 的 QQ 通道已实现（`src/qq/api.ts`、`src/qq/channel.ts`，
> 含 WebSocket 网关、C2C/群@消息、原生流式 `stream_messages`、typing、媒体上传与文本控制台/审批）。
> 尚未移植的部分：`auth.py` 扫码免手动建应用绑定、语音 silk 特殊处理与参考实现的精细 Markdown 分段算法。
> 以下为当时调研参考项目 `Mtrya/kimi-bridge`（MIT License © 2026 Mtrya）时整理的 QQ 实现要点与源码位置索引。

参考仓库：`https://github.com/Mtrya/kimi-bridge`

## 1. 走哪条路线：QQ 官方机器人开放平台（不是 NapCat / go-cqhttp 模拟登录）

- REST 基地址：`https://api.sgroup.qq.com`（沙箱：`https://sandbox.api.sgroup.qq.com`；`api.bot.qq.com` 不存在，别用错）。
- 获取 App Access Token：`POST https://bots.qq.com/app/getAppAccessToken`，请求体 `{"appId", "clientSecret"}`，返回 `{"access_token", "expires_in"}`，请求头使用 `Authorization: QQBot <access_token>`。
- WebSocket 网关：`GET https://api.sgroup.qq.com/gateway` 返回 `{"url": "wss://api.sgroup.qq.com/websocket/"}`。
- 网关协议（`{"id","op","s","t","d"}`）：
  - `op=10` Hello 带 `heartbeat_interval`（毫秒）→ 客户端发 `op=2` Identify：`{"token":"QQBot <access_token>","intents":33554432,"shard":[0,1],"properties":{}}`。
  - 心跳 `op=1`（`d` 为最近收到的 `s` 序列号），服务端 ACK `op=11`；重连用 `op=6` Resume（`token/session_id/seq`），`op=9` 会话失效需重新 Identify。
  - 私聊和群消息意图：`GROUP_AND_C2C_EVENT = 1 << 25`（十进制 `33554432`）。事件 `C2C_MESSAGE_CREATE` 为私聊，群 @ 为 `GROUP_AT_MESSAGE_CREATE`。未授权意图会导致网关直接断开。
- 收发消息 REST：
  - 私聊发消息接口：`POST /v2/users/{openid}/messages`（支持文本、markdown、以及官方流式消息接口，对应源码里的 `send_c2c_stream_message`）。
  - 原生“正在输入”状态：`send_c2c_typing`（比发占位文本更干净，值得优先用）。
  - 富媒体上传：`upload_c2c_media`（图片/文件先上传拿 media/file_id 再随消息发出）。
  - 注意官方 C2C 有**被动消息窗口与条数限制**（主动推送受限），长任务完成通知要考虑被动回复额度。

## 2. 扫码免手动建应用绑定（可选体验加分项）

`src/kimi_bridge/platforms/qq/auth.py` 复刻了 `@tencent-connect/qqbot-connector@1.2.0` 的无头扫码流程：

1. 生成随机 AES-256-GCM 密钥，`POST https://q.qq.com/lite/create_bind_task` 创建绑定任务。
2. 把返回的链接渲染成二维码给用户用 QQ 扫（落地页 `https://q.qq.com/qqbot/openclaw/connect.html`）。
3. 每 2 秒轮询 `https://q.qq.com/lite/create_bind_task` 对应的结果接口（`poll_bind_result`），拿到加密后的 `clientSecret` 本地 AES-GCM 解密并持久化（AES key、task_id、密文本身绝不落盘）。

## 3. 可直接对照阅读的源码文件（在 Mtrya 仓库中的路径）

- `src/kimi_bridge/platforms/base.py`：平台无关适配器接口（`PlatformAdapter`、入站媒体 `InboundImage/File/Audio` 等结构定义），我们的 `channel.ts` 新增消息类型时可对照。
- `src/kimi_bridge/platforms/qq/__init__.py`（约 78KB）：`QQTokenManager`（token 自动刷新）、`QQBotAPI`（REST 封装）、`QQGatewayClient`（WS 握手/心跳/重连/Resume）、C2C 消息与媒体收发实现。
- `src/kimi_bridge/platforms/qq/auth.py`（约 19KB）：扫码绑定与 AES-GCM 解密、白名单控制。
- `src/kimi_bridge/platforms/qq/markdown.py`：QQ 原生 markdown 消息语法与飞书 Markdown 的差异转换。
- `src/kimi_bridge/platforms/qq/storage.py`：QQ 平台侧持久化与凭证脱敏。
- `src/kimi_bridge/speech.py`：QQ 语音附件转写（QQ 音频常为 silk/amr/mp3，转外部 STT 前可能需要转码为 wav/opus，注意看它的音频格式处理）。

## 4. 接入我们项目时的落点（建议）

- 新增 `src/qq/channel.ts`（复刻 `src/feishu/channel.ts` 的事件接口，输出统一的 `InboundMessage`），并在 `Router` 里把目前直接依赖 `FeishuApi` 的地方抽成最小 `PlatformChannel` 接口（`replyText/editText/addReaction/removeReaction/uploadImage/uploadFile` 等）。
- 忙时队列、KAP 上传与 prompt 组装（`media.ts` 里与飞书 API 解耦的部分）、控制台逻辑大多可复用。
- 许可证：Mtrya 的代码是 MIT License，直接移植大段代码时保留版权头与 LICENSE 声明即可。
