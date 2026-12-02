import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { renderSafeMarkdown } from "./markdown";
import { t, translateText, setLocale, getLocale, type LocaleOverride } from "./i18n";

type WorkerRole = "dev" | "research" | "review" | "test" | "ops";

interface ProjectGroup {
  cwd: string;
  name: string;
  running_count: number;
  total_count: number;
  latest_mtime: number;
}

interface GuardAlert {
  level: string;
  kind: string;
  count?: number;
  files?: string[];
  title: string;
  detail: string;
}

interface TaskItem {
  thread_id: string;
  thread_name?: string;
  label: string;
  cwd: string;
  originator?: string;
  status: "running" | "idle" | "aborted" | "stale" | string;
  role?: WorkerRole;
  role_label?: string;
  size_bytes?: number;
  mtime?: number;
  last_reply_preview?: string;
  tracked?: boolean;
  spawning?: boolean;
  context_usage?: { used_tokens: number; context_window: number; percent: number } | null;
  idle_seconds?: number;
  stalled?: boolean;
  stoppable?: boolean;
  last_turn_id?: string | null;
  model?: string;
  handoff_from?: string;
  turn_started_at?: number | null;
  active_step?: string;
  guard_alert?: GuardAlert | null;
}

interface BoardMetrics {
  total_threads?: number;
  today_active_threads?: number;
  total_input_tokens?: number;
  total_cached_tokens?: number;
  cache_hit_rate?: number | null;
}

interface TimelineEvent {
  kind: string;
  turn_id?: string;
  tool_name?: string;
  sender?: "user" | "gemini" | "board" | "codex" | "tool" | "system";
  ts: string;
  title: string;
  detail: string;
  phase?: string;
  output?: string;
  duration_ms?: number;
}

interface ChangedFile {
  code: string;
  rel: string;
  abs: string;
  uri: string;
  added?: number | null;
  deleted?: number | null;
}

interface ThreadDetail extends TaskItem {
  live_tail?: string[];
  turn_id?: string;
  tool_count_in_turn?: number;
  last_user?: string;
  last_reply?: string;
  timeline?: TimelineEvent[];
  changed_files?: ChangedFile[];
}

interface DoctorReport {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string; fix_hint: string }[];
}

const ROLE_META: Record<WorkerRole, { label: string; defaultSandbox: string }> = {
  dev: { label: "开发", defaultSandbox: "workspace-write" },
  research: { label: "调研", defaultSandbox: "read-only" },
  review: { label: "审查", defaultSandbox: "read-only" },
  test: { label: "测试", defaultSandbox: "workspace-write" },
  ops: { label: "运维", defaultSandbox: "workspace-write" },
};

const DEFAULT_VISIBLE_PER_FOLDER = 5;

const state = {
  viewMode: "tasks" as "tasks" | "arena",
  arenas: [] as Arena[],
  selectedArenaId: "",
  arenaLane: "a" as "a" | "b",
  arenaDetails: new Map<string, ThreadDetail>(),
  arenaDetailErrors: new Map<string, string>(),
  arenaLoading: false,
  arenaLoaded: false,
  arenaError: "",
  arenaSpawning: false,
  arenaResolving: false,
  arenaJudging: false,
  tasks: [] as TaskItem[],
  archivedTasks: [] as TaskItem[],
  archivedLoading: false,
  archivedError: null as string | null,
  restoringThreads: new Set<string>(),
  metrics: null as BoardMetrics | null,
  localeOverride: "auto" as LocaleOverride,
  hostLocale: "",
  savingLocale: false,
  projects: [] as ProjectGroup[],
  runningCount: 0,
  filter: "all" as "all" | "running" | "idle" | "archived",
  search: "",
  collapsedFolders: new Set<string>(),
  expandedFolderHistory: new Set<string>(),
  expandedToolGroups: new Set<string>(),
  expandedToolSteps: new Set<string>(),
  expandedUserPrompts: new Set<string>(),
  selectedId: null as string | null,
  detailTab: "chat" as "chat" | "files",
  detail: null as ThreadDetail | null,
  detailError: null as string | null,
  listError: null as string | null,
  doctor: null as DoctorReport | null,
  initialSettled: false,
  showSpawn: false,
  defaultCwd: "",
  toast: "",
  sending: false,
  spawning: false,
  canMessageHost: false,
  notificationsEnabled: true,
  savingPrefs: false,
  refreshInFlight: false,
  pendingForceRefresh: false,
  pendingSpawn: null as { localId: string; cwd: string; label: string } | null,
  // Diff signatures to avoid destructive full-DOM re-renders
  sigList: "",
  sigFleet: "",
  sigDetailHeader: "",
  sigDetailBody: "",
  sigSpawnOpts: "",
  renderedBodyContext: "",
};

const drafts = new Map<string, string>();
const diffCache = new Map<string, { diff: string; truncated: boolean }>();
const expandedDiffs = new Set<string>();
const loadingDiffs = new Set<string>();
const diffErrors = new Map<string, string>();
const reviewingDiffs = new Set<string>();
const stoppingThreads = new Set<string>();
const handingOffThreads = new Set<string>();
let handoffConfirmation: { threadId: string; deadline: number; timer: number } | null = null;
const guardMessages = new Set<string>();
let arenaConfirmation: { arenaId: string; action: string; deadline: number; timer: number } | null = null;
const cleaningFolders = new Set<string>();
const folderConfirmations = new Map<string, { deadline: number; timer: number }>();
let toastTimer: number | undefined;

const app = new App({ name: "Codex Tasks", version: "0.4.0" }, {});

function esc(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusLabel(status: string): string {
  if (status === "running") return t("运行中");
  if (status === "aborted") return t("已中断");
  if (status === "failed") return t("失败");
  if (status === "stale") return t("已失联");
  if (status === "archived") return t("已归档");
  return t("空闲");
}

function senderMeta(sender?: string): { dotCls: string; blockCls: string; label: string } {
  switch (sender) {
    case "gemini":
      return { dotCls: "sender-dot-gemini", blockCls: "role-prompt from-gemini", label: "Gemini" };
    case "board":
      return { dotCls: "sender-dot-board", blockCls: "role-prompt from-board", label: "看板指导" };
    case "codex":
      return { dotCls: "sender-dot-codex", blockCls: "role-codex", label: "Codex" };
    default:
      return { dotCls: "sender-dot-user", blockCls: "role-prompt", label: "你" };
  }
}

function formatDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  return `${(ms / 1000).toFixed(1)}s`;
}

type ToastKind = "info" | "success" | "error";

function setToast(msg: string, kind: ToastKind = "info") {
  msg = translateText(msg);
  state.toast = msg;
  const el = document.getElementById("app-toast");
  if (!el) return;
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  if (!msg) {
    el.textContent = "";
    el.className = "toast hidden";
    return;
  }
  el.textContent = msg;
  el.className = `toast ${kind}`;
  toastTimer = window.setTimeout(() => {
    if (state.toast === msg) {
      state.toast = "";
      el.textContent = "";
      el.className = "toast hidden";
    }
  }, 3500);
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = (await app.callServerTool({ name, arguments: args })) as any;
  if (res?.isError) {
    const msg = Array.isArray(res.content)
      ? res.content
          .filter((c: any) => c?.type === "text" && typeof c.text === "string")
          .map((c: any) => c.text)
          .join("\n")
      : "";
    throw new Error(msg || `Tool ${name} failed`);
  }
  return res;
}

function resizeGuidanceInput(input: HTMLTextAreaElement) {
  input.style.height = "44px";
  if (!input.value) return;
  input.style.height = `${Math.min(Math.max(input.scrollHeight, 44), 140)}px`;
}

function doctorGuide(): string {
  const failures = state.doctor?.checks.filter((check) => !check.ok) || [];
  if (failures.length === 0) return "";
  return `<div class="doctor-guide"><strong>环境自检发现异常</strong><ul>${failures.map((check) =>
    `<li><span>${esc(check.name)}：${esc(check.detail)}</span><div>${esc(check.fix_hint)}</div></li>`,
  ).join("")}</ul><button class="btn-doctor">重新自检</button></div>`;
}

async function refreshDoctor() {
  try {
    const res = await callTool("app_doctor");
    state.doctor = res.structuredContent as DoctorReport;
  } catch (err: any) {
    state.doctor = { ok: false, checks: [{ name: "连接", ok: false, detail: err?.message || String(err),
      fix_hint: "检查插件服务是否已启动，修复环境后刷新看板。" }] };
  }
  renderListPane();
  renderDetailPane();
}

function saveCurrentDraft() {
  if (!state.selectedId) return;
  const input = document.getElementById("guidance-input") as HTMLTextAreaElement | null;
  if (!input) return;
  if (input.value) drafts.set(state.selectedId, input.value);
  else drafts.delete(state.selectedId);
}

function restoreDraftFor(threadId: string | null) {
  const input = document.getElementById("guidance-input") as HTMLTextAreaElement | null;
  if (!input) return;
  input.value = threadId ? drafts.get(threadId) ?? "" : "";
  resizeGuidanceInput(input);
}

function resolveWorkspaceUri(href: string, cwd?: string): string | null {
  if (href.startsWith("file://")) return href;
  if (/^[A-Za-z]:[\\/]/.test(href)) return encodeURI(`file:///${href.replace(/\\/g, "/")}`);
  if (href.startsWith("/")) return encodeURI(`file://${href}`);
  const base = (cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const windowsBase = /^[A-Za-z]:\//.test(base);
  if (!base || (!base.startsWith("/") && !windowsBase)) return null;
  const cleanRel = href.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  if (!cleanRel) return null;
  return encodeURI(`file://${windowsBase ? "/" : ""}${base}/${cleanRel}`);
}

function activateMdLink(href: string, cwd = state.detail?.cwd) {
  if (!href) return;
  if (href.startsWith("http://") || href.startsWith("https://")) {
    void app.openLink({ url: href });
    return;
  }
  const uri = resolveWorkspaceUri(href, cwd);
  if (uri) {
    void openFileInPane(uri);
  } else {
    setToast("无法解析相对文件路径（缺少工作目录）", "error");
  }
}

// Locale changes touch interface text only; authored messages, code and titles stay intact.
function localizeChrome(root: Element | null) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const excluded = ".md-body, .work-commentary, .tool-step-pre, .tool-step-title, .card-title, .card-preview, .fleet-title, .file-path, .file-diff, .detail-title, #detail-cwd, .overview-task-copy, .palette-session-copy, .doctor-guide li, .folder-title, .guard-copy, .live-terminal pre, .arena-user-copy";
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement?.closest(excluded) && !node.parentElement.closest(".md-copy-btn")) continue;
    if (!node.data.trim()) continue;
    const text = translateText(node.data);
    if (text !== node.data) node.data = text;
  }
  root.querySelectorAll<HTMLElement>("[title], [placeholder], [aria-label]").forEach((el) => {
    for (const attr of ["title", "placeholder", "aria-label"]) {
      const value = el.getAttribute(attr);
      if (value) {
        const translated = translateText(value);
        if (translated !== value) el.setAttribute(attr, translated);
      }
    }
  });
}

function readLocalePreference(prefs: any) {
  if (state.savingLocale) return;
  const override = prefs?.locale_override;
  state.localeOverride = override === "en" || override === "zh-CN" ? override : "auto";
  applyLocale();
}

function applyLocale() {
  setLocale(state.localeOverride, state.hostLocale);
  document.documentElement.lang = getLocale();
  localizeChrome(document.getElementById("root"));
  document.querySelectorAll<HTMLElement>("[data-active-step]").forEach((node) => {
    const text = t("▸ 正在：{step}", { step: node.dataset.activeStep! });
    if (node.textContent !== text) node.textContent = text;
  });
  const button = document.getElementById("btn-locale") as HTMLButtonElement | null;
  if (button) {
    button.disabled = state.savingLocale;
    button.title = `${t("切换语言")} · ${state.localeOverride === "auto" ? t("跟随宿主语言") : state.localeOverride}`;
    button.setAttribute("aria-label", button.title);
  }
  updateTopbarAndFilters();
  syncViewMode();
  if (state.viewMode === "arena") renderArena();
  if ((document.getElementById("command-palette") as HTMLDialogElement | null)?.open) renderPalette();
}

async function toggleLocale(override: LocaleOverride = getLocale() === "en" ? "zh-CN" : "en") {
  if (state.savingLocale) return;
  const previous = state.localeOverride;
  state.localeOverride = override;
  state.savingLocale = true;
  applyLocale();
  try {
    await callTool("app_set_prefs", { locale_override: override });
  } catch (err: any) {
    state.localeOverride = previous;
    applyLocale();
    setToast(t("语言偏好保存失败: {error}", { error: err?.message || String(err) }), "error");
  } finally {
    state.savingLocale = false;
    applyLocale();
  }
}

function formatNumber(value?: number): string {
  return value == null ? "—" : value.toLocaleString(getLocale());
}

function elapsedTime(start: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - (start < 1e12 ? start * 1000 : start)) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function timerHtml(task: TaskItem): string {
  return task.status === "running" && task.turn_started_at != null
    ? `<span class="live-timer" data-start="${task.turn_started_at}">${elapsedTime(task.turn_started_at)}</span>` : "";
}

function updateLiveTimers() {
  document.querySelectorAll<HTMLElement>(".live-timer").forEach((node) => {
    const text = elapsedTime(Number(node.dataset.start));
    if (node.textContent !== text) node.textContent = text;
  });
}

function renderOverview(): string {
  const metrics = state.metrics;
  const workers = state.tasks.filter((task) => task.status === "running");
  const stats = [
    ["今日活跃会话", formatNumber(metrics?.today_active_threads)],
    ["Cache 命中率", metrics?.cache_hit_rate != null ? `${metrics.cache_hit_rate.toFixed(1)}%` : "—"],
    ["累计输入 Token", formatNumber(metrics?.total_input_tokens)],
    ["累计命中 Token", formatNumber(metrics?.total_cached_tokens)],
  ];
  return `<section class="overview reading-col" aria-label="${t("协作战报概览")}">
    <div class="overview-heading"><div><p class="overview-eyebrow">${t("今日战报")}</p><h1>${t("协作战报概览")}</h1><p>${t("{count} 个会话已加载", { count: metrics?.total_threads ?? state.tasks.length })}</p></div><button class="overview-spawn">${t("+ 新建任务")}</button></div>
    <div class="overview-metrics">${stats.map(([label, value]) => `<div class="overview-metric"><span>${t(label)}</span><strong>${value}</strong></div>`).join("")}</div>
    <div class="overview-workers-heading"><h2>${t("正在运行的 Worker")}</h2><span class="count-pill">${workers.length}</span></div>
    <div class="overview-workers">${workers.length ? workers.map((task) => `<button class="overview-task" data-tid="${esc(task.thread_id)}">
      <span class="overview-task-head"><span class="role-tag role-${esc(task.role || "dev")}">${t(ROLE_META[task.role || "dev"]?.label || "开发")}</span>${timerHtml(task)}</span>
      <strong class="overview-task-copy">${esc(task.thread_name || task.label)}</strong><span class="overview-task-copy overview-task-step">${esc(task.active_step || task.cwd)}</span>
    </button>`).join("") : `<p class="overview-empty">${t("暂无运行中的 Worker，可新建任务开始协作。")}</p>`}</div>
    <button class="overview-palette ghost">${t("按 ⌘K / Ctrl+K 快速操作或跳转会话")}</button>
    ${doctorGuide()}
  </section>`;
}

type PaletteCommand = { id: string; label: string; search: string; group: "actions" | "sessions"; task?: TaskItem; run: () => void };
let paletteCommands: PaletteCommand[] = [];
let paletteIndex = 0;

function openPalette() {
  const dialog = document.getElementById("command-palette") as HTMLDialogElement;
  if (dialog.open) return;
  const input = document.getElementById("palette-search") as HTMLInputElement;
  input.value = "";
  paletteIndex = 0;
  paletteCommands = [];
  dialog.showModal();
  renderPalette();
  syncPaletteSelection();
  input.focus();
}

function closePalette() { (document.getElementById("command-palette") as HTMLDialogElement).close(); }

