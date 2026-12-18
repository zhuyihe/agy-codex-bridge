# agy-codex-bridge (`v0.6.0`) 详细使用说明与运维指南

本手册涵盖安装部署、Codex Tasks 实时看板全功能操作、双引擎路由机制、命令行调度、Antigravity 协同最佳实践以及常见故障排查。

> 🚀 **如果你是第一次使用，推荐先看带 8 张高清操作截图的保姆级教程**：[傻瓜式功能使用说明（QUICKSTART.md）](./QUICKSTART.md)

---

## 目录

1. [环境要求与安装](#1-环境要求与安装)
2. [Codex Tasks 实时看板功能详解](#2-codex-tasks-实时看板功能详解)
3. [双引擎架构与审批策略说明](#3-双引擎架构与审批策略说明)
4. [与 Antigravity Gemini 的 4 种协同闭环](#4-与-antigravity-gemini-的-4-种协同闭环)
5. [统一纯 Node CLI (`bin/codex-ctl.mjs`) 完整参考](#5-统一纯-node-cli-bincodex-ctlmjs-完整参考)
6. [设置项、数据文件与日志位置](#6-设置项数据文件与日志位置)
7. [常见问题与排障（含插件失效/重启指南）](#7-常见问题与排障含插件失效重启指南)

---

## 1. 环境要求与安装

### 1.1 前置条件
- **Antigravity App**：建议升级至 **`v2.41.0` 或更高版本**（该版本修复了旧版宿主中 MCP App 加载失败永久缓存与插件 MCP Server 启动丢失 UI 能力的缺陷）。
- **Codex CLI**：建议 **`>= 0.177.0`**（最低支持 `0.166.0`），并已执行 `codex login` 完成认证。
  - `>= 0.177.0` 可解锁：`codex app-server` v2 双引擎、原生 `fork`、`review`、`codex doctor --json` 融合诊断、`gpt-6.3-astra` 的 `persistent` 思考强度及分页历史适配。
- **Node.js**：`>= 20`（推荐 22/24 LTS）。Antigravity App 会对 `"command": "node"` 自动回退到内置 Node 运行时；**`v0.6.0` 起已全面脱离 Python 运行时依赖**。
- **Git**：用于工作区状态统计、行号 Diff 与双 Worktree 擂台。

### 1.2 安装与更新
- **从 GitHub 安装（推荐）**：
  ```bash
  agy plugin install https://github.com/zhuyihe/agy-codex-bridge
  ```
- **从本地克隆仓库安装**：
  ```bash
  git clone https://github.com/zhuyihe/agy-codex-bridge.git
  cd agy-codex-bridge
  node install.mjs
  ```
  - macOS / Linux 会建立符号链接到 `~/.gemini/config/plugins/agy-codex-bridge`；
  - Windows 会原子复制到 `%USERPROFILE%\.gemini\config\plugins\agy-codex-bridge`（自动跳过 `node_modules`/`.git`），并在安装后自动执行 `node bin/codex-ctl.mjs doctor --json`。
- **更新后生效方式**：
  - 在看板点击升级或执行 `node install.mjs` 更新文件后，打开 Antigravity **Customizations → Installed → Codex Bridge → MCP → `codex-board` → More (`⋮`) → Restart** 重启 MCP 服务，然后关闭并重新打开 Codex Tasks 标签页即可加载最新前端与后端。

---

## 2. Codex Tasks 实时看板功能详解

### 2.1 打开方式
- **侧边栏模式（`aux_pane`，日常推荐）**：点击 Antigravity 对话右侧边栏 **`+`** → 选择 **`Codex Tasks`**，或在对话中直接让 Gemini 调用 `open_codex_board`。
  - `v0.6.0` 已启用 `hideFloatingComposer: true`，最大化侧边栏时 Antigravity 底部浮动输入框会自动让位，不会遮挡看板底部的指导输入栏。
- **全屏宽屏模式（`global`）**：点击左侧导航栏 **`Codex Tasks`**，适合多项目并行监控与双 Worktree 擂台对比（全屏模式无归属对话，对话直连按钮会自动隐藏）。

### 2.2 首页工作台（Home Studio）
未选中会话时展示：
- **核心指标卡**：今日活跃会话数、全局 Prompt Cache 命中率、运行中 Worker 数、总会话数；
- **运行中 Worker 列表**：实时显示当前步骤（`active_step`）与每秒跳动的运行时长；
- **最近会话列表**：按项目、角色与模型展示最近交互的会话；
- **顶部/快捷操作**：**「新建任务」**、**「发起双路擂台」**、**「一键代码审查」**（对当前项目未提交改动启动原生 Codex 代码审查）、**「命令面板 (`⌘/Ctrl + K`)」**。

### 2.3 左侧会话栏（Session Sidebar）
- **视图切换**：顶部分段控件在 **`会话`** 与 **`擂台`** 间切换；
- **过滤与搜索**：支持按 `全部 / 运行中 / 已归档` 筛选，以及按标题、目录、模型、角色或 UUID 实时模糊搜索；
- **按项目分组**：自动识别当前工作区并置顶标注 `当前`（Windows 盘符大小写不敏感）；支持拖拽分割线调整侧栏宽度（**`v0.6.0` 已持久化到 `prefs.json`**，双击分割线恢复默认 324px）；
- **单条右键 / `···` 菜单**：支持 `停止`（运行中）、`归档` / `恢复`、`永久删除`（需二次确认，支持清理卡死的 ghost spawn 与损坏 rollout）；
- **文件夹一键清旧**：项目历史超过 5 条时，点击目录右侧归档图标可保留最近 3 条、批量归档其余非运行中历史。

### 2.4 会话详情与底部指导栏（ThreadView）
- **顶部工具栏**：
  - 切换 **`对话`** 与 **`改动文件 (N)`** 标签；
  - **上下文水位条**：实时展示当前输入 Token 占比，`>= 75%` 黄色提醒、`>= 90%` 红色预警；
  - **停止按钮**：App-Server 托管会话走原生 `turn/interrupt` 优雅中断；CLI 启动会话走信号停止；
  - **`···` 菜单**：切换角色（开发 / 调研 / 审查 / 测试 / 运维）、**接力（Handoff）**、**分叉会话（Fork）**、**压缩上下文（Compact）**、**新对话审阅（`target: "new"`）**、归档/恢复、复制 ID、删除会话。
- **执行流与实时输出**：
  - 折叠展示每轮工具调用步骤与耗时；自动渲染 **`上下文已压缩`** 与 **`执行已中断`** 分割线；
  - `App-Server` 托管会话运行中每 750ms 增量刷新**流式回复预览**与**实时终端输出**。
- **交互式审批卡片**：当审批策略为「看板人工审批」或 Guardian 触发严格复核时，对话顶部自动弹出审批横幅，支持 **「允许本次」**、**「本会话允许」**、**「拒绝」**。
- **Shadow Guard 预警横幅**：零模型开销实时检测「连续 3 次命令报错死循环（Doom Loop）」与「只读/白名单越界修改（Scope Violation）」，提供 **「立即停止」** 与 **「让 Gemini 介入」**。
- **底部指导栏**：
  - 快捷键 `⌘/Ctrl + Enter` 发送；空输入时提供快捷胶囊（继续往下做 / 补全单测并跑通 / 只检查不改文件 / 总结结论）；
  - 无头会话支持在左下角选择下一轮的模型（展示友好 `display_name`）与思考强度（含 `persistent`）；
  - 侧边栏模式下提供 **「附加上下文」**（挂载到 Gemini 输入框待补充发送）与 **「发给 Gemini 审阅」**（立即发送到当前对话）。

### 2.5 改动文件与 Diff 审阅（FilesDiffView）
- 展示当前会话工作区全部未提交改动（含已暂存、未暂存、新增未跟踪文件及行级 `+ / -` 统计）；
- 点击文件路径通过 `com.google.antigravity/toggle-aux-pane` 直接在 Antigravity 侧边栏打开该源文件；
- 点击 **`Diff`** 展开行号对照 Unified Diff（并发自动限流 ≤2，防止触及宿主并发上限）；
- 支持单文件 **「附加上下文」**、单文件 **「审阅」** 以及顶部 **「全部 Diff 发给 Gemini」**。

### 2.6 双 Worktree 同题擂台（ArenaView）
1. 点击 **「新建擂台」**，选择 Git 仓库目录、标题、公共需求，并为 A/B 两路分别指定角色、模型、思考强度与思路备注；
2. 插件在 `~/.codex/worktrees/arenas/` 下基于当前 `HEAD` 创建两个隔离 worktree 与 `codex-arena/*` 分支并同时开跑；
3. 并排实时比对两路状态、耗时、改动文件数/行数、最新测试输出与最终结论；
4. 点击 **「Gemini 裁判」** 将两路摘要发给 Gemini 分析；
5. 确认后点击 **「采纳 A 并合并」** / **「采纳 B 并合并」**（要求主仓库工作区干净；遇冲突自动 `git merge --abort` 并列出冲突文件）或 **「放弃并清理」**。

---

## 3. 双引擎架构与审批策略说明

`v0.6.0` 引入 `AppServerEngine` + `CliRolloutEngine` 双引擎协同：

| 场景 | 自动路由引擎 | 原因与优势 |
| :--- | :--- | :--- |
| 看板新建普通任务 / Arena 车道 / 续跑空闲无头会话 | **`AppServerEngine`**（`codex app-server --listen stdio://`） | 通过 `developerInstructions` 干净注入角色约束，摆脱已弃用的 `-c` 参数；支持 750ms 流式文本、`turn/steer` 运行中实时纠偏、`turn/interrupt` 跨平台优雅停止与交互审批 |
| 向 Codex Desktop 活跃会话发指令，或目标存在外部 `thread-writer-locks` 锁 | **`CliRolloutEngine`**（`codex queue --resume`） | 严格遵守 **Desktop-First** 原则，避免与 Codex Desktop 内部实例抢写锁 |
| 新建任务勾选 `--worktree` | **`CliRolloutEngine`**（`codex exec --worktree`） | 直接复用 Codex CLI 原生托管 worktree 创建逻辑 |
| 低版本 Codex（`< 0.177`）或 `app-server` 连续失败 3 次 | **自动熔断降级至 `CliRolloutEngine`** | 保障看板永不不可用，可在「设置 → 执行引擎」中手动切换 `自动 / 仅 App-Server / 兼容 CLI 模式` |

**审批策略（设置 → 审批策略）**：
- **Guardian 自动审查（默认）**：设置 `approvalsReviewer: "guardian_subagent"`，常规安全操作自动放行，减少无头任务卡死；
- **看板人工审批**：设置 `approvalsReviewer: "user"`，高风险命令/改文件请求会实时推送到看板顶部审批卡片由你决策。

---

## 4. 与 Antigravity Gemini 的 4 种协同闭环

1. **并行分工开发**：在 Antigravity 对话中说 *“按契约先行、文件零重叠的方式，和 Codex 分工并行实现这个需求”*，Gemini 会先落契约与基线、按零重叠文件集异步派单，并行推进并统一验证。
2. **独立只读代码审查**：
   - 对话中说 *“派一个只读 Codex 独立审查当前改动，按 P0/P1/P2 给出 Pass/Hold 结论”*；
   - 或直接选择内置自定义代理 **`codex-reviewer`**（`agents/codex-reviewer.md`，也可在 CLI 执行 `agy --agent codex-reviewer`）。
3. **上下文轻挂载 vs 独立新对话审阅**：
   - 想先自己补充背景再问 Gemini：点看板 **「附加上下文」**；
   - 不想污染当前主对话上下文：点会话菜单 **「新对话审阅」** 在后台新开独立 Gemini 审阅会话。
4. **长任务接力与分叉**：
   - 上下文太满想轻装上阵 → **「接力」**（仅带近两轮结论与当前 Git 改动）；
   - 想保留完整上下文与 Prompt Cache 做平行实验 → **「分叉会话」**（`thread/fork`）。

---

## 5. 统一纯 Node CLI (`bin/codex-ctl.mjs`) 完整参考

| 子命令 | 常用参数 | 说明 |
| :--- | :--- | :--- |
| `doctor` | `--json` | 运行插件环境检查 + 原生 `codex doctor --json` 融合诊断 |
| `threads` | `--cwd <dir> --query <q> --limit <n> --all --json` | 列出本地 Codex 会话（默认过滤 subthread） |
| `archived` | `--limit <n> --json` | 列出已归档会话 |
| `new` | `--cwd <dir> -m <msg> --message-file <f> --sandbox <mode> --model <m> --effort <e> --worktree --timeout <s> --verify-cwd --json` | 启动全新持久化无头会话（stdin 传参不受 Windows 32KB 限制） |
| `send` | `--thread <id\|title\|latest> --cwd <dir> --resume -m <msg> --sandbox <mode> --model <m> --effort <e> --no-wait --timeout <s> --verify-cwd --json` | 向 Desktop 会话 `queue` 或向空闲无头会话 `exec resume` 派单并用原生 `fs.watch` 等待完成 |
| `watch` | `--thread <id> --offset <n> --require-task-started --ignore-turn-id <tid> --turn-id <tid> --timeout <s> --verify-cwd --json` | 事件驱动监听会话完成或中断 |
| `fork` | `--thread <id> -m <msg> --model <m> --worktree --json` | 原生 `codex exec fork` 分叉会话 |
| `review` | `--cwd <dir> --uncommitted \| --base <branch> \| --commit <sha> --model <m> --json` | 运行原生 `codex exec review` 非交互代码审查 |
| `status` | `--thread <id> --verify-cwd --json` | 只读查询当前会话状态与 Git 变更 |
| `timeline` | `--thread <id> --limit <n> --verify-cwd --json` | 输出结构化时间线（含 `compacted` 分割线与 Shadow Guard 状态） |
| `diff` | `--thread <id> --file <rel> --json` | 读取单文件或全量 Diff（支持未跟踪文本/二进制/符号链接） |
| `archive` / `unarchive` / `delete` | `--thread <id> --json` | 归档、恢复或永久删除会话 |
| `arena-prep` / `arena-merge` / `arena-discard` | 见 [SKILL.md](../skills/agy-codex-bridge/SKILL.md) | 隔离双 Worktree 创建、安全合并与清理 |

---

## 6. 设置项、数据文件与日志位置

所有持久化数据默认存放在 Antigravity 分配的 `${PLUGIN_DATA}` 目录（Windows 通常为 `C:\Users\<你>\.gemini\antigravity\plugin_data\agy-codex-bridge\`，macOS/Linux 为 `~/.gemini/antigravity/plugin_data/agy-codex-bridge/`）：

| 文件 | 用途 |
| :--- | :--- |
| `prefs.json` | 看板设置：默认模型、默认思考强度、默认沙盒、默认 Worktree、语言、主题、通知开关、侧栏宽度、执行引擎模式、审批策略 |
| `tasks.json` | 看板追踪的任务元数据（角色标签、允许修改文件白名单、接力来源、擂台关联、错误状态） |
| `arenas.json` | 双 Worktree 擂台记录与合并/清理状态 |
| `rollout-summary-cache.json` | 瘦身版增量 Rollout 索引缓存（已剔除 `base_instructions`，按 `ino + mtimeMs + size` 校验） |
| `update-check.json` | GitHub Release 6 小时静默版本检测缓存 |
| `server.log`（及 `.1`） | 服务端滚动运行日志（单文件上限 2MB），记录未捕获异常、`AppServerEngine` 熔断及写盘重试信息 |

---

## 7. 常见问题与排障（含插件失效/重启指南）

### Q1：遇到 Codex Tasks 面板无响应或升级后未生效怎么办？
1. **确认 Antigravity 版本 `>= 2.41.0`**：旧版（`v2.39`–`v2.40.1`）存在宿主缓存 MCP App 加载失败的 Bug，升级到 `v2.41.0+` 即可根治宿主侧问题。
2. **单点重启 MCP Server（无需整个插件 Disable/Enable）**：打开 Antigravity **Customizations → Installed → Codex Bridge → MCP → `codex-board` → `⋮` → Restart**，再关闭重开 Codex Tasks 标签页。
3. **查看日志定位**：打开 `${PLUGIN_DATA}/server.log` 查看是否有 `AppServerClient` 报错或权限异常；如果前端提示断连，直接点击面板中的 **「重新连接」** 按钮。

### Q2：Windows 下 PowerShell 报 `codex.ps1 cannot be loaded` 怎么办？
- 插件后端与 `bin/codex-ctl.mjs` 已自动绕过 `.ps1`（优先调用原生 `codex.exe` 或直接用 `node` 启动 `@openai/codex/bin/codex.js`），完全不受 PowerShell 执行策略影响；
- 如果你在手动终端运行 Codex，使用 `cmd /c codex ...` 或将 `CODEX_BIN` 环境变量指向 `codex.exe` 即可。

### Q3：为什么我的 Desktop 会话没有走 App-Server 流式输出？
- 这是刻意设计的 **Desktop-First 保护机制**：Codex Desktop 持有的活跃线程若被外部 `app-server` 抢占可能引发写锁冲突，因此仍通过 `codex queue --resume` 协作；所有由看板新建或空闲无头恢复的会话会自动使用 `AppServerEngine` 流式引擎。

### Q4：新建任务看不到某个思考强度档位（例如 `persistent`）？
- 模型与思考强度列表来自 `~/.codex/models_cache.json`。运行一次任意 `codex` 命令刷新本地模型缓存后，点击看板刷新即可识别最新模型及档位（`v0.6.0` 已内置支持 `low / medium / high / xhigh / max / ultra / persistent`）。
