# DevCodex 资源与架构精简设计

状态：轻量模式和共享 Codex provider 已在源码实现，当前运行的安装版尚未切换；Node 合并仍为候选方案。2026-11-03 的改造加入 MCP 隧道按需启动、组件单独停止和默认共享 provider。早期资源采样与缓存分析记录于下文。

当前行为见 [lightweight-mode.md](lightweight-mode.md)。保留四组件监督、Pi、本机工具及现有授权。Desktop 默认不启动远程 MCP 隧道；需要时手动开启，各组件可单独停止。托盘保留独立窗口打开/释放，页面保存确认后才关闭所属 HWND；Pocket 已有的缓存预算、闲置回收、隐藏页面处理与通知机制继续使用。

验证覆盖真实 Chrome 窗口关闭、其他窗口保留、存储失败阻止关闭、草稿/路由/消息锚点恢复、关闭后的模拟审批与完成通知、隐藏事件恢复及实际搜索索引闲置回收。模型执行与上传/录音等完整端到端场景仍应按伴随仓库的手工测试核实；隔离验证使用模拟 Codex，不修改真实对话。安装包位于 `releases/lightweight-20261011/`，当前运行服务因存在活跃任务未重启或替换。

## 结论与目标

目标是让一份后台执行状态同时服务 ChatGPT 和 Pocket 网页，界面可以独立释放，后台资源按实际用途加载。

当前优先保留稳定的部署和工具执行路径，处理 Pocket 缓存回收与界面释放。单 Node 组合部署作为后续候选方案，保留两个有实际消费者的 HTTP 接入端点与共享的 Pocket Codex runtime；桌面控制器、浏览器和用户拥有的隧道仍各自独立。是否合并需按总资源收益与故障耦合的实际测量决定。

用户已明确：DevSpace 必须直接执行工具并返回结果。基础工具调用不能通过 `thread/start` / `turn/start` 让另一个模型决定怎样操作。最新决定是保留现有 Pi 工具链：当前稳定性优先，尚未证明的有限资源收益不足以支持工具替换。Codex 直接执行能力的验证结果仅保留为技术依据，不列入实施计划。

合并 Node 是部署整合，不能代替缓存回收。先处理可确认的资源保留与界面生命周期，再评估入口合并，每一步都保持可运行。

## 共享 provider 与第二套 App Server 的实际来源

DevSpace 的 `codex_dispatch` 原本就通过 HTTP bridge 使用 Mobile 后端。本次将
`devspace agents run codex` 的默认 provider 也接入同一后端，每个代理使用独立
thread，保留 workspace、模型、推理强度和写权限。Mobile 不可用时直接报告错误。
只有显式设置 `DEVSPACE_STANDALONE_CODEX_PROVIDER=1` 才启动独立 App Server。

`LocalAgentRuntimePool` 是按任务管理 provider 资源的进程内类，不会因为支持
Claude、OpenCode、Pi、ACP 就同时启动它们。默认 Codex 客户端闲置两分钟后释放；
daemon 没有任务、连接和温热 runtime 后再闲置约 30 秒退出。清理客户端不会停止
Mobile 或删除对话。

本机额外的 Codex 进程链归属于 `tunnel-client → cmd → Node → Codex app-server`，
来源是隧道程序内置的 Codex 助手。当前二进制没有公开禁用它的启动参数。新版
Desktop 默认关闭 MCP 隧道，手动启动时这套内置助手仍可能出现。FRPC 是另一条
Mobile 远程访问链，不能把两种隧道混为一谈。

真实共享 provider 调用返回 `DEVSPACE_SHARED_RUNTIME_OK`，耗时 12,684 ms，前后
Codex PID 相同，没有新增 App Server。完整请求和进程记录在
`releases/shared-runtime-verification/`；当前活跃 Desktop 未替换，尚未测量安装版
切换后的内存差值。

## Pi 为什么存在