function renderPalette() {
  const actions: PaletteCommand[] = [
    { id: "new", label: t("新建 Codex 任务"), search: "new spawn 新建任务", group: "actions", run: () => { state.showSpawn = true; updateSpawnPanelVisibility(); document.getElementById("spawn-msg")?.focus(); } },
    { id: "arena-new", label: t("新建双路擂台"), search: "arena new 擂台 双路", group: "actions", run: () => openArena(true) },
    { id: "arena-open", label: t("打开同题擂台"), search: "arena compare 擂台 对比", group: "actions", run: () => openArena() },
    { id: "locale", label: t("切换语言"), search: "language locale 中英文 en zh", group: "actions", run: () => { void toggleLocale(); } },
    { id: "locale-auto", label: t("跟随宿主语言"), search: "auto locale 自动语言", group: "actions", run: () => { void toggleLocale("auto"); } },
    { id: "notify", label: t(state.notificationsEnabled ? "静音通知" : "开启通知"), search: "mute notifications 通知 静音", group: "actions", run: () => { void toggleNotifications(); } },
  ];
  const task = [...state.tasks, ...state.archivedTasks].find((item) => item.thread_id === state.selectedId);
  const archived = task && !state.tasks.some((item) => item.thread_id === task.thread_id);
  const detail = state.detail?.thread_id === task?.thread_id ? state.detail : null;
  if (task && !task.spawning) {
    if (archived) actions.push({ id: "restore", label: t("恢复"), search: "restore 恢复", group: "actions", run: () => { void unarchiveThread(task.thread_id); } });
    else {
      if (detail && !handingOffThreads.has(task.thread_id)) actions.push({ id: "handoff", label: t(handoffConfirmation?.threadId === task.thread_id ? "确认接力?" : "接力"), search: "handoff 接力", group: "actions", run: () => { void handoffThread(task.thread_id); } });
      if (task.status === "running" && task.stoppable && !stoppingThreads.has(task.thread_id)) actions.push({ id: "stop", label: t("停止"), search: "stop 停止", group: "actions", run: () => { void stopThread(task.thread_id); } });
      actions.push({ id: "archive", label: t("归档"), search: "archive 归档", group: "actions", run: () => { void archiveThread(task.thread_id); } });
    }
    if (detail?.changed_files?.length && state.canMessageHost && !reviewingDiffs.has(task.thread_id)) actions.push({ id: "diff", label: t("把全部 Diff 发给 Gemini Review"), search: "diff review 审阅", group: "actions", run: () => { void sendDiffReview(detail); } });
  }
  const loadedTasks = new Map([...state.archivedTasks, ...state.tasks].map((item) => [item.thread_id, item]));
  const sessions: PaletteCommand[] = Array.from(loadedTasks.values()).map((item) => ({
    id: item.thread_id, label: item.thread_name || item.label,
    search: `${item.cwd} ${state.projects.find((project) => project.cwd === item.cwd)?.name || ""} ${item.role || "dev"} ${ROLE_META[item.role || "dev"]?.label || ""} ${t(ROLE_META[item.role || "dev"]?.label || "开发")}`,
    group: "sessions", task: item, run: () => { selectThread(item.thread_id); },
  }));
  const query = (document.getElementById("palette-search") as HTMLInputElement).value.trim().toLowerCase();
  const previous = paletteCommands[paletteIndex]?.id;
  paletteCommands = [...actions, ...sessions].filter((command) => {
    const hay = `${command.label} ${command.search}`.toLowerCase();
    return query.split(/\s+/).every((word) => {
      let position = -1;
      return Array.from(word).every((char) => (position = hay.indexOf(char, position + 1)) >= 0);
    });
  });
  const previousIndex = paletteCommands.findIndex((command) => command.id === previous);
  paletteIndex = previousIndex >= 0 ? previousIndex : 0;
  const results = document.getElementById("palette-results")!;
  const html = (["actions", "sessions"] as const).map((group) => {
    const rows = paletteCommands.map((command, index) => ({ command, index })).filter(({ command }) => command.group === group);
    return rows.length ? `<div class="palette-group-label" role="presentation">${t(group === "actions" ? "快捷操作" : "快速跳转会话")}</div>${rows.map(({ command, index }) => `<div id="palette-option-${index}" role="option" aria-selected="false" class="palette-option" data-command-index="${index}">
      <span class="${command.task ? "palette-session-copy" : ""}">${esc(command.label)}</span>${command.task ? `<small><span class="palette-session-copy">${esc(command.task.cwd.split("/").filter(Boolean).pop() || command.task.cwd)}</span> · ${t(ROLE_META[command.task.role || "dev"]?.label || "开发")}</small>` : ""}
    </div>`).join("")}` : "";
  }).join("") || `<div class="empty">${t("无匹配结果")}</div>`;
  if (results.dataset.html !== html) {
    const scrollTop = results.scrollTop;
    results.innerHTML = html;
    results.dataset.html = html;
    syncPaletteSelection();
    results.scrollTop = scrollTop;
  }
  localizeChrome(document.getElementById("command-palette"));
}

function syncPaletteSelection() {
  document.querySelectorAll<HTMLElement>(".palette-option").forEach((option, index) => {
    option.classList.toggle("selected", index === paletteIndex);
    option.setAttribute("aria-selected", String(index === paletteIndex));
  });
  const input = document.getElementById("palette-search")!;
  if (paletteCommands.length) {
    input.setAttribute("aria-activedescendant", `palette-option-${paletteIndex}`);
    document.getElementById(`palette-option-${paletteIndex}`)?.scrollIntoView({ block: "nearest" });
  } else input.removeAttribute("aria-activedescendant");
}

function runPaletteCommand(index: number) {
  const command = paletteCommands[index];
  if (!command) return;
  closePalette();
  command.run();
}

async function loadArchived() {
  if (state.archivedLoading) return;
  state.archivedLoading = true;
  state.archivedError = null;
  renderListPane();
  try {
    const res = await callTool("app_list_archived", { limit: 30 });
    const tasks = res.structuredContent?.tasks ?? res.structuredContent?.archived_tasks;
    if (!Array.isArray(tasks)) throw new Error("No archived session list returned");
    state.archivedTasks = tasks;
  } catch (err: any) {
    state.archivedError = t("归档功能暂不可用，请更新后端后重试：{error}", { error: err?.message || String(err) });
    setToast(state.archivedError, "error");
  } finally {
    state.archivedLoading = false;
    renderListPane();
  }
}

async function unarchiveThread(threadId: string) {
  if (state.restoringThreads.has(threadId)) return;
  state.restoringThreads.add(threadId);
  renderListPane(); renderDetailPane();
  try {
    await callTool("app_unarchive_task", { thread_id: threadId });
    state.archivedTasks = state.archivedTasks.filter((task) => task.thread_id !== threadId);
    state.filter = "all";
    document.querySelectorAll<HTMLElement>(".filter-chip").forEach((chip) => chip.classList.toggle("selected", chip.dataset.filter === "all"));
    await refreshList(true);
    if (state.tasks.some((task) => task.thread_id === threadId)) selectThread(threadId);
    setToast(t("已恢复会话"), "success");
  } catch (err: any) {
    setToast(t("恢复失败，请确认后端支持恢复功能：{error}", { error: err?.message || String(err) }), "error");
  } finally {
    state.restoringThreads.delete(threadId);
    renderListPane(); renderDetailPane();
  }
}

function renderDiffHtml(diff: string): string {
  let oldLine: number | null = null;
  let newLine: number | null = null;
  return diff.split("\n").map((line) => {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    let oldNumber = "", newNumber = "", cls = "";
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); cls = "diff-hunk"; }
    else if (line.startsWith("diff ")) { oldLine = null; newLine = null; }
    else if (oldLine !== null && newLine !== null) {
      if (line.startsWith("+")) { cls = "diff-added"; newNumber = String(newLine++); }
      else if (line.startsWith("-")) { cls = "diff-deleted"; oldNumber = String(oldLine++); }
      else if (line.startsWith(" ")) { oldNumber = String(oldLine++); newNumber = String(newLine++); }
    }
    return `<span class="diff-line ${cls}"><span class="diff-line-number" aria-hidden="true">${oldNumber}</span><span class="diff-line-number" aria-hidden="true">${newNumber}</span><span class="diff-line-code">${esc(line)}</span></span>`;
  }).join("");
}

function selectionInside(element: HTMLElement): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed &&
    (element.contains(selection.anchorNode) || element.contains(selection.focusNode)));
}

function renderGuardBanner() {
  const banner = document.getElementById("detail-guard")!;
  const summary = [...state.tasks, ...state.archivedTasks].find((item) => item.thread_id === state.selectedId);
  const detail = state.detail?.thread_id === state.selectedId ? state.detail : null;
  const task = detail ? { ...summary, ...detail, stoppable: detail.stoppable ?? summary?.stoppable } : summary;
  if (selectionInside(banner)) return;
  const alert = task?.guard_alert;
  banner.hidden = !alert;
  if (!task || !alert) { banner.replaceChildren(); delete banner.dataset.sig; return; }
  const canStop = task.stoppable && task.status === "running";
  const sig = JSON.stringify([task.thread_id, alert, canStop, state.canMessageHost, stoppingThreads.has(task.thread_id), guardMessages.has(task.thread_id), getLocale()]);
  if (banner.dataset.sig === sig) return;
  banner.dataset.sig = sig;
  banner.innerHTML = `<div class="guard-banner" role="status">
    <div class="guard-copy"><strong><span aria-hidden="true">⚠</span> ${esc(alert.title)}</strong><p>${esc(alert.detail)}</p>${alert.files?.length ? `<p class="guard-files">${alert.files.map(esc).join(" · ")}</p>` : ""}</div>
    <div class="guard-actions">
      ${canStop ? `<button data-guard-stop ${stoppingThreads.has(task.thread_id) ? "disabled" : ""}>${t(stoppingThreads.has(task.thread_id) ? "停止中..." : "立即停止")}</button>` : ""}
      ${state.canMessageHost ? `<button data-guard-message ${guardMessages.has(task.thread_id) ? "disabled" : ""}>${t(guardMessages.has(task.thread_id) ? "发送中..." : "让 Gemini 介入")}</button>` : ""}
    </div></div>`;
}

async function askGuardIntervention(task: TaskItem) {
  if (!state.canMessageHost || !task.guard_alert || guardMessages.has(task.thread_id)) return;
  guardMessages.add(task.thread_id);
  renderGuardBanner();
  const alert = task.guard_alert;
  const detail = state.detail?.thread_id === task.thread_id ? state.detail : null;
  const prompt = t("请介入 Shadow Guard 预警并决定是否停止或换思路。") + "\n\n" + [
    `${task.thread_name || task.label} (${task.thread_id})`, task.cwd,
    `${alert.title}: ${alert.detail}`, `${alert.kind} · ${alert.level}${alert.count != null ? ` · ${alert.count}` : ""}`,
    alert.files?.join("\n"), `${statusLabel(task.status)} · ${task.active_step || "—"}`,
    detail?.last_reply, detail?.live_tail?.join("\n"),
  ].filter(Boolean).join("\n");
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    setToast(t("已发送到 Gemini 主对话"), "success");
  } catch (err: any) {
    setToast(t("发送到 Gemini 失败: {error}", { error: err?.message || String(err) }), "error");
  } finally {
    guardMessages.delete(task.thread_id);
    renderGuardBanner();
  }
}

