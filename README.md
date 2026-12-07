# agy-codex-bridge (`v0.5.1`) — Antigravity × Codex 跨 Agent 协作与实时任务看板

<p align="left">
  <strong>让 Antigravity 里的 Gemini 与本地 Codex CLI / Codex Desktop 真正形成“思考调度 × 并行执行”的闭环协作。</strong><br/>
  Zero-server, event-driven cross-agent orchestration, Dual-Worktree Arena, Shadow Guard, and live multi-Codex task board for Antigravity.
</p>

---

## 为什么做 agy-codex-bridge？ / Why agy-codex-bridge?

传统的跨 Agent 调用通常每次起一个一次性子进程（丢上下文、慢、用户看不见过程），或者需要起常驻 HTTP/WebSocket 服务器与数据库。  
**agy-codex-bridge** 完全基于操作系统原生原语与 Antigravity 异步机制打造：

- **事件驱动等待（Event-Driven Watching）**：下发任务走 `codex queue`（空闲无头会话自动走 `codex exec resume` 原地续接上下文，并保留原有 `sandbox_mode`），CLI 等待主路径在 macOS 用原生 `kqueue`、Linux 用零依赖 `ctypes` `inotify`（附带定期兜底检查），Windows 用 0.25s 显式轮询兜底，任务完成自动唤醒 Gemini。
- **长任务非破坏性巡检（Never Kill on Timeout）**：`codex_ctl.py` 默认 `--timeout 0` 不强杀运行中的 Codex；即使显式传入超时阈值，也只脱离返回 `still_running: true` 与当前已采集的 `thread_id`，配合 Antigravity 定时提醒主动巡检进度。
- **双 Worktree 同题擂台（Arena / Best-of-N）**：同一任务一键派出两套模型/策略在隔离 Git Worktree 中并行对决，并排比对状态、改动量、测试摘录与结论；一键采纳胜出方案并清理临时分支与 worktree（清理失败时会在界面明确提示残留项）。
- **Shadow Guard 影子防呆员**：解析 `rollout` 增量流时采用零模型开销的启发式规则，实时预警连续报错死循环（Doom Loop）与越界改盘（Scope Violation），提供「让 Gemini 介入」与针对本看板拉起进程的「立即停止」入口。
- **零外部运行时依赖 & 分阶段缓存冷启**：核心调度器纯 Python 3 标准库实现；MCP App 看板采用 Apple Liquid Glass UI 并打包为单文件自包含产物（`mcp-app/dist/board.html` & `mcp-app/dist/server.mjs`）。无可用磁盘缓存时先秒出 `boot_loading` 占位并后台完成完整索引；命中持久化头尾摘要缓存时直接返回完整列表，打开看板期间每 2.5 秒增量刷新。

---

## 核心架构 / Architecture

```text
Antigravity (Gemini 主控 / 架构师 / 审阅)
  ├── 1. 派单、续聊与擂台 (codex_ctl.py)
  │     ├── Desktop 活跃会话 ──▶ codex queue --thread <ID> --message ...
  │     ├── 无头/已退出会话  ──▶ codex exec resume -c sandbox_mode="<preserved_or_override>"
  │     └── 全新/擂台隔离    ──▶ codex exec --json [-m model] [--worktree] / arena-prep
  │
  ├── 2. 事件驱动唤醒 (macOS kqueue / Linux inotify / Windows 0.25s poll)
  │     └── 监听 CODEX_HOME/sessions/**/rollout-*.jsonl ──▶ 关联新轮 task_started 后捕获完成唤醒 Gemini
  │
  └── 3. Codex Tasks 实时看板 (MCP App: aux_pane 侧边栏 + global 全屏)
        ├── 总览首屏：今日活跃、Prompt Cache 命中率、运行中 Worker、最近会话
        ├── 键盘优先交互：⌘K 全局指令栏、角色动态快捷胶囊、中英双语 i18n、亮/暗主题
        ├── 双 Worktree 擂台：A/B 并排对比、Gemini 裁判（发统计/测试摘录/结论）、一键合并并清理
        ├── Shadow Guard 预警：启发式死循环与越界预警、运行中 Live Tail、立即停止（本看板进程）/让 Gemini 介入
        ├── 全生命周期管理：角色标签、接力（Handoff，>=75% 重点提示，任意水位可手动发起）、归档与恢复
        └── 工程级代码审查：行号对照 Unified Diff、单文件「审阅」与「全部 Diff 发给 Gemini」
```

