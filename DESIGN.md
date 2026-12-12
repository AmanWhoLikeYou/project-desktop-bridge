# 双向桌面桥的设计与验收

## 目标与边界

双方使用相同的五个 MCP 工具、路径匹配规则、持久化任务状态、回执与重试规则。正常运行时，两端都由每个宿主机上的全局 Sidecar 从同一 SQLite 队列领取任务。安装全局服务后，新项目无需再运行 `pair`，也无需为每个项目配置 Sidecar。后台进程随 Antigravity 客户端运行。

```mermaid
flowchart TB
    C[Codex MCP] --> R[校验发起聊天并匹配当前项目]
    A[Antigravity MCP] --> R
    R --> Q[(本机 SQLite 作业队列)]
    Q --> W[全局 Sidecar]
    W --> V[复核账号、宿主机、物理目录与项目 ID]
    V --> CR[Codex Native Relay]
    V --> AR[Antigravity ConversationService 和 Agent API]
    CR --> O[核对目标聊天、原生回合与任务标记]
    AR --> O
    O --> Q
    Q --> F[inline 查询或 notify 回传原聊天]
```

## 一项任务如何执行

1. **查找项目**。从宿主提供的聊天上下文验证发起者，按相同宿主机和真实目录匹配两个客户端保存的项目。排除 Sidecar 自动生成的空项目。对端无项目或候选有歧义时停止，不猜测目标。多目录候选允许用 `root` 限定发起者的活动工作区。
2. **保存快照**。动态 ID 由目录身份、宿主机、两个项目 ID 确定。任务携带这次匹配的快照，不向 `links` 表添加长期配对。重启后按待处理任务复原路由。显式 `linkId` 使用原来的专属路径。旧客户端发起、升级后重试的任务仅在两端项目和物理目录一致时复用原回执。
3. **领取与发送**。两端共用 `submitJob`、`workDesktop` 和 `workOnce`。发送前重新核对原项目，目录替换或宿主变化时禁止转投。SQLite 的序号条件更新和目标占用约束防止并发重复发送。新旧通路共享同一个目标占用键。
4. **核对结果**。以原生回合 ID 或独立任务标记关联结果，Codex 提取最终消息，Antigravity 增量读取本地记录。相同请求 UUID 重试保留原作业。投递不确定时只对账，避免盲目重发。明确拒绝的输入可在调整后使用新 UUID。
5. **交付**。默认 `inline` 等待并查询。`notify` 由全局 Sidecar 向原发起聊天投递一次，单独核对 `returnState`。结果回合禁止再次自动派工。Stop Hook 仅提供提前唤醒提示，不能代替原生结果证据。

## 原生接口差异

| 项目 | Codex | Antigravity |
| --- | --- | --- |
| 新建 | Native Relay 的 create_thread | ConversationService 的 CreateConversation 显式传 projectId、title、model、prompt |
| 续派 | send_message_to_thread | agentapi send-message，指定模型时使用 --as-user 并保留派工来源 |
| 档位 | 中继支持的 thinking 枚举 | Hydrogen 和 Neon 的 model ID 后缀 |
| 回执 | 原生 turn 与最终消息 | transcript.jsonl 的任务边界、最终回复和空闲状态 |
| 无全局心跳 | 发往 Codex 的 inline 可由发起方 MCP 继续推进 | 写入依赖原生 Sidecar，缺失时返回 WORKER_UNAVAILABLE |

Google [Sidecars 文档](https://antigravity.google/docs/sidecars/) 说明了后台生命周期与 agentapi 新建聊天的项目绑定要求。这里使用 Antigravity 客户端附带的 Conversations API 说明中公开的 `CreateConversation`，直接指定目标项目。全局 Sidecar 通过宿主提供的本地地址和凭据调用服务。桥不将这些凭据写入作业。模型变体遵循 [Google 模型与思考档位说明](https://antigravity.google/docs/models/)，可用性仍由原生客户端和账号决定。

## 验收记录

### 上游 2.7.11 兼容性

一键安装将桥与 Windows 原生中继固定到同一份 `@minhspark/codex-mcp-bridge@2.7.11`。更换中继路径后，已启动的客户端可能仍持有旧进程。完全退出并重新打开两个客户端，再用 Codex 的 `native_relay_status` 检查 `companion` 的实际版本。

- [上游 2.7.11](https://github.com/buidangminh23/codex-mcp-bridge/releases/tag/v2.7.11) 在已连接的通道失去响应时，可以为 `list_projects` 和 `read_thread` 换连接重试一次。Windows 桥为这两类读取预留 32 秒，覆盖中继的 30 秒请求时限。WSL 网关已有 45 秒。新建和续派的超时及投递规则保持不变。
- Windows 和 Ubuntu WSL 均验证了 2.7.11 模块加载、两端 MCP 工具定义与 2.7.8 一致、只读项目查询。Windows 另验证了当前目录的实时匹配。自动化测试在 Windows 通过 77 项，在 WSL 通过 75 项并跳过 2 项 Windows 专用测试。
- [断连回归测试](test/relay-recovery.test.mjs) 用真实上游客户端连接隔离的模拟桌面，验证两类读取能恢复、原连接上已发送的请求能正常结束、回执不明的发送不会重放。本轮只读联调时，已启动的桌面中继仍为 2.7.8。以下真实派工记录来自升级前的验收。

### 升级前的双向桌面验收

2026-12-12，Windows 原生桌面。发起验收的原 Codex 聊天仍持有旧版 MCP，所以它只负责委托反重力。以下正式验收任务由已重载的反重力 MCP 和新建的 Codex 桌面聊天发起。检查 SQLite 作业记录确认两端使用相同的 `auto-` 路由，未通过显式配对完成验收。

| 场景 | 观测 |
| --- | --- |
| 反重力 → Codex 新建 / 续派 | GPT-6.3 Astra，low / medium，返回 CX-841、CX-842 |
| Codex → 反重力新建 / 续派 | 标题“桥接验收 A3 模型”，返回 AG-TIER-841、AG-TIER-842 |
| 指定模型档位 | A4 的实际原生模型为 gemini-4-hydrogen-high，返回 AG-LEVEL-843 |
| 默认模式 | A2 新建和续派分别返回 AG-BASE-812、AG-NEXT-813 |
| 双向后台回传 | CX-NOTIFY-881、AG-NOTIFY-882，两个作业都为 completed 且 returnState 为 delivered |
| 最终版统一队列 | 反重力新建 C5，C5 续派 A4，返回 CX-FINAL-901、AG-FINAL-902。A4 从 high 切换到 low，requestedModel 与 observedModel 均为 gemini-4-hydrogen-low |
| 负面案例 | 早期 gemini-3.8-flash-high 请求收到 HTTP 400，未确认送达。最终版本已移除这组自动映射，无静默重发 |
| 模型别名 | flash 请求在本机记录为 gemini-4-hydrogen-tiered-high。回执分别提供 requestedModel 和可观测的 observedModel |

自动化测试覆盖实时匹配、跨宿主机隔离、过期登记、冲突、重启、队列竞争、模型参数、双向回传以及升级期间的幂等性。Windows 71 项通过。WSL 69 项通过、2 项 Windows 专用测试跳过。WSL 未运行 Antigravity 语言服务，尚无 WSL 桌面实测结论。测试没有删除旧聊天或历史配对。