Pi 是 `@earendil-works/pi-coding-agent`，第三方编码代理 SDK。DevSpace 当前使用它的两类能力：

| 能力 | 当前调用位置 | 当前是否有用途 |
| --- | --- | --- |
| 文件读取、写入、编辑 | `src/pi-tools.ts`、`src/server.ts` | 有，MCP 本机工具间接调用 |
| 搜索、文件发现、目录列表、短命令执行 | `src/pi-tools.ts` | 取决于工具模式；桌面启动设置 `codex` 模式，命令走已有 `ProcessSessionManager` |
| AGENTS 上下文发现 | `src/workspaces.ts` | 有 |
| Skills 发现 | `src/skills.ts` | 启用 Skills 时有 |
| Shell 配置诊断 | `src/cli.ts` | `doctor` 使用，但公共入口被静态导入 |
| Pi 代理运行 | `src/local-agent-pi.ts` | 可选 provider，不代表当前任务实际使用了 Pi 代理 |

“没有选择 Pi 作为代理”不等于“没有使用 Pi 的工具库”。目前直接删除依赖会破坏文件工具、上下文和 Skills 加载。

此前独立进程测量：Node 基线 RSS 约 46 MiB，导入安装包的 Pi 公共入口后 RSS 约 111 MiB。它是加载成本的线索，不是可释放的独占物理内存，也不是 Pi 在生产进程中占用的精确归因。

随后在同一个新建 Node 进程中对导入前后均执行显式 GC：heapUsed 从约 3.97 MiB 增至 37.45 MiB（增加 33.48 MiB），external 从约 1.82 MiB 增至 9.03 MiB（增加 7.21 MiB）；该次 RSS 从约 47.52 MiB 增至 140.55 MiB。RSS 与前一次结果不同，进一步说明它包含运行时保留、共享页和临时加载成本，不能把 64 或 93 MiB 直接承诺为部署节省量。上述 heapUsed / external 增量说明完整入口有真实的加载成本，但其他依赖可能共享相同模块，生产净收益仍需整个后台对照。

安装的 Pi 0.80.10 仅公开主入口和 `rpc-entry`，没有公开的轻量文件工具入口。公共入口还导出代理会话、模型、扩展、资源管理等能力。不能把“改成动态 import”当作最终内存回收：首次使用后，同进程的模块通常仍驻留。

决定：继续使用 Pi 的基础文件工具、上下文和 Skills 加载，保留已有 `ProcessSessionManager` 命令执行路径。此次资源优化不迁移核心工具、不调整执行权限、不删除 Pi 依赖，也不依赖其未公开的内部文件入口。

## Codex 直接执行：已验证、未采用

本节记录能力核实与收益限制。用户已决定不实施 Pi 工具替换，以下接口不是当前目标执行路径。

官方文档：<https://learn.chatgpt.com/docs/app-server>。本机安装版本为 `codex-cli 0.161.0`，使用该二进制的 `app-server generate-json-schema` 生成协议，未开启实验性协议扩展。

| DevSpace 能力 | Codex 直接接口 | DevSpace 仍需负责 |
| --- | --- | --- |
| 读文件 | `fs/readFile` | approved roots、真实路径验证、base64 解码、行号/范围与大小限制 |
| 写文件 | `fs/writeFile` | 路径权限、覆盖语义、输入校验、review checkpoint |
| 目录与元数据 | `fs/readDirectory`、`fs/getMetadata`、`fs/createDirectory` | workspace 路径解析与返回格式 |
| 命令执行 | `command/exec` | command/argv 转换、cwd、沙箱策略、输出预算与等待接口 |
| 输入、终止、PTY 尺寸 | `command/exec/write`、`command/exec/terminate`、`command/exec/resize` | 连接内 process ID 与 workspace 所有权、通知路由 |
| 搜索/文件发现/Git | `command/exec` 调用已有 `rg` / Git 等 CLI | 参数构造、输出转换；按文件工具或 shell 的实际权限处理 |
| 精确文本编辑/patch | 未在该版本公开请求列表发现独立 `apply_patch` 调用 | 用现有轻量编辑/patch 逻辑确定结果，再读写文件；不能发 prompt 代替确定性编辑 |
| AGENTS / Skills 上下文 | 简单上下文加载；可评估 `skills/list` 的语义是否匹配 | 现有目录范围、指令顺序、激活状态和诊断，不以协议名称相同推定语义相同 |

