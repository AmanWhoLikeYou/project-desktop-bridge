# Antigravity 与 Codex 桌面协作桥

配对两个已保存的桌面项目。双方通过 `project-desktop-bridge` MCP 从当前原生聊天发起协作，Antigravity 的项目 Sidecar 托管队列。Windows 本地项目和 Ubuntu 项目分别注册和保存状态。

## 使用现有配对

使用自己在 `pair` 命令中设置的配对名，例如 `my-project`。在相应项目的 Antigravity 或 Codex 聊天中可以说「用 `project-desktop-bridge`，在 `my-project` 中读取对方的『实现』聊天，把下面的任务交给它，结束后把结果送回我当前聊天」。如需新开执行聊天，把「交给它」改成「在对方项目新开聊天并执行」。

后台回传要在发起请求时授权。选择 `notify` 后，桥会把任务的终态回执送入来源聊天，该通知会触发一个桌面回合。选择 `inline` 时，来源聊天使用 `bridge_wait_job` 读取结果。单次最多等待 25 秒，Codex 安装时默认的工具超时是 35 秒。后续调用沿用同一 `jobId` 并将上次的 `seq` 传给 `afterSeq`。

## 配置另一个本地项目

需要 Windows、Node.js 24、已登录的两个桌面客户端，以及兼容的本机 `@minhspark/codex-mcp-bridge`。适配层接受 `>=2.7.8 <3.0.0` 的稳定版本，并在使用前核对所需接口。若包安装在其他位置，可通过 `PROJECT_BRIDGE_UPSTREAM` 指定绝对路径。

运行 `npm install` 可在本项目安装 MCP SDK 和 Zod。两项依赖分别优先从本项目解析，缺少时使用上游桥接包的依赖，因此已有完整上游安装的环境可以直接运行。双方项目需要保存同一个本地源码目录。Antigravity 项目可以包含其他目录，每个配对选择一个共有目录。

```powershell
node src/main.mjs pair <link-id> <codex-project-id> <antigravity-project-id> <absolute-shared-folder>
node src/install.mjs <link-id>
node src/install.mjs <link-id> --apply
node src/install.mjs <link-id> --update
node src/install.mjs <link-id> --apply --update
node src/main.mjs probe <link-id>
npm test
```

`install` 默认只读预览。`--apply` 合并两个 MCP 配置，安装 Stop Hook 并注册项目 Sidecar。已有配置的备份保存在 `.bridge-local`。托管命令、参数或必需环境变量发生冲突时，先用 `--update` 查看字段级差异，再用 `--apply --update` 应用。更新保留 Codex TOML 注释、自定义超时、其他环境变量以及其他 MCP 和 Hook 条目。

首次加载后若当前聊天未看到工具，重新连接两端的 MCP。`probe` 可确认项目、可列出的聊天和 Sidecar 心跳。排查具体任务时可在本机用 `node src/main.mjs job <job-id>` 查看状态。

## Ubuntu 配对

Antigravity 使用 Application 设置中的 WSL 入口连接 Ubuntu，Codex 使用同一个发行版上的远程项目。两端配对时使用 Linux 的实际源码目录。Ubuntu 也使用 Node.js 24 和已安装的桥接包，且需要 Windows 互操作可用。Windows 的 Codex 中继继续管理原生聊天，Ubuntu 和 Windows Codex 账号须一致。

在 Ubuntu 中从本仓库运行相同的 `pair`、`install` 和 `probe` 命令。也可在 PowerShell 里用 `wsl.exe -d Ubuntu --cd <本仓库的 Windows 路径> --exec <Ubuntu 中 node 的绝对路径>` 执行。Ubuntu 状态与备份保存在 `~/.local/state/project-desktop-bridge`。Ubuntu 的原生中继请求会核对项目 ID、远程宿主和 Linux 目录；聊天创建和派工仍由 Codex Desktop 处理。

配对时使用两个客户端共有的项目路径，例如 `/home/your-user/projects/my-project`。Antigravity 项目可以保留其他工作区目录。实机验收覆盖了双向历史读取、创建原生聊天、给已有聊天续派任务、完成结果回写。Antigravity 的 Ubuntu 环境会独立请求 MCP 工具授权。

## 状态与兼容范围

- `accepted` 表示原生投递已被受理。`completed` 表示查到了该任务对应的原生执行结果。`returnState=delivered` 表示来源聊天里已看到对应的回执。
- `delivery_unknown` 表示客户端可能已收到投递，桥在对账期间保留目标占用。已绑定的 Codex 回合按回合 ID 查询，最多翻阅 5 页。未绑定的任务按正文首行的任务标记关联。
- `unverified` 表示对账到期后结果仍待核实。目标空闲但缺少终态证据时有 15 秒宽限，持续无法对账时有 2 分钟上限，截止时间跨进程重启保留。终态会释放目标占用，并在 `notify` 模式下向来源聊天发送待核实回执。重复提交同一个请求 ID 会取回原任务。
- `bridge_list_chats` 返回 `limit` 和 `truncated`。当查询窗口达到上限时，列表可能省略更早的聊天。已知聊天 ID 可以直接读取，桥会核对项目归属。
- Antigravity 历史从本地 transcript 尾部分页，派工和回执确认按持久化的字节偏移增量读取。16 MiB 预算适用于单条记录或单次增量扫描。旧聊天尚无本地 transcript 时，读取会返回 `HISTORY_UNAVAILABLE`。
- `~/.gemini/config/hooks.json` 中的 Stop Hook 让配对工作区的空闲事件提前唤醒对账。任务结果由自身的 transcript 执行段确认，Sidecar 定期轮询作为兜底。
- Windows 进程证据使用 45 秒缓存，每次调用都复核 PID 和启动时间，并独立检查账号、对话、项目和工作区。WSL 按发行版和脚本路径缓存路径转换，并在原生写入前核对项目。Sidecar 启动时先写一次心跳，随后每 12 秒刷新，每 5 分钟运行一次 SQLite `PASSIVE` checkpoint。
- Windows Antigravity 由桌面端生成新聊天标题。Ubuntu 的 Conversation API 可接收指定标题。
- Antigravity 原生 `send-message` 把发往已有聊天的提示词记录为系统送达消息。新建聊天的首条提示词在实机记录中显示为用户输入。两种投递都触发原生执行，Antigravity 自己决定该回合能调用哪些工具。

## 代码入口

- `src/main.mjs` 注册对称 MCP 工具与项目内 Sidecar。
- `src/desktop.mjs` 使用原生项目、聊天、调度和日志接口。
- `src/upstream.mjs` 集中管理上游版本范围、接口契约和 MCP 依赖加载。
- `src/store.mjs` 和 `src/worker.mjs` 持久化派工、完成结果和回执。
- `src/transcript.mjs` 将原生输入与任务标记关联，输出公开消息。
- `src/wsl.mjs` 与 `src/wsl-native.mjs` 连接 Ubuntu Sidecar 和 Windows 端桌面中继，核对回传的宿主及项目。
