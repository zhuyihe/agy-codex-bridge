export type Locale = "zh-CN" | "en";
export type LocaleOverride = Locale | "auto";

const en: Record<string, string> = {
  "会话": "Sessions", "擂台": "Arena", "新建": "New", "新建任务": "New task", "新建 Codex 任务": "New Codex task",
  "开发": "Dev", "调研": "Research", "审查": "Review", "测试": "Test", "运维": "Ops",
  "运行中": "Running", "已中断": "Stopped", "失败": "Failed", "已失联": "Stale", "空闲": "Idle", "已归档": "Archived",
  "全部": "All", "刷新": "Refresh", "关闭": "Close",
  "桌面通知已开启": "Desktop notifications on", "桌面通知已静音": "Desktop notifications muted",
  "已开启桌面通知": "Desktop notifications enabled", "保存通知偏好失败: {error}": "Failed to save notification setting: {error}",
  "搜索会话或项目...": "Search sessions or projects…", "搜索命令或会话...": "Search commands or sessions…",
  "正在加载...": "Loading…", "正在同步本地会话...": "Syncing local sessions…", "加载失败：{error}": "Failed to load: {error}", "重试": "Retry",
  "暂无会话": "No sessions yet", "暂无已归档会话": "No archived sessions", "无匹配结果": "No matches",
  "点击「新建」或让 Gemini 派发任务。": "Click New or ask Gemini to dispatch a task.",
  "(未指定目录)": "(No directory)", "当前": "Current", "+ 手动输入目录...": "+ Custom directory…",
  "清理": "Clean", "清理中...": "Cleaning…", "确认清旧?": "Confirm clean?",
  "展开其余 {count} 条": "Show {count} more", "收起": "Collapse",
  "今日活跃": "Active today", "Cache 命中": "Cache hit", "运行中 Worker": "Running workers", "最近会话": "Recent sessions",
  "暂无运行中的任务": "No running tasks", "发起双路擂台": "Start two-lane arena", "命令面板": "Command palette",
  "项目目录": "Project directory", "输入绝对路径，如 /Users/.../repo": "Absolute path, e.g. /Users/.../repo",
  "任务标题": "Task title", "任务标题（可选）": "Task title (optional)", "描述交给 Codex 执行的任务...": "Describe the task for Codex…",
  "角色": "Role", "模型": "Model", "思考强度": "Effort", "高级隔离": "Isolation & scope", "沙盒": "Sandbox",
  "可写工作区": "Workspace write", "仅只读": "Read only", "Worktree 隔离": "Git worktree",
  "限定修改文件（不执行 git commit）": "Restrict edited files (no git commit)",
  "允许修改的文件，如 src/app.ts, tests/app.test.ts": "Allowed files, e.g. src/app.ts, tests/app.test.ts",
  "取消": "Cancel", "启动任务": "Launch", "启动中...": "Starting…",
  "请选择项目目录并输入任务描述": "Select a directory and enter task instructions",
  "请填写允许修改的文件": "Enter allowed files", "已派出新任务": "Worker launched", "启动失败: {error}": "Launch failed: {error}",
  "返回": "Back", "更多操作": "More actions", "停止": "Stop", "停止中...": "Stopping…",
  "接力": "Handoff", "确认接力?": "Confirm handoff?", "接力中...": "Handing off…",
  "归档": "Archive", "恢复": "Restore", "恢复中...": "Restoring…", "复制 ID": "Copy ID",
  "上下文": "Context", "上下文 {percent}%": "Context {percent}%", "上下文偏高，建议接力": "High context usage; consider handoff",
  "对话": "Chat", "改动文件": "Changes", "改动文件 ({count})": "Changes ({count})",
  "暂无未提交的 Git 改动。": "No uncommitted Git changes.", "发给 Gemini 审阅": "Send to Gemini",
  "全部 Diff 发给 Gemini": "Review all diffs", "发送中...": "Sending…", "审阅": "Review",
  "读取 Diff 失败：{error}": "Failed to load diff: {error}", "正在读取 Diff...": "Loading diff…",
  "Diff 已截断（前 16,000 字符）": "Diff truncated (first 16,000 chars)", "暂无文本 Diff": "No text diff",
  "正在初始化会话...": "Initializing session…", "正在读取执行流...": "Loading timeline…",
  "读取失败：{error}": "Failed to load: {error}", "暂无对话记录。": "No messages yet.",
  "执行已中断": "Turn aborted", "你": "You", "看板指导": "Board",
  "正在执行 · {count} 步": "Working · {count} steps", "正在执行": "Working",
  "已完成 {count} 步": "{count} steps", "思考与过程": "Reasoning", "展开全文": "Expand", "收起全文": "Collapse",
  "code.copy": "Copy", "复制回复": "Copy reply", "已复制": "Copied", "剪贴板不可用": "Clipboard unavailable",
  "双击恢复默认宽度": "Double-click to reset width",
  "发送指导（⌘/Ctrl + Enter）...": "Send guidance (⌘/Ctrl + Enter)…",
  "继续往下做": "Continue", "补全单测并跑通": "Add & run tests", "只检查不改文件": "Inspect only", "总结结论": "Summarize",
  "默认 ({value})": "Default ({value})", "默认模型": "Default model", "思考强度：默认": "Default effort",
  "下轮模型": "Next model", "跟随 Desktop 窗口": "Follows Desktop window",
  "已发送指导": "Guidance sent", "发送失败: {error}": "Send failed: {error}",
  "当前会话运行中，指令已排队（模型/思考强度切换未应用）。": "Session is running; guidance queued (model/effort override not applied).",
  "实时输出": "Live output", "立即停止": "Stop", "让 Gemini 介入": "Ask Gemini",
  "请介入 Shadow Guard 预警并决定是否停止或换思路。": "Please investigate this Shadow Guard alert and decide whether to stop or redirect.",
  "环境自检异常": "Environment check issues", "重新检查": "Re-check",
  "同题擂台": "Arena", "新建擂台": "New arena",
  "公共任务指令": "Shared prompt", "A 路": "Lane A", "B 路": "Lane B", "思路备注（可选）": "Approach note (optional)",
  "并行开跑": "Launch arena", "选择擂台": "Select arena", "暂无擂台，点击「新建擂台」发起双路对比。": "No arenas yet. Click New arena to compare two lanes.",
  "等待进度...": "Waiting for progress…", "改动 {count} 文件": "{count} files", "{count} 项未统计行数": "{count} uncounted", "测试输出": "Test output", "暂无测试输出": "No test output",
  "最新结论": "Conclusion", "等待结论...": "Waiting for conclusion…", "查看完整对话": "Open conversation",
  "采纳 A 并合并": "Merge Lane A", "采纳 B 并合并": "Merge Lane B", "Gemini 裁判": "Ask Gemini to judge", "放弃并清理": "Discard",
  "再次点击确认": "Click again to confirm", "4 秒内再次点击确认": "Click again within 4s to confirm",
  "处理中...": "Working…", "已合并": "Merged", "已清理": "Discarded", "合并冲突": "Conflict", "等待裁决": "Ready",
  "请填写目录、标题和公共指令": "Enter directory, title, and prompt", "双路擂台已启动": "Arena launched",
  "启动擂台失败：{error}": "Arena launch failed: {error}", "合并冲突：{files}": "Merge conflicts: {files}",
  "擂台已清理": "Arena discarded", "已合并所选路线": "Lane merged", "擂台操作失败：{error}": "Arena failed: {error}",
  "已合并所选路线，但清理失败：{detail}": "Lane merged, but cleanup failed: {detail}",
  "部分临时工作树或分支未清理": "Cleanup incomplete",
  "残留项：{items}": "Remaining: {items}",
  "请对比两路实现，分析测试、耗时、改动与结论，推荐应采纳的路线及理由。": "Compare both lanes across tests, elapsed time, diff size, and conclusions. Recommend which to merge and why.",
  "疑似等待确认": "May need approval", "任务完成": "Completed",
  "已归档会话": "Session archived", "归档失败: {error}": "Archive failed: {error}",
  "已恢复会话": "Session restored", "恢复失败: {error}": "Restore failed: {error}",
  "已归档 {count} 条旧会话": "Archived {count} old sessions", "清理失败: {error}": "Clean failed: {error}",
  "清理失败：{failed} 条旧会话归档失败": "Clean failed: {failed} sessions could not be archived",
  "已归档 {count} 条，但有 {failed} 条归档失败": "Archived {count} sessions, but {failed} failed",
  "已切换为「{role}」": "Role set to {role}", "更新角色失败: {error}": "Role update failed: {error}",
  "已开启接力会话": "Handoff started", "接力失败: {error}": "Handoff failed: {error}",
  "已请求停止": "Stop sent", "停止失败: {error}": "Stop failed: {error}",
  "已发送到 Gemini": "Sent to Gemini", "发送失败：{error}": "Failed: {error}",
  "当前视图不支持打开该文件": "Cannot open file in this view",
  "快捷操作": "Actions", "跳转会话": "Sessions", "↑↓ 选择 · Enter 执行 · Esc 关闭": "↑↓ Navigate · Enter Run · Esc Close",
  "切换语言": "Toggle language", "开启通知": "Enable notifications", "静音通知": "Mute notifications",
  "语言保存失败: {error}": "Language save failed: {error}",
};

const dictionaries: Record<Locale, Record<string, string>> = {
  "zh-CN": { ...Object.fromEntries(Object.keys(en).map((key) => [key, key])), "code.copy": "复制" },
  en,
};

let currentLocale: Locale = "zh-CN";
export function getLocale(): Locale { return currentLocale; }
export function setLocale(override: LocaleOverride, hostLocale?: string): boolean {
  const next: Locale = override === "auto" ? (/^en/i.test(hostLocale || "") ? "en" : "zh-CN") : override;
  const changed = next !== currentLocale;
  currentLocale = next;
  return changed;
}
export function t(key: string, vars: Record<string, string | number> = {}): string {
  return (dictionaries[currentLocale][key] ?? key).replace(/\{(\w+)\}/g, (m, name) => String(vars[name] ?? m));
}