2026-10-11 实际调用了正在运行的 Pocket `/codex-api/rpc` 代理：

- `fs/readFile` 读取本项目 `package.json`，返回 3,630 字节，SHA-256 与本地文件一致。
- `command/exec` 执行 `cmd.exe /d /c echo devspace_direct_probe`，返回 HTTP 200、exitCode 0、准确 stdout、空 stderr。
- 两个调用都未创建 thread/turn，也未请求模型生成。调用沿用现有 Codex runtime，未另启动执行后台。
- 首次命令请求带 `outputBytesCap: 512`，返回错误 `custom outputBytesCap is not supported with windows sandbox`；移除该参数后成功。DevSpace 必须处理实际平台约束，不能只按 schema 接受参数就宣称完整支持。

验证范围仅覆盖实际读文件和短命令；文件写入、长命令流式输出、stdin、PTY、取消、重连与大文件行为尚未验证。`fs/readFile` 当前返回完整 base64 内容，不提供行范围；必须测量大文件的 IPC 搬运和内存成本，不能宣称所有 Node 文件原语都应改为 RPC。必要时保留规模有限、语义明确的本地范围读取。

Codex 执行权限不能替代 DevSpace 的 allowed-root 检查；特别是 filesystem RPC 仅接受路径，不能据此假定它自动执行 DevSpace 的 workspace 授权。命令沙箱与文件路径授权是不同边界。

当前 DevSpace 本地 shell 以本机用户权限执行，不能把文件工具的 approved-root 检查解释为通用命令沙箱。迁移到 Codex 命令执行时，如果直接套用 Pocket 的 workspace-write / network 策略，部分原本能执行的命令可能被拒绝。保持产品能力需要显式定义并验证权限映射；不能自动提升权限或增加失败后的本地执行兜底来掩盖差异。

节省资源的前提是所有核心 Pi 运行时导入都已移除（工具、workspaces、skills、CLI 以及可选 provider 的静态导入链），并复用已有 Codex app-server。仅替换 read/write、只卸载 Pi provider、首次使用后仍加载完整 SDK，均不能证明核心加载成本已消失。不能用 DevSpace 一个进程变小代替总成本结论：对照必须包含 DevSpace、Pocket、Codex 的合计私有提交内存/独占物理内存，以及冷启动、调用延迟和大文件峰值。

传输上的本机 HTTP 转发不改变“直接执行”的语义：是否创建模型 turn 才是关键。技术可行性已确认，但不构成替换稳定工具链的充分收益依据。

## Pocket 增长风险：证据与边界

确认对象是本机安装的 `codexapp` 0.1.117，入口 `dist-cli/index.js`；源码对应 `../codex-mobile/src/server/codexAppServerBridge.ts` 的 `AppServerProcess`。

| 缓存 | 已确认行为 | 风险 |
| --- | --- | --- |
| `lastThreadReadSnapshotByThreadId` | 保存对话快照，没有全局容量/闲置淘汰 | 不同对话访问增加时保留更多快照 |
| `threadTurnPageReadCacheByThreadId` | 30 秒有效期；再次访问或失效通知删除对应项 | 不再访问的过期对象仍可被 Map 引用 |
| `streamEventsByThreadId` | 每个对话最多 400 个事件 | 对话数量和全局字节数没有上限 |
| `capturedItemsByThreadId` | 按对话、item ID 保存 command/fileChange 数据 | 同一长对话的新 item 也能持续增加 |
| `liveStateCache` | 对应对话变化时删除/覆盖 | 不活动对话没有全局回收策略 |

