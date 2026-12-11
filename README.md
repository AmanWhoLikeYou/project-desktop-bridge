# Project Desktop Bridge

> 让 **Antigravity** 与 **Codex Desktop** 在同一项目的各自原生聊天中安全、可视、可控地双向协作。

## 为什么做这个工具

同时使用 Antigravity 和 Codex Desktop 开发同一个项目时，通常会遇到三类痛点：

- **人工搬运上下文成本高**：在两个桌面端之间反复复制需求、代码定位、评审意见和验收结果。
- **后台 CLI 不可视、不可控**：纯命令行后台代理无法在桌面端看到过程、无法中途审批或插话接管，也难以灵活指定桌面端模型和推理档位。
- **缺少可靠的工程兜底**：多轮派工容易出现并发改同一聊天撞车、网络/中继超时丢包导致重复派发，或者跨项目串台。

`project-desktop-bridge` 通过原生桌面通道与持久化作业队列，把双端协作变成“一句话发起、原生界面实时可见、支持多轮交叉讨论”的标准工作流。

## 核心能力

- **按共享源码目录自动匹配（免逐个手工配对）**：调用工具省略 `linkId` 时，自动按同一物理目录和同宿主机匹配对端项目；多目录歧义时返回候选列表供确认，绝不盲猜。
- **原生桌面聊天双向协作**：支持列举聊天、读取上下文、默认新建原生聊天或续派已有聊天，所有执行过程都在各自桌面客户端实时可见，支持人工随时审批与接管。
- **同一任务内多轮来回协作**：默认 `inline` 模式配合状态查询与定时唤醒，可在单次对话内连续发起多轮“分析 → 实现 → 审阅 → 修复”闭环。
- **Codex 模型与推理档位控制**：发往 Codex 的任务由 MCP 工具级默认使用 `gpt-6.2-sol` 与 `xhigh`（极高），支持按次覆盖或通过环境变量统一调整。
- **可靠的状态机与并发隔离**：基于本地 SQLite 持久化任务、单目标聊天占用锁（防并发撞车）、幂等 `requestId` 校验与 `delivery_unknown` 自动对账恢复。
- **Windows 本地与 Ubuntu WSL 隔离支持**：两套环境独立登记与存储状态，互不混用。

## 组成部分

| 组件 | 作用 | 源码位置 |
| :--- | :--- | :--- |
| **对称 MCP 服务（5 个工具）** | 提供 `bridge_list_chats`、`bridge_read_chat`、`bridge_submit`、`bridge_get_job`、`bridge_wait_job`；未配对项目自动驱动 Antigravity → Codex `inline` 队列 | [src/main.mjs](src/main.mjs)、[src/desktop.mjs](src/desktop.mjs) |
| **SQLite 状态库与作业引擎** | 管理配对记录、任务状态机、目标聊天占用锁、丢包恢复与幂等指纹校验 | [src/store.mjs](src/store.mjs)、[src/worker.mjs](src/worker.mjs)、[src/transcript.mjs](src/transcript.mjs) |
| **Antigravity 项目 Sidecar** | 为已配对项目托管后台心跳、Codex → Antigravity 反向派工与 `notify` 回执推送 | [src/main.mjs](src/main.mjs)、[src/install.mjs](src/install.mjs) |
| **Stop Hook** | 捕获 Antigravity 工作区空闲事件，提前唤醒 Sidecar 完成对账 | [src/main.mjs](src/main.mjs)、[src/store.mjs](src/store.mjs) |
| **双端专用 Skill** | 规范 Antigravity 与 Codex 的自动匹配、默认新建聊天、档位映射与弹窗确认流程 | [Antigravity Skill](skills/antigravity/project-desktop-bridge/SKILL.md)、[Codex Skill](skills/codex/project-desktop-bridge/SKILL.md) |
| **上游适配与 WSL 网关** | 校验 `@minhspark/codex-mcp-bridge` 接口契约，桥接 Ubuntu WSL 与 Windows 桌面中继 | [src/upstream.mjs](src/upstream.mjs)、[src/wsl.mjs](src/wsl.mjs)、[src/wsl-native.mjs](src/wsl-native.mjs) |

