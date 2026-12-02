export type Locale = "zh-CN" | "en";
export type LocaleOverride = Locale | "auto";

// Chinese keys keep the small dictionary close to the interface's original copy.
const en: Record<string, string> = {
  "Codex 任务看板": "Codex Task Board",
  "开发": "Development", "调研": "Research", "审查": "Review", "测试": "Testing", "运维": "Operations",
  "运行中": "Running", "已中断": "Stopped", "失败": "Failed", "已失联": "Disconnected", "空闲": "Idle", "已归档": "Archived",
  "通知": "Notify", "静音": "Muted", "刷新": "Refresh", "立即刷新": "Refresh now",
  "桌面通知已开启，点击静音": "Desktop notifications on; click to mute",
  "桌面通知已静音，点击开启": "Desktop notifications muted; click to enable",
  "已开启桌面通知": "Desktop notifications enabled", "桌面通知已静音": "Desktop notifications muted",
  "保存通知偏好失败: {error}": "Could not save notification preferences: {error}",
  "+ 新建任务": "+ New task", "新建 Codex 任务": "New Codex task", "收起": "Collapse", "立即派出 Codex": "Launch Codex",
  "启动中...": "Starting…", "任务标题（可选）": "Task title (optional)", "可写工作区": "Workspace write", "仅只读": "Read only",
  "Worktree 隔离": "Isolated worktree", "仅修改指定文件，不执行 git commit": "Only edit specified files; no git commit",
  "在独立 Git Worktree 中运行，多 Codex 并发互不干扰": "Run in a separate Git worktree",
  "指定模型": "Model", "模型：默认（跟随 Codex 配置）": "Model: default (Codex config)",
  "允许修改的文件": "Allowed files", "允许修改的文件，如 src/app.ts, tests/app.test.ts": "Allowed files, e.g. src/app.ts, tests/app.test.ts",
  "支持逗号、空格或换行分隔": "Separate paths with commas, spaces or newlines",
  "输入项目绝对路径，如 /Users/.../myproj": "Absolute project path, e.g. /Users/.../myproj",
  "输入派给新 Codex Worker 的任务说明...": "Describe the task for the new Codex worker…",
  "搜索项目、标题或角色...": "Search project, title or role…", "全部": "All",
  "全部 ({count})": "All ({count})", "运行中 ({count})": "Running ({count})",
  "{count} 运行中": "{count} running", "{count} 会话": "{count} sessions",
  "正在加载会话...": "Loading sessions…", "加载会话失败：{error}": "Could not load sessions: {error}", "重试": "Retry",
  "暂无匹配的本地 Codex 会话。": "No matching local Codex sessions.",
  "可点击右上角「+ 新建任务」或让 Gemini 派发。": "Create a task above or ask Gemini to dispatch one.",
  "(未指定目录)": "(No directory)", " · 当前": " · Current", "（当前工作区）": " (Current workspace)",
  "+ 手动输入其他目录...": "+ Enter another directory…", "清理": "Clean up", "清理中...": "Cleaning…", "确认清旧?": "Archive old sessions?",
  "归档旧历史，保留最近 3 条非运行会话": "Archive old history; keep the latest 3 inactive sessions",
  "4 秒内再次点击，归档旧历史并保留最近 3 条非运行会话": "Click again within 4 seconds to archive old history; keep the latest 3 inactive sessions",
  "展开其余 {count} 条历史": "Show {count} more sessions", "收起历史会话": "Collapse history",
  "疑似等待确认": "May need confirmation", "任务完成": "Task completed", "已静默 {count} 秒，疑似等待确认": "No activity for {count}s; may need confirmation",
  "▸ 正在：{step}": "▸ Now: {step}", "看板指导": "Board guidance", "你": "You",
  "← 返回": "← Back", "接力": "Handoff", "接力中...": "Handing off…", "确认接力?": "Confirm handoff?",
  "开启全新上下文，接力当前任务": "Continue this task in a fresh context",
  "再次点击，基于最近两轮摘要开启全新会话": "Click again to start a fresh session using the last two turns",
  "停止": "Stop", "停止中...": "Stopping…", "归档": "Archive", "恢复": "Restore", "恢复中...": "Restoring…",
  "归档此会话（移入 archived_sessions，可随时恢复）": "Archive this session; restore it at any time",
  "切换 Worker 角色标签": "Change worker role", "本轮 {count} 步操作": "{count} steps this turn",
  "上下文占用": "Context usage", "上下文偏高，建议新开会话": "Context usage is high; consider a fresh session",
  "上下文 {percent}% · {tokens}": "Context {percent}% · {tokens}", "上下文 {used}/{total} tokens": "Context {used}/{total} tokens",
  "对话与进度": "Conversation", "改动文件 ({count})": "Changed files ({count})",
  "让 Gemini 审阅": "Ask Gemini to review", "把当前进度发回主对话，让 Gemini 协助判断或纠偏": "Send progress to Gemini for review",
  "发送指导": "Send guidance", "发送指导给 Codex": "Send guidance to Codex", "发送中...": "Sending…",
  "给这个 Codex 发送实时指导（⌘/Ctrl + Enter 发送）...": "Guide this Codex worker (⌘/Ctrl + Enter to send)…",
  "给「{title}」发送实时指导（⌘/Ctrl + Enter 发送）...": "Guide “{title}” (⌘/Ctrl + Enter to send)…",
  "正在初始化新的 Codex 会话，稍后将自动展示实时对话与执行流...": "Starting Codex; live conversation and progress will appear shortly…",
  "读取实时执行流失败：{error}": "Could not load live progress: {error}", "正在读取实时执行流...": "Loading live progress…",
  "暂无最近对话事件。": "No recent conversation events.", "执行已中断": "Execution stopped",
  "正在执行 · 已完成 {count} 步": "Working · {count} steps completed", "正在执行 · 思考与过程": "Working · Reasoning and progress",
  "正在执行 · 已完成 {count} 步（最近：{step}）": "Working · {count} steps completed (latest: {step})",
  "已完成 {count} 步 · {duration}": "{count} steps completed · {duration}", "思考与过程 · {duration}": "Reasoning and progress · {duration}",
  "已完成 {count} 步": "{count} steps completed", "思考与过程": "Reasoning and progress",
  "收起 ▾": "Collapse ▾", "展开完整指令 ▸": "Expand full instructions ▸", "复制": "Copy", "code.copy": "Copy", "已复制": "Copied",
  "当前环境不支持直接写入剪贴板，请手动复制": "Clipboard unavailable; please copy manually",
  "环境自检发现异常": "Environment checks need attention", "重新自检": "Run checks again",
  "把全部 Diff 发给 Gemini Review": "Send all diffs to Gemini", "正在发送 Diff...": "Sending diff…", "审阅": "Review",
  "当前目录暂无未提交的 Git 文件改动。": "No uncommitted Git changes in this directory.",
  "点击在侧边栏打开 {file}": "Open {file} in the side pane", "读取 Diff 失败：{error}": "Could not load diff: {error}",
  "正在读取 Diff...": "Loading diff…", "Diff 已截断，仅显示前 16000 字符。": "Diff truncated to the first 16,000 characters.",
  "当前文件暂无文本 Diff。": "No text diff for this file.", "当前暂无文本 Diff。": "No text diff available.",
  "{file} 的 Diff": "Diff for {file}", "展开 {file} 的 Diff": "Expand diff for {file}", "收起 {file} 的 Diff": "Collapse diff for {file}",
  "已把全部 Diff 发送到 Gemini 主对话": "All diffs sent to Gemini", "已把 {file} 的 Diff 发给 Gemini": "Diff for {file} sent to Gemini",
  "发送 Diff 失败: {error}": "Could not send diff: {error}", "读取详情失败: {error}": "Could not load details: {error}",
  "已归档会话，可在「已归档」中恢复": "Session archived; restore it from Archived", "归档失败: {error}": "Could not archive: {error}",
  "已恢复会话": "Session restored", "归档功能暂不可用，请更新后端后重试：{error}": "Archive feature unavailable; update the backend and retry: {error}",
  "恢复失败，请确认后端支持恢复功能：{error}": "Could not restore; check backend support: {error}",
  "暂无已归档会话": "No archived sessions", "已基于摘要开启全新接力会话": "Started a fresh session from the summary",
  "接力失败: {error}": "Handoff failed: {error}", "已发送停止指令": "Stop requested", "停止失败: {error}": "Could not stop: {error}",
  "清理失败: {error}": "Cleanup failed: {error}", "已归档 {count} 条旧会话": "Archived {count} old sessions",
  "已切换角色为「{role}」": "Role changed to {role}", "更新角色失败: {error}": "Could not update role: {error}",
  "已注入 Codex 任务队列": "Guidance queued for Codex", "发送失败: {error}": "Could not send: {error}",
  "请选择/填写工作目录并输入任务说明": "Choose a directory and describe the task", "请填写允许修改的文件": "Enter the allowed files",
  "已派出新的 Codex Worker": "New Codex worker launched", "启动失败: {error}": "Could not launch: {error}",
  "无法解析相对文件路径（缺少工作目录）": "Cannot resolve a relative file path without a working directory",
  "已归档 {count} 条旧会话，{failures} 条归档失败": "Archived {count} old sessions; {failures} failed",
  "已发送到 Gemini 主对话": "Sent to Gemini", "发送到 Gemini 失败: {error}": "Could not send to Gemini: {error}",
  "当前视图不支持直接打开该文件": "This view cannot open the file directly", "当前视图不支持直接打开文件标签": "This view cannot open file tabs",
  "切换语言": "Switch language", "跟随宿主语言": "Follow host language", "语言偏好保存失败: {error}": "Could not save language: {error}",
  "打开命令面板": "Open command palette", "搜索操作或会话...": "Search commands or sessions…", "快捷操作": "Quick actions",
  "快速跳转会话": "Jump to session", "静音通知": "Mute notifications", "开启通知": "Enable notifications", "无匹配结果": "No matches",
  "↑↓ 选择 · Enter 执行 · Esc 关闭": "↑↓ Select · Enter Run · Esc Close",
  "协作战报概览": "Collaboration overview", "今日战报": "Today’s briefing",
  "今日活跃会话": "Active sessions today", "Cache 命中率": "Cache hit rate", "累计输入 Token": "Total input tokens", "累计命中 Token": "Cached tokens",
  "正在运行的 Worker": "Running workers", "暂无运行中的 Worker，可新建任务开始协作。": "No workers running. Create a task to start collaborating.",
  "{count} 个会话已加载": "{count} sessions loaded", "按 ⌘K / Ctrl+K 快速操作或跳转会话": "Press ⌘K / Ctrl+K to run commands or jump to a session",
  "已缓存 {cached} / 输入 {input} Token，复用输入可减少重复处理": "{cached} cached / {input} input tokens; reused input reduces repeated processing",
  "Shadow Guard 预警": "Shadow Guard alert", "立即停止": "Stop now", "让 Gemini 介入": "Ask Gemini to intervene",
  "请介入 Shadow Guard 预警并决定是否停止或换思路。": "Please investigate this Shadow Guard alert and decide whether to stop or change approach.",
  "实时终端输出": "Live terminal output", "⚔️ 擂台": "⚔️ Arena", "同题擂台": "Task arena",
  "新建双路擂台": "New two-lane arena", "打开同题擂台": "Open task arena",
  "同一任务，两种思路，独立 Worktree 并行对比。": "One task, two approaches, compared in separate worktrees.",
  "返回任务看板": "Back to task board", "Git 项目目录": "Git project directory", "项目绝对路径": "Absolute project path",
  "任务标题": "Task title", "公共任务指令": "Shared task instructions", "A 路": "Lane A", "B 路": "Lane B",
  "Worker 角色": "Worker role", "未返回会话详情": "No session details returned",
  "角色 / 思路备注": "Role / approach notes", "双路并行开跑": "Launch both lanes", "已有擂台": "Existing arenas", "擂台路线": "Arena lanes",
  "采纳 A 路并合并": "Adopt and merge A", "采纳 B 路并合并": "Adopt and merge B", "让 Gemini 裁判对比": "Ask Gemini to judge",
  "放弃并清理": "Discard and clean up", "未返回擂台列表": "No arena list returned", "读取擂台失败：{error}": "Could not load arenas: {error}",
  "正在读取擂台...": "Loading arenas…", "暂无擂台，展开上方表单发起双路任务。": "No arenas yet. Open the form above to launch both lanes.",
  "默认模型": "Default model", "等待执行进度": "Waiting for progress", "改动 {count} 个文件": "{count} files changed",
  "测试结果": "Test results", "暂无测试结果": "No test results reported", "末轮结论": "Latest conclusion", "等待本路结论...": "Waiting for this lane’s conclusion…",
  "查看完整对话": "View full conversation", "处理中...": "Working…", "再次点击确认": "Click again to confirm",
  "4 秒内再次点击以确认此操作": "Click again within 4 seconds to confirm", "已采纳": "Adopted", "已合并": "Merged", "已清理": "Cleaned up",
  "合并冲突": "Merge conflict", "等待裁决": "Awaiting decision", "请填写项目目录、任务标题和公共指令": "Enter a project directory, title and shared instructions",
  "双路擂台已启动": "Both arena lanes launched", "启动擂台失败：{error}": "Could not launch arena: {error}",
  "合并冲突：{files}": "Merge conflicts: {files}", "请查看完整对话": "See the full conversation", "擂台已放弃并清理": "Arena discarded and cleaned up",
  "已采纳并合并所选路线": "Selected lane adopted and merged", "擂台操作失败：{error}": "Arena action failed: {error}",
  "请对比两路实现，分析测试、耗时、改动与结论，推荐应采纳的路线及理由。": "Compare both implementations, tests, elapsed time, changes and conclusions. Recommend a lane and explain why.",
  "继续往下做": "Continue with the task", "补全单测并跑通": "Complete the unit tests and run them", "只做检查不改文件": "Inspect only; do not modify files", "总结本轮结论": "Summarize this turn’s findings",
};

