# Project Desktop Bridge

在 **Codex Desktop** 和 **Antigravity Desktop** 之间新建聊天、续派、读取记录和回传结果。两端在各自的原生聊天中运行，用户可在客户端查看并接管。Windows 和 Ubuntu WSL 分开安装、匹配和保存任务。

## 快速开始

需要 Node.js 24+、已登录的两个桌面客户端和兼容的 `@minhspark/codex-mcp-bridge`（稳定版 `>=2.7.8 <3.0.0`）。请先配置上游 Codex Native Relay。非默认安装位置可用 `PROJECT_BRIDGE_UPSTREAM` 指定包的绝对目录。MCP SDK 和 Zod 优先使用本项目依赖，也可从上游解析。

每个环境执行一次以下步骤，已有配置请先看预览。更新配置会备份被替换文件，保留其他服务和旧配对。若自行修改过同名 Skill，请先合并修改，`--update` 会以仓库版本覆盖同名 Skill。

```powershell
npm install
node src/install.mjs --global --update
node src/install.mjs --global --update --apply
node src/main.mjs status
```

- 在 Antigravity 的 Plugins → Installed → MCP Servers 中重启 `project-desktop-bridge`，确认显示 5 个工具。在 Codex 新开聊天使用新版工具，若仍有旧描述请重载客户端。
- 确认同一环境的 Antigravity 已打开并启用全局 Sidecar。`status` 的 `available` 表示最近 120 秒内收到心跳，`pendingRoutes` 是还有待处理任务的动态路径数。心跳并不能证明一次真实投递成功。
- 在两边保存同一个物理源码目录即可协作。Windows 和 Ubuntu 要在各自宿主机内匹配，Ubuntu 远程项目需要与 Windows 中继使用同一个 Codex 账号。

## 双向协作

在发起聊天中说明目标和任务，例如“请让反重力检查这个模块的边界条件，在新聊天里给出复现步骤”或“请让 Codex 用 6.3 Astra 高档位审阅当前改动”。默认新建聊天，明确要求续派时才使用目标聊天 ID。

| 能力 | Codex → Antigravity | Antigravity → Codex |
| --- | --- | --- |
| 按目录发现、聊天列表、历史、新建、续派 | 支持 | 支持 |
| 同步等待与多轮协作 | 全局 Sidecar | 全局 Sidecar，MCP 也能推进 inline 任务 |
| 异步回传 notify | 全局 Sidecar | 全局 Sidecar |
| 标题 | ConversationService 的 title | Native Relay 的 title |
| 模型 | 原生 ID 或 flash_lite、flash、pro | Codex 模型 ID，如 gpt-6.3-astra |
| 推理档位 | 受支持的 Gemini 模型变体 | 中继的 thinking 字段 |

### 选择模型

- 发往 Codex 时，保留默认 `gpt-6.2-sol` 和 `xhigh`，可分别通过 `PROJECT_BRIDGE_DEFAULT_CODEX_MODEL`、`PROJECT_BRIDGE_DEFAULT_CODEX_EFFORT` 覆盖。可按次传 `model: "gpt-6.3-astra"`。中继暂不接收 `persistent`。
- 发往 Antigravity 时，省略模型使用原生默认行为。指定 `gemini-4-hydrogen` 或 `gemini-4-neon` 时可配合 `low`、`medium`、`high`、`xhigh`，桥会拼成单个原生 ID，例如 `gemini-4-hydrogen-high`。其他模型使用完整原生 ID，不传独立档位。别名和原生 ID 的可用性取决于客户端与账号，原生服务可能回退或拒绝。
- 对 Antigravity 续派时，默认使用代理消息。指定模型时，原生 Agent API 要求 `--as-user`，聊天中会显示为用户回合，正文保留来源和任务标记。回执中的 `requestedModel` 是请求值，`observedModel` 只在原生记录提供时返回。

### MCP 调用约定

两个客户端都提供 `bridge_list_chats`、`bridge_read_chat`、`bridge_submit`、`bridge_get_job` 和 `bridge_wait_job`。默认省略 `linkId`。多目录候选需确认后传绝对路径 `root`，同一目录有多个目标项目时先处理重复项目。工具返回的候选不会自动触发投递。

```json
{
  "requestId": "68f17031-20d3-48de-8e89-9d248b1aea40",
  "target": { "title": "边界条件审查" },
  "prompt": "请只读检查输入为空的情况，给出复现步骤。",
  "returnMode": "inline"
}
```

每项独立任务生成新的 UUID。续派改用 `target: { chatId }`。请求超时或 `delivery_unknown` 时查原作业，或按原参数、原 UUID 重试。收到 `notify` 的结果回合禁止再次自动派工。多轮讨论用 `inline`。

## 实现与运维

详见 [设计与验证说明](DESIGN.md)、[Codex Skill](skills/codex/project-desktop-bridge/SKILL.md) 和 [Antigravity Skill](skills/antigravity/project-desktop-bridge/SKILL.md)。

```powershell
node src/main.mjs status
node src/main.mjs job <job-id>
node --test
```

Windows 状态和备份位于 `.bridge-local/`，WSL 位于 `~/.local/state/project-desktop-bridge`。更新后重新运行全局安装并重载相关服务。预览再次执行应显示空变更。

### 兼容旧版

旧版登记与历史记录保留。仅当明确指定旧 `linkId` 时使用对应的专属 Sidecar。旧路径失效不会影响新任务的实时匹配。需要维护旧项目时可用 `node src/main.mjs links`、`node src/main.mjs probe <link-id>`、`node src/install.mjs <link-id> --update`。旧版 `pair` 命令仍可用，日常无需执行。不要把失效记录直接改绑到其他项目。