这些对象可能共享底层引用，不能把缓存数量直接相加推算内存。网页断开时释放订阅，不会因此回收这些后台 Map。

隔离复现直接抽取部署包的 `AppServerProcess` 类，在独立 Node 进程中执行；RPC、进程句柄和时钟使用替身，不连接实际 Codex，不修改用户数据：

1. 通过原类方法写入 1,000 个不同对话的快照、分页结果、流事件、实时状态。
2. 在一个对话中写入 1,000 个不同的已完成命令 item。
3. 把时钟推进 60 秒，检查 Map 数量。
4. 为类提供替身进程句柄，调用原 `dispose()`，再次检查数量。

结果：五类计数在过期与 `dispose()` 后仍均为 1,000；同一对话的流事件数确实受 400 上限约束。`dispose()` 停止的是 Codex 子进程；若拥有这些 Map 的 Node 进程整体退出，对象自然会释放。

复现证明资源保留机制有缺口，不证明当前线上已因此消耗某个 MiB 数，也不证明服务内存会在固定负载下无限增长。仍需真实访问轨迹、缓存计数、堆快照和闲置回收前后对照。

### 磁盘数据不能与内存缓存混为一谈

`DurableEventLog` 会按事件载荷约 64 MiB 的预算淘汰旧事件。只读查询本机库时，约有 160,118 个事件，载荷合计约 64 MiB；数据库文件约 90.29 MiB，WAL 约 4.51 MiB，SHM 约 0.03 MiB。空闲页约 4.94 MiB。

预算针对载荷，不是整个 SQLite 文件的硬上限；页面、元数据、空闲页和 WAL 也占磁盘。当前数据与已有淘汰机制一致，不支持“事件存储完全没有限制”的判断。

请求回执约 568 个文件、合计约 0.30 MiB；诊断目录约 4.14 MiB。成功/失败回执有 30 天清理规则；不确定回执保留是为了避免重复执行，不能按普通缓存删除。会话历史和用户产物也不属于可随意淘汰的缓存。

## 后续候选部署的职责划分

```mermaid
flowchart LR
    Host[ChatGPT / MCP Host] --> MCP[MCP 接入 :7676]
    Web[Pocket 网页 / 手机] --> HTTP[Web / API / WS 接入 :5900]
    MCP --> Core[DevCodex Node 后台]
    HTTP --> Core
    Core --> Workspace[工作区 / Pi 文件工具 / 本地命令 / 指令 / Git]
    Core --> Runtime[共享 Codex runtime / 队列 / 审批 / 事件]
    Runtime --> Codex[Codex app-server 子进程]
    Desktop[桌面控制器 / 托盘] -. 生命周期与通知 .-> Core
```

图中 MCP 和 Web 接入是同一 Node 进程里的两个 HTTP listener，Workspace 与 Runtime 是内部模块，不是新服务或新进程。保留端口是因为现有 ChatGPT 隧道、FRPC、网页连接分别使用它们；没有理由同时改变全部网络接入。

| 模块 | 唯一职责/所有者 |
| --- | --- |
| 桌面控制器 | 后台进程启动与健康状态、托盘、窗口释放/恢复、通知呈现 |
| DevSpace 接入 | MCP schema、OAuth、工作区授权与工具结果转换 |
| Pocket 接入 | 网页静态资源、登录会话、HTTP/WS 数据转换 |
| Codex runtime | app-server 连接、线程/turn 操作、队列、审批、执行状态与事件发布 |
| Workspace 模块 | approved roots、路径检查、Pi 文件工具、现有命令执行、指令/Skills 与 Git 工具 |
| 数据存储 | 各业务记录的清晰所有权与保留规则；不为统一数据库而迁移历史 |
| Provider 适配器 | 显式选择时才加载并创建相应 runtime |