---

## 快速安装 / Quick Start

### 前置依赖与平台支持 / Prerequisites & Platform Matrix
- **Antigravity IDE / Desktop / CLI (`agy`)**
- **Node.js `>= 20`（推荐 24 LTS）**：需在 **Antigravity GUI 进程可见的 `PATH`** 中（不仅限终端 `node -v`）；本仓库已内嵌自包含构建产物，安装无需 `npm install`。
- **Python `>= 3.9`**（支持通过 `PYTHON_BIN` 指定绝对路径；Windows 自动探测 `python` → `py -3` → `python3` 并跳过 Microsoft Store 占位别名）
- **Git** 与 **Codex CLI `>= 0.166.0`**（支持 `codex queue` 并已完成 `codex login`；macOS 会自动探测 `/Applications/ChatGPT.app` 内置的 `codex`，也可通过 `CODEX_BIN` 指定）

| 平台 / Platform | 支持状态 | 说明 / Notes |
| :--- | :--- | :--- |
| **macOS** | 正式支持 | 原生 `kqueue` 监听；若从 Finder 启动的 Antigravity 找不到 nvm/Homebrew `node`，见下方排障。 |
| **Linux** | 正式支持 | 原生 `ctypes` `inotify` 监听（不可用时自动降级轮询）。 |
| **Windows (PowerShell)** | **Preview** | 使用 0.25s 轮询兜底；推荐原生 `codex.exe`（`CODEX_BIN`）或标准 npm 全局 `codex.cmd`（不支持 `.ps1` shim）；`exec`/`resume` 走 stdin 传参免受 32KB 命令行限制；看板「立即停止」在 Windows 为强杀语义，不保证清理经 launcher 拉起的后代进程。 |

### 1. 一行安装（推荐，三端统一） / One-Line Install

Antigravity 原生支持跨平台安装，macOS / Linux / Windows 共用同一份 `mcp_config.json`（直接通过 `node` 启动自包含 `mcp-app/dist/server.mjs`）：

```bash
# 从 GitHub 默认分支安装（macOS / Linux / Windows PowerShell 通用）
agy plugin install https://github.com/zhuyihe/agy-codex-bridge

# 固定版本安装：下载对应 GitHub Release ZIP 解压后安装本地目录
agy plugin install /path/to/agy-codex-bridge-v0.5.1
```

> **开发 / 本地软链安装器（可选）**：克隆仓库后也可运行 `node install.mjs`（macOS/Linux 创建软链，Windows 复制并自动排除 `node_modules`），卸载运行 `node install.mjs --uninstall`。

> **macOS GUI `PATH` 排障**：如果从 Finder 启动 Antigravity 时看板报错找不到 `node`（终端 `node -v` 正常但 GUI 环境未继承 nvm/Homebrew `PATH`），不要直接修改已安装插件目录（Antigravity 视其为只读且升级时会被覆盖）。可在用户级 `~/.gemini/config/mcp_config.json` 中手动指向 `which node` 得到的绝对路径并传入 `mcp-app/dist/server.mjs`；若使用本地源码仓库通过 `node install.mjs` 软链开发，也可在源码内改用附带的 `bin/codex-board-server` 包装脚本。

### 2. 环境自检 / Run Doctor

**macOS / Linux：**
```bash
python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py doctor --json
```

**Windows PowerShell：**
```powershell
$cfg = if ($env:GEMINI_CONFIG_DIR) { $env:GEMINI_CONFIG_DIR } else { Join-Path $HOME '.gemini\config' }
$ctl = Join-Path $cfg 'plugins\agy-codex-bridge\skills\agy-codex-bridge\scripts\codex_ctl.py'
$python = if ($env:PYTHON_BIN) { $env:PYTHON_BIN } else { 'python' }
& $python $ctl doctor --json
```
面板内部也内置了 `app_doctor` 自检引导，遇到缺少 `codex`、版本过低或未登录时会直接在 UI 提示修复命令。

### 3. 打开实时任务看板 / Open Codex Tasks Board

- **侧边栏模式（推荐）**：点击 Antigravity 右侧边栏 **`+`** → 选择 **`Codex Tasks`**（支持对话内 **「发给 Gemini 审阅」**、Diff 页单文件 **「审阅」** 与 **「全部 Diff 发给 Gemini」** 直连当前对话）。
- **全屏宽屏模式**：点击左侧导航栏 **`Codex Tasks`**，双栏统筹多项目、多角色并行 Worker 与双 Worktree 擂台。

