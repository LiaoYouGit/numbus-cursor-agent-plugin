# Nimbus.Plugin.CursorSdk

Cursor Agent 的 Nimbus 插件（Ⅱ类：闭源 Agent）。

Cursor 不提供自定义模型端点，因此插件通过社区方案
[cursor-sdk-gateway](https://github.com/divyaran7an/cursor-sdk-gateway)
把模型调用重定向到用户配置的 OpenAI 兼容端点，本地工具（读写文件、命令执行等）
仍由 Cursor 的本地执行器完成。

## 结构

```
Nimbus.Plugin.CursorSdk.dll     插件入口（INimbusPlugin / IAgentProvider / IAgentAdapterProvider）
nimbus-plugin.json              插件清单
bridge/
  cursor-sdk-bridge.mjs         常驻 Node 桥接进程
  package.json                  @cursor/sdk 1.5.3 + cursor-sdk-gateway 0.1.0
```

宿主通过 `node bridge/cursor-sdk-bridge.mjs --cwd <会话目录> --state-dir <状态目录>`
启动桥接进程，stdin 发送 NDJSON 指令（`prompt` / `interrupt` / `stop`），
stdout 按 Claude Code stream-json 兼容格式回传事件，
因此 Nimbus 的正文流式输出、思考块、工具链、改动文件与 token 用量面板无需额外适配。

## 设置项（设置界面随选中的 Agent 自动切换）

| 键 | 说明 |
| --- | --- |
| `CURSOR_API_KEY` | 直连 Cursor 时使用；启用网关后可留空 |
| `CURSOR_SDK_MODEL` | 模型 ID，默认 `auto`；网关模式下填网关侧模型名 |
| `CURSOR_GATEWAY_ENABLED` | 是否启用模型重定向 |
| `CURSOR_GATEWAY_PROVIDER` | 网关类型，目前支持 `openai-compatible` |
| `CURSOR_GATEWAY_BASE_URL` | OpenAI 兼容端点，例如 `https://openrouter.ai/api/v1` |
| `CURSOR_GATEWAY_API_KEY` | 网关/模型提供商的 API Key |
| `CURSOR_NODE_PATH` | 可选；PATH 里的 node 低于 22.13 时，指定新版 Node 的完整路径 |

设置值由 Nimbus 按 Agent 保存，并在启动 Agent 时以同名环境变量注入桥接进程。

也可以直接在插件目录放置 `cursor-sdk.json`：

```json
{
  "model": "deepseek/deepseek-v4-flash",
  "gateway": {
    "enabled": true,
    "provider": "openai-compatible",
    "baseURL": "https://openrouter.ai/api/v1",
    "apiKey": "sk-..."
  }
}
```

环境变量优先于该文件。

## 完整 Agent 能力

官方 Cursor SDK 只负责“如何执行”，策略、治理与停止条件需要插件自己补齐。
本插件按两条原则实现：**Cursor 官方已有的能力优先还原**，官方没有的**参考 Claude Code**。

### 指令（Agent 的大脑）

每条用户消息发出前，插件会按以下顺序组装指令并附在消息前面（SDK 没有独立的系统提示参数）：

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | 插件内置 | 身份、语言、工作方式与边界 |
| 2 | `~/.nimbus/agents/cursor-sdk/instructions.md` | 用户全局补充。Cursor 官方的 User Rules 在应用设置里，SDK 读不到；这里用 Claude Code 的用户级记忆位置补齐 |
| 3 | `<cwd>/AGENTS.md` | Cursor 官方项目规则 |
| 4 | `<cwd>/.cursorrules` | 旧版项目规则（兼容） |
| 5 | `<cwd>/.cursor/rules/*.mdc` | Cursor 官方规则文件；YAML front matter 会一并注入 |
| 6 | 行为边界摘要 | 由策略文件生成（见下） |

指令在每次发送时重新读取，改规则不需要重启会话。总长度上限 32K 字符。

### 行为边界与停止条件

官方 Cursor 没有把策略下发给 SDK 的入口，这部分按 Claude Code 的权限/停止机制在插件层实现。
策略按以下顺序合并（后者追加或收紧前者）：

1. 插件默认 `agent/policy.json`
2. `~/.nimbus/agents/cursor-sdk/policy.json`
3. `<cwd>/.nimbus/cursor-policy.json`
4. `CURSOR_SDK_POLICY_PATH` 指向的文件
5. 设置界面注入的环境变量（用户显式设置优先）

```json
{
  "maxTurns": 50,
  "tokenBudget": 0,
  "maxConsecutiveToolFailures": 5,
  "audit": true,
  "deniedTools": [],
  "deniedCommandPatterns": ["rm\\s+-rf\\s+(/|~)"],
  "requireConfirmation": ["git\\s+push", "npm\\s+publish"]
}
```

- `maxTurns` / `tokenBudget`：单次任务的轮数与 token 上限。
- `maxConsecutiveToolFailures`：连续工具失败达到阈值后**停止重试**，并在回复末尾说明。
- `deniedTools` / `deniedCommandPatterns`：命中即记为策略违规。
- `requireConfirmation`：推送、发布类命令会单独记审计，提醒需要用户确认。
- `audit`：是否写审计日志。

> 工具的实际执行由 Cursor SDK 内部控制，桥接层目前能**观察并审计**、能**停止续跑**，
> 但不能在工具执行前硬拦截。真正的硬性权限需要等 SDK 提供审批回调。

### 审计

开启 `CURSOR_SDK_AUDIT`（默认开启）后，桥接进程把每次运行写入
`<state-dir>/audit.jsonl`（状态目录由宿主传入，位于会话自己的短路径下）：

- `run.start`：时间、模型、输入长度与摘要、生效的策略；
- `tool`：工具名、参数摘要、状态、连续失败次数；
- `policy.violation` / `tool.confirm_required`：策略命中；
- `run.end`：状态、停止原因（`completed` / `max-turns` / `token-budget` /
  `tool-failure-budget` / `interrupted` / `error`）、轮数与用量。

`result` 事件也带 `stop_reason`，宿主可以直接判断这次为什么停下。

### 评估（Eval）

官方把评估放在 Cursor 平台侧；本地按 Claude Code 的工程实践提供可版本化用例：

```bat
node eval\run-eval.mjs --dry-run --all      :: 只校验用例结构
node eval\run-eval.mjs --case read-agents-md
node eval\run-eval.mjs --all                :: 跑所有用例（会产生模型调用）
```

用例在 `eval/cases.json`，默认 `enabled=false`，避免误触发费用。每个用例启动真实的
桥接进程，按 `result`、轮数和 `audit.jsonl` 断言行为。

### 适用边界

- 需要聊天式地配置一个定时任务时，直接用 Cursor Automations 更合适，不必走 SDK。
- 无法接受模型调用经过 Cursor 路由，或需要非 Node 运行时，本插件不适用。
- 需要平台侧 eval、团队级审计与权限审批时，这些治理能力仍在 Cursor 平台，
  本插件只能提供本地可观测与停止，不能替代平台治理。

## 用量与缓存

- 网关请求不带任何显式缓存指令，命中完全依赖上游的**自动前缀缓存**；
  实测本机 `127.0.0.1:3425` 路由：相同前缀第二次起 `cached_tokens` 命中，
  缓存按 **64 token 块**对齐（`cached = floor(prompt_tokens / 64) * 64`），
  不足一块的尾部每次重新计费。
- 命中条件：system/工具定义/历史消息序列化后逐字节一致；前缀中任何位置插入
  时间戳、变化的工具顺序或动态内容，都会让该位置之后的缓存全部失效。
- 桥接层会开启 `includeUsage`，并在每轮结束时向 stderr 日志写入一行
  `累计用量：输入 … · 输出 … · 缓存读 …（命中率 …%）`；该数据同时通过
  `result.usage` 回传给宿主，显示在会话的 token 面板中。
- 建议用具体提供商的模型 ID（如 `siliconflow/deepseek-ai/DeepSeek-V4.1-Flash`）
  而不是 `auto/...` 路由组，才能从 `/v1/models` 里核对 prompt / cache-read 单价。
- 可选的消耗保护（环境变量）：
  - `CURSOR_SDK_MAX_TURNS`：自动续跑轮数上限，默认 50；
  - `CURSOR_SDK_TOKEN_BUDGET`：单条消息的输入+输出 token 预算，默认 0（不限制），
    超出后停止自动续跑并在回复末尾提示。

> 用量转发依赖对 `cursor-sdk-gateway` 的本地补丁（`providers.js` / `server.js`），
> 升级或重装插件会覆盖；补丁前的文件备份为 `*.bak-nimbus-usage`。

## 已知限制：模型重定向

`cursor-sdk-gateway@0.1.0` 是按 `@cursor/sdk@1.0.x` 的本地执行协议实现的，
而当前插件使用的 SDK 已把运行接口换成 `RunSSE` / `BidiAppend`，
网关会返回 `unsupported content type application/proto` 或 `[unimplemented]`。
桥接进程会把这个情况翻译成明确的中文提示。

在网关适配新版 SDK 之前：

- 使用 **Cursor API Key 直连**（关闭"启用模型重定向"），功能完整；
- 或自行维护一个适配新版协议的网关，并让插件指向它。

## 安装

```bat
scripts\install-cursor-plugin.cmd
```

脚本会构建插件、复制到 `%APPDATA%\Nimbus\plugins\cursor-agent-sdk`，
并在 `bridge` 目录执行 `npm install`。需要 Node.js 22.13 以上版本。

安装后重启 Nimbus，在设置中选择 `Cursor Agent (SDK)`，
配置项表单会自动切换为本插件的字段。