function renderLiveTerminal(previousScroll?: { top: number; nearBottom: boolean }) {
  const body = document.getElementById("detail-body")!;
  const detail = state.detail?.thread_id === state.selectedId ? state.detail : null;
  const summary = state.tasks.find((item) => item.thread_id === state.selectedId);
  const lines = detail?.live_tail || [];
  let terminal = body.querySelector<HTMLElement>(".live-terminal");
  if (selectionInside(body)) return;
  if (!detail || summary?.status !== "running" || detail.status !== "running" || !lines.length) {
    terminal?.remove();
    return;
  }
  const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  if (!terminal) {
    terminal = document.createElement("section");
    terminal.className = "live-terminal reading-col";
    terminal.innerHTML = `<h3>${t("实时终端输出")}</h3><pre tabindex="0"></pre>`;
    body.append(terminal);
  }
  terminal.querySelector("h3")!.textContent = t("实时终端输出");
  const output = terminal.querySelector("pre")!;
  output.setAttribute("aria-label", t("实时终端输出"));
  const text = lines.join("\n");
  if (previousScroll) output.scrollTop = previousScroll.top;
  if (output.textContent === text) return;
  const outputNearBottom = previousScroll?.nearBottom ?? (output.scrollHeight - output.scrollTop - output.clientHeight < 40);
  output.textContent = text;
  if (outputNearBottom) output.scrollTo({ top: output.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  else if (previousScroll) output.scrollTop = previousScroll.top;
  if (nearBottom) body.scrollTop = body.scrollHeight;
}

interface ArenaLane extends Omit<Partial<ThreadDetail>, "thread_id"> {
  side: "A" | "B";
  thread_id?: string | null;
  local_id: string;
  worktree_path: string;
  note?: string;
  changed_count: number;
  added: number;
  deleted: number;
}
interface Arena {
  arena_id: string;
  title: string;
  repo_cwd: string;
  status: string;
  created_at: number;
  candidates: [ArenaLane, ArenaLane];
}

function arenaLaneSnapshot(arena: Arena, lane: "a" | "b") {
  const candidate = arena.candidates[lane === "a" ? 0 : 1];
  const detail = candidate.thread_id ? state.arenaDetails.get(candidate.thread_id) : undefined;
  const events = detail?.timeline || [];
  const duration = [...events].reverse().find((event) => ["turn_done", "complete"].includes(event.kind) && event.duration_ms != null)?.duration_ms;
  const test = [...events].reverse().find((event) => event.kind === "tool" && /(?:\b(?:pytest|vitest|jest|test|tests|tsc|typecheck)\b|测试|单测)/i.test(`${event.title} ${event.detail}`));
  return {
    ...candidate,
    turn_started_at: candidate.turn_started_at || arena.created_at,
    elapsed_ms: duration,
    guard_alert: detail?.guard_alert ?? candidate.guard_alert,
    last_reply: detail?.last_reply || candidate.last_reply_preview,
    test_result: test ? (test.output || test.detail || test.title).slice(-1200) : "",
  };
}

function arenaShell(): string {
  return `<section id="arena-pane" class="arena-pane" hidden aria-labelledby="arena-heading">
    <header class="arena-heading"><div><h1 id="arena-heading">${t("同题擂台")}</h1><p>${t("同一任务，两种思路，独立 Worktree 并行对比。")}</p></div><button id="arena-back">${t("返回任务看板")}</button></header>
    <details id="arena-create" class="arena-create"><summary>${t("新建双路擂台")}</summary>
      <form id="arena-form">
        <label>${t("Git 项目目录")}<select id="arena-cwd" required></select></label>
        <label id="arena-custom-row" hidden>${t("项目绝对路径")}<input id="arena-custom-cwd" placeholder="${t("输入项目绝对路径，如 /Users/.../myproj")}" /></label>
        <label>${t("任务标题")}<input id="arena-title" required /></label>
        <label>${t("公共任务指令")}<textarea id="arena-message" rows="3" required></textarea></label>
        <div class="arena-lane-config">${(["a", "b"] as const).map((lane) => `<fieldset><legend>${t(lane === "a" ? "A 路" : "B 路")}</legend><label>${t("Worker 角色")}<select id="arena-role-${lane}">${(Object.keys(ROLE_META) as WorkerRole[]).map((role) => `<option value="${role}">${t(ROLE_META[role].label)}</option>`).join("")}</select></label><label>${t("指定模型")}<input id="arena-model-${lane}" list="spawn-model-options" placeholder="${t("模型：默认（跟随 Codex 配置）")}" /></label><label>${t("角色 / 思路备注")}<textarea id="arena-note-${lane}" rows="2"></textarea></label></fieldset>`).join("")}</div>
        <div class="arena-form-actions"><button id="arena-launch" class="primary" type="submit">${t("双路并行开跑")}</button></div>
      </form>
    </details>
    <div class="arena-picker"><label for="arena-select">${t("已有擂台")}</label><select id="arena-select"></select><button id="arena-refresh">${t("刷新")}</button></div>
    <p id="arena-notice" class="arena-notice" role="status"></p>
    <div id="arena-comparison" hidden>
      <div class="arena-current"><strong id="arena-current-title" class="arena-user-copy"></strong><span id="arena-status"></span></div>
      <div class="arena-mobile-tabs" role="tablist" aria-label="${t("擂台路线")}">${(["a", "b"] as const).map((lane) => `<button id="arena-tab-${lane}" role="tab" data-arena-tab="${lane}" aria-controls="arena-lane-${lane}" aria-selected="${lane === "a"}">${t(lane === "a" ? "A 路" : "B 路")}</button>`).join("")}</div>
      <div class="arena-lanes" data-mobile-lane="a"><article id="arena-lane-a" class="arena-lane" aria-label="${t("A 路")}"></article><article id="arena-lane-b" class="arena-lane" aria-label="${t("B 路")}"></article></div>
      <footer class="arena-decisions"><div><button data-arena-action="a">${t("采纳 A 路并合并")}</button><button data-arena-action="b">${t("采纳 B 路并合并")}</button></div><div><button id="arena-judge">${t("让 Gemini 裁判对比")}</button><button data-arena-action="discard" class="arena-discard">${t("放弃并清理")}</button></div><p id="arena-confirm-hint" role="status"></p></footer>
    </div>
  </section>`;
}

function syncViewMode() {
  const arena = state.viewMode === "arena";
  document.getElementById("workspace")?.classList.toggle("arena-mode", arena);
  const pane = document.getElementById("arena-pane");
  if (pane) pane.hidden = !arena;
  document.getElementById("btn-arena")?.setAttribute("aria-pressed", String(arena));
}

function openArena(create = false) {
  saveCurrentDraft();
  state.viewMode = "arena";
  syncViewMode();
  syncArenaProjects();
  if (create) (document.getElementById("arena-create") as HTMLDetailsElement).open = true;
  renderArena();
  if (create) document.getElementById("arena-title")?.focus();
  void refreshArenas();
}

function syncArenaProjects() {
  const select = document.getElementById("arena-cwd") as HTMLSelectElement;
  const dirs = [...new Set([state.defaultCwd, ...state.projects.map((project) => project.cwd)].filter(Boolean))];
  const sig = JSON.stringify([dirs, getLocale()]);
  if (select.dataset.sig !== sig) {
    const previous = select.value;
    select.innerHTML = dirs.map((cwd) => `<option value="${esc(cwd)}">${esc(cwd)}</option>`).join("") + `<option value="__custom__">${t("+ 手动输入其他目录...")}</option>`;
    if (dirs.includes(previous) || previous === "__custom__") select.value = previous;
    select.dataset.sig = sig;
  }
  const custom = select.value === "__custom__";
  document.getElementById("arena-custom-row")!.hidden = !custom;
  (document.getElementById("arena-custom-cwd") as HTMLInputElement).required = custom;
}

function bindArena() {
  document.getElementById("arena-back")!.addEventListener("click", () => { state.viewMode = "tasks"; syncViewMode(); renderDetailPane(); });
  document.getElementById("arena-cwd")!.addEventListener("change", syncArenaProjects);
  document.getElementById("arena-form")!.addEventListener("submit", (e) => { e.preventDefault(); void spawnArena(); });
  document.getElementById("arena-select")!.addEventListener("change", (e) => {
    state.selectedArenaId = (e.target as HTMLSelectElement).value;
    if (arenaConfirmation) window.clearTimeout(arenaConfirmation.timer);
    arenaConfirmation = null;
    renderArena();
    void refreshArenaDetails();
  });
  document.getElementById("arena-refresh")!.addEventListener("click", () => void refreshArenas());
  document.querySelector(".arena-mobile-tabs")!.addEventListener("keydown", (e: Event) => {
    const key = (e as KeyboardEvent).key;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
    e.preventDefault();
    state.arenaLane = key === "Home" ? "a" : key === "End" ? "b" : state.arenaLane === "a" ? "b" : "a";
    renderArena();
    document.getElementById(`arena-tab-${state.arenaLane}`)!.focus();
  });
  document.getElementById("arena-pane")!.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const tab = target.closest<HTMLElement>("[data-arena-tab]");
    if (tab) { state.arenaLane = tab.dataset.arenaTab as "a" | "b"; renderArena(); return; }
    const conversation = target.closest<HTMLElement>("[data-arena-thread]");
    if (conversation?.dataset.arenaThread) { selectThread(conversation.dataset.arenaThread); return; }
    const action = target.closest<HTMLElement>("[data-arena-action]");
    if (action) { void resolveArena(action.dataset.arenaAction!); return; }
    const copy = target.closest<HTMLButtonElement>(".md-copy-btn");
    if (copy) {
      const code = copy.closest(".md-code-wrap")?.querySelector("pre code")?.textContent || "";
      if (!navigator.clipboard?.writeText) { setToast(t("当前环境不支持直接写入剪贴板，请手动复制"), "error"); return; }
      void navigator.clipboard.writeText(code).then(() => {
        copy.textContent = t("已复制");
        window.setTimeout(() => { copy.textContent = t("复制"); }, 1500);
      }).catch(() => setToast(t("当前环境不支持直接写入剪贴板，请手动复制"), "error"));
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a[data-md-href]");
    if (link) {
      e.preventDefault();
      const arena = state.arenas.find((item) => item.arena_id === state.selectedArenaId)!;
      const candidate = arena.candidates[target.closest("#arena-lane-a") ? 0 : 1];
      activateMdLink(link.dataset.mdHref!, candidate.worktree_path);
    }
  });
  document.getElementById("arena-judge")!.addEventListener("click", () => void judgeArena());
}

async function refreshArenas() {
  if (state.arenaLoading) return;
  state.arenaLoading = true;
  renderArena();
  try {
    const res = await callTool("app_list_arenas");
    const data = res.structuredContent;
    if (!Array.isArray(data?.arenas)) throw new Error(t("未返回擂台列表"));
    state.arenas = data.arenas as Arena[];
    state.arenaLoaded = true;
    state.arenaError = "";
    if (!state.arenas.some((arena) => arena.arena_id === state.selectedArenaId)) state.selectedArenaId = state.arenas[0]?.arena_id || "";
    await refreshArenaDetails();
  } catch (err: any) {
    state.arenaError = t("读取擂台失败：{error}", { error: err?.message || String(err) });
  } finally {
    state.arenaLoading = false;
    if (state.viewMode === "arena") renderArena();
  }
}

async function refreshArenaDetails() {
  const arena = state.arenas.find((item) => item.arena_id === state.selectedArenaId);
  if (!arena) return;
  await Promise.all(arena.candidates.filter((candidate) => candidate.thread_id).map(async (candidate) => {
    const threadId = candidate.thread_id!;
    try {
      const res = await callTool("app_get_timeline", { thread_id: threadId, limit: 80 });
      if (!res.structuredContent) throw new Error(t("未返回会话详情"));
      state.arenaDetails.set(threadId, res.structuredContent as ThreadDetail);
      state.arenaDetailErrors.delete(threadId);
    } catch (err: any) {
      state.arenaDetailErrors.set(threadId, t("读取详情失败: {error}", { error: err?.message || String(err) }));
    }
  }));
  renderArena();
}

function renderArena() {
  const pane = document.getElementById("arena-pane");
  if (!pane || state.viewMode !== "arena") return;
  if (selectionInside(pane)) return;
  const select = document.getElementById("arena-select") as HTMLSelectElement;
  const options = state.arenas.map((arena) => `<option value="${esc(arena.arena_id)}">${esc(arena.title || arena.arena_id)}</option>`).join("");
  if (select.dataset.options !== options) { select.innerHTML = options; select.dataset.options = options; }
  if (select.value !== state.selectedArenaId) select.value = state.selectedArenaId;
  select.disabled = !state.arenas.length;
  (document.getElementById("arena-refresh") as HTMLButtonElement).disabled = state.arenaLoading;
  const launch = document.getElementById("arena-launch") as HTMLButtonElement;
  launch.disabled = state.arenaSpawning;
  launch.textContent = t(state.arenaSpawning ? "启动中..." : "双路并行开跑");
  const notice = document.getElementById("arena-notice")!;
  notice.textContent = state.arenaError || (!state.arenaLoaded ? t("正在读取擂台...") : !state.arenas.length ? t("暂无擂台，展开上方表单发起双路任务。") : "");
  notice.classList.toggle("error", Boolean(state.arenaError));
  const arena = state.arenas.find((item) => item.arena_id === state.selectedArenaId);
  const comparison = document.getElementById("arena-comparison")!;
  if (!arena) { comparison.hidden = true; return; }
  comparison.hidden = false;
  const title = document.getElementById("arena-current-title")!;
  if (title.textContent !== arena.title) title.textContent = arena.title;
  document.getElementById("arena-status")!.textContent = arenaStatus(arena.status);
  document.querySelector<HTMLElement>(".arena-lanes")!.dataset.mobileLane = state.arenaLane;
  for (const lane of ["a", "b"] as const) {
    const tab = document.getElementById(`arena-tab-${lane}`)!;
    tab.setAttribute("aria-selected", String(lane === state.arenaLane));
    tab.tabIndex = lane === state.arenaLane ? 0 : -1;
    const card = document.getElementById(`arena-lane-${lane}`)!;
    const data = arenaLaneSnapshot(arena, lane);
    const detailError = data.thread_id ? state.arenaDetailErrors.get(data.thread_id) : "";
    const sig = JSON.stringify([arena.arena_id, data, detailError, getLocale()]);
    if (card.dataset.sig === sig) continue;
    card.dataset.sig = sig;
    const previewScroll = card.querySelector(".arena-conclusion")?.scrollTop || 0;
    const hadConversationFocus = document.activeElement?.matches("[data-arena-thread]") && card.contains(document.activeElement);
    const alert = data.guard_alert;
    card.innerHTML = `<header><h2>${t(lane === "a" ? "A 路" : "B 路")}</h2><span>${statusLabel(data.status || "idle")}</span>${data.status === "running" && data.turn_started_at != null ? timerHtml(data as TaskItem) : `<span class="arena-duration">${formatDuration(data.elapsed_ms) || "—"}</span>`}</header>
      <dl class="arena-facts"><div><dt>${t("指定模型")}</dt><dd class="arena-user-copy">${esc(data.model || t("默认模型"))}</dd></div><div><dt>${t("角色 / 思路备注")}</dt><dd class="arena-user-copy">${esc([t(ROLE_META[data.role || "dev"]?.label || "开发"), data.note].filter(Boolean).join(" · "))}</dd></div></dl>
      <p class="arena-step arena-user-copy">${esc(data.active_step || t("等待执行进度"))}</p>
      ${alert ? `<div class="guard-banner guard-copy"><strong>⚠ ${esc(alert.title)}</strong><p>${esc(alert.detail)}</p></div>` : ""}
      <div class="arena-change-stats"><span>${t("改动 {count} 个文件", { count: data.changed_count })}</span><span class="file-added">+${formatNumber(data.added)}</span><span class="file-deleted">−${formatNumber(data.deleted)}</span></div>
      <p class="arena-test"><strong>${t("测试结果")}</strong><span class="arena-user-copy">${esc(data.test_result || t("暂无测试结果"))}</span></p>
      ${detailError ? `<p class="arena-notice error">${esc(detailError)}</p>` : ""}<h3>${t("末轮结论")}</h3><div class="md-body arena-conclusion">${data.last_reply ? renderSafeMarkdown(data.last_reply) : `<p>${t("等待本路结论...")}</p>`}</div>
      <button data-arena-thread="${esc(data.thread_id || "")}" ${data.thread_id ? "" : "disabled"}>${t("查看完整对话")}</button>`;
    card.querySelector(".arena-conclusion")!.scrollTop = previewScroll;
    if (hadConversationFocus) card.querySelector<HTMLButtonElement>("[data-arena-thread]")!.focus({ preventScroll: true });
  }
  const resolved = ["merged", "discarded"].includes(arena.status);
  document.querySelectorAll<HTMLButtonElement>("[data-arena-action]").forEach((button) => {
    const action = button.dataset.arenaAction!;
    const confirming = arenaConfirmation?.arenaId === arena.arena_id && arenaConfirmation.action === action && arenaConfirmation.deadline > Date.now();
    button.disabled = state.arenaResolving || resolved || arena.candidates.some((lane) => lane.status === "running" || lane.spawning);
    button.classList.toggle("confirming", confirming);
    button.textContent = t(state.arenaResolving ? "处理中..." : confirming ? "再次点击确认" : action === "a" ? "采纳 A 路并合并" : action === "b" ? "采纳 B 路并合并" : "放弃并清理");
  });
  document.getElementById("arena-confirm-hint")!.textContent = arenaConfirmation?.arenaId === arena.arena_id ? t("4 秒内再次点击以确认此操作") : "";
  const judge = document.getElementById("arena-judge") as HTMLButtonElement;
  judge.hidden = !state.canMessageHost;
  judge.disabled = state.arenaJudging;
  judge.textContent = t(state.arenaJudging ? "发送中..." : "让 Gemini 裁判对比");
}

function arenaStatus(status: string): string {
  return t(({ running: "运行中", merged: "已合并", discarded: "已清理", conflict: "合并冲突", ready: "等待裁决" } as Record<string, string>)[status] || "等待裁决");
}

async function spawnArena() {
  if (state.arenaSpawning) return;
  const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value.trim();
  const cwd = value("arena-cwd") === "__custom__" ? value("arena-custom-cwd") : value("arena-cwd");
  const title = value("arena-title"), message = value("arena-message");
  if (!cwd || !title || !message) { setToast(t("请填写项目目录、任务标题和公共指令"), "error"); return; }
  state.arenaSpawning = true;
  renderArena();
  try {
    const res = await callTool("app_arena_spawn", {
      cwd, title, prompt: message,
      role_a: value("arena-role-a"), role_b: value("arena-role-b"),
      model_a: value("arena-model-a") || undefined, model_b: value("arena-model-b") || undefined,
      note_a: value("arena-note-a"), note_b: value("arena-note-b"),
    });
    state.selectedArenaId = res.structuredContent?.arena_id || "";
    (document.getElementById("arena-create") as HTMLDetailsElement).open = false;
    setToast(t("双路擂台已启动"), "success");
    await refreshArenas();
    void refreshList(true);
  } catch (err: any) {
    setToast(t("启动擂台失败：{error}", { error: err?.message || String(err) }), "error");
  } finally {
    state.arenaSpawning = false;
    renderArena();
  }
}

async function resolveArena(action: string) {
  const arena = state.arenas.find((item) => item.arena_id === state.selectedArenaId);
  if (!arena || state.arenaResolving) return;
  if (arenaConfirmation?.arenaId !== arena.arena_id || arenaConfirmation.action !== action || arenaConfirmation.deadline <= Date.now()) {
    if (arenaConfirmation) window.clearTimeout(arenaConfirmation.timer);
    const timer = window.setTimeout(() => { arenaConfirmation = null; renderArena(); }, 4000);
    arenaConfirmation = { arenaId: arena.arena_id, action, deadline: Date.now() + 4000, timer };
    renderArena();
    return;
  }
  window.clearTimeout(arenaConfirmation.timer);
  arenaConfirmation = null;
  state.arenaResolving = true;
  renderArena();
  try {
    const res = await callTool("app_arena_resolve", { arena_id: arena.arena_id, action: action === "discard" ? "discard" : action === "a" ? "adopt_a" : "adopt_b" });
    const data = res.structuredContent;
    if (data?.status === "conflict") setToast(t("合并冲突：{files}", { files: (data.conflicts || []).join(", ") || t("请查看完整对话") }), "error");
    else setToast(t(action === "discard" ? "擂台已放弃并清理" : "已采纳并合并所选路线"), "success");
    await refreshArenas();
    void refreshList(true);
  } catch (err: any) {
    setToast(t("擂台操作失败：{error}", { error: err?.message || String(err) }), "error");
  } finally {
    state.arenaResolving = false;
    renderArena();
  }
}

async function judgeArena() {
  const arena = state.arenas.find((item) => item.arena_id === state.selectedArenaId);
  if (!arena || !state.canMessageHost || state.arenaJudging) return;
  state.arenaJudging = true;
  renderArena();
  const prompt = [t("请对比两路实现，分析测试、耗时、改动与结论，推荐应采纳的路线及理由。"), arena.title, arena.repo_cwd,
    ...(["a", "b"] as const).map((lane) => {
      const data = arenaLaneSnapshot(arena, lane);
      return [t(lane === "a" ? "A 路" : "B 路"), data.thread_id, data.model, t(ROLE_META[data.role || "dev"]?.label || "开发"), data.note,
        `${statusLabel(data.status || "idle")} · ${data.status === "running" && data.turn_started_at != null ? elapsedTime(data.turn_started_at) : formatDuration(data.elapsed_ms) || "—"}`,
        t("改动 {count} 个文件", { count: data.changed_count }), `+${data.added ?? "—"} / -${data.deleted ?? "—"}`,
        `${t("测试结果")}: ${data.test_result || t("暂无测试结果")}`, data.guard_alert ? `${data.guard_alert.title}: ${data.guard_alert.detail}` : "",
        data.last_reply || t("等待本路结论..."),
      ].filter(Boolean).join("\n");
    })].join("\n\n");
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    setToast(t("已发送到 Gemini 主对话"), "success");
  } catch (err: any) {
    setToast(t("发送到 Gemini 失败: {error}", { error: err?.message || String(err) }), "error");
  } finally {
    state.arenaJudging = false;
    renderArena();
  }
}