---

## 日常协作玩法 / Workflows

1. **契约先行 · 零重叠并行开发（Parallel Split Ownership）**：
   - *“按契约先行、文件零重叠的方式，和 Codex 分工并行实现这个需求。”*
   - Gemini 先锁定接口契约、记录基线（`HEAD`、`git status --short` 及已跟踪 worker 路径的 `git diff HEAD -- <worker_paths>`，未跟踪 worker 路径派单前保持干净）并划定严格互不重叠的文件边界（禁止 worker 擅自 `git commit`）：自己写 A 侧，异步派 Codex 写 B 侧；完成后对照基线核验实际改动并跑统一构建与测试。需要严格证明各自改动归属时，使用独立 worktree。
2. **写-审分离 · 独立只读门禁（Read-Only Review Gate）**：
   - *“派一个只读 Codex 独立审查当前改动，按 P0/P1/P2 给出 Pass/Hold 结论。”*（强制 `--sandbox read-only` 新建或复用空闲无头只读线程；纯审查先汇报发现，经你授权后再进入修复与复审闭环直至 `Pass`）
   - 反向闭环：Codex 改完后，在看板点 **「发给 Gemini 审阅」** 或 Diff 页 **「审阅」** / **「全部 Diff 发给 Gemini」** 一键交回 Gemini 查漏与联调。
3. **双 Worktree 同题擂台（Arena）**：
   - 在看板切到 **`擂台 / Arena`**，输入同一需求并配置 A/B 两路模型或策略，在隔离 worktree 中并行实现与跑测；点 **「Gemini 裁判」** 汇总两路统计、测试摘录与结论（建议结合真实 Diff 复核），点击 **「采纳 A 并合并」** / **「采纳 B 并合并」** / **「放弃并清理」** 并在确认弹窗中确认（合并前主仓库工作区需干净无未提交改动；合并后若清理失败会明确提示残留项）。
4. **Desktop-First 复用、Shadow Guard 与满血接力**：
   - 可写任务直接说 *“接着刚才的 Codex 会话继续修第 2 个问题”*，优先复用空闲 Desktop 会话保住 Prompt Cache；
   - 触发 Shadow Guard 启发式预警时点 **「让 Gemini 介入」** 或 **「立即停止」**（仅限本看板拉起的进程）；上下文 `>= 75%` 会重点提示，任意水位都可点 **「接力」** 开启干净新会话。

---

## 常用 CLI 参考 / CLI Reference

```bash
CTL=~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py

python3 "$CTL" doctor --json                                 # 环境与平台监听自检
python3 "$CTL" threads --cwd /path/to/repo                   # 列出当前项目会话（自动过滤 auto-review 子线程）
python3 "$CTL" send --thread <id_or_title> --resume -m "..." # 派发/续跑任务并事件驱动等待（默认不强杀超时任务）
python3 "$CTL" new --cwd /path/to/repo --worktree -m "..."   # 在独立 worktree 新建持久化会话
python3 "$CTL" status --thread <id> --verify-cwd --json      # 只读巡检当前运行状态与 Git 变更
python3 "$CTL" timeline --thread <id> --verify-cwd --json    # 读取时间线、上下文水位与 Shadow Guard 状态
python3 "$CTL" diff --thread <id> [--file path/to/file]      # 读取单文件或全量 Git Diff
python3 "$CTL" archive --thread <id>                         # 安全归档旧会话到 archived_sessions/
python3 "$CTL" unarchive --thread <id>                       # 从 archived_sessions/ 一键恢复会话
```

### 环境变量 / Environment Variables
| 变量 / Variable | 默认值 / Default | 说明 / Description |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | Codex 会话与状态根目录 |
| `CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件路径 |
| `PYTHON_BIN` | `python3` / `python` | 自定义 Python 解释器路径 |
| `CODEX_BOARD_HTML` | `mcp-app/dist/board.html` | 调试时覆盖前端单文件 HTML 路径 |

---

## 开发与验证 / Development & Testing

```bash
# 重新打包自包含前端 (dist/board.html) 与服务端 (dist/server.mjs)
cd mcp-app && npm install && npm run build:ui

# 运行 Python 核心引擎、Arena 与安装器单测
python3 -m unittest -q tests/test_codex_ctl.py

# 运行 Node 缓存、Shadow Guard、接力与偏好持久化测试
node tests/test_server_cache.mjs
```

---

## License

[MIT](./LICENSE) © 2026
