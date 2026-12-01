# dsh-zju-webvpn

登录 ZJU WebVPN，把只在浙江大学内网可达的 OpenAI 兼容模型（学院/实验室自建的 vLLM、Ollama 之类）接进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

插件本身**不内置任何内网地址、模型名或 API Key**：这些都由使用者在面板里填，存在自己机器上。

## 安装

两种方式，任选其一。都不经过 npm registry，只要求能访问 github.com。

**方式一：加索引源（一次，之后一直在）**

插件 → **发现** → **添加索引源**，粘贴：

```
https://raw.githubusercontent.com/cjq99419/dsh-zju-webvpn/main/market/index.json
```

卡片「ZJU WebVPN 模型桥接」出现后点**安装**，确认来源是 `git … @276d635`。

**方式二：一条命令**

```sh
dsh plugin add git+https://github.com/cjq99419/dsh-zju-webvpn.git#276d6350f9bfb1cbcc64de8683f325e612394b5f
```

桌面版没有命令行时用方式一。`raw.githubusercontent.com` 在国内时好时坏，加载不出索引就换代理，或者把 `market/` 目录镜像到 Gitee 后使用新的索引 URL。

## 使用

1. 左侧栏点 **浙大模型**，打开面板。
2. **WebVPN 账号**：填上网账号（学号/工号）和密码。可能遇到三种情况：
   - 账号已在别处登录 → 会先问你是否踢掉其他设备；
   - 短信验证码；
   - 动态口令（TOTP）。

   流程里还有需要手机/微信确认的，插件驱动不了，可以改用「用 ticket 登录」：浏览器登录 WebVPN 后，
   F12 → Application → Cookies → 复制 `wengine_vpn_ticketwebvpn_zju_edu_cn` 贴进来。
3. **内网服务**：一个服务一张卡片，填这个服务自己的
   - 根地址（`…/api/v1` 即可，粘带 `/chat/completions` 的完整地址也行）
   - API Key
   - 模型 ID（可多个，每个可单独设上下文长度/最大输出/输入类型）

   多个内网地址就再加一张卡片，互不影响。
4. 每个模型点 **测试**：发一条 `max_tokens: 16` 的 ping，通了才算数，只有通过的模型会写进 **设置 → 模型**。
5. 回到对话，在输入框的模型选择里挑它（分组「浙大内网模型」）。

改动自动保存。WebVPN 会话过期会自动用保存的密码重登并重放一次；需要「确认踢人」或二次验证时不会静默处理。

## 安全与隐私

- 账号密码存在 DSH 的凭据存储里；ticket 和服务配置在 `~/.dsh/zju-webvpn/`（文件权限 0600）。
- 插件只在你本机开一个回环中继（默认 `127.0.0.1:18799`）转发请求，不对外监听。
- 不会自动把别人踢下线，也不会把凭据写进日志或发到别处。

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `relayPort` | `18799` | 本机中继端口 |
| `requestTimeoutMs` | `120000` | 首字节超时 |
| `streamIdleTimeoutMs` | `120000` | 流式静默超时 |
| `verifyTimeoutMs` | `5000` | 单个模型的测试 ping 超时 |
| `keepAliveMs` | `240000` | 会话校验/保温间隔 |
| `webvpnBaseUrl` | `https://webvpn.zju.edu.cn` | WebVPN 地址 |
| `contextWindow` / `maxTokens` | `131072` / `8192` | 模型参数留空时写进提供商的值 |

## 说明

- 模型通过 DSH 的 `llm` 服务在运行时注册，不写你的 profile 配置；卸载插件后模型会一起消失。
- 仅用于校方允许范围内访问自有内网服务，请遵守学校网络与账号使用规定。
- WebVPN 的登录流程（网瑞达 wengine）可能随校方升级变化；遇到登录失败请带上面板的报错提 issue。

MIT License。