export const dictionaries: Record<Locale, Record<string, string>> = {
  "zh-CN": { ...Object.fromEntries(Object.keys(en).map((key) => [key, key])), "code.copy": "复制" }, en,
};
let currentLocale: Locale = "zh-CN";
export function getLocale(): Locale { return currentLocale; }
export function setLocale(override: LocaleOverride, hostLocale?: string): boolean {
  const next = override === "auto" ? (/^en/i.test(hostLocale || "") ? "en" : "zh-CN") : override;
  const changed = next !== currentLocale;
  currentLocale = next;
  return changed;
}
export function t(key: string, vars: Record<string, string | number> = {}): string {
  return (dictionaries[currentLocale][key] ?? key).replace(/\{(\w+)\}/g, (match, name) => String(vars[name] ?? match));
}

// Match only known interface copy, in either language. Used for text-only locale changes.
const patterns = Object.entries(en).flatMap(([key, english]) => [key, english].map((text) => {
  const names: string[] = [];
  const pattern = text.split(/(\{\w+\})/g).map((part) => {
    if (/^\{\w+\}$/.test(part)) { names.push(part.slice(1, -1)); return "([\\s\\S]*?)"; }
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");
  return { key, names, specificity: text.replace(/\{\w+\}/g, "").length, regex: new RegExp(`^${pattern}$`) };
})).sort((a, b) => b.specificity - a.specificity);
export function translateText(text: string): string {
  const trimmed = text.trim();
  for (const { key, names, regex } of patterns) {
    const match = trimmed.match(regex);
    if (!match) continue;
    const vars = Object.fromEntries(names.map((name, index) => [name, match[index + 1]]));
    return text.replace(trimmed, () => t(key, vars));
  }
  return text;
}