Codex 保持为子进程；执行器按 Codex 的生命周期管理。其他 provider 或有不同配置/隔离要求的 bounded subagent 可以拥有独立 runtime，不能为了“只有一个 Codex”把所有执行上下文强行合并。

## 两个 Node 如何合并

1. Pocket 把现有 `httpServer.ts` 的工厂和 Codex runtime 发布为稳定的 backend 入口。当前源码已有工厂，部署包只有 CLI，不能通过导入 CLI 来宿主化：CLI 会拥有自己的启动、配置和退出逻辑。
2. DevSpace 的 HTTP 接入、共享服务创建、listener 启动与关闭拆清楚。`createServer()` 已有 `app` 返回值，可继续围绕现有结构调整，不另建通用插件容器。
3. 一个组合入口创建 runtime 一次，注入两个接入模块。DevSpace 的线程控制调用有类型的 runtime 方法，移除桌面集成路径的 localhost HTTP 自调用；本机工具继续使用现有 Pi 与命令执行实现。HTTP API 与 MCP 对同一结果进行各自的错误和响应转换；普通工具不能被隐式转成模型任务。
4. 两个端点继续分别使用 MCP OAuth 和 Pocket 会话认证。Web 凭据不能授权 MCP；文件工具继续执行 approved-root 与真实路径检查。共用进程不是共用授权。
5. Pocket 的全局 bridge 单例、runtime 配置与 `process.env` 修改需要审计。共享服务通过显式依赖传入；子进程环境在 spawn 时构造，不能让一个入口的配置覆盖另一个入口。
6. 桌面进程监督改为一个后台组件，分别显示 MCP、Pocket、Codex 的逻辑状态。关闭一个 listener 或网页不能调用共享 runtime 的全局 `dispose()`。
7. 整体退出统一关闭连接、队列调度器、子进程与存储；任务运行或审批中不能为了切换界面模式重启后台。Node 崩溃会同时影响两个入口，这一故障耦合是合并的明确代价。

DevSpace 本身面向 MCP host 的独立产品入口是否继续发布，需要按真实产品范围决定；它不应要求启动 Pocket 网页才能读写本机文件。保留独立产品不是保留第二份桌面后台；组合部署只创建一份服务。

## 资源规则

### 缓存

- 首先为现有缓存增加计数、估算载荷字节、最近使用时间与命中/淘汰指标。
- 从最小改动开始：已有 Map 加全局容量和闲置淘汰；避免为此创建通用缓存框架。
- 中期归并为一个按 thread ID 管理的缓存记录，统一回收其快照、派生实时状态和历史事件，减少失效遗漏。
- 可恢复的缓存与任务状态分离：审批、待执行队列、请求回执和活跃 turn 不能被 LRU 淘汰；活跃任务也不意味着所有历史快照永远驻留。
- captured item 在持久化快照确认包含后可移除；尚未可靠落盘的结果需要先确保恢复路径，不能盲目清空。
- Codex runtime 关闭、代次变化时清除相应临时缓存，避免旧状态被新进程复用。
- 预算先采用单一内部默认值并测量，不给用户暴露大量调参选项。载荷预算与 JS 堆实际占用分别观测。

### 界面

- 默认只减少隐藏界面的非必要刷新，不影响任务执行。
- 显式“释放界面”：确认草稿、附件与浏览状态已保存，关闭所属独立网页窗口，保留后台。
- 重开时恢复对话、草稿、滚动位置和事件游标；历史缺口通过状态快照修复。
- 托盘另有轻量通知订阅，使页面关闭后的审批、失败与完成仍可见；它不加载对话全文或富文本渲染。
- 自动释放须等手动释放的恢复路径验证完成后实施。录音、上传、未保存输入以及无法送达的审批通知阻止自动释放。
- 当前 Chrome PWA 窗口不是桌面控制器创建的受管窗口，需要明确窗口归属与关闭机制；不能以杀 Chrome 进程代替窗口管理。

