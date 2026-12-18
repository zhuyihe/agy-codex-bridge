# agy-codex-bridge (`v0.6.0`) — Antigravity × Codex 跨 Agent 协作与实时任务看板

<p align="left">
  <strong>让 Antigravity 里的 Gemini 与本地 Codex CLI / Codex Desktop 真正形成“思考调度 × 并行执行”的闭环协作。</strong><br/>
  Pure-Node zero-Python core, App-Server v2 dual-engine orchestration (streaming / steer / graceful interrupt / fork / native review / interactive approvals), Dual-Worktree Arena, Shadow Guard, and Apple Liquid Glass live task board for Antigravity.
</p>

> 🚀 **新手保姆级图文教程（附 8 张高清操作截图）**：请参阅 [docs/QUICKSTART.md](./docs/QUICKSTART.md)  
> 📖 **进阶技术文档与排障指南**：请参阅 [docs/GUIDE.md](./docs/GUIDE.md) ｜ 📝 **版本变更记录**：请参阅 [CHANGELOG.md](./CHANGELOG.md)

![Codex Tasks 实时任务看板总览](./docs/images/01-board-overview.png)

---

## `v0.6.0` 核心亮点 / What's New in `v0.6.0`

- **纯 Node 统一内核（零 Python 依赖）**：MCP 看板服务（[mcp-app/server.mjs](./mcp-app/server.mjs)）与全新统一 CLI（[bin/codex-ctl.mjs](./bin/codex-ctl.mjs)）共用 [core/](./core/) 模块化内核，全面采用 Node 原生 `fs.watch`、原生 Git/Diff/Arena 引擎与 `codex doctor --json` 融合诊断；Windows / macOS / Linux 三端均不再需要安装 Python（旧版 `codex_ctl.py` 仍保留并同步修复关键 Bug 以向后兼容）。
- **`codex app-server` v2 双引擎架构**：新增懒启动常驻 `AppServerEngine` + 智能路由 `EngineRouter`（自动识别 Desktop 会话与 `thread-writer-locks`，保留 Desktop-First 体验；3 次连续异常自动熔断降级至 CLI 模式）：
  - **真流式输出 & 实时纠偏（`turn/steer`）**：运行中 750ms 轻量内存增量拉取流式文本与实时终端输出，支持轮次进行中直接注入纠偏指令；
  - **跨平台优雅中断（`turn/interrupt`）**：彻底解决 Windows 下强杀子进程可能残留孤儿进程的问题；
  - **原生会话分叉（`thread/fork`）与原地压缩（`thread/compact/start`）**：一键分叉保留 100% Prompt Cache，或原地压缩长上下文；
  - **原生代码审查（`review/start`）**：首页新增 **「一键代码审查」** 快捷入口；
  - **交互式审批 & Guardian 自动审查**：可在设置中切换 **Guardian 自动审查** 或 **看板人工审批**（会话内弹出「允许本次 / 本会话允许 / 拒绝」卡片）。
- **深度适配 Antigravity `v2.41+` 平台能力**：
  - `aux_pane` 启用 `hideFloatingComposer: true`，最大化侧边栏不再遮挡底部指导输入框；
  - 新增 **「附加上下文」**（`updateModelContext`）将 Codex 结论或单文件 Diff 以胶囊形式挂载到 Gemini 输入框；
  - 新增 **「新对话审阅」**（`target: "new"`）在同项目后台开启独立 Gemini 审阅会话；
  - 内置独立只读审查代理 [agents/codex-reviewer.md](./agents/codex-reviewer.md)，并补齐 `plugin.json` 官方 `$schema`、`license`、`keywords` 与 `mcp_config.json` `timeoutSeconds: 120`。