function mountShell() {
  const root = document.getElementById("root");
  if (!root) return;
  root.innerHTML = `
    <div class="topbar">
      <div class="topbar-title">
        <span>Codex 任务看板</span>
        <span id="cache-pill" class="count-pill cache-pill" hidden></span>
        <span id="top-count-pill" class="count-pill">0 会话</span>
      </div>
      <div class="topbar-actions">
        <button id="btn-arena" aria-pressed="false">${t("⚔️ 擂台")}</button>
        <button id="btn-palette" class="ghost" aria-label="打开命令面板" aria-keyshortcuts="Meta+K Control+K">⌘K</button>
        <button id="btn-locale" class="ghost" title="切换语言">中/EN</button>
        <button id="btn-notifications" class="ghost notification-toggle" aria-pressed="true" title="桌面通知已开启，点击静音">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>
          <span id="notification-label">通知</span>
        </button>
        <button id="btn-refresh" title="立即刷新">刷新</button>
        <button id="btn-toggle-spawn" class="primary">+ 新建任务</button>
      </div>
    </div>

    <div id="spawn-panel" class="spawn-panel hidden">
      <div class="spawn-row">
        <select id="spawn-cwd-select" style="flex:1;"></select>
        <select id="spawn-role" style="width: 105px;">
          <option value="dev">开发</option>
          <option value="research">调研</option>
          <option value="review">审查</option>
          <option value="test">测试</option>
          <option value="ops">运维</option>
        </select>
      </div>
      <div id="spawn-custom-cwd-row" class="spawn-row" style="display:none;">
        <input id="spawn-cwd-custom" style="flex:1;" placeholder="输入项目绝对路径，如 /Users/.../myproj" />
      </div>
      <div class="spawn-row">
        <input id="spawn-label" style="flex:1;" placeholder="任务标题（可选）" />
        <select id="spawn-sandbox" style="width: 118px;">
          <option value="workspace-write">可写工作区</option>
          <option value="read-only">仅只读</option>
        </select>
        <label class="checkbox-label" title="在独立 Git Worktree 中运行，多 Codex 并发互不干扰">
          <input type="checkbox" id="spawn-worktree" /> Worktree 隔离
        </label>
      </div>
      <div class="spawn-row">
        <input id="spawn-model" list="spawn-model-options" class="spawn-model" aria-label="指定模型" placeholder="模型：默认（跟随 Codex 配置）" />
        <datalist id="spawn-model-options"><option value="gpt-5.4"></option><option value="gpt-5.3-codex"></option><option value="o3"></option></datalist>
        <label class="checkbox-label"><input type="checkbox" id="spawn-scope" /> 仅修改指定文件，不执行 git commit</label>
      </div>
      <div id="spawn-files-row" class="spawn-row" style="display:none">
        <label for="spawn-files">允许修改的文件</label>
        <textarea id="spawn-files" aria-describedby="spawn-files-hint" placeholder="允许修改的文件，如 src/app.ts, tests/app.test.ts"></textarea>
        <span id="spawn-files-hint">支持逗号、空格或换行分隔</span>
      </div>
      <textarea id="spawn-msg" placeholder="输入派给新 Codex Worker 的任务说明..."></textarea>
      <div class="composer-actions" style="justify-content:flex-end;">
        <button id="btn-spawn-go" class="primary">立即派出 Codex</button>
      </div>
    </div>

    <div id="workspace" class="workspace">
      <div class="sidebar">
        <div class="sidebar-controls">
          <input id="search-input" class="search-input" placeholder="搜索项目、标题或角色..." />
          <div class="filter-row">
            <button class="filter-chip selected" data-filter="all" id="chip-all">全部</button>
            <button class="filter-chip" data-filter="running" id="chip-running">运行中</button>
            <button class="filter-chip" data-filter="idle" id="chip-idle">空闲</button>
            <button class="filter-chip" data-filter="archived" id="chip-archived">已归档</button>
          </div>
        </div>
        <div id="list-pane" class="list-pane"></div>
      </div>

      <div id="detail-pane" class="detail-pane">
        <div id="fleet-strip" class="fleet-strip hidden"></div>
        <div id="detail-header" class="detail-header"></div>
        <div id="detail-guard" class="detail-guard" hidden></div>
        <div id="detail-body" class="detail-body"></div>
        <div id="composer" class="composer-wrap hidden">
          <div class="quick-prompts" aria-label="快捷操作">
            ${["继续往下做", "补全单测并跑通", "只做检查不改文件", "总结本轮结论"].map((key) => `<button class="quick-prompt" data-prompt="${esc(key)}">${t(key)}</button>`).join("")}
          </div>
          <div class="composer-box">
            <textarea id="guidance-input" placeholder="给这个 Codex 发送实时指导（⌘/Ctrl + Enter 发送）..."></textarea>
            <div class="composer-actions">
              <div style="display:flex;align-items:center;gap:8px;">
                <button id="btn-ask-gemini" class="ghost" style="display:none;" title="把当前进度发回主对话，让 Gemini 协助判断或纠偏">让 Gemini 审阅</button>
              </div>
              <button id="btn-send-guidance" class="primary">发送指导</button>
            </div>
          </div>
        </div>
      </div>
      ${arenaShell()}
    </div>
    <dialog id="command-palette" class="command-palette" aria-labelledby="palette-title">
      <div class="palette-head"><span id="palette-title">快捷操作</span><button id="btn-close-palette" class="ghost" aria-label="收起">Esc</button></div>
      <input id="palette-search" placeholder="搜索操作或会话..." aria-label="搜索操作或会话..." role="combobox" aria-expanded="true" aria-controls="palette-results" aria-autocomplete="list" autocomplete="off" />
      <div id="palette-results" role="listbox"></div>
      <div class="palette-footer">↑↓ 选择 · Enter 执行 · Esc 关闭</div>
    </dialog>
    <div id="app-toast" class="toast hidden" role="status" aria-live="polite"></div>
  `;

  bindArena();
  document.getElementById("btn-arena")?.addEventListener("click", () => {
    if (state.viewMode === "arena") { state.viewMode = "tasks"; syncViewMode(); renderDetailPane(); }
    else openArena();
  });
  document.addEventListener("selectionchange", () => {
    if (window.getSelection()?.isCollapsed) {
      if (state.viewMode === "arena") renderArena();
      else { renderListPane(); renderDetailPane(); }
    }
  });
  document.getElementById("detail-guard")?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const task = state.detail || state.tasks.find((item) => item.thread_id === state.selectedId);
    if (!task) return;
    if (target.closest("[data-guard-stop]")) void stopThread(task.thread_id);
    if (target.closest("[data-guard-message]")) void askGuardIntervention(task);
  });
  document.getElementById("btn-locale")?.addEventListener("click", () => void toggleLocale());
  document.getElementById("btn-palette")?.addEventListener("click", openPalette);
  document.getElementById("btn-close-palette")?.addEventListener("click", closePalette);
  const palette = document.getElementById("command-palette") as HTMLDialogElement;
  palette.addEventListener("click", (e) => { if (e.target === palette) closePalette(); });
  palette.addEventListener("cancel", (e) => { e.preventDefault(); closePalette(); });
  document.getElementById("palette-search")?.addEventListener("input", () => renderPalette());
  document.getElementById("palette-results")?.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-command-index]");
    if (row) runPaletteCommand(Number(row.dataset.commandIndex));
  });
  document.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      palette.open ? closePalette() : openPalette();
      return;
    }
    if (!palette.open) return;
    if (e.key === "Escape") { e.preventDefault(); closePalette(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (paletteCommands.length) paletteIndex = (paletteIndex + (e.key === "ArrowDown" ? 1 : -1) + paletteCommands.length) % paletteCommands.length;
      syncPaletteSelection();
    } else if (e.key === "Enter" && !(e.target as HTMLElement).closest("button")) {
      e.preventDefault(); runPaletteCommand(paletteIndex);
    }
  });
  document.querySelector(".quick-prompts")?.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLElement>("[data-prompt]");
    const input = document.getElementById("guidance-input") as HTMLTextAreaElement;
    if (!button) return;
    const text = t(button.dataset.prompt!);
    input.value = input.value.trim() ? `${input.value}\n${text}` : text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });

  // Static event bindings (attached once, never wiped on polling)
  document.getElementById("btn-refresh")?.addEventListener("click", () => { void refreshList(true); if (state.viewMode === "arena") void refreshArenas(); if (state.filter === "archived") void loadArchived(); });
  document.getElementById("btn-toggle-spawn")?.addEventListener("click", () => {
    state.showSpawn = !state.showSpawn;
    updateSpawnPanelVisibility();
  });
  document.getElementById("spawn-cwd-select")?.addEventListener("change", (e) => {
    const val = (e.currentTarget as HTMLSelectElement).value;
    const customRow = document.getElementById("spawn-custom-cwd-row");
    if (customRow) customRow.style.display = val === "__custom__" ? "flex" : "none";
  });
  document.getElementById("spawn-role")?.addEventListener("change", (e) => {
    const role = (e.currentTarget as HTMLSelectElement).value as WorkerRole;
    const sandboxEl = document.getElementById("spawn-sandbox") as HTMLSelectElement | null;
    if (sandboxEl && ROLE_META[role]) {
      sandboxEl.value = ROLE_META[role].defaultSandbox;
    }
  });
  document.getElementById("btn-spawn-go")?.addEventListener("click", () => void spawnWorker());
  document.getElementById("btn-notifications")?.addEventListener("click", () => void toggleNotifications());
  document.getElementById("spawn-scope")?.addEventListener("change", (e) => {
    document.getElementById("spawn-files-row")!.style.display = (e.target as HTMLInputElement).checked ? "flex" : "none";
  });

  document.querySelectorAll<HTMLButtonElement>(".filter-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filter = (btn.dataset.filter as any) || "all";
      document.querySelectorAll(".filter-chip").forEach((b) => b.classList.remove("selected"));
      btn.classList.add("selected");
      state.sigList = "";
      renderListPane();
      if (state.filter === "archived") void loadArchived();
    });
  });

  document.getElementById("search-input")?.addEventListener("input", (e) => {
    state.search = (e.currentTarget as HTMLInputElement).value;
    state.sigList = "";
    renderListPane();
  });

  document.getElementById("list-pane")?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".btn-doctor")) {
      void refreshDoctor();
      return;
    }
    const restoreBtn = target.closest<HTMLButtonElement>(".restore-thread-btn");
    if (restoreBtn?.dataset.tid) { void unarchiveThread(restoreBtn.dataset.tid); return; }
    if (target.closest("#btn-retry-archived")) { void loadArchived(); return; }
    const cleanBtn = target.closest<HTMLButtonElement>(".folder-clean-btn");
    if (cleanBtn?.dataset.folder) {
      e.stopPropagation();
      void cleanFolderHistory(cleanBtn.dataset.folder);
      return;
    }
    if (target.closest("#btn-retry-list")) {
      state.initialSettled = false;
      state.listError = null;
      state.sigList = "";
      renderListPane();
      void refreshList(true);
      return;
    }
    const folderHead = target.closest<HTMLElement>(".folder-head");
    if (folderHead) {
      const dir = folderHead.dataset.folder || "";
      if (state.collapsedFolders.has(dir)) state.collapsedFolders.delete(dir);
      else state.collapsedFolders.add(dir);
      state.sigList = "";
      renderListPane();
      return;
    }
    const moreBtn = target.closest<HTMLButtonElement>(".folder-more-btn");
    if (moreBtn?.dataset.folder) {
      const dir = moreBtn.dataset.folder;
      if (state.expandedFolderHistory.has(dir)) state.expandedFolderHistory.delete(dir);
      else state.expandedFolderHistory.add(dir);
      state.sigList = "";
      renderListPane();
      return;
    }
    const card = target.closest<HTMLElement>(".task-card");
    if (card?.dataset.tid) {
      selectThread(card.dataset.tid);
    }
  });

  document.getElementById("list-pane")?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || (e.target as HTMLElement).closest("button")) return;
    const card = (e.target as HTMLElement).closest<HTMLElement>(".task-card");
    if (card?.dataset.tid) selectThread(card.dataset.tid);
  });

  document.getElementById("fleet-strip")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".fleet-pill");
    if (btn?.dataset.tid) selectThread(btn.dataset.tid);
  });

  const detailHeader = document.getElementById("detail-header");
  detailHeader?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("#btn-back")) {
      saveCurrentDraft();
      state.selectedId = null;
      state.detail = null;
      state.detailError = null;
      state.sigList = "";
      state.sigFleet = "";
      state.sigDetailHeader = "";
      state.sigDetailBody = "";
      state.renderedBodyContext = "";
      restoreDraftFor(null);
      renderListPane();
      renderDetailPane();
      return;
    }
    if (target.closest("#btn-restore-thread") && state.selectedId) {
      void unarchiveThread(state.selectedId); return;
    }
    if (target.closest("#btn-archive-thread") && state.selectedId) {
      void archiveThread(state.selectedId);
      return;
    }
    if (target.closest("#btn-stop-thread") && state.selectedId) {
      void stopThread(state.selectedId);
      return;
    }
    if (target.closest("#btn-handoff-thread") && state.selectedId) {
      void handoffThread(state.selectedId);
      return;
    }
    const tabBtn = target.closest<HTMLButtonElement>(".tab-btn");
    if (tabBtn) {
      state.detailTab = (tabBtn.dataset.tab as any) || "chat";
      state.sigDetailBody = "";
      renderDetailPane();
    }
  });
  detailHeader?.addEventListener("change", (e) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("#detail-role-select");
    if (sel && state.selectedId) {
      void updateWorkerRole(state.selectedId, sel.value as WorkerRole);
    }
  });

  document.getElementById("btn-send-guidance")?.addEventListener("click", () => {
    const input = document.getElementById("guidance-input") as HTMLTextAreaElement | null;
    if (state.selectedId && input) void sendGuidance(state.selectedId, input.value);
  });

  document.getElementById("guidance-input")?.addEventListener("input", (e) => {
    const input = e.currentTarget as HTMLTextAreaElement;
    resizeGuidanceInput(input);
    if (state.selectedId) {
      if (input.value) drafts.set(state.selectedId, input.value);
      else drafts.delete(state.selectedId);
    }
  });

  document.getElementById("guidance-input")?.addEventListener("keydown", (e) => {
    if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === "Enter" && state.selectedId) {
      e.preventDefault();
      const input = e.currentTarget as HTMLTextAreaElement;
      void sendGuidance(state.selectedId, input.value);
    }
  });

  document.getElementById("btn-ask-gemini")?.addEventListener("click", () => {
    if (state.detail && state.detail.thread_id === state.selectedId) {
      void askGeminiReview(state.detail);
    }
  });

  const detailBody = document.getElementById("detail-body");
  // Delegated clicks inside detail-body (retry, copy code, markdown links, file rows, tool accordion state)
  detailBody?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".btn-doctor")) {
      void refreshDoctor();
      return;
    }
    const overviewTask = target.closest<HTMLElement>(".overview-task");
    if (overviewTask?.dataset.tid) { selectThread(overviewTask.dataset.tid); return; }
    if (target.closest(".overview-palette")) { openPalette(); return; }
    if (target.closest(".overview-spawn")) { state.showSpawn = true; updateSpawnPanelVisibility(); return; }
    const singleReview = target.closest<HTMLButtonElement>(".file-review-btn");
    if (singleReview?.dataset.fileRel && state.detail) {
      void sendDiffReview(state.detail, singleReview.dataset.fileRel); return;
    }
    const promptBtn = target.closest<HTMLButtonElement>(".prompt-toggle");
    if (promptBtn?.dataset.promptKey) {
      const key = promptBtn.dataset.promptKey;
      const open = !state.expandedUserPrompts.has(key);
      if (open) state.expandedUserPrompts.add(key);
      else state.expandedUserPrompts.delete(key);
      promptBtn.closest(".msg-bubble")?.querySelector(".prompt-content")?.classList.toggle("collapsed", !open);
      promptBtn.textContent = t(open ? "收起 ▾" : "展开完整指令 ▸");
      promptBtn.setAttribute("aria-expanded", String(open));
      return;
    }
    if (target.closest("#btn-review-diff") && state.detail) {
      void sendDiffReview(state.detail);
      return;
    }
    if (target.closest("#btn-refresh-files") && state.selectedId) {
      void loadDetail(state.selectedId, false, false, true);
      return;
    }
    const diffBtn = target.closest<HTMLButtonElement>(".file-diff-btn, .diff-retry-btn");
    if (diffBtn?.dataset.fileRel && state.selectedId) {
      const threadId = state.selectedId;
      const file = diffBtn.dataset.fileRel;
      const key = JSON.stringify([threadId, file]);
      if (expandedDiffs.has(key) && !diffBtn.classList.contains("diff-retry-btn")) {
        expandedDiffs.delete(key);
        renderDetailPane();
      } else {
        expandedDiffs.add(key);
        void loadFileDiff(threadId, file);
      }
      return;
    }
    if (target.closest("#btn-retry-detail")) {
      if (state.selectedId) void loadDetail(state.selectedId, false, true);
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>(".md-copy-btn");
    if (copyBtn) {
      const code = copyBtn.closest(".md-code-wrap")?.querySelector("pre code")?.textContent || "";
      void (async () => {
        try {
          if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
          await navigator.clipboard.writeText(code);
          copyBtn.textContent = t("已复制");
          setTimeout(() => (copyBtn.textContent = t("复制")), 1500);
        } catch {
          setToast("当前环境不支持直接写入剪贴板，请手动复制", "error");
        }
      })();
      return;
    }
    const mdLink = target.closest<HTMLAnchorElement>("a[data-md-href]");
    if (mdLink) {
      e.preventDefault();
      activateMdLink(mdLink.getAttribute("data-md-href") || "");
      return;
    }
    const fileBtn = target.closest<HTMLButtonElement>(".file-path[data-file-uri]");
    if (fileBtn?.dataset.fileUri) {
      void openFileInPane(fileBtn.dataset.fileUri);
    }
  });

  detailBody?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const mdLink = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-md-href]");
    if (!mdLink) return;
    e.preventDefault();
    activateMdLink(mdLink.getAttribute("data-md-href") || "");
  });

  detailBody?.addEventListener(
    "toggle",
    (e) => {
      const details = e.target as HTMLDetailsElement;
      if (details?.classList?.contains("tool-group") && details.dataset.groupKey) {
        if (details.open) state.expandedToolGroups.add(details.dataset.groupKey);
        else state.expandedToolGroups.delete(details.dataset.groupKey);
      } else if (details?.classList?.contains("tool-step-detail") && details.dataset.stepKey) {
        if (details.open) state.expandedToolSteps.add(details.dataset.stepKey);
        else state.expandedToolSteps.delete(details.dataset.stepKey);
      }
    },
    true,
  );
}