### 可选能力和接入

- 代理 runtime 只在实际调用时创建；Pi SDK 已被核心工具加载，不能把“未启动 Pi 代理”解释为“未加载 Pi SDK”。
- 可选模块的加载调整须有实际测量收益，并保留当前稳定的核心工具链；此次不为 CLI 的 Pi 导入进行迁移。
- 终端、历史搜索、用量统计、Telegram 等非核心模块按使用条件启动；基础任务队列、审批和事件恢复始终独立于页面。
- 不使用远程接入时可不启动相应隧道，不能通过合并 Node 顺带更改隧道所有权或凭据。
- 当前部署文档指出 FRPC 还承载无关的 `muzhi-local-web` 代理。它是共享组件，轻量模式不能自动停掉整个 FRPC；是否调整其配置由用户决定。
- `minimal` 工具模式减少 model-facing 工具，不自动减少模块导入；轻量必须体现在依赖和生命周期。

## 补充核查：合并收益与轻量模式

2026-10-11 19:06 前后的追加采样：两个主 Node 的私有提交内存分别约 315.6 和 214.6 MiB，独占物理工作集分别约 15.5 和 121.0 MiB。两项相加约 530.2 MiB 提交内存、136.5 MiB 独占物理内存；这是短时采样，不是长期负载基线。系统可用内存约 3.58 GiB。两份小 Node 启动器分别约 48.8、48.7 MiB 私有提交内存，但独占物理工作集各约 0.1 MiB。不能用 RSS、提交内存或进程数量相互替代，也不能因为独占物理工作集很低就认为没有地址空间/提交成本。

### Node 合并的实际边界

当前桌面路径中，DevSpace 已通过 localhost bridge 使用 Pocket 拥有的 Codex runtime；两个主 Node 不是各自复制了一份同配置的主 Codex runtime。合并主要减少一份 Node/V8 基础开销、重复模块加载和部分本机 HTTP 序列化；Pi、本机工具、Pocket 队列、审批、缓存、数据库和 Codex 子进程仍需要保留。

因此不能将 Pocket 或 DevSpace 整个进程的内存视作合并收益。依赖重叠程度、合并后的堆保留与负载变化均未测量，目前没有可承诺的节省值。HTTP 自调用只涉及桥接操作，也不能推定它是当前主要 CPU 瓶颈。共用进程会使崩溃、阻塞和重启同时影响两个入口；当前以稳定为优先时，暂缓合并更合理。

两份小 Node 是其他 Codex 进程的启动链，不应把独立连接/配置的 Codex 强行并入 Pocket。若以后确认不再使用，应从拥有它们的组件修正生命周期，而不是按进程名清理。

### 新确认的缓存与加载位置

| 位置 | 当前行为 | 合理优化与验证边界 |
| --- | --- | --- |
| 网页 `useDesktopState.ts` | 按 thread ID 保存已读消息等状态；清理主要按对话是否还在列表判断 | 对仍在列表但长期未查看的对话增加最近访问/载荷预算；保留当前对话与必要任务摘要。已确认保留路径，尚未测量其真实堆占用 |
| 网页 `ThreadConversation.vue` | 初始显示最近 50 条，继续加载会扩大显示范围；渲染缓存已有条数上限 | 初始窗口和缓存已有优化，不应重复改造；关闭/卸载组件还需清除父级保留的非必要消息数据 |
| 后台全文搜索 | 首次请求才创建索引，后台以并发 4 读取未归档对话全文；索引保留在 middleware 中，相关通知使其失效 | 增加闲置释放；测量搜索触发的读请求和索引字节，再决定是否优化增量更新。源码与安装包均确认此路径，尚未证明是当前主占用来源 |
| 后台终端 | `ThreadTerminalManager` 构造时加载可选 PTY 原生库；shell 在 attach 时创建；退出/close 时删除 session，单终端缓冲 16 KiB | 可评估首次 attach 才加载 PTY；不按页面是否显示决定终止终端，因为其子进程可能仍工作。加载净收益未测量 |
| 桌面托盘 | 10 秒健康检查后发布状态，托盘收到状态事件会重新生成图标 | 状态未变时跳过图标重绘；健康检查继续保留。这是减少周期性工作的小优化，未测量 CPU 收益 |