- **稳定性与性能全面加固**：
  - 进程级 `uncaughtException` / `unhandledRejection` 兜底 + 2MB 滚动日志（`server.log`）+ 唯一临时文件抗 Windows 锁重试原子写盘；
  - `rollout-summary-cache.json` 剔除 ~28KB `base_instructions` 冗余字段，缓存体积缩减 **~30 倍**；
  - 修复 Windows 盘符大小写过滤失败、子目录未跟踪新文件单文件 Diff 为空、`~\` 展开、`turn_context.cwd` 不同步及 Codex `0.177.4` `persistent` 思考强度被过滤问题；
  - 前端新增 `app.connect()` 指数退避自动重连 + 手动「重新连接」、Diff 并发队列限流（≤2）以及侧栏宽度服务端持久化。

---

## 核心架构 / Architecture

```text
Antigravity v2.41+ (Gemini 主控 / 子代理 / MCP App)
  ├── 1. 统一纯 Node 内核 (core/) — 零 Python 依赖
  │     ├── paths.mjs / store.mjs      ──▶ 跨平台路径归一化 + 抗锁原子写盘 + 滚动日志 + 30x 瘦身缓存
  │     ├── timeline.mjs / guard.mjs   ──▶ Rollout 时间线(含 compaction 分割线) + 唯一真相源 Shadow Guard
  │     ├── git.mjs / arena.mjs        ──▶ 原生 Git Diff(POSIX 路径修复) / Numstat / 双 Worktree 擂台
  │     └── doctor.mjs                 ──▶ 环境自检 + 原生 `codex doctor --json` 融合诊断
  │
  ├── 2. 双引擎执行与路由 (core/engines/)
  │     ├── AppServerEngine (主引擎)   ──▶ 常驻 `codex app-server --listen stdio://`
  │     │     └── thread/start · turn/steer · turn/interrupt · thread/fork · review/start · compact · approvals · rateLimits
  │     └── CliRolloutEngine (协同/兜底)──▶ Desktop-First `codex queue --resume` / `codex exec` / `fs.watch`
  │
  ├── 3. Codex Tasks 实时看板 (MCP App: aux_pane 侧边栏 + global 全屏)
  │     ├── 首页工作台：今日活跃、Cache 命中、运行中 Worker、最近会话、一键代码审查
  │     ├── 会话协同：流式输出、实时纠偏、交互审批卡片、分叉/压缩/接力、附加上下文、新对话审阅
  │     ├── 双 Worktree 擂台：A/B 并排对比、Gemini 裁判、一键合并并清理
  │     └── 工程级代码审查：行号对照 Diff、单文件「附加上下文」/「审阅」与「全部 Diff 发给 Gemini」
  │
  └── 4. 插件扩展组件
        ├── bin/codex-ctl.mjs          ──▶ 统一纯 Node CLI（macOS / Linux / Windows 原生 fs.watch）
        └── agents/codex-reviewer.md   ──▶ 内置独立只读代码审查代理
```

---

## 快速安装 / Quick Start

### 前置依赖与平台支持 / Prerequisites & Platform Matrix
- **Antigravity App `>= 2.41.0`（强烈推荐，修复了旧版宿主 MCP App 缓存与启动竞态 Bug） / IDE / CLI (`agy`)**
- **Node.js `>= 20`（推荐 22/24 LTS）**：Antigravity App 对 `"command": "node"` 自动支持内置 Node.js 回退；本仓库已内嵌自包含构建产物，安装无需 `npm install`；**不再需要 Python**。
- **Git** 与 **Codex CLI `>= 0.166.0`（推荐 `>= 0.177.0` 以启用 App-Server v2、原生 `fork` / `review` / `doctor` 与 `persistent` 档位）**，并已完成 `codex login`。

| 平台 / Platform | 支持状态 | 说明 / Notes |
| :--- | :--- | :--- |
| **macOS** | 正式支持 | 纯 Node 原生 `fs.watch` + `AppServerEngine` 优雅中断与流式输出。 |
| **Linux** | 正式支持 | 纯 Node 原生 `fs.watch` + `AppServerEngine` 优雅中断与流式输出。 |
| **Windows (PowerShell)** | **正式支持** | 原生 `fs.watch` + 盘符大小写归一化 + 抗文件锁原子写盘 + `AppServerEngine` 真优雅中断（`turn/interrupt`）；兼容原生 `codex.exe` 与 npm 全局 `codex.cmd`。 |

### 1. 安装 / Install

```bash
# 方式一：通过 Antigravity CLI 从 GitHub 一行安装（三端通用）
agy plugin install https://github.com/zhuyihe/agy-codex-bridge

# 方式二：克隆仓库后使用本地安装器（macOS/Linux 软链，Windows 原子复制）
git clone https://github.com/zhuyihe/agy-codex-bridge.git
cd agy-codex-bridge
node install.mjs