function updateSpawnPanelVisibility() {
  const panel = document.getElementById("spawn-panel");
  const btn = document.getElementById("btn-toggle-spawn");
  if (panel) panel.classList.toggle("hidden", !state.showSpawn);
  if (btn) btn.textContent = t(state.showSpawn ? "收起" : "+ 新建任务");
  if (state.showSpawn) syncSpawnCwdOptions();
}

function syncSpawnCwdOptions() {
  const sel = document.getElementById("spawn-cwd-select") as HTMLSelectElement | null;
  if (!sel) return;
  const dirs = new Set<string>();
  if (state.defaultCwd) dirs.add(state.defaultCwd);
  for (const p of state.projects) {
    if (p.cwd && (p.cwd.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p.cwd))) dirs.add(p.cwd);
  }
  const dirList = Array.from(dirs);
  const optSig = JSON.stringify([state.defaultCwd, dirList]);
  if (optSig !== state.sigSpawnOpts || sel.options.length === 0) {
    state.sigSpawnOpts = optSig;
    const prev = sel.value;
    const opts = dirList.map((d) => {
      const name = d.split(/[\\/]/).filter(Boolean).pop() || d;
      const tag = d === state.defaultCwd ? t("（当前工作区）") : "";
      return `<option value="${esc(d)}">${esc(name)}${tag} — ${esc(d)}</option>`;
    });
    opts.push(`<option value="__custom__">${t("+ 手动输入其他目录...")}</option>`);
    sel.innerHTML = opts.join("");
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }
  const customRow = document.getElementById("spawn-custom-cwd-row");
  if (customRow) customRow.style.display = sel.value === "__custom__" ? "flex" : "none";
}

function syncNotificationToggle() {
  const btn = document.getElementById("btn-notifications") as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = state.savingPrefs;
  btn.setAttribute("aria-pressed", String(state.notificationsEnabled));
  btn.classList.toggle("muted", !state.notificationsEnabled);
  btn.title = t(state.notificationsEnabled ? "桌面通知已开启，点击静音" : "桌面通知已静音，点击开启");
  const label = document.getElementById("notification-label");
  const text = t(state.notificationsEnabled ? "通知" : "静音");
  if (label && label.textContent !== text) label.textContent = text;
}

async function toggleNotifications() {
  if (state.savingPrefs) return;
  state.savingPrefs = true;
  syncNotificationToggle();
  try {
    const res = await callTool("app_set_prefs", { notifications_enabled: !state.notificationsEnabled });
    state.notificationsEnabled = res.structuredContent.notifications_enabled;
    setToast(state.notificationsEnabled ? "已开启桌面通知" : "桌面通知已静音", "success");
  } catch (err: any) {
    setToast(`保存通知偏好失败: ${err?.message || err}`, "error");
  } finally {
    state.savingPrefs = false;
    syncNotificationToggle();
  }
}

function updateTopbarAndFilters() {
  syncNotificationToggle();
  const cache = document.getElementById("cache-pill");
  if (cache) {
    cache.hidden = state.metrics?.cache_hit_rate == null;
    cache.textContent = state.metrics?.cache_hit_rate != null ? `Cache ${state.metrics.cache_hit_rate.toFixed(1)}%` : "";
    cache.title = t("已缓存 {cached} / 输入 {input} Token，复用输入可减少重复处理", { cached: formatNumber(state.metrics?.total_cached_tokens), input: formatNumber(state.metrics?.total_input_tokens) });
  }
  const pill = document.getElementById("top-count-pill");
  if (pill) {
    pill.className = `count-pill ${state.runningCount > 0 ? "active" : ""}`;
    pill.textContent = state.runningCount > 0 ? t("{count} 运行中", { count: state.runningCount }) : t("{count} 会话", { count: state.tasks.length });
  }
  const cAll = document.getElementById("chip-all");
  const cRun = document.getElementById("chip-running");
  if (cAll) cAll.textContent = t("全部 ({count})", { count: state.tasks.length });
  if (cRun) cRun.textContent = t("运行中 ({count})", { count: state.runningCount });
  localizeChrome(document.querySelector(".topbar"));
  localizeChrome(document.querySelector(".sidebar-controls"));
}

function renderListPane() {
  renderListContent();
  localizeChrome(document.getElementById("list-pane"));
}

