# Project Desktop Bridge

## 1. 核心理念

让 **Codex Desktop** 和 **Antigravity Desktop（反重力）** 在同一个项目里分工。你可以在 Codex 里请反重力审查改动，也可以在反重力里请 Codex 复现问题、补测试。结果回到发起对话，省去来回复制代码、聊天记录和报错信息的步骤。

桥在使用时按**同一个实际文件夹**查找另一端的项目（双方的配对是以项目为单位的，条件是两个客户端的两个项目间使用至少同一个源文件夹！）。每个环境安装一次，换项目无需手工配对。任务在对方客户端的原生聊天里执行，你可以随时查看和接手。

本项目使用上游 [codex-mcp-bridge](https://github.com/buidangminh23/codex-mcp-bridge) 提供的 Codex 原生中继、账号校验和桌面端适配模块。安装脚本会自动下载并配置所需组件。

## 2. 项目结构

```text
project-desktop-bridge/
├─ install.cmd              Windows 一键安装入口
├─ scripts/
│  ├─ install.ps1           检查并准备 Windows 运行环境
│  ├─ install-wsl.sh        准备 Ubuntu WSL 运行环境
│  ├─ setup.mjs             安装依赖、写入配置并自检
│  ├─ relay.mjs             初始化或复用 Codex 中继线程
│  └─ native-relay.mjs      启动锁定版本的中继
├─ skills/
│  ├─ codex/                Codex 的协作指南
│  └─ antigravity/          反重力的协作指南
├─ src/                     桥的运行代码
│  ├─ main.mjs              MCP 工具和后台服务入口
│  ├─ desktop.mjs           项目匹配与桌面聊天操作
│  ├─ store.mjs、worker.mjs  任务记录、执行和回传
│  ├─ upstream.mjs          上游版本和接口检查
│  ├─ wsl*.mjs              WSL 与 Windows 通信
│  └─ install*.mjs          客户端配置合并、备份与回滚
├─ test/                    自动化测试
├─ package.json             项目依赖和开发命令
├─ package-lock.json        固定安装版本和校验信息
└─ DESIGN.md                设计细节与验证说明
```

## 3. 快速开始

### 第一步　检查电脑和账号

**不用提前安装 Node.js、npm 或上游项目。** 先检查以下条件。

| 项目 | 需要准备什么 |
| --- | --- |
| 电脑 | Windows x64 或 ARM64。能运行 Windows PowerShell 和 `.cmd` 脚本，当前用户可写入仓库和个人目录。 |
| 桌面客户端 | 安装 Codex Desktop 和 Antigravity Desktop，各打开一次并登录。两端需要支持 MCP，反重力还需要支持 Sidecar 和 Stop Hook。 |
| 网络 | 首次安装需要访问 `registry.npmjs.org`。需要下载 Node.js 时还需访问 `nodejs.org`，脚本会用到 Windows 的 `curl.exe` 和 `tar.exe`。 |
| Node.js 与 npm | 脚本优先复用可用的 Node.js 24.2.0 及以上版本和配套 npm。缺少或版本过低时自动安装私有的 Node.js 24.24.0 和 npm，不替换系统版本。 |
| Git（可选） | 用 `git clone` 下载时需要。直接下载 ZIP 可以跳过。 |
| Ubuntu WSL（可选） | 仅远程项目需要。先安装 WSL 和 Ubuntu，启用 Windows 程序互操作，确保两个客户端能打开同一发行版中的项目。Ubuntu 需有 Bash、`wslpath`，下载运行环境时还需 `curl` 或 `wget`、`sha256sum`、`tar` 和 `xz`。 |

保存手头的工作，完全退出两个客户端后再安装。使用时两端要能访问同一个实际项目文件夹。

### 第二步　下载仓库并运行一次脚本

把仓库放在准备长期保留的目录里。可以在 GitHub 点击 **Code → Download ZIP**，解压后双击 **`install.cmd`**。使用 Git 的用户也可以在 PowerShell 中执行下面三行。

```powershell
git clone https://github.com/AmanWhoLikeYou/project-desktop-bridge.git
cd project-desktop-bridge
.\install.cmd
```

**也用 Ubuntu WSL？** 在 Windows 的仓库目录里，把最后一行换成下面这条即可同时安装 Windows 和 Ubuntu 端。发行版名称不同可用 `wsl -l -q` 查看并替换 `Ubuntu`。

```powershell
.\install.cmd --wsl Ubuntu
```

看到 `Installation complete` 即表示安装和配置检查通过。无需手动安装 Node.js、运行 npm 或另行下载上游仓库。

<details>
<summary>脚本会安装什么、改哪些文件？</summary>

- 自动下载的 [Node.js 24.24.0](https://nodejs.org/dist/v24.24.0/) 会经过 SHA-256 校验。运行环境和依赖保存在 `~/.local/share/project-desktop-bridge/`，不改系统 PATH。
- 按锁文件安装上游稳定版 [`@minhspark/codex-mcp-bridge@2.7.11`](https://www.npmjs.com/package/@minhspark/codex-mcp-bridge/v/2.7.11)、MCP SDK、Zod 等依赖，跳过上游的通用安装钩子。
- 在 Windows 的 `~/.codex/` 注册 `codex-native-relay`，启用桌面任务并复用或创建一个内部执行线程。WSL 通过 Windows 中继访问 Codex Desktop。
- 在 `~/.codex/` 和 `~/.gemini/config/` 配置两端的 MCP 工具与 Skill，同时为反重力安装全局后台服务（Sidecar）和任务结束钩子（Stop Hook）。
- 已有同名中继、桥服务和 Skill 会更新。修改前备份原文件，保留其他服务和已有项目记录。若自行改过同名 Skill，请先保留自己的修改。Windows 备份在仓库的 `.bridge-local/`，WSL 备份在 `~/.local/state/project-desktop-bridge/`。

</details>

### 第三步　验证双向协作

重新打开两个客户端，在两边添加并保存**同一个项目文件夹**。各开一个新聊天，分别试一次下面的请求。

| 在哪里说 | 可以直接复制的请求 |
| --- | --- |
| Codex | 请用 project-desktop-bridge 让反重力新建聊天，只回复 AG-OK，不改文件，等它回复后告诉我结果。 |
| 反重力 | 请用 project-desktop-bridge 让 Codex 新建聊天，只回复 CODEX-OK，不改文件，等它回复后告诉我结果。 |

在目标客户端看见新聊天，且发起方分别收到 `AG-OK` 和 `CODEX-OK`，就确认了两条路径都能工作。

## 4. 使用介绍和建议

直接在聊天里说明**交给谁、做什么、能否改文件、怎么返回结果**。无需自己拼工具参数。

| 场景 | 示例 |
| --- | --- |
| 只读审查 | 请反重力检查当前改动里的空输入处理，只列出能复现的问题和文件位置。 |
| 分工实现 | 请 Codex 只修改测试目录，为刚才讨论的边界条件补测试，运行后汇报。 |
| 阅读已有聊天 | 帮我列出这个项目在反重力里的最近聊天，我选好后再总结。 |
| 继续原对话 | 继续刚才那条 Codex 聊天，让它根据这次的报错复查。 |
| 多轮协作 | 请和反重力讨论两轮，先比较两个方案，再给出共同建议，期间不要改文件。 |
| 后台执行 | 请交给 Codex 在后台检查测试失败的原因，允许完成后向当前聊天回传一次结果。 |

- **区分新任务和续派。** 默认新建聊天。要保留上下文，就明确指定已有聊天。默认等待结果（`inline`），多轮讨论也用这种方式。后台回传（`notify`）需要明确授权，期间保持两个客户端运行。
- **避免同时修改同一文件。** 两端共享实际工作目录，建议一方实现、一方审查，或明确划分可修改的文件。只把愿意交给对方处理的内容写进任务。
- **选对项目和模型。** 出现多个候选目录时，指定完整路径。WSL 项目应在两端使用同一发行版、同一目录，Windows 中继与 WSL 使用同一 Codex 账号。需要指定模型时直接写进请求，可用模型和推理档位取决于目标账号与客户端。
- **超时先查原任务。** 让发起方查询刚才的任务状态，避免重复派发。若工具不可用，确认两端的 `project-desktop-bridge` 各有 5 个工具，Codex 的 `codex-native-relay` 及反重力的全局 Sidecar 已启用，再重启客户端。
- **Windows 原生中继被回收时**，Windows 客户端和 WSL 网关仅在账户管道不存在且请求确定未发送时，才会按需查找同一用户、同一登录会话的唯一 Codex Desktop 应用服务器。验证桌面进程和管道归属后，桥在进程内调用同一账户中继处理程序。请保持 Codex Desktop 运行。找不到唯一可验证的桌面时保留原错误，投递状态不明时不重发。
- **指定模型新建 Codex 对话。** 桥接在目标环境检查模型缓存。缓存缺失或已满 300 秒时，会用目标环境中 Codex Desktop 的 CLI 预先查询模型列表，最多两次，共等待约 13 秒。未能刷新时仍由桌面客户端执行原生校验。只有明确收到对应模型和档位的建聊前校验错误，才会保留原任务、模型和档位，等待 4 秒后再尝试一次。第二次仍被拒绝时返回 `CODEX_MODEL_VALIDATION_FAILED`。断连或投递不明时只对账，不盲目重发。
- **更新或迁移。** 客户端配置引用仓库的绝对路径。拉取更新或移动仓库后，在新位置重跑原安装命令并重启两端。保留 `.bridge-local/`，其中可能包含任务内容和配置备份，请勿上传。

更多细节见 [设计说明](DESIGN.md)、[Codex 协作指南](skills/codex/project-desktop-bridge/SKILL.md) 和 [反重力协作指南](skills/antigravity/project-desktop-bridge/SKILL.md)。