# 卸载
node install.mjs --uninstall
```

### 2. 环境自检 / Run Doctor

**macOS / Linux：**
```bash
node ~/.gemini/config/plugins/agy-codex-bridge/bin/codex-ctl.mjs doctor --json
```

**Windows PowerShell：**
```powershell
$cfg = if ($env:GEMINI_CONFIG_DIR) { $env:GEMINI_CONFIG_DIR } else { Join-Path $HOME '.gemini\config' }
node (Join-Path $cfg 'plugins\agy-codex-bridge\bin\codex-ctl.mjs') doctor --json
```

也可以直接在 **Codex Tasks 看板左下角 → 设置 → 运行自检** 查看完整检查项（含 Codex CLI 版本、Node 运行时、Codex Desktop 运行状态及 App-Server 引擎状态）。

### 3. 打开实时任务看板 / Open Codex Tasks Board

- **侧边栏模式（推荐）**：点击 Antigravity 右侧边栏 **`+`** → 选择 **`Codex Tasks`**（自动隐藏冲突的底部浮动对话输入框，支持 **「附加上下文」**、**「发给 Gemini 审阅」**、**「新对话审阅」** 及 Diff 单文件审阅）。
- **全屏宽屏模式**：点击左侧导航栏 **`Codex Tasks`**，双栏统筹多项目、多角色并行 Worker 与双 Worktree 擂台。

---

## 日常协作玩法 / Workflows

1. **契约先行 · 零重叠并行开发（Parallel Split Ownership）**：
   - *“按契约先行、文件零重叠的方式，和 Codex 分工并行实现这个需求。”*
   - Gemini 先锁定接口契约并划定互不重叠的文件边界；自己写 A 侧，异步派 Codex 写 B 侧；完成后对照真实 Diff 核验并统一测试。
2. **写-审分离 · 独立只读门禁（Read-Only Review Gate）**：
   - *“派一个只读 Codex 独立审查当前改动，按 P0/P1/P2 给出 Pass/Hold 结论。”*
   - 可直接点击看板首页 **「一键代码审查」**（调用 Codex 原生 `review/start`），或选用内置代理 **`codex-reviewer`**（`agy --agent codex-reviewer`）。
3. **双 Worktree 同题擂台（Arena）**：
   - 切到 **`擂台 / Arena`**，配置 A/B 两路模型/策略并行在隔离 worktree 中实现并跑测；点击 **「Gemini 裁判」** 对比方案，确认后一键 **「采纳 A 并合并」/「采纳 B 并合并」/「放弃并清理」**。
4. **会话分叉、原地压缩、交互审批与 Shadow Guard**：
   - 想基于当前上下文尝试不同思路：点右上角 **`···` → 「分叉会话」**（保留 100% Prompt Cache）；
   - 上下文水位偏高：可选 **「压缩上下文」**（原地压缩）或 **「接力」**（提取近两轮摘要开启干净新会话）；
   - 触发 Shadow Guard 预警或审批请求时，可直接在看板点 **「允许本次 / 本会话允许 / 拒绝」**、**「立即停止」**（App-Server 优雅中断）或 **「让 Gemini 介入」**。

---

## 常用 CLI 参考 / CLI Reference

> 推荐使用统一纯 Node CLI `bin/codex-ctl.mjs`（零 Python 依赖，支持全部原命令并新增 `fork` 与 `review`）。

```bash
CTL=~/.gemini/config/plugins/agy-codex-bridge/bin/codex-ctl.mjs

node "$CTL" doctor --json                                 # 环境与原生 codex doctor 融合自检
node "$CTL" threads --cwd /path/to/repo --json            # 列出当前项目会话（自动过滤子线程）
node "$CTL" send --thread <id_or_title> --resume -m "..." # 派发/续跑任务并事件驱动等待
node "$CTL" new --cwd /path/to/repo --worktree -m "..."   # 在独立 worktree 新建持久化会话
node "$CTL" fork --thread <id> -m "..." --json            # 原生分叉已有会话（保留 Prompt Cache）
node "$CTL" review --cwd /path/to/repo --uncommitted --json # 运行原生非交互代码审查
node "$CTL" status --thread <id> --verify-cwd --json      # 只读巡检运行状态与 Git 变更
node "$CTL" timeline --thread <id> --verify-cwd --json    # 读取时间线（含 compaction）、上下文与 Shadow Guard
node "$CTL" diff --thread <id> [--file path/to/file]      # 读取单文件或全量 Git Diff
node "$CTL" archive --thread <id>                         # 归档会话
node "$CTL" unarchive --thread <id>                       # 恢复已归档会话
node "$CTL" delete --thread <id>                          # 永久删除会话（含孤儿 rollout 兜底清理）
```

### 环境变量 / Environment Variables
| 变量 / Variable | 默认值 / Default | 说明 / Description |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | Codex 会话、配置与状态根目录 |
| `CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件路径（Windows 推荐指向 `codex.exe` 或 npm `codex.cmd`） |
| `CODEX_BOARD_DATA_DIR` | `${PLUGIN_DATA}` | 自定义看板数据、缓存与 `server.log` 目录 |
| `CODEX_BOARD_HTML` | `mcp-app/dist/board.html` | 调试时覆盖前端单文件 HTML 路径 |

---

## 开发与验证 / Development & Testing

```bash
# 重新打包自包含前端 (dist/board.html) 与服务端 (dist/server.mjs)
npm --prefix mcp-app ci
npm --prefix mcp-app run build:ui

# 运行纯 Node 内核、Arena、Timeline、Windows 路径/Diff、AppServerEngine 与 CLI 测试
node tests/test_core_and_engines.mjs

# 运行 MCP Server 缓存、Shadow Guard、接力、偏好与会话删除回归测试
node tests/test_server_cache.mjs

# 运行插件自更新器测试
node tests/test_updater.mjs

# （可选）运行兼容版 Python 引擎单测
python3 -m unittest -q tests/test_codex_ctl.py
```

---

## License

[MIT](./LICENSE) © 2026