## 从下载到使用

### 1. 环境准备

- Windows（以及可选的 Ubuntu WSL）
- **Node.js 24+**
- 已安装并登录 **Antigravity** 与 **Codex Desktop**
- 本机已安装兼容版本的 `@minhspark/codex-mcp-bridge`（`>=2.7.8 <3.0.0`；若不在全局默认路径，可通过环境变量 `PROJECT_BRIDGE_UPSTREAM` 指定其绝对路径）

### 2. 下载与安装依赖

```powershell
git clone https://github.com/AmanWhoLikeYou/project-desktop-bridge.git
cd project-desktop-bridge
npm install
```

### 3. 首次配对与全局安装

先选一个两端都已打开/保存的共享项目目录，执行一次配对与安装（会自动写入双端 MCP 配置、全局双端 Skill、Stop Hook 与该项目的 Sidecar，已有配置会自动备份到 `.bridge-local/`）：

```powershell
# 1) 按共享目录自动查找两端项目并登记配对（<link-id> 为自定义英文名，如 my-app）
node src/main.mjs pair my-app "D:\path\to\your-project"

# 2) 只读预览将要修改的配置文件
node src/install.mjs my-app

# 3) 正式应用安装
node src/install.mjs my-app --apply
```

> 已知两端项目 UUID 时，也支持四参数显式配对：`node src/main.mjs pair <link-id> <codex-project-id> <antigravity-project-id> <absolute-shared-folder>`。

### 4. 重启客户端并验证

**彻底退出并重新打开 Antigravity 和 Codex Desktop**（让双端加载新版 MCP 工具与 Skill），然后运行自检：

```powershell
# 检查配对项目、Sidecar 心跳和双端聊天连通性
node src/main.mjs probe my-app

# 运行全量自动化测试
npm test
```

### 5. 开始协作

完成首次安装后，日常使用分为两种场景：

- **Antigravity → Codex 协作与双端互读（任意新项目免手工 `pair`）**
  - 只要 Antigravity 和 Codex Desktop 保存了**同一个物理源码目录**，直接在新对话里说：
    - 「和 Codex 一起深度分析这个模块，并多轮讨论优化方案」
    - 「让 Codex 实现这个改动，我在旁边监工并测试」
  - 桥会自动按源文件夹匹配对端项目、默认新建 Codex 聊天并使用 `gpt-6.2-sol` + `xhigh` 执行。
- **Codex → Antigravity 反向派工或 `notify` 后台回传**
  - 受 Antigravity 项目 Sidecar 机制限制，目标新项目需要先补跑一次 `pair` + `install --apply` 并保持该项目在 Antigravity 中打开。

### 常用配置与运维命令

```powershell
# 查看已登记配对 / 排查单个作业状态
node src/main.mjs links
node src/main.mjs job <job-id>

# 更新仓库代码后，预览并同步最新的 Sidecar 与双端 Skill（保留已有自定义配置）
node src/install.mjs my-app --update
node src/install.mjs my-app --apply --update
```

- **覆盖默认 Codex 模型或档位**：在 MCP 配置的 `env` 中设置 `PROJECT_BRIDGE_DEFAULT_CODEX_MODEL`（默认 `gpt-6.2-sol`）或 `PROJECT_BRIDGE_DEFAULT_CODEX_EFFORT`（默认 `xhigh`）。
- **Ubuntu WSL 项目**：在 Ubuntu 端使用 Node.js 24（与 Windows 保持同一 Codex 账号），在本仓库目录执行相同的 `pair` / `install --apply` / `probe` 命令即可；WSL 状态与备份独立保存在 `~/.local/state/project-desktop-bridge`。
