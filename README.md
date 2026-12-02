# Codex Bridge (`v0.4.0`) — Antigravity × Codex 跨 Agent 协作与实时任务看板

<p align="left">
  <strong>让 Antigravity 里的 Gemini 与本地 Codex CLI / Codex Desktop 真正形成“思考调度 × 并行执行”的闭环协作。</strong><br/>
  Zero-server, zero-polling cross-agent orchestration, Dual-Worktree Arena, Shadow Guard, and live multi-Codex task board for Antigravity.
</p>

---

## 为什么做 Codex Bridge？ / Why Codex Bridge?

传统的跨 Agent 调用通常每次起一个一次性子进程（丢上下文、慢、用户看不见过程），或者需要起常驻 HTTP/WebSocket 服务器与数据库。  
**Codex Bridge** 完全基于操作系统原生原语与 Antigravity 异步机制打造：

- **零轮询事件驱动（Zero-Polling）**：下发任务走 `codex queue`（无头会话自动走 `codex exec resume` 原地续接上下文），结果捕获在 macOS 用原生 `kqueue`、Linux 用零依赖 `ctypes` `inotify`、Windows 用显式轮询兜底，**等待期间 0 CPU、0 Token 消耗**，任务完成自动唤醒 Gemini。
- **长任务非破坏性巡检（Never Kill on Timeout）**：`codex_ctl.py` 默认 `--timeout 0` 不强杀运行中的 Codex；即使显式传入超时阈值，也只脱离返回 `still_running: true` 与 `thread_id`，配合 Antigravity 定时提醒主动巡检进度。
- **双 Worktree 同题擂台（Arena / Best-of-N）**：同一任务一键派出两套模型/策略在隔离 Git Worktree 中并行对决，实时比对耗时、改动量与 Diff，一键采纳胜出方案并安全清理临时分支与 worktree。
- **Shadow Guard 影子防呆员**：解析 `rollout` 增量流时零模型开销实时检测连续报错死循环（Doom Loop）与越界改盘（Scope Violation），在卡片上即时弹出熔断预警与一键介入/停止入口。
- **零外部运行时依赖 & 毫秒级增量缓存**：核心调度器纯 Python 3 标准库实现；MCP App 看板与后端已打包为单文件自包含产物（`mcp-app/dist/board.html` & `mcp-app/dist/server.mjs`），按 `(path, mtimeMs, size)` 增量缓存，150+ 会话热刷新耗时 **~1–3 ms**。

---

## 核心架构 / Architecture

```text
Antigravity (Gemini 主控 / 架构师 / 审阅)
  ├── 1. 派单、续聊与擂台 (codex_ctl.py)
  │     ├── Desktop 活跃会话 ──▶ codex queue --thread <ID> --message ...
  │     ├── 无头/已退出会话  ──▶ codex exec resume -c sandbox_mode="workspace-write"
  │     └── 全新/擂台隔离    ──▶ codex exec --json [-m model] [--worktree] / arena-prep
  │
  ├── 2. 零轮询唤醒 (macOS kqueue / Linux inotify)
  │     └── 监听 CODEX_HOME/sessions/**/rollout-*.jsonl ──▶ 捕获 task_complete 唤醒 Gemini
  │
  └── 3. Codex Tasks 实时看板 (MCP App: aux_pane 侧边栏 + global 全屏)
        ├── 战情总览首屏：今日派单数、平均耗时、Prompt Cache 真实命中率、运行中实时跳表
        ├── 键盘优先交互：⌘K 全局指令栏、角色动态快捷胶囊、中英双语 i18n、亮/暗高对比主题
        ├── 双 Worktree 擂台：A/B 并排进度对比、Gemini 裁判对比、一键合并胜出方并清理
        ├── Shadow Guard 熔断：死循环与限定文件越界预警、运行中实时终端流（Live Tail）、一键停止
        ├── 全生命周期管理：双层角色标签、满血接力（Handoff）、已归档会话浏览与一键恢复
        └── 工程级代码审查：行号对照 Unified Diff、单文件/全量一键发给 Gemini Review
```

---

## 快速安装 / Quick Start

### 前置依赖 / Prerequisites
- **Antigravity IDE / CLI**
- **Codex CLI `>= 0.166.0`**（支持 `codex queue`；macOS 会自动探测 `/Applications/ChatGPT.app` 内置的 `codex`，也可通过 `CODEX_BIN` 指定）并已完成 `codex login`
- **Python 3.9+**、**Node.js 20+**、**Git**

### 1. 一键安装到 Antigravity 插件目录 / One-Line Install

```bash
git clone <your-repo-url> ~/codex-bridge
node ~/codex-bridge/install.mjs
```

- 自动识别 macOS / Linux / Windows，完成插件挂载与对应平台的 `mcp_config.json` 配置。
- 卸载同样一行命令：`node ~/codex-bridge/install.mjs --uninstall`（仅移除插件挂载，绝不触碰源码仓库）。

### 2. 环境自检 / Run Doctor

```bash
python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py doctor --json
```
面板内部也内置了 `app_doctor` 自检引导，遇到缺少 `codex`、版本过低或未登录时会直接在 UI 提示修复命令。

### 3. 打开实时任务看板 / Open Codex Tasks Board

- **侧边栏模式（推荐）**：点击 Antigravity 右侧边栏 **`+`** → 选择 **`Codex Tasks`**（支持「让 Gemini 审阅」「把全部 Diff 发给 Gemini Review」直连当前对话）。
- **全屏宽屏模式**：点击左侧导航栏 **`Codex Tasks`**，双栏统筹多项目、多角色并行 Worker 与双 Worktree 擂台。

---

## 日常协作玩法 / Workflows

1. **直接口头指挥（无需记 UUID）**：
   - *“用 Codex 调研一下这个项目的鉴权流程，只读不要改文件。”*
   - *“让刚才那个会话继续修第 2 个边界问题，跑完告诉我实际改了哪些文件。”*（自动复用同项目会话，保住 Prompt Cache）
2. **双 Worktree 同题擂台（Arena）**：
   - 在看板点击 **`Arena / 同题擂台`**，输入同一个需求并配置 A/B 两路模型或策略，在隔离 worktree 中并行开工，跑完后一键让 Gemini 对比或合并胜出分支。
3. **随时介入、巡检与满血接力**：
   - 按 `⌘K` 快速切项目、发指令、归档或恢复历史会话；
   - 遇到 Shadow Guard 死循环/越界预警，直接在卡片点 **「停止」** 或底部输入框注入纠偏指导；
   - 上下文水位超过 `75%`：点详情头 **「接力」**（二次确认），自动提炼前情开启干净新会话继续推进。

---

## 常用 CLI 参考 / CLI Reference

```bash
CTL=~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py

python3 "$CTL" doctor --json                                 # 环境与平台监听自检
python3 "$CTL" threads --cwd /path/to/repo                   # 列出当前项目会话（自动过滤 auto-review 子线程）
python3 "$CTL" send --thread <id_or_title> --resume -m "..." # 派发/续跑任务并零轮询等待（默认不强杀超时任务）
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

# 运行 Python 核心引擎、Arena 与安装器单测（68 项）
python3 -m unittest -q tests/test_codex_ctl.py

# 运行 Node 缓存、Shadow Guard、接力与偏好持久化测试
node tests/test_server_cache.mjs
```

---

## License

[MIT](./LICENSE) © 2026