function renderListContent() {
  const ws = document.getElementById("workspace");
  ws?.classList.toggle("has-selection", Boolean(state.selectedId));

  const q = state.search.trim().toLowerCase();
  const source = state.filter === "archived" ? state.archivedTasks : state.tasks;
  const visible = source.filter((t) => {
    if (state.filter === "running" && t.status !== "running") return false;
    if (state.filter === "idle" && t.status === "running") return false;
    if (q) {
      const hay = `${t.label} ${t.thread_name || ""} ${t.cwd} ${t.role_label || ""} ${translateText(ROLE_META[t.role || "dev"]?.label || "开发")} ${t.thread_id} ${t.last_reply_preview || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Group by project directory (cwd), prioritizing current workspace & running folders
  const groups = new Map<string, TaskItem[]>();
  for (const t of visible) {
    const key = t.cwd || "(未指定目录)";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  const sortedKeys = Array.from(groups.keys()).sort((a, b) => {
    if (a === b) return 0;
    if (a === state.defaultCwd) return -1;
    if (b === state.defaultCwd) return 1;
    const aRun = state.tasks.filter((x) => (x.cwd || "(未指定目录)") === a && x.status === "running").length;
    const bRun = state.tasks.filter((x) => (x.cwd || "(未指定目录)") === b && x.status === "running").length;
    if (aRun !== bRun) return bRun - aRun;
    return (groups.get(b)![0]?.mtime || 0) - (groups.get(a)![0]?.mtime || 0);
  });

  const sig = JSON.stringify({
    archive: [state.filter, state.archivedLoading, state.archivedError, Array.from(state.restoringThreads)],
    sel: state.selectedId,
    col: Array.from(state.collapsedFolders),
    exp: Array.from(state.expandedFolderHistory),
    init: state.initialSettled,
    err: state.listError,
    doctor: state.doctor,
    rows: sortedKeys.map((k) => [
      k,
      state.tasks.filter((t) => (t.cwd || "(未指定目录)") === k && t.status !== "running").length,
      groups.get(k)!.map((t) => [t.thread_id, t.status, t.stalled, t.role, t.thread_name || t.label, t.last_reply_preview, t.active_step, t.turn_started_at, t.guard_alert]),
    ]),
  });
  if (sig === state.sigList) {
    syncFolderCleanButtons();
    return;
  }
  const pane = document.getElementById("list-pane");
  if (!pane) return;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && (pane.contains(selection.anchorNode) || pane.contains(selection.focusNode))) return;
  state.sigList = sig;
  const scrollTop = pane.scrollTop;

  if (state.filter === "archived" && (state.archivedLoading || state.archivedError || sortedKeys.length === 0)) {
    pane.innerHTML = `<div class="empty">${state.archivedLoading ? t("正在加载会话...") : state.archivedError ? `${esc(state.archivedError)} <button id="btn-retry-archived">${t("重试")}</button>` : t("暂无已归档会话")}</div>`;
    pane.scrollTop = scrollTop;
    return;
  }
  if (sortedKeys.length === 0) {
    if (!state.initialSettled && state.tasks.length === 0) {
      pane.innerHTML = `<div class="empty">正在加载会话...</div>`;
    } else if (state.listError && state.tasks.length === 0) {
      pane.innerHTML = `
        <div class="empty error-state">
          <div>加载会话失败：${esc(state.listError)}</div>
          ${doctorGuide()}
          <button id="btn-retry-list" style="margin-top:10px;">重试</button>
        </div>
      `;
    } else {
      pane.innerHTML = `<div class="empty">暂无匹配的本地 Codex 会话。<br/>可点击右上角「+ 新建任务」或让 Gemini 派发。${state.tasks.length === 0 ? doctorGuide() : ""}</div>`;
    }
    return;
  }

  pane.innerHTML = sortedKeys
    .map((dir) => {
      const items = groups.get(dir)!;
      const runCnt = state.filter === "archived" ? 0 : items.filter((i) => i.status === "running").length;
      const historyCount = state.tasks.filter((t) => (t.cwd || "(未指定目录)") === dir && t.status !== "running").length;
      const collapsed = state.collapsedFolders.has(dir);
      const showAll = state.expandedFolderHistory.has(dir) || Boolean(q);
      const shortName = dir.startsWith("/") ? dir.split("/").filter(Boolean).pop() || dir : dir;
      const isCurrent = dir === state.defaultCwd;
      let shownItems = items;
      let hiddenCount = 0;
      if (!showAll && items.length > DEFAULT_VISIBLE_PER_FOLDER) {
        const runningItems = items.filter((i) => i.status === "running");
        const idleItems = items.filter((i) => i.status !== "running");
        const keptIdle = idleItems.slice(0, Math.max(DEFAULT_VISIBLE_PER_FOLDER - runningItems.length, 3));
        shownItems = [...runningItems, ...keptIdle];
        if (state.selectedId && !shownItems.some((i) => i.thread_id === state.selectedId)) {
          const selItem = items.find((i) => i.thread_id === state.selectedId);
          if (selItem) shownItems.push(selItem);
        }
        hiddenCount = items.length - shownItems.length;
      }
      return `
        <div class="folder-group">
          <div class="folder-head" data-folder="${esc(dir)}" title="${esc(dir)}">
            <span class="folder-name">
              <span>${collapsed ? "▸" : "▾"}</span>
              <span class="folder-title">${esc(shortName)}</span>${isCurrent ? "<span> · 当前</span>" : ""}
            </span>
            <span class="folder-actions">
              ${state.filter !== "archived" && historyCount > 5 ? `<button class="folder-clean-btn" data-folder="${esc(dir)}" title="归档旧历史，保留最近 3 条非运行会话">清理</button>` : ""}
              <span class="folder-badge ${runCnt > 0 ? "running" : ""}">
              ${runCnt > 0 ? `${runCnt} 运行中` : `${items.length}`}
              </span>
            </span>
          </div>
          ${
            collapsed
              ? ""
              : `<div class="folder-cards">
                  ${shownItems
                    .map((t) => {
                      const role = t.role || "dev";
                      const roleLabel = ROLE_META[role]?.label || "开发";
                      const statusIndicator =
                        t.status === "running"
                          ? `<span class="card-dot ${t.stalled ? "stalled" : "running"}" title="${t.stalled ? "疑似等待确认" : "运行中"}"></span>`
                          : t.status === "aborted"
                            ? `<span class="card-dot aborted" title="已中断"></span>`
                            : t.status === "stale"
                              ? `<span class="card-dot stale" title="已失联"></span>`
                            : "";
                      return `
                        <div class="task-card ${t.thread_id === state.selectedId ? "active" : ""}" tabindex="0" data-tid="${esc(t.thread_id)}">
                          <div class="card-head">
                            <div class="card-title-wrap">
                              <span class="role-tag role-${esc(role)}">${esc(roleLabel)}</span>
                              <div class="card-title">${esc(t.thread_name || t.label)}</div>
                              ${t.guard_alert ? `<span class="guard-badge" title="${esc(`${t.guard_alert.title}: ${t.guard_alert.detail}`)}" aria-label="${esc(translateText("Shadow Guard 预警"))}">⚠</span>` : ""}
                            </div>
                            ${state.filter === "archived" ? `<button class="restore-thread-btn ghost" data-tid="${esc(t.thread_id)}" ${state.restoringThreads.has(t.thread_id) ? "disabled" : ""}>${state.restoringThreads.has(t.thread_id) ? "恢复中..." : "恢复"}</button>` : `${timerHtml(t)}${statusIndicator}`}
                          </div>
                          ${state.filter !== "archived" && t.status === "running" && t.active_step ? `<div class="card-preview active-step" data-active-step="${esc(t.active_step)}">${esc(translateText(`▸ 正在：${t.active_step}`))}</div>` : t.last_reply_preview ? `<div class="card-preview">${esc(t.last_reply_preview)}</div>` : ""}
                        </div>
                      `;
                    })
                    .join("")}
                  ${
                    hiddenCount > 0
                      ? `<button class="folder-more-btn" data-folder="${esc(dir)}">展开其余 ${hiddenCount} 条历史</button>`
                      : showAll && !q && items.length > DEFAULT_VISIBLE_PER_FOLDER
                        ? `<button class="folder-more-btn" data-folder="${esc(dir)}">收起历史会话</button>`
                        : ""
                  }
                </div>`
          }
        </div>
      `;
    })
    .join("");

  pane.scrollTop = scrollTop;
  syncFolderCleanButtons();
}

function renderFleetStrip() {
  const strip = document.getElementById("fleet-strip");
  if (!strip) return;
  const activeWorkers = state.tasks
    .filter((t) => t.status !== "stale" && (t.status === "running" || t.tracked))
    .sort((a, b) => {
      const aRun = a.status === "running" ? 1 : 0;
      const bRun = b.status === "running" ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return (b.mtime || 0) - (a.mtime || 0);
    })
    .slice(0, 8);
  const sig = JSON.stringify({
    sel: state.selectedId,
    items: activeWorkers.map((t) => [t.thread_id, t.status, t.role, t.thread_name || t.label, t.turn_started_at, t.active_step]),
  });
  if (sig === state.sigFleet) return;
  state.sigFleet = sig;

  if (activeWorkers.length === 0) {
    strip.classList.add("hidden");
    strip.innerHTML = "";
    return;
  }

  const scrollLeft = strip.querySelector(".fleet-strip-inner")?.scrollLeft || 0;
  strip.classList.remove("hidden");
  strip.innerHTML = `<div class="fleet-strip-inner">${activeWorkers
    .map((t) => {
      const fullTitle = t.thread_name || t.label;
      const roleLabel = ROLE_META[t.role || "dev"]?.label || "开发";
      const tip = `${fullTitle} (${roleLabel} · ${statusLabel(t.status)})${t.active_step ? ` · ${t.active_step}` : ""}`;
      return `
      <button class="fleet-pill ${t.status === "running" ? "running" : ""} ${t.thread_id === state.selectedId ? "active" : ""}" data-tid="${esc(t.thread_id)}" title="${esc(tip)}">
        <span class="dot"></span><span class="fleet-title">${esc(fullTitle.slice(0, 14))}</span>${timerHtml(t)}
      </button>
    `;
    })
    .join("")}</div>`;
  strip.querySelector(".fleet-strip-inner")!.scrollLeft = scrollLeft;
}

type GroupedTimelineItem =
  | { type: "msg"; ev: TimelineEvent; hasTurnWork?: boolean }
  | { type: "aborted"; ev: TimelineEvent }
  | { type: "work"; key: string; steps: TimelineEvent[]; duration_ms?: number };

function isWorkEvent(ev: TimelineEvent): boolean {
  return ev.kind === "tool" || (ev.kind === "assistant" && ev.phase === "commentary");
}

function groupTimelineEvents(events: TimelineEvent[]): GroupedTimelineItem[] {
  const out: GroupedTimelineItem[] = [];
  let workBuf: TimelineEvent[] = [];
  let lastWorkInTurn: Extract<GroupedTimelineItem, { type: "work" }> | null = null;
  let turnHasWork = false;

  const flushWork = () => {
    if (workBuf.length === 0) return;
    const first = workBuf[0];
    const firstTool = workBuf.find((event) => event.kind === "tool" && (event.tool_name || event.title).trim()) || first;
    const group: Extract<GroupedTimelineItem, { type: "work" }> = {
      type: "work",
      key: JSON.stringify([state.selectedId, firstTool.turn_id || first.turn_id || "", (firstTool.tool_name || firstTool.title).trim(), firstTool.ts]),
      steps: workBuf,
    };
    out.push(group);
    lastWorkInTurn = group;
    turnHasWork = true;
    workBuf = [];
  };

  for (const ev of events) {
    if (isWorkEvent(ev)) {
      workBuf.push(ev);
      continue;
    }
    flushWork();

    if (ev.kind === "turn_done") {
      if (
        typeof ev.duration_ms === "number" &&
        Number.isFinite(ev.duration_ms) &&
        lastWorkInTurn &&
        lastWorkInTurn.duration_ms === undefined
      ) {
        lastWorkInTurn.duration_ms = ev.duration_ms;
      }
      lastWorkInTurn = null;
      turnHasWork = false;
      continue;
    }

    if (ev.kind === "lifecycle") {
      lastWorkInTurn = null;
      turnHasWork = false;
      continue;
    }

    if (ev.kind === "complete") {
      if (
        typeof ev.duration_ms === "number" &&
        Number.isFinite(ev.duration_ms) &&
        lastWorkInTurn &&
        lastWorkInTurn.duration_ms === undefined
      ) {
        lastWorkInTurn.duration_ms = ev.duration_ms;
      }
      if (ev.detail) {
        out.push({ type: "msg", ev: { ...ev, sender: ev.sender || "codex" }, hasTurnWork: turnHasWork });
      }
      lastWorkInTurn = null;
      turnHasWork = false;
      continue;
    }

    if (ev.kind === "aborted") {
      lastWorkInTurn = null;
      turnHasWork = false;
      out.push({ type: "aborted", ev });
      continue;
    }

    if (ev.kind === "user") {
      lastWorkInTurn = null;
      turnHasWork = false;
      out.push({ type: "msg", ev });
      continue;
    }

    out.push({ type: "msg", ev, hasTurnWork: turnHasWork });
  }
  flushWork();
  return out;
}

function renderFiles(detail: ThreadDetail, bodyEl: HTMLElement) {
  if (!bodyEl.querySelector(".file-list")) {
    bodyEl.innerHTML = `<div class="reading-col">
      <div class="files-toolbar"><button id="btn-refresh-files" class="ghost">刷新</button><button id="btn-review-diff" class="ghost">把全部 Diff 发给 Gemini Review</button></div>
      <div class="files-empty empty">当前目录暂无未提交的 Git 文件改动。</div>
      <div class="file-list"></div>
    </div>`;
  }
  const files = detail.changed_files || [];
  const list = bodyEl.querySelector<HTMLElement>(".file-list")!;
  const reviewBtn = bodyEl.querySelector<HTMLButtonElement>("#btn-review-diff")!;
  reviewBtn.hidden = !state.canMessageHost || files.length === 0;
  reviewBtn.disabled = reviewingDiffs.has(detail.thread_id);
  const reviewText = reviewBtn.disabled ? "正在发送 Diff..." : "把全部 Diff 发给 Gemini Review";
  if (reviewBtn.textContent !== reviewText) reviewBtn.textContent = reviewText;
  bodyEl.querySelector<HTMLElement>(".files-empty")!.hidden = files.length > 0;

  const entries = new Map(Array.from(list.children).map((el) => [(el as HTMLElement).dataset.diffKey, el as HTMLElement]));
  const keys = new Set<string>();
  files.forEach((file, index) => {
    const key = JSON.stringify([detail.thread_id, file.rel]);
    keys.add(key);
    let entry = entries.get(key);
    if (!entry) {
      entry = document.createElement("div");
      entry.className = "file-entry";
      entry.dataset.diffKey = key;
      entry.innerHTML = `<div class="file-row">
        <span class="file-code"></span>
        <button class="file-path"></button>
        <span class="file-stats"><span class="file-added"></span><span class="file-deleted"></span></span>
        <button class="file-diff-btn" aria-expanded="false">Diff</button>
        <button class="file-review-btn ghost">审阅</button>
      </div><div class="file-diff-panel" hidden></div>`;
    }
    if (list.children[index] !== entry) list.insertBefore(entry, list.children[index] || null);
    const code = entry.querySelector<HTMLElement>(".file-code")!;
    if (code.textContent !== file.code) code.textContent = file.code;
    const pathBtn = entry.querySelector<HTMLButtonElement>(".file-path")!;
    if (pathBtn.textContent !== file.rel) pathBtn.textContent = file.rel;
    pathBtn.dataset.fileUri = file.uri;
    pathBtn.title = `点击在侧边栏打开 ${file.rel}`;
    for (const [cls, text] of [["file-added", file.added == null ? "+—" : `+${file.added}`], ["file-deleted", file.deleted == null ? "−—" : `-${file.deleted}`]]) {
      const badge = entry.querySelector<HTMLElement>(`.${cls}`)!;
      if (badge.textContent !== text) badge.textContent = text;
    }
    const review = entry.querySelector<HTMLButtonElement>(".file-review-btn")!;
    review.hidden = !state.canMessageHost;
    review.dataset.fileRel = file.rel;
    review.disabled = reviewingDiffs.has(key);
    review.textContent = t(review.disabled ? "正在发送 Diff..." : "审阅");
    const open = expandedDiffs.has(key);
    const toggle = entry.querySelector<HTMLButtonElement>(".file-diff-btn")!;
    toggle.dataset.fileRel = file.rel;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", `${open ? "收起" : "展开"} ${file.rel} 的 Diff`);
    const panel = entry.querySelector<HTMLElement>(".file-diff-panel")!;
    panel.hidden = !open;
    if (!open) return;
    const cached = diffCache.get(key);
    const error = diffErrors.get(key);
    const sig = JSON.stringify([cached?.diff, cached?.truncated, loadingDiffs.has(key), error]);
    if (panel.dataset.sig === sig) return;
    panel.dataset.sig = sig;
    if (error) {
      panel.innerHTML = `<div class="diff-notice" role="status">读取 Diff 失败：${esc(error)} <button class="diff-retry-btn" data-file-rel="${esc(file.rel)}">重试</button></div>`;
    } else if (!cached) {
      panel.innerHTML = `<div class="diff-notice" role="status">正在读取 Diff...</div>`;
    } else {
      const lines = renderDiffHtml(cached.diff);
      panel.innerHTML = cached.diff
        ? `<pre class="file-diff" tabindex="0" aria-label="${esc(file.rel)} 的 Diff">${lines}</pre>${cached.truncated ? '<div class="diff-notice">Diff 已截断，仅显示前 16000 字符。</div>' : ""}`
        : `<div class="diff-notice">当前文件暂无文本 Diff。</div>`;
    }
  });
  for (const [key, entry] of entries) {
    if (!keys.has(key!)) entry.remove();
  }
}

function renderDetailPane(forceScrollBottom = false) {
  if (state.viewMode === "arena") return;
  const output = document.querySelector<HTMLElement>("#detail-body .live-terminal pre");
  const previousScroll = output ? { top: output.scrollTop, nearBottom: output.scrollHeight - output.scrollTop - output.clientHeight < 40 } : undefined;
  renderDetailContent(forceScrollBottom);
  renderGuardBanner();
  renderLiveTerminal(previousScroll);
  localizeChrome(document.getElementById("detail-pane"));
}

function renderDetailContent(forceScrollBottom = false) {
  const headerEl = document.getElementById("detail-header");
  const bodyEl = document.getElementById("detail-body");
  const composerEl = document.getElementById("composer");
  const askGeminiBtn = document.getElementById("btn-ask-gemini");
  const sendBtn = document.getElementById("btn-send-guidance") as HTMLButtonElement | null;
  if (!headerEl || !bodyEl || !composerEl) return;

  const archived = state.archivedTasks.some((task) => task.thread_id === state.selectedId) && !state.tasks.some((task) => task.thread_id === state.selectedId);
  const summary = [...state.tasks, ...state.archivedTasks].find((task) => task.thread_id === state.selectedId) || (state.detail?.thread_id === state.selectedId ? state.detail : null);
  const detail = state.detail && state.detail.thread_id === state.selectedId ? state.detail : null;

  if (!summary) {
    composerEl.classList.add("hidden");
    const emptySig = JSON.stringify([state.initialSettled, state.listError, state.doctor, state.metrics, state.tasks.map((task) => [task.thread_id, task.status, task.role, task.thread_name, task.label, task.active_step, task.turn_started_at])]);
    headerEl.innerHTML = "";
    state.sigDetailHeader = "";
    if (state.sigDetailBody !== emptySig) {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && (bodyEl.contains(selection.anchorNode) || bodyEl.contains(selection.focusNode))) return;
      state.sigDetailBody = emptySig;
      state.renderedBodyContext = "";
      const scrollTop = bodyEl.scrollTop;
      bodyEl.innerHTML = !state.initialSettled ? `<div class="empty">${t("正在加载会话...")}</div>`
        : state.listError ? `<div class="empty error-state">${esc(state.listError)}${doctorGuide()}</div>` : renderOverview();
      bodyEl.scrollTop = scrollTop;
    }
    return;
  }

  composerEl.classList.toggle("hidden", archived);
  if (askGeminiBtn) askGeminiBtn.style.display = state.canMessageHost && detail ? "inline-flex" : "none";
  if (sendBtn) {
    sendBtn.disabled = state.sending || Boolean(summary.spawning);
    sendBtn.textContent = state.sending ? "发送中..." : "发送指导给 Codex";
  }

  const titleText = summary.thread_name || summary.label;
  const cwdText = summary.cwd || "(未指定目录)";
  const currentStatus = archived ? "archived" : ["aborted", "stale", "failed"].includes(summary.status) ? summary.status : (detail || summary).status;
  const stalled = currentStatus === "running" && Boolean((detail || summary).stalled);
  const fileCount = detail?.changed_files?.length || 0;
  const stepCount = detail?.tool_count_in_turn ?? 0;
  const role = summary.role || "dev";

  const guidanceInput = document.getElementById("guidance-input") as HTMLTextAreaElement | null;
  if (guidanceInput) {
    const nextPlaceholder = `给「${titleText}」发送实时指导（⌘/Ctrl + Enter 发送）...`;
    if (guidanceInput.placeholder !== nextPlaceholder) {
      guidanceInput.placeholder = nextPlaceholder;
    }
  }

  const headerSig = `${summary.thread_id}:${archived}`;
  if (headerSig !== state.sigDetailHeader) {
    state.sigDetailHeader = headerSig;
    headerEl.innerHTML = `
      <div class="detail-header-inner">
        <div class="detail-header-row">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <button id="btn-back" class="back-btn ghost">← 返回</button>
            <div id="detail-title" class="detail-title">${esc(titleText)}</div>
          </div>
          <div class="detail-actions">
            <button id="btn-handoff-thread" class="ghost handoff-thread-btn">接力</button>
            <button id="btn-stop-thread" class="ghost stop-thread-btn" style="display:none">停止</button>
            <select id="detail-role-select" class="role-select" title="切换 Worker 角色标签">
              ${(Object.keys(ROLE_META) as WorkerRole[])
                .map((r) => `<option value="${r}" ${r === role ? "selected" : ""}>${ROLE_META[r].label}</option>`)
                .join("")}
            </select>
            ${
              !summary.spawning
                ? `<button id="${archived ? "btn-restore-thread" : "btn-archive-thread"}" class="ghost" title="归档此会话（移入 archived_sessions，可随时恢复）">${archived ? "恢复" : "归档"}</button>`
                : ""
            }
            <span id="detail-status-badge" class="status-badge ${esc(currentStatus)}">
              <span class="dot"></span><span id="detail-status-text">${statusLabel(currentStatus)}</span>
            </span>
          </div>
        </div>
        <div class="detail-meta">
          <span id="detail-cwd">${esc(cwdText)}</span>
          <span>·</span>
          <span>${esc(summary.thread_id.slice(0, 8))}</span>
          <span id="detail-step-sep" style="${detail ? "" : "display:none"}">·</span>
          <span id="detail-step-count" style="${detail ? "" : "display:none"}">${detail ? `本轮 ${stepCount} 步操作` : ""}</span>
          <span id="detail-context" class="context-usage" style="display:none">
            <span id="detail-context-text"></span>
            <span id="detail-context-track" class="context-track" role="progressbar" aria-label="上下文占用" aria-valuemin="0" aria-valuemax="100"><span id="detail-context-fill"></span></span>
          </span>
        </div>
        <div class="tabs">
          <button class="tab-btn ${state.detailTab === "chat" ? "active" : ""}" data-tab="chat">对话与进度</button>
          <button id="tab-files-btn" class="tab-btn ${state.detailTab === "files" ? "active" : ""}" data-tab="files">改动文件 (${fileCount})</button>
        </div>
      </div>
    `;
  } else {
    const titleEl = document.getElementById("detail-title");
    if (titleEl && titleEl.textContent !== titleText) titleEl.textContent = titleText;

    const roleSel = document.getElementById("detail-role-select") as HTMLSelectElement | null;
    if (roleSel && document.activeElement !== roleSel && roleSel.value !== role) {
      roleSel.value = role;
    }

    const cwdEl = document.getElementById("detail-cwd");
    if (cwdEl && cwdEl.textContent !== cwdText) cwdEl.textContent = cwdText;

    const stepSepEl = document.getElementById("detail-step-sep");
    const stepCountEl = document.getElementById("detail-step-count");
    if (stepSepEl && stepCountEl) {
      const showSteps = Boolean(detail);
      stepSepEl.style.display = showSteps ? "" : "none";
      stepCountEl.style.display = showSteps ? "" : "none";
      const nextStepText = showSteps ? `本轮 ${stepCount} 步操作` : "";
      if (stepCountEl.textContent !== nextStepText) stepCountEl.textContent = nextStepText;
    }

    const filesTabBtn = document.getElementById("tab-files-btn");
    const nextFilesText = `改动文件 (${fileCount})`;
    if (filesTabBtn && filesTabBtn.textContent !== nextFilesText) filesTabBtn.textContent = nextFilesText;
  }

  const badge = document.getElementById("detail-status-badge")!;
  badge.className = `status-badge ${stalled ? "stalled" : currentStatus}`;
  badge.title = stalled ? `已静默 ${(detail || summary).idle_seconds ?? 0} 秒，疑似等待确认` : "";
  const badgeText = document.getElementById("detail-status-text")!;
  const statusText = stalled ? "疑似等待确认" : statusLabel(currentStatus);
  if (badgeText.textContent !== statusText) badgeText.textContent = statusText;
  const stopBtn = document.getElementById("btn-stop-thread") as HTMLButtonElement;
  stopBtn.style.display = !archived && (detail?.stoppable ?? summary.stoppable) && currentStatus === "running" ? "inline-flex" : "none";
  stopBtn.disabled = stoppingThreads.has(summary.thread_id);
  const stopText = stopBtn.disabled ? "停止中..." : "停止";
  if (stopBtn.textContent !== stopText) stopBtn.textContent = stopText;
  const restoreBtn = document.getElementById("btn-restore-thread") as HTMLButtonElement | null;
  if (restoreBtn) {
    restoreBtn.disabled = state.restoringThreads.has(summary.thread_id);
    restoreBtn.textContent = t(restoreBtn.disabled ? "恢复中..." : "恢复");
    restoreBtn.title = t("恢复");
  }
  const usage = (detail || summary).context_usage;
  const handoffBtn = document.getElementById("btn-handoff-thread") as HTMLButtonElement;
  handoffBtn.style.display = archived || summary.spawning || !detail ? "none" : "inline-flex";
  handoffBtn.disabled = handingOffThreads.has(summary.thread_id);
  const confirmingHandoff = handoffConfirmation?.threadId === summary.thread_id && handoffConfirmation.deadline > Date.now();
  handoffBtn.classList.toggle("suggested", Boolean(usage && usage.percent >= 60));
  handoffBtn.classList.toggle("confirming", Boolean(confirmingHandoff));
  const handoffText = handoffBtn.disabled ? "接力中..." : confirmingHandoff ? "确认接力?" : "接力";
  if (handoffBtn.textContent !== handoffText) handoffBtn.textContent = handoffText;
  handoffBtn.title = confirmingHandoff ? "再次点击，基于最近两轮摘要开启全新会话" : "开启全新上下文，接力当前任务";
  const context = document.getElementById("detail-context")!;
  context.style.display = usage ? "inline-flex" : "none";
  if (usage) {
    context.className = `context-usage${usage.percent >= 90 ? " danger" : usage.percent >= 75 ? " warning" : ""}`;
    context.title = usage.percent >= 75 ? "上下文偏高，建议新开会话" : `上下文 ${usage.used_tokens}/${usage.context_window} tokens`;
    const tokens = [usage.used_tokens, usage.context_window].map((n) => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)).join("/");
    const usageText = `上下文 ${usage.percent.toFixed(1)}% · ${tokens}`;
    const text = document.getElementById("detail-context-text")!;
    if (text.textContent !== usageText) text.textContent = usageText;
    const percent = Math.min(100, Math.max(0, usage.percent));
    document.getElementById("detail-context-fill")!.style.width = `${percent}%`;
    document.getElementById("detail-context-track")!.setAttribute("aria-valuenow", String(percent));
  }
  headerEl.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.detailTab);
  });

  const rawRole = detail?.role || role;
  const roleKey: WorkerRole = rawRole in ROLE_META ? (rawRole as WorkerRole) : "dev";
  const roleLabel = ROLE_META[roleKey].label;
  const roleTagHtml = `<span class="role-tag role-${esc(roleKey)}">${esc(roleLabel)}</span>`;

  // Body diff check
  const bodyContext = `${summary.thread_id}:${state.detailTab}`;
  const sameBodyContext = state.renderedBodyContext === bodyContext;
  const timelineSig = (detail?.timeline || []).map(
    (e) =>
      `${e.kind}|${e.phase || ""}|${e.ts}|${e.title?.length || 0}|${e.detail?.length || 0}|${e.output?.length || 0}|${e.duration_ms ?? ""}`,
  );
  const bodySig = JSON.stringify({
    tid: summary.thread_id,
    spawning: Boolean(summary.spawning),
    status: currentStatus,
    role: `${roleKey}:${roleLabel}`,
    tab: state.detailTab,
    loaded: Boolean(detail),
    err: state.detailError,
    doctor: state.doctor,
    tl: state.detailTab === "chat" ? timelineSig : [],
    canReview: state.canMessageHost,
    reviewing: reviewingDiffs.has(summary.thread_id),
    files: detail?.changed_files?.map((f) => {
      const key = JSON.stringify([summary.thread_id, f.rel]);
      return [f.code, f.rel, f.added, f.deleted, expandedDiffs.has(key), diffCache.has(key), loadingDiffs.has(key), diffErrors.get(key), reviewingDiffs.has(key)];
    }) || [],
  });
  if (bodySig === state.sigDetailBody) return;

  const sel = window.getSelection();
  const hasSelectionInBody = Boolean(
    sel &&
      !sel.isCollapsed &&
      ((sel.anchorNode && bodyEl.contains(sel.anchorNode)) ||
        (sel.focusNode && bodyEl.contains(sel.focusNode))),
  );
  if (sameBodyContext && !forceScrollBottom && hasSelectionInBody) {
    return;
  }

  const wasNearBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 60;
  const prevScrollTop = bodyEl.scrollTop;
  state.sigDetailBody = bodySig;
  state.renderedBodyContext = bodyContext;

  if (summary.spawning) {
    bodyEl.innerHTML = `<div class="empty">正在初始化新的 Codex 会话，稍后将自动展示实时对话与执行流...</div>`;
    return;
  }
  if (state.detailError && (!detail || detail.thread_id !== summary.thread_id)) {
    bodyEl.innerHTML = `
      <div class="empty error-state">
        <div>读取实时执行流失败：${esc(state.detailError)}</div>
        ${doctorGuide()}
        <button id="btn-retry-detail" style="margin-top:10px;">重试</button>
      </div>
    `;
    return;
  }
  if (!detail) {
    bodyEl.innerHTML = `<div class="empty">正在读取实时执行流...</div>`;
    return;
  }

  if (state.detailTab === "files") {
    renderFiles(detail, bodyEl);
    bodyEl.scrollTop = sameBodyContext ? prevScrollTop : 0;
    return;
  }

  const events = detail.timeline || [];
  if (events.length === 0) {
    bodyEl.innerHTML = `<div class="reading-col"><div class="empty">暂无最近对话事件。</div></div>`;
    return;
  }

  const grouped = groupTimelineEvents(events);
  bodyEl.innerHTML = `<div class="reading-col">${grouped
    .map((item, idx) => {
      if (item.type === "aborted") {
        return `<div class="lifecycle-divider aborted">${esc(item.ev.title || "执行已中断")}</div>`;
      }
      if (item.type === "work") {
        const isActive = idx === grouped.length - 1 && currentStatus === "running";
        const toolSteps = item.steps.filter((s) => s.kind === "tool");
        const durStr = formatDuration(item.duration_ms);
        const isOpen = state.expandedToolGroups.has(item.key);

        let summaryInner = "";
        if (isActive) {
          const recent = (toolSteps[toolSteps.length - 1]?.title || "").trim();
          const label =
            toolSteps.length > 0
              ? `正在执行 · 已完成 ${toolSteps.length} 步${recent ? `（最近：${esc(recent.slice(0, 68))}）` : ""}`
              : "正在执行 · 思考与过程";
          summaryInner = `${roleTagHtml}<span class="tool-pulse-dot" aria-hidden="true"></span><span class="tool-summary-text">${label}</span>`;
        } else {
          const baseLabel = toolSteps.length > 0 ? `已完成 ${toolSteps.length} 步` : "思考与过程";
          const fullLabel = durStr ? `${baseLabel} · ${durStr}` : baseLabel;
          summaryInner = `${roleTagHtml}<span class="tool-summary-text">${esc(fullLabel)}</span>`;
        }

        let toolIdx = 0;
        const stepsHtml = item.steps
          .map((s) => {
            if (s.kind === "assistant") {
              const commentaryText = (s.detail || s.title || "").trim();
              if (!commentaryText) return "";
              return `<div class="work-commentary">${esc(commentaryText)}</div>`;
            }
            toolIdx += 1;
            const detailText = (s.detail || "").trim();
            const outputText = (s.output || "").trim();
            const hasBody = Boolean(detailText || outputText);
            if (!hasBody) {
              return `<div class="tool-step"><span class="tool-step-num">${toolIdx}.</span><span class="tool-step-title">${esc(s.title)}</span></div>`;
            }
            const stepKey = JSON.stringify([summary.thread_id, s.turn_id || "", s.tool_name || s.title, s.ts]);
            const stepOpen = state.expandedToolSteps.has(stepKey);
            const bodyText =
              detailText && outputText && detailText !== outputText
                ? `${detailText}\n\n${outputText}`
                : detailText || outputText;
            return `
              <details class="tool-step-detail" data-step-key="${esc(stepKey)}" ${stepOpen ? "open" : ""}>
                <summary><span class="tool-step-num">${toolIdx}.</span><span class="tool-step-title">${esc(s.title)}</span></summary>
                <pre class="tool-step-pre">${esc(bodyText)}</pre>
              </details>
            `;
          })
          .filter(Boolean)
          .join("");

        return `
          <details class="tool-group ${isActive ? "active" : ""}" data-group-key="${esc(item.key)}" ${isOpen ? "open" : ""}>
            <summary>${summaryInner}</summary>
            <div class="tool-steps">${stepsHtml}</div>
          </details>
        `;
      }

      const ev = item.ev;
      const rendered = renderSafeMarkdown(ev.detail || ev.title);
      if (ev.kind === "user") {
        const sm = senderMeta(ev.sender);
        const showPill = ev.sender === "gemini" || ev.sender === "board";
        const text = ev.detail || ev.title;
        const long = text.length > 240 || text.split("\n").length > 5;
        const key = JSON.stringify([summary.thread_id, ev.ts, text.slice(0, 80)]);
        const open = state.expandedUserPrompts.has(key);
        return `
          <div class="msg-block ${sm.blockCls}">
            ${
              showPill
                ? `<div class="msg-sender-pill"><span class="sender-dot ${sm.dotCls}"></span><span>${sm.label}</span></div>`
                : ""
            }
            <div class="msg-bubble">
              <div class="md-body prompt-content ${long && !open ? "collapsed" : ""}">${rendered}</div>
              ${long ? `<button class="prompt-toggle" data-prompt-key="${esc(key)}" aria-expanded="${open}">${open ? "收起 ▾" : "展开完整指令 ▸"}</button>` : ""}
            </div>
          </div>
        `;
      }
      return `
        <div class="msg-block role-codex">
          ${item.hasTurnWork ? "" : `<div class="codex-role-line">${roleTagHtml}<span>Codex</span></div>`}
          <div class="msg-bubble md-body">${rendered}</div>
        </div>
      `;
    })
    .join("")}</div>`;

  if (forceScrollBottom || !sameBodyContext || wasNearBottom) {
    bodyEl.scrollTop = bodyEl.scrollHeight;
  } else {
    bodyEl.scrollTop = prevScrollTop;
  }
}

function selectThread(tid: string) {
  saveCurrentDraft();
  state.viewMode = "tasks";
  syncViewMode();
  state.selectedId = tid;
  state.detail = null;
  state.detailError = null;
  state.detailTab = "chat";
  state.sigList = "";
  state.sigFleet = "";
  state.sigDetailHeader = "";
  state.sigDetailBody = "";
  state.renderedBodyContext = "";
  restoreDraftFor(tid);
  renderListPane();
  renderFleetStrip();
  renderDetailPane(true);
  const target = [...state.tasks, ...state.archivedTasks].find((t) => t.thread_id === tid);
  if (!target?.spawning) void loadDetail(tid, false, true);
}

function applyInitialPayload(payload: any) {
  if (!payload || typeof payload !== "object") return;
  if (Array.isArray(payload.tasks)) {
    state.tasks = payload.tasks;
    state.runningCount = payload.running_count ?? payload.tasks.filter((t: TaskItem) => t.status === "running").length;
    state.metrics = payload.metrics ?? null;
    readLocalePreference(payload.prefs);
    state.initialSettled = true;
    state.listError = payload.error || null;
    state.doctor = payload.doctor || null;
    if (typeof payload.prefs?.notifications_enabled === "boolean" && !state.savingPrefs) state.notificationsEnabled = payload.prefs.notifications_enabled;
  }
  if (Array.isArray(payload.projects)) state.projects = payload.projects;
  if (payload.default_cwd) state.defaultCwd = payload.default_cwd;
  if (payload.focus_thread) {
    if (state.selectedId !== payload.focus_thread) {
      saveCurrentDraft();
      state.selectedId = payload.focus_thread;
      restoreDraftFor(state.selectedId);
    }
  }
  updateTopbarAndFilters();
  renderListPane();
  renderFleetStrip();
  renderDetailPane();
  if (state.selectedId) void loadDetail(state.selectedId, false);
}

function findSpawnReplacement(oldId: string, nextTasks: TaskItem[], prevTasks: TaskItem[]): TaskItem | null {
  const prevTask = prevTasks.find((t) => t.thread_id === oldId);
  const ref = prevTask || (state.pendingSpawn?.localId === oldId ? state.pendingSpawn : null);
  if (!ref) return null;
  const prevIds = new Set(prevTasks.map((t) => t.thread_id));
  const candidates = nextTasks.filter((t) => !t.thread_id.startsWith("spawn-"));
  const targetLabel = (ref as TaskItem).thread_name || ref.label;
  return (
    candidates.find(
      (t) => !prevIds.has(t.thread_id) && t.cwd === ref.cwd && ((t.thread_name || t.label) === targetLabel || t.label === ref.label),
    ) ||
    candidates.find(
      (t) => t.cwd === ref.cwd && targetLabel && ((t.thread_name || t.label) === targetLabel || t.label === ref.label),
    ) ||
    candidates.find((t) => !prevIds.has(t.thread_id) && t.cwd === ref.cwd && t.tracked) ||
    candidates.find((t) => !prevIds.has(t.thread_id) && t.cwd === ref.cwd) ||
    null
  );
}

async function refreshList(force = false) {
  if (state.refreshInFlight) {
    if (force) state.pendingForceRefresh = true;
    return;
  }
  if (!force && document.hidden) return;
  state.refreshInFlight = true;
  let migratedJustNow = false;
  try {
    const res = await callTool("app_list_tasks", { limit: 150 });
    const sc = res?.structuredContent;
    state.doctor = sc?.doctor || null;
    if (sc && Array.isArray(sc.tasks)) {
      state.metrics = sc.metrics ?? null;
      readLocalePreference(sc.prefs);
      const prevTasks = state.tasks;
      const nextTasks = sc.tasks as TaskItem[];
      if (typeof sc.prefs?.notifications_enabled === "boolean" && !state.savingPrefs) state.notificationsEnabled = sc.prefs.notifications_enabled;
      if (!force && state.initialSettled && state.notificationsEnabled) {
        const previous = new Map(prevTasks.map((t) => [t.thread_id, t]));
        for (const task of nextTasks) {
          const before = previous.get(task.thread_id);
          const waiting = task.status === "running" && task.stalled && !before?.stalled;
          if (before?.status !== "running" || (!["idle", "aborted", "stale"].includes(task.status) && !waiting)) continue;
          const status = waiting ? "疑似等待确认" : task.status === "idle" ? "任务完成" : statusLabel(task.status);
          void callTool("app_notify", { title: `Codex ${t(status)}`, body: task.thread_name || task.label,
            event_key: JSON.stringify([task.thread_id, task.last_turn_id || task.mtime, task.status, Boolean(task.stalled)]) }).catch(() => {});
        }
      }
      if (state.selectedId?.startsWith("spawn-") && !nextTasks.some((t) => t.thread_id === state.selectedId)) {
        const replacement = findSpawnReplacement(state.selectedId, nextTasks, prevTasks);
        if (replacement) {
          const oldId = state.selectedId;
          const input = document.getElementById("guidance-input") as HTMLTextAreaElement | null;
          const currentDraft = input?.value || drafts.get(oldId) || "";
          drafts.delete(oldId);
          if (currentDraft) drafts.set(replacement.thread_id, currentDraft);
          state.selectedId = replacement.thread_id;
          state.detail = null;
          state.detailError = null;
          state.sigList = "";
          state.sigFleet = "";
          state.sigDetailHeader = "";
          state.sigDetailBody = "";
          state.renderedBodyContext = "";
          if (state.pendingSpawn?.localId === oldId) state.pendingSpawn = null;
          migratedJustNow = true;
        }
      }
      state.tasks = nextTasks;
      state.projects = sc.projects || [];
      state.runningCount = sc.running_count ?? nextTasks.filter((t) => t.status === "running").length;
      if (!state.defaultCwd && nextTasks[0]?.cwd) state.defaultCwd = nextTasks[0].cwd;
    }
    state.initialSettled = true;
    state.listError = sc?.error || null;
    if (state.selectedId) {
      const selected = [...state.tasks, ...state.archivedTasks].find((t) => t.thread_id === state.selectedId);
      if (selected && !selected.spawning) {
        await loadDetail(state.selectedId, !migratedJustNow, migratedJustNow, force);
      }
    }
    updateTopbarAndFilters();
    renderListPane();
    renderFleetStrip();
    renderDetailPane(migratedJustNow);
    if (state.showSpawn) syncSpawnCwdOptions();
    if (state.viewMode === "arena") syncArenaProjects();
  } catch (err: any) {
    if (!state.initialSettled && state.tasks.length === 0) {
      state.initialSettled = true;
      state.listError = err?.message || String(err || "加载失败");
      state.sigList = "";
      await refreshDoctor();
      renderListPane();
      renderDetailPane();
    }
  } finally {
    state.refreshInFlight = false;
    if (state.pendingForceRefresh) {
      state.pendingForceRefresh = false;
      void refreshList(true);
    }
  }
}

async function loadDetail(threadId: string, silent = false, scrollBottom = false, refreshDiffs = false) {
  if (!silent && state.selectedId === threadId && state.detailError) {
    state.detailError = null;
    renderDetailPane(scrollBottom);
  }
  try {
    const res = await callTool("app_get_timeline", { thread_id: threadId, limit: 80 });
    const sc = res?.structuredContent;
    if (!sc) throw new Error("未返回会话详情");
    if (state.selectedId === threadId) {
      const previousFiles = new Map(state.detail?.changed_files?.map((file) => [file.rel, file]));
      state.detail = sc as ThreadDetail;
      state.detailError = null;
      for (const file of state.detail.changed_files || []) {
        const previous = previousFiles.get(file.rel);
        if (refreshDiffs || !previous || previous.code !== file.code || previous.added !== file.added || previous.deleted !== file.deleted) {
          const key = JSON.stringify([threadId, file.rel]);
          diffCache.delete(key);
          if (expandedDiffs.has(key)) void loadFileDiff(threadId, file.rel);
        }
      }
      renderDetailPane(scrollBottom);
    }
  } catch (err: any) {
    const msg = err?.message || String(err || "未知错误");
    if (state.selectedId === threadId && (!state.detail || state.detail.thread_id !== threadId || !silent)) {
      state.detailError = msg;
      await refreshDoctor();
      renderDetailPane(false);
    }
    if (!silent) setToast(`读取详情失败: ${msg}`, "error");
  }
}

async function archiveThread(threadId: string) {
  try {
    await callTool("app_archive_task", { thread_id: threadId });
    drafts.delete(threadId);
    const archivedTask = state.tasks.find((task) => task.thread_id === threadId);
    if (archivedTask) state.archivedTasks = [archivedTask, ...state.archivedTasks.filter((task) => task.thread_id !== threadId)];
    state.tasks = state.tasks.filter((t) => t.thread_id !== threadId);
    if (state.selectedId === threadId) {
      state.selectedId = window.innerWidth >= 760 ? (state.tasks[0]?.thread_id || null) : null;
      state.detail = null;
      state.detailError = null;
      state.sigDetailHeader = "";
      state.sigDetailBody = "";
      state.renderedBodyContext = "";
      restoreDraftFor(state.selectedId);
    }
    state.sigList = "";
    state.sigFleet = "";
    updateTopbarAndFilters();
    renderListPane();
    renderFleetStrip();
    renderDetailPane(true);
    setToast(t("已归档会话，可在「已归档」中恢复"), "success");
    void refreshList(true);
  } catch (err: any) {
    setToast(`归档失败: ${err?.message || err}`, "error");
  }
}

async function handoffThread(threadId: string) {
  if (handingOffThreads.has(threadId)) return;
  if (!handoffConfirmation || handoffConfirmation.threadId !== threadId || handoffConfirmation.deadline <= Date.now()) {
    if (handoffConfirmation) window.clearTimeout(handoffConfirmation.timer);
    const timer = window.setTimeout(() => { handoffConfirmation = null; renderDetailPane(); }, 4000);
    handoffConfirmation = { threadId, deadline: Date.now() + 4000, timer };
    renderDetailPane();
    return;
  }
  window.clearTimeout(handoffConfirmation.timer);
  handoffConfirmation = null;
  handingOffThreads.add(threadId);
  renderDetailPane();
  try {
    const res = await callTool("app_handoff_task", { thread_id: threadId, model: state.tasks.find((t) => t.thread_id === threadId)?.model });
    const task = res.structuredContent;
    state.tasks = [{ ...task, thread_id: task.local_id, status: "running", spawning: true, tracked: true,
      role_label: ROLE_META[task.role as WorkerRole].label }, ...state.tasks.filter((t) => t.thread_id !== task.local_id)];
    state.runningCount = state.tasks.filter((t) => t.status === "running").length;
    state.pendingSpawn = { localId: task.local_id, cwd: task.cwd, label: task.label };
    selectThread(task.local_id);
    updateTopbarAndFilters();
    setToast("已基于摘要开启全新接力会话", "success");
    await refreshList(true);
  } catch (err: any) {
    setToast(`接力失败: ${err?.message || err}`, "error");
  } finally {
    handingOffThreads.delete(threadId);
    renderDetailPane();
  }
}

async function stopThread(threadId: string) {
  if (stoppingThreads.has(threadId)) return;
  stoppingThreads.add(threadId);
  renderDetailPane();
  try {
    await callTool("app_stop_task", { thread_id: threadId });
    const task = state.tasks.find((t) => t.thread_id === threadId);
    if (task) task.status = "aborted";
    if (state.detail?.thread_id === threadId) state.detail.status = "aborted";
    setToast("已发送停止指令", "success");
    await refreshList(true);
  } catch (err: any) {
    setToast(`停止失败: ${err?.message || err}`, "error");
  } finally {
    stoppingThreads.delete(threadId);
    renderDetailPane();
  }
}

function syncFolderCleanButtons() {
  document.querySelectorAll<HTMLButtonElement>(".folder-clean-btn").forEach((btn) => {
    const dir = btn.dataset.folder!;
    const confirming = (folderConfirmations.get(dir)?.deadline || 0) > Date.now();
    btn.disabled = cleaningFolders.has(dir);
    btn.classList.toggle("confirming", confirming);
    const text = t(btn.disabled ? "清理中..." : confirming ? "确认清旧?" : "清理");
    if (btn.textContent !== text) btn.textContent = text;
    btn.title = confirming ? "4 秒内再次点击，归档旧历史并保留最近 3 条非运行会话" : "归档旧历史，保留最近 3 条非运行会话";
  });
}

async function cleanFolderHistory(dir: string) {
  if (cleaningFolders.has(dir)) return;
  const confirmation = folderConfirmations.get(dir);
  if (!confirmation || confirmation.deadline <= Date.now()) {
    if (confirmation) window.clearTimeout(confirmation.timer);
    const timer = window.setTimeout(() => {
      folderConfirmations.delete(dir);
      syncFolderCleanButtons();
    }, 4000);
    folderConfirmations.set(dir, { deadline: Date.now() + 4000, timer });
    syncFolderCleanButtons();
    return;
  }
  window.clearTimeout(confirmation.timer);
  folderConfirmations.delete(dir);
  cleaningFolders.add(dir);
  syncFolderCleanButtons();
  try {
    const res = await callTool("app_archive_folder_history", { cwd: dir, keep_recent: 3 });
    const data = res.structuredContent;
    const archived = new Set<string>(data.archived_ids);
    for (const id of archived) drafts.delete(id);
    state.tasks = state.tasks.filter((t) => !archived.has(t.thread_id));
    if (state.selectedId && archived.has(state.selectedId)) {
      state.selectedId = null;
      state.detail = null;
      state.detailError = null;
      restoreDraftFor(null);
    }
    const failures = data.failed_ids.length;
    setToast(`已归档 ${data.archived_count} 条旧会话${failures ? `，${failures} 条归档失败` : ""}`, failures ? "info" : "success");
    renderListPane();
    renderFleetStrip();
    renderDetailPane();
    await refreshList(true);
  } catch (err: any) {
    setToast(`清理失败: ${err?.message || err}`, "error");
  } finally {
    cleaningFolders.delete(dir);
    syncFolderCleanButtons();
  }
}

async function loadFileDiff(threadId: string, file: string) {
  const key = JSON.stringify([threadId, file]);
  if (!loadingDiffs.has(key)) {
    loadingDiffs.add(key);
    diffErrors.delete(key);
    renderDetailPane();
    try {
      const res = await callTool("app_get_diff", { thread_id: threadId, file });
      diffCache.set(key, res.structuredContent);
    } catch (err: any) {
      diffErrors.set(key, err?.message || String(err));
    } finally {
      loadingDiffs.delete(key);
    }
  }
  if (state.selectedId === threadId) renderDetailPane();
}

async function sendDiffReview(detail: ThreadDetail, file?: string) {
  const threadId = detail.thread_id;
  const reviewKey = file ? JSON.stringify([threadId, file]) : threadId;
  if (!state.canMessageHost || reviewingDiffs.has(reviewKey)) return;
  reviewingDiffs.add(reviewKey);
  renderDetailPane();
  try {
    const res = await callTool("app_get_diff", { thread_id: threadId, ...(file ? { file } : {}) });
    const data = res.structuredContent;
    const prompt = [
      `请审阅 Codex 会话「${detail.thread_name || detail.label || threadId}」(${threadId}) 的${file ? `单文件 ${file}` : "全部未提交"} Diff，指出业务错误、回归风险与建议修改。`,
      `目录：${detail.cwd}`,
      data.truncated ? "注意：Diff 超过后端上限，以下内容已截断。" : "",
      data.diff || "当前暂无文本 Diff。",
    ].filter(Boolean).join("\n\n");
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    setToast(file ? t("已把 {file} 的 Diff 发给 Gemini", { file }) : t("已把全部 Diff 发送到 Gemini 主对话"), "success");
  } catch (err: any) {
    setToast(`发送 Diff 失败: ${err?.message || err}`, "error");
  } finally {
    reviewingDiffs.delete(reviewKey);
    if (state.selectedId === threadId) renderDetailPane();
  }
}

async function updateWorkerRole(threadId: string, role: WorkerRole) {
  try {
    await callTool("app_set_role", { thread_id: threadId, role });
    const task = state.tasks.find((x) => x.thread_id === threadId);
    if (task) {
      task.role = role;
      task.role_label = ROLE_META[role].label;
    }
    state.sigList = "";
    state.sigFleet = "";
    renderListPane();
    renderFleetStrip();
    renderDetailPane();
    setToast(t("已切换角色为「{role}」", { role: t(ROLE_META[role].label) }), "success");
  } catch (err: any) {
    const prevRole = state.tasks.find((x) => x.thread_id === threadId)?.role || "dev";
    const sel = document.getElementById("detail-role-select") as HTMLSelectElement | null;
    if (sel && state.selectedId === threadId) sel.value = prevRole;
    setToast(`更新角色失败: ${err?.message || err}`, "error");
  }
}

async function sendGuidance(threadId: string, text: string) {
  const sentText = text;
  const clean = text.trim();
  if (!clean || state.sending) return;
  state.sending = true;
  renderDetailPane();
  try {
    await callTool("app_send_guidance", { thread_id: threadId, message: clean, resume: true });
    if (state.selectedId === threadId) {
      const input = document.getElementById("guidance-input") as HTMLTextAreaElement | null;
      if (input && input.value === sentText) {
        input.value = "";
        drafts.delete(threadId);
        resizeGuidanceInput(input);
      }
    } else if (drafts.get(threadId) === sentText) {
      drafts.delete(threadId);
    }
    setToast("已注入 Codex 任务队列", "success");
    await refreshList(true);
  } catch (err: any) {
    setToast(`发送失败: ${err?.message || err}`, "error");
  } finally {
    state.sending = false;
    renderDetailPane();
  }
}

async function spawnWorker() {
  const sel = document.getElementById("spawn-cwd-select") as HTMLSelectElement | null;
  const customEl = document.getElementById("spawn-cwd-custom") as HTMLInputElement | null;
  const labelEl = document.getElementById("spawn-label") as HTMLInputElement | null;
  const roleEl = document.getElementById("spawn-role") as HTMLSelectElement | null;
  const sandboxEl = document.getElementById("spawn-sandbox") as HTMLSelectElement | null;
  const wtEl = document.getElementById("spawn-worktree") as HTMLInputElement | null;
  const msgEl = document.getElementById("spawn-msg") as HTMLTextAreaElement | null;
  const goBtn = document.getElementById("btn-spawn-go") as HTMLButtonElement | null;
  const modelEl = document.getElementById("spawn-model") as HTMLInputElement | null;
  const scopeEl = document.getElementById("spawn-scope") as HTMLInputElement | null;
  const filesEl = document.getElementById("spawn-files") as HTMLTextAreaElement | null;

  const cwd = sel?.value === "__custom__" ? (customEl?.value || "").trim() : (sel?.value || "").trim();
  const message = (msgEl?.value || "").trim();
  if (!cwd || !message) {
    setToast("请选择/填写工作目录并输入任务说明", "error");
    return;
  }
  const files = (filesEl?.value || "").split(/[,\s]+/).filter(Boolean);
  if (scopeEl?.checked && files.length === 0) {
    setToast("请填写允许修改的文件", "error");
    return;
  }
  state.spawning = true;
  if (goBtn) {
    goBtn.disabled = true;
    goBtn.textContent = t("启动中...");
  }
  try {
    const res = await callTool("app_spawn_task", {
      cwd,
      label: (labelEl?.value || "").trim() || undefined,
      role: (roleEl?.value || "dev") as WorkerRole,
      sandbox: (sandboxEl?.value || "workspace-write") as any,
      worktree: Boolean(wtEl?.checked),
      model: modelEl?.value.trim() || undefined,
      allowed_files: scopeEl?.checked ? files : undefined,
      message: scopeEl?.checked ? `${message}\n\n约束：仅允许修改这些文件：\n${files.join("\n")}\n不要执行 git commit。` : message,
    });
    const sc = res?.structuredContent;
    const localId = typeof sc?.local_id === "string" ? sc.local_id : null;
    const spawnedCwd = typeof sc?.cwd === "string" ? sc.cwd : cwd;
    const spawnedLabel =
      typeof sc?.label === "string" ? sc.label : (labelEl?.value || "").trim() || message.slice(0, 32).trim();
    if (msgEl) msgEl.value = "";
    if (labelEl) labelEl.value = "";
    state.showSpawn = false;
    updateSpawnPanelVisibility();
    setToast("已派出新的 Codex Worker", "success");
    if (localId) {
      state.pendingSpawn = { localId, cwd: spawnedCwd, label: spawnedLabel };
      selectThread(localId);
    }
    await refreshList(true);
  } catch (err: any) {
    setToast(`启动失败: ${err?.message || err}`, "error");
  } finally {
    state.spawning = false;
    if (goBtn) {
      goBtn.disabled = false;
      goBtn.textContent = t("立即派出 Codex");
    }
  }
}

async function askGeminiReview(detail: ThreadDetail) {
  if (!state.canMessageHost) return;
  const filesStr = (detail.changed_files || [])
    .slice(0, 12)
    .map((f) => `${f.code} ${f.rel}`)
    .join("\n");
  const roleLabel = t(ROLE_META[detail.role || "dev"]?.label || "开发");
  const prompt = [
    `请帮我审阅 Codex（角色：${roleLabel}）会话「${detail.thread_name || detail.label}」(${detail.thread_id}) 的当前进展：`,
    `- 目录：${detail.cwd}`,
    `- 状态：${statusLabel(detail.status)}（本轮操作 ${detail.tool_count_in_turn ?? 0} 步）`,
    filesStr ? `- 当前未提交改动：\n${filesStr}` : "- 当前未提交改动：无",
    detail.last_reply ? `- Codex 最新回复摘要：\n${detail.last_reply.slice(0, 800)}` : "",
    "请判断它现在的方向有没有问题，如果有偏差请告诉我应该给它追加什么指导指令。",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: prompt }],
    });
    setToast("已发送到 Gemini 主对话", "success");
  } catch (err: any) {
    setToast(`发送到 Gemini 失败: ${err?.message || err}`, "error");
  }
}

async function openFileInPane(uri: string) {
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if ((res as any)?.isError) {
      setToast("当前视图不支持直接打开该文件", "error");
    }
  } catch {
    setToast("当前视图不支持直接打开文件标签", "error");
  }
}

function applyHostCtx(ctx: any) {
  if (!ctx) return;
  if (typeof ctx.locale === "string") {
    state.hostLocale = ctx.locale;
    applyLocale();
  }
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {};
app.ontoolresult = (result: any) => {
  applyInitialPayload(result?.structuredContent);
};
app.onhostcontextchanged = (ctx: any) => {
  applyHostCtx(ctx);
};

async function init() {
  mountShell();
  applyLocale();
  renderListPane();
  renderDetailPane();
  try {
    await app.connect();
    applyHostCtx(app.getHostContext());
    const caps = app.getHostCapabilities();
    state.canMessageHost = Boolean((caps as any)?.message);
    try {
      const res = await callTool("app_get_prefs");
      state.notificationsEnabled = res.structuredContent.notifications_enabled;
      readLocalePreference(res.structuredContent);
      syncNotificationToggle();
    } catch {}
    renderDetailPane();
    await refreshList(true);
  } catch (err: any) {
    if (!state.initialSettled && state.tasks.length === 0) {
      state.initialSettled = true;
      state.listError = err?.message || String(err || "连接宿主页失败");
      state.sigList = "";
      await refreshDoctor();
      renderListPane();
      renderDetailPane();
    }
  }
  setInterval(updateLiveTimers, 1000);
  setInterval(() => {
    void refreshList(false);
    if (state.viewMode === "arena" && !document.hidden) void refreshArenas();
  }, 2500);
}

void init();