网页隐藏时已有逻辑跳过状态轮询，主要页面组件和代码高亮也已有动态加载。但通知连接和实时状态处理仍会继续；“不轮询”不等于“不处理事件”或“释放页面内存”。隐藏优化应减少非必要解析、派生计算和渲染，恢复时补读状态；不能丢掉唯一的审批通知。

草稿已经按对话写入 localStorage，包含文本、图片 URL、附件路径与 Skills；保存失败目前被忽略。因此释放操作应有可检查的保存结果，并验证尚未上传的附件、图片 URL 与录音生命周期。现有通知游标只保存在订阅闭包中；同一页面重连支持回放，完整关闭并重开页面则不能直接沿用该游标。应明确采用持久化游标或重开时读取当前快照并补齐历史，不能把现有断线回放等同于完整窗口恢复。

### 轻量模式的最小范围

第一版保留 DevSpace Node、Pocket Node 和任务所需的 Codex runtime。常用工具和任务执行不变，以显式释放网页、后台可恢复缓存预算、全文搜索闲置回收、隐藏时减少非必要处理为主要行为。托盘保留健康检查，并增加审批/完成/失败的轻量通知订阅。验证草稿、附件和状态恢复后，再评估自动释放。

单用途启动应作为独立部署选择：仅执行 DevSpace 本机文件/命令工具时可以不需要 Pocket，但 DevSpace 的 Codex 线程控制目前依赖 Pocket，不能把“ChatGPT 使用”一概解释为“不需要 Pocket”。只关闭网页也不能停止 Pocket，因为后台任务和手机接入仍可能使用它。

推荐先修后台缓存，再实现显式网页释放；网页消息预算与搜索索引闲置回收可各自独立交付。PTY 按需加载、托盘重绘等属于后续小优化；Node 合并继续作为测量后才决定的候选方案。SQLite 历史、未确定请求回执、正在运行的进程会话、审批和队列不属于可随意清空的缓存。

## 实施顺序与验收

| 阶段 | 可独立交付的结果 | 主要验证 |
| --- | --- | --- |
| 1 | 缓存指标、容量约束、失效/关闭清理 | 重复访问与不同对话访问、长对话 item 增长；闲置后回到预算；不丢审批/队列/恢复结果 |
| 2 | 显式释放网页、托盘通知、恢复状态 | 真正独立窗口关闭；任务继续；审批可见；草稿/附件/位置恢复；断线历史缺口修复 |
| 3 | 按用途启动接入的候选方案 | 单入口和双入口、无网页、有活跃任务、远程断线、共享隧道不受误操作；执行工具保持现有实现 |
| 4（候选） | 测量后决定是否实施 Pocket backend 入口与组合部署 | 总占用确有改善；两端口正常；共享 runtime 只创建一次；OAuth/会话隔离；Windows 打包与桌面状态 |

每个阶段独立验证后再继续，候选方案并不代表已批准实施。Pi 工具替换已从计划移除。涉及服务合并或其他大规模重构前，从清晰的已提交 Git checkpoint 开专用分支；不要在现有未提交工作上叠加跨仓库的大改。

性能对照至少记录冷启动、闲置、长对话、访问多个不同对话、隐藏/释放网页和重新打开六种场景；区别源码进程和实际 Windows 安装包。当前尚未完成真实窗口释放的对照测量，也没有生产缓存的 heap retained-size 归因，因此不承诺具体 MiB 的节省数。
