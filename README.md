# Antigravity 与 Codex 桌面协作桥

双方通过 `project-desktop-bridge` MCP 从当前原生聊天发起协作。桥按共享源码目录匹配已保存的桌面项目，将作业持久化到 SQLite。Windows 本地项目和 Ubuntu 项目分别保存状态。

## 按共享目录协作

在两端保存同一源码目录后，从该项目的原生聊天发起协作。五个 MCP 工具都可省略 `linkId`，桥优先复用唯一匹配的登记配对，否则实时匹配共享目录。多个目录匹配时，工具返回 `PROJECT_MATCH_AMBIGUOUS` 和候选目录，确认后带绝对路径 `root` 重试。需要指定登记配对时可传入 `linkId`。派工默认在对端新建聊天，需要续派时指定已有聊天。

未登记的项目可从任一侧列出和读取对端聊天。Antigravity 向 Codex 进行 `inline` 派工时，MCP 进程会在提交和查状态时驱动队列，无需项目 Sidecar。Codex 向 Antigravity 派工以及 `notify` 后台回传都需要运行中的项目 Sidecar。后台回传要在发起请求时授权，回执会触发来源聊天的桌面回合。查询 `inline` 作业时可用 `bridge_get_job` 或 `bridge_wait_job`，后者单次最多等待 25 秒。后续调用沿用同一 `jobId`，并将上次的 `seq` 传给 `afterSeq`。如果使用 `root` 消歧，查询时也传同一目录。

投往 Codex 的任务可在 `bridge_submit` 指定 `model` 和 `effort`。省略时由 MCP 使用 `gpt-6.2-sol` 和 `xhigh`，可在 MCP 进程环境中通过 `PROJECT_BRIDGE_DEFAULT_CODEX_MODEL` 和 `PROJECT_BRIDGE_DEFAULT_CODEX_EFFORT` 分别覆盖。模型与档位能否组合由 Codex 校验。投往 Antigravity 时传入这些选项会返回 `UNSUPPORTED_OPTION`。

## 配置另一个本地项目

需要 Windows、Node.js 24、已登录的两个桌面客户端，以及兼容的本机 `@minhspark/codex-mcp-bridge`。适配层接受 `>=2.7.8 <3.0.0` 的稳定版本，并在使用前核对所需接口。若包安装在其他位置，可通过 `PROJECT_BRIDGE_UPSTREAM` 指定绝对路径。

运行 `npm install` 可在本项目安装 MCP SDK 和 Zod。两项依赖分别优先从本项目解析，缺少时使用上游桥接包的依赖，因此已有完整上游安装的环境可以直接运行。双方项目需要保存同一个本地源码目录。Antigravity 项目可以包含其他目录，每个配对选择一个共有目录。

```powershell
node src/main.mjs pair <link-id> <absolute-shared-folder>
node src/install.mjs <link-id>
node src/install.mjs <link-id> --apply
node src/install.mjs <link-id> --update
node src/install.mjs <link-id> --apply --update
node src/main.mjs probe <link-id>
npm test
```

两参数 `pair` 根据共享目录查询两端的项目 ID。找不到匹配项目时返回 `PROJECT_MATCH_NOT_FOUND`，存在多个候选时返回 `PROJECT_MATCH_AMBIGUOUS`。已知项目 ID 时可用 `node src/main.mjs pair <link-id> <codex-project-id> <antigravity-project-id> <absolute-shared-folder>` 指定配对。

`install` 默认只读预览。`--apply` 合并两个 MCP 配置，安装 Stop Hook、注册项目 Sidecar，并同步安装双端专用 Skill（`~/.gemini/config/skills/project-desktop-bridge/SKILL.md` 与 `~/.codex/skills/project-desktop-bridge/SKILL.md`）。已有配置的备份保存在 `.bridge-local`。托管命令、参数、必需环境变量或 Skill 内容发生冲突时，先用 `--update` 查看字段级差异，再用 `--apply --update` 应用。更新保留 Codex TOML 注释、自定义超时、其他环境变量以及其他 MCP 和 Hook 条目。

首次加载后若当前聊天未看到工具，重新连接两端的 MCP。`probe` 可确认项目、可列出的聊天和 Sidecar 心跳。排查具体任务时可在本机用 `node src/main.mjs job <job-id>` 查看状态。

升级时一并重启使用同一状态库的 MCP 和 Sidecar，首个新版进程会迁移原有数据库并回填在途占用。

## Ubuntu 配对

Antigravity 使用 Application 设置中的 WSL 入口连接 Ubuntu，Codex 使用同一个发行版上的远程项目。两端配对时使用 Linux 的实际源码目录。Ubuntu 也使用 Node.js 24 和已安装的桥接包，且需要 Windows 互操作可用。Windows 的 Codex 中继继续管理原生聊天，Ubuntu 和 Windows Codex 账号须一致。

在 Ubuntu 中从本仓库运行相同的 `pair`、`install` 和 `probe` 命令。也可在 PowerShell 里用 `wsl.exe -d Ubuntu --cd <本仓库的 Windows 路径> --exec <Ubuntu 中 node 的绝对路径>` 执行。Ubuntu 状态与备份保存在 `~/.local/state/project-desktop-bridge`。Ubuntu 的原生中继请求会核对项目 ID、远程宿主和 Linux 目录；聊天创建和派工仍由 Codex Desktop 处理。

配对时使用两个客户端共有的项目路径，例如 `/home/your-user/projects/my-project`。Antigravity 项目可以保留其他工作区目录。实机验收覆盖了双向历史读取、创建原生聊天、给已有聊天续派任务、完成结果回写。Antigravity 的 Ubuntu 环境会独立请求 MCP 工具授权。

父工程和子工程需要分别从各自的原生项目聊天发起协作。两端保存父工程后，可用新的配对名登记其精确路径。

## 状态与兼容范围

- `accepted` 表示原生投递已被受理。`completed` 表示查到了该任务对应的原生执行结果。`returnState=delivered` 表示来源聊天里已看到对应的回执。
- `delivery_unknown` 表示客户端可能已收到投递，桥在对账期间保留目标占用。Codex 新聊天的派工回包丢失后，桥先凭原创建回执找回聊天，再按任务标记兜底。已绑定的 Codex 回合按回合 ID 查询，最多翻阅 5 页。
- 已绑定的回合在观察中断时保留状态和占用，按 4、8、15、30 秒退避重试。`observationState` 显示是否可以观测，`lastObservedAt` 记录最近一次有效观测，稳定期间最多每 30 秒更新一次。
- `unverified` 表示结果待核实。观测到目标空闲但缺少终态证据时有 15 秒宽限，未绑定作业的对账仍有 2 分钟上限。终态释放派工目标的占用，`notify` 可向来源聊天发送待核实回执。
- 同一个配对和来源聊天使用原 `requestId` 重试，会取回原作业。请求内容或执行选项变化时会返回 `REQUEST_CONFLICT`。同一状态库内，多个配对向同一个原生聊天派工或发送回执时共用占用；写入其他聊天的同一个文件需要另行协调。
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
- `skills/antigravity/project-desktop-bridge/SKILL.md` 与 `skills/codex/project-desktop-bridge/SKILL.md` 为双端专用协作 Skill（`install` 会按端自动同步到全局目录，也可按需手动复制）。
