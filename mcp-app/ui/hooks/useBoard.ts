import { useEffect, useMemo, useRef, useState } from "react";
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { formatDuration, originKind, runtimeSummary, statusLabel, taskDisplayTitle } from "../helpers";
import { getLocale, setLocale, t, type LocaleOverride } from "../i18n";
import { ROLE_META, type BoardPrefs, type EngineStatus, type PendingApproval, type TaskItem, type ThreadDetail, type UpdateStatus, type WorkerRole } from "../types";
import type { ActionResult, BoardController, SpawnArenaInput, SpawnTaskInput } from "./boardContract";

declare const __APP_VERSION__: string;
const UI_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.5.3";

const DEFAULT_BOARD_PREFS: BoardPrefs = {
  notifications_enabled: true,
  locale_override: "auto",
  theme_override: "auto",
  default_model: "",
  default_effort: "",
  default_sandbox: "workspace-write",
  default_worktree: false,
  sidebar_width: 324,
  engine_mode: "auto",
  approval_mode: "guardian",
};

type BoardData = Pick<BoardController, "tasks" | "projects" | "metrics" | "modelCatalog" | "doctor">;
type Prefs = Partial<BoardPrefs>;
type BoardPayload = Omit<Partial<BoardData>, "modelCatalog"> & {
  boot_loading?: boolean;
  model_catalog?: BoardData["modelCatalog"];
  default_cwd?: string;
  cwd?: string;
  focus_thread?: string | null;
  prefs?: Prefs;
  pending_approvals?: PendingApproval[];
  engine_status?: EngineStatus | null;
  error?: string;
};
type SpawnedTask = Pick<TaskItem, "cwd" | "label" | "role" | "handoff_from"> & { local_id: string; thread_id?: string };
type Diff = BoardController["diffs"][string];
type BusyKey = "stopping" | "handingOff" | "restoring" | "cleaning" | "guardBusy" | "reviewingDiff" | "diffLoading" | "forking" | "compacting" | "respondingApproval";

const initialState = {
  tasks: [] as BoardController["tasks"],
  archivedTasks: [] as BoardController["archivedTasks"],
  projects: [] as BoardController["projects"],
  metrics: null as BoardController["metrics"],
  modelCatalog: { default_model: "", default_effort: "", models: [] } as BoardController["modelCatalog"],
  doctor: null as BoardController["doctor"],
  prefs: { ...DEFAULT_BOARD_PREFS } as BoardPrefs,
  updateStatus: null as BoardController["updateStatus"],
  arenas: [] as BoardController["arenas"],
  arenaDetails: {} as BoardController["arenaDetails"],
  arenaDetailErrors: {} as BoardController["arenaDetailErrors"],
  selectedArenaId: "",
  arenaLoading: false,
  arenaError: "",
  viewMode: "tasks" as BoardController["viewMode"],
  selectedId: null as BoardController["selectedId"],
  detail: null as BoardController["detail"],
  detailLoading: false,
  detailTab: "chat" as BoardController["detailTab"],
  detailError: null as BoardController["detailError"],
  filter: "all" as BoardController["filter"],
  search: "",
  archivedLoading: false,
  archivedError: null as BoardController["archivedError"],
  initialSettled: false,
  listError: null as BoardController["listError"],
  defaultCwd: "",
  connected: false,
  canMessageHost: false,
  canUpdateContext: false,
  pendingApprovals: [] as PendingApproval[],
  engineStatus: null as EngineStatus | null,
  notificationsEnabled: true,
  locale: "zh-CN" as ReturnType<typeof getLocale>,
  nowTick: 0,
  toast: null as BoardController["toast"],
  draftText: "",
  draftModel: "",
  draftEffort: "",
  sending: false,
  spawning: false,
  arenaSpawning: false,
  arenaResolving: false,
  arenaJudging: false,
  checkingUpdate: false,
  applyingUpdate: false,
  savingPrefs: false,
  doctorLoading: false,
  stopping: {} as BoardController["stopping"],
  handingOff: {} as BoardController["handingOff"],
  restoring: {} as BoardController["restoring"],
  cleaning: {} as BoardController["cleaning"],
  guardBusy: {} as BoardController["guardBusy"],
  reviewingDiff: {} as BoardController["reviewingDiff"],
  forking: {} as BoardController["forking"],
  compacting: {} as BoardController["compacting"],
  respondingApproval: {} as BoardController["respondingApproval"],
  reviewStarting: false,
  diffs: {} as BoardController["diffs"],
  diffLoading: {} as BoardController["diffLoading"],
  diffErrors: {} as BoardController["diffErrors"],
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function detailRevision(task: TaskItem): string {
  return JSON.stringify([task.mtime, task.last_turn_id, task.model, task.effort, task.status]);
}

function listRevision(task: TaskItem & { changed_count?: number }): string {
  return JSON.stringify([detailRevision(task), task.active_step, task.changed_count, task.size_bytes]);
}

export function useBoard(): BoardController {
  const [snapshot, setSnapshot] = useState(initialState);
  // Async actions, pollers and batched input events all read the latest board state.
  const state = useRef(initialState);
  const appRef = useRef<App | null>(null);
  const drafts = useRef(new Map<string, string>());
  const runtimeDrafts = useRef(new Map<string, { model: string; effort: string }>());
  const detailSeq = useRef(0);
  const selectedListRevision = useRef<string | null>(null);
  const listRefresh = useRef({ running: false, forcePending: false });
  const arenaRefresh = useRef({ running: false, seq: 0 });
  const arenaDetailSeq = useRef(0);
  const prefs = useRef({
    override: "auto" as LocaleOverride,
    hostLocale: "",
    themeOverride: "auto" as BoardPrefs["theme_override"],
    hostTheme: (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light") as "light" | "dark",
    saving: false,
    loaded: false,
  });
  const toastTimer = useRef<number | undefined>(undefined);
  const toastId = useRef(0);
  const diffQueue = useRef<{ active: number; tasks: (() => void)[] }>({ active: 0, tasks: [] });
  const reconnectFn = useRef<(() => Promise<void>) | null>(null);
  const liveRevRef = useRef<number>(0);

  function update(patch: Partial<typeof initialState>) {
    state.current = { ...state.current, ...patch };
    setSnapshot(state.current);
  }

  function getApp(): App {
    if (!appRef.current) throw new Error("MCP App is not connected");
    return appRef.current;
  }

  async function callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T | undefined> {
    const res = await getApp().callServerTool({ name, arguments: args });
    if (res.isError) {
      const message = res.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      throw new Error(message || `Tool ${name} failed`);
    }
    return res.structuredContent as T | undefined;
  }

  function notifyToast(message: string, isErr = false) {
    if (!appRef.current) return;
    window.clearTimeout(toastTimer.current);
    update({ toast: { id: ++toastId.current, message, isErr } });
    toastTimer.current = window.setTimeout(() => update({ toast: null }), 3200);
  }

  function setBusy(field: BusyKey, key: string, busy: boolean) {
    const entries = { ...state.current[field] };
    if (busy) entries[key] = true;
    else delete entries[key];
    update({ [field]: entries });
  }

  function taskFor(tid: string): TaskItem | undefined {
    const { detail, tasks, archivedTasks } = state.current;
    const summary = tasks.find((item) => item.thread_id === tid) ?? archivedTasks.find((item) => item.thread_id === tid);
    return detail?.thread_id === tid ? { ...summary, ...detail } : summary;
  }

  function getEffortsForModel(
    modelSlug: string,
    fallbackModel = state.current.prefs.default_model || state.current.modelCatalog.default_model,
  ): string[] {
    const slug = modelSlug.trim() || fallbackModel;
    const model = state.current.modelCatalog.models.find((item) => item.slug === slug);
    return model?.efforts.length ? model.efforts : ["low", "medium", "high", "xhigh"];
  }

  function setDraftText(text: string) {
    const tid = state.current.selectedId;
    if (!tid) return;
    if (text) drafts.current.set(tid, text);
    else drafts.current.delete(tid);
    update({ draftText: text });
  }

  function setRuntimeDraft(model: string, effort: string) {
    const tid = state.current.selectedId;
    if (!tid) return;
    if (model || effort) runtimeDrafts.current.set(tid, { model, effort });
    else runtimeDrafts.current.delete(tid);
    update({ draftModel: model, draftEffort: effort });
  }

  function setDraftModel(model: string) {
    const { selectedId, draftEffort, modelCatalog, prefs: curPrefs } = state.current;
    const fallback = (selectedId && taskFor(selectedId)?.model) || curPrefs.default_model || modelCatalog.default_model;
    const efforts = getEffortsForModel(model, fallback);
    setRuntimeDraft(model, efforts.includes(draftEffort) ? draftEffort : "");
  }

  function selectThread(tid: string | null, tab: BoardController["detailTab"] = "chat") {
    if (state.current.selectedId === tid) return;
    detailSeq.current++;
    selectedListRevision.current = null;
    const runtime = tid ? runtimeDrafts.current.get(tid) : undefined;
    const detailLoading = Boolean(tid && !tid.startsWith("spawn-"));
    update({
      selectedId: tid, detail: null, detailError: null, detailLoading, detailTab: tab,
      draftText: tid ? drafts.current.get(tid) ?? "" : "",
      draftModel: runtime?.model ?? "", draftEffort: runtime?.effort ?? "",
    });
    if (tid && detailLoading) void loadDetail(tid);
  }

  function selectSpawn(task: SpawnedTask) {
    const tid = task.thread_id || task.local_id;
    const isReal = Boolean(task.thread_id);
    const pending: TaskItem = { ...task, thread_id: tid, status: "running", spawning: !isReal, tracked: true, originator_kind: "headless" };
    update({ tasks: [pending, ...state.current.tasks.filter((item) => item.thread_id !== tid)], viewMode: "tasks", filter: "all" });
    selectThread(tid);
  }

  function syncLocale() {
    setLocale(prefs.current.override, prefs.current.hostLocale);
    const locale = getLocale();
    document.documentElement.lang = locale;
    if (state.current.locale !== locale) update({ locale });
  }

  function syncTheme() {
    const effective = prefs.current.themeOverride === "auto" ? prefs.current.hostTheme : prefs.current.themeOverride;
    applyDocumentTheme(effective);
  }

  function applyPrefsPayload(payload?: Prefs) {
    if (!payload || prefs.current.saving) return;
    prefs.current.loaded = true;
    const cur = state.current.prefs;
    const next: BoardPrefs = {
      notifications_enabled: typeof payload.notifications_enabled === "boolean" ? payload.notifications_enabled : cur.notifications_enabled,
      locale_override: payload.locale_override === "auto" || payload.locale_override === "en" || payload.locale_override === "zh-CN"
        ? payload.locale_override : cur.locale_override,
      theme_override: payload.theme_override === "auto" || payload.theme_override === "light" || payload.theme_override === "dark"
        ? payload.theme_override : cur.theme_override,
      default_model: typeof payload.default_model === "string" ? payload.default_model : cur.default_model,
      default_effort: typeof payload.default_effort === "string" ? payload.default_effort : cur.default_effort,
      default_sandbox: payload.default_sandbox === "workspace-write" || payload.default_sandbox === "read-only"
        ? payload.default_sandbox : cur.default_sandbox,
      default_worktree: typeof payload.default_worktree === "boolean" ? payload.default_worktree : cur.default_worktree,
      sidebar_width: typeof payload.sidebar_width === "number" && payload.sidebar_width >= 260 && payload.sidebar_width <= 480
        ? Math.round(payload.sidebar_width) : (cur.sidebar_width ?? 324),
      engine_mode: payload.engine_mode === "auto" || payload.engine_mode === "app-server" || payload.engine_mode === "cli"
        ? payload.engine_mode : (cur.engine_mode ?? "auto"),
      approval_mode: payload.approval_mode === "guardian" || payload.approval_mode === "interactive"
        ? payload.approval_mode : (cur.approval_mode ?? "guardian"),
    };
    prefs.current.override = next.locale_override;
    prefs.current.themeOverride = next.theme_override;
    update({ prefs: next, notificationsEnabled: next.notifications_enabled });
    syncLocale();
    syncTheme();
  }

  function applyBoardPayload(payload: BoardPayload, force = true) {
    const before = state.current;
    applyPrefsPayload(payload.prefs);
    if (payload.boot_loading) {
      const bootPatch: Partial<typeof initialState> = {};
      if (Array.isArray(payload.model_catalog?.models)) bootPatch.modelCatalog = payload.model_catalog;
      const cwd = payload.default_cwd || payload.cwd;
      if (cwd && !before.defaultCwd) bootPatch.defaultCwd = cwd;
      if (Object.keys(bootPatch).length) update(bootPatch);
      return false;
    }
    const patch: Partial<typeof initialState> = {
      initialSettled: true, listError: payload.error || null,
    };
    if (payload.doctor !== undefined) {
      doctorReq.current.seq += 1;
      doctorReq.current.running = false;
      doctorReq.current.done = true;
      patch.doctor = payload.doctor;
    } else if ((payload.tasks?.length ?? 0) > 0 && !payload.error && !doctorReq.current.manual) {
      doctorReq.current.seq += 1;
      doctorReq.current.running = false;
      doctorReq.current.done = false;
      patch.doctor = null;
    }
    if (Array.isArray(payload.model_catalog?.models)) patch.modelCatalog = payload.model_catalog;
    if (Array.isArray(payload.pending_approvals)) patch.pendingApprovals = payload.pending_approvals;
    if (payload.engine_status !== undefined) patch.engineStatus = payload.engine_status;

    if (Array.isArray(payload.tasks)) {
      const tasks = payload.tasks;
      patch.tasks = tasks;
      const selected = before.selectedId;
      if (selected && !selected.startsWith("spawn-") && !tasks.some((task) => task.thread_id === selected)) {
        const previous = before.tasks.find((task) => task.thread_id === selected);
        if (previous) patch.tasks = [...tasks, previous];
      }
      patch.projects = payload.projects ?? [];
      patch.metrics = payload.metrics ?? null;
      if (!force && before.initialSettled && state.current.notificationsEnabled) {
        const previous = new Map(before.tasks.map((item) => [item.thread_id, item]));
        for (const task of tasks) {
          const last = previous.get(task.thread_id);
          const stalled = task.status === "running" && task.stalled && !last?.stalled;
          if (last?.status !== "running" || (!stalled && !["idle", "aborted", "stale"].includes(task.status))) continue;
          const label = stalled ? t("疑似等待确认") : task.status === "idle" ? t("任务完成") : statusLabel(task.status);
          void callTool("app_notify", {
            title: `Codex ${label}`,
            body: taskDisplayTitle(task),
            event_key: JSON.stringify([task.thread_id, task.last_turn_id || task.mtime, task.status, Boolean(task.stalled)]),
          }).catch(() => {});
        }
      }
    }
    patch.defaultCwd = payload.default_cwd || payload.cwd || before.defaultCwd || payload.projects?.[0]?.cwd || payload.tasks?.[0]?.cwd || "";
    update(patch);

    const tid = state.current.selectedId;
    if (tid?.startsWith("spawn-") && patch.tasks && !patch.tasks.some((item) => item.thread_id === tid)) {
      const replacement = patch.tasks.find((item) => !item.thread_id.startsWith("spawn-") && item.local_id === tid);
      if (replacement) {
        const text = drafts.current.get(tid);
        const runtime = runtimeDrafts.current.get(tid);
        if (text !== undefined) drafts.current.set(replacement.thread_id, text);
        if (runtime !== undefined) runtimeDrafts.current.set(replacement.thread_id, runtime);
        drafts.current.delete(tid);
        runtimeDrafts.current.delete(tid);
        selectThread(replacement.thread_id, before.detailTab);
        return true;
      }
    }
    return false;
  }

  function applyInitialPayload(payload?: BoardPayload) {
    if (!payload) return;
    applyBoardPayload(payload);
    if (payload.focus_thread) {
      update({ viewMode: "tasks" });
      selectThread(payload.focus_thread);
    }
  }

  const doctorReq = useRef({ seq: 0, running: false, done: false, manual: false });

  async function maybeFetchDoctor(force = false, manual = false) {
    if (doctorReq.current.running || (!force && doctorReq.current.done)) return;
    const seq = ++doctorReq.current.seq;
    doctorReq.current.running = true;
    if (manual) {
      doctorReq.current.manual = true;
      update({ doctorLoading: true });
    }
    try {
      const report = await callTool<BoardController["doctor"]>("app_doctor");
      if (appRef.current && seq === doctorReq.current.seq && report) {
        doctorReq.current.done = true;
        update({ doctor: report });
      }
    } catch (error) {
      if (manual) notifyToast(t("环境自检失败：{error}", { error: errorText(error) }), true);
    } finally {
      if (seq === doctorReq.current.seq) {
        doctorReq.current.running = false;
        if (manual) update({ doctorLoading: false });
      }
    }
  }

  async function runDoctor() {
    await maybeFetchDoctor(true, true);
  }

  async function refreshList(force = false) {
    if (!force && document.hidden) return;
    const refresh = listRefresh.current;
    if (refresh.running) {
      if (force) refresh.forcePending = true;
      return;
    }
    refresh.running = true;
    try {
      const payload = await callTool<BoardPayload>("app_list_tasks", { limit: 150 });
      if (!payload) throw new Error(t("暂无会话"));
      const previousTasks = state.current.tasks;
      const migrated = applyBoardPayload(payload, force);
      if ((payload.tasks?.length === 0 || payload.error) && !payload.doctor) {
        void maybeFetchDoctor(force);
      }
      const { selectedId, detail, detailLoading, detailTab } = state.current;
      if (migrated || !selectedId || (!force && detailLoading)) return;
      const current = payload.tasks?.find((task) => task.thread_id === selectedId);
      let changed = false;
      if (current) {
        const revision = listRevision(current);
        const previous = selectedListRevision.current;
        if (previous !== null) {
          changed = revision !== previous;
        } else {
          const earlier = previousTasks.find((task) => task.thread_id === selectedId);
          changed = (earlier !== undefined && listRevision(earlier) !== revision) ||
            (detail !== null && detailRevision(current) !== detailRevision(detail));
        }
        selectedListRevision.current = revision;
      }
      if (force || changed || current?.status === "running" || detail?.status === "running") {
        await loadDetail(selectedId, { silent: !force, refreshDiffs: force && detailTab === "files", refreshGit: force });
      }
    } catch (error) {
      update({ initialSettled: true, listError: errorText(error) });
    } finally {
      refresh.running = false;
      if (refresh.forcePending) {
        refresh.forcePending = false;
        void refreshList(true);
      }
    }
  }

  async function refreshArchived() {
    if (state.current.archivedLoading) return;
    update({ archivedLoading: true, archivedError: null });
    try {
      const payload = await callTool<{ tasks: TaskItem[] }>("app_list_archived", { limit: 60 });
      update({ archivedTasks: payload?.tasks ?? [] });
    } catch (error) {
      update({ archivedError: errorText(error) });
    } finally {
      update({ archivedLoading: false });
    }
  }

  async function loadDetail(
    tid: string,
    { silent = false, refreshDiffs = false, refreshGit = refreshDiffs }: { silent?: boolean; refreshDiffs?: boolean; refreshGit?: boolean } = {},
  ) {
    if (tid.startsWith("spawn-") || tid !== state.current.selectedId) return;
    const seq = ++detailSeq.current;
    if (!silent && !state.current.detail) update({ detailLoading: true, detailError: null });
    try {
      const detail = await callTool<ThreadDetail>("app_get_timeline", {
        thread_id: tid, limit: 80, ...(refreshGit ? { refresh_git: true } : {}),
      });
      if (seq !== detailSeq.current || state.current.selectedId !== tid) return;
      if (!detail) throw new Error(t("暂无对话记录。"));
      const resolvedId = detail.thread_id || tid;
      const { tasks, archivedTasks, detail: previousDetail } = state.current;
      const previousFiles = new Map(previousDetail?.changed_files?.map((file) => [file.rel, file]));
      const patch: Partial<typeof initialState> = { detail, detailError: null };
      if (resolvedId !== tid && state.current.selectedId === tid) {
        patch.selectedId = resolvedId;
        const text = drafts.current.get(tid);
        const runtime = runtimeDrafts.current.get(tid);
        if (text !== undefined && !drafts.current.has(resolvedId)) drafts.current.set(resolvedId, text);
        if (runtime !== undefined && !runtimeDrafts.current.has(resolvedId)) runtimeDrafts.current.set(resolvedId, runtime);
        drafts.current.delete(tid);
        runtimeDrafts.current.delete(tid);
        const finalRuntime = runtimeDrafts.current.get(resolvedId);
        patch.draftText = drafts.current.get(resolvedId) ?? "";
        patch.draftModel = finalRuntime?.model ?? "";
        patch.draftEffort = finalRuntime?.effort ?? "";
      }
      if (!tasks.some((task) => task.thread_id === resolvedId) && !archivedTasks.some((task) => task.thread_id === resolvedId)) {
        if (detail.archived) patch.archivedTasks = [...archivedTasks, detail];
        else patch.tasks = [...tasks, detail];
      }
      update(patch);
      for (const file of detail.changed_files ?? []) {
        const key = `${resolvedId}::${file.rel}`;
        const previous = previousFiles.get(file.rel);
        const changed = !previous || previous.code !== file.code || previous.added !== file.added || previous.deleted !== file.deleted;
        if ((refreshDiffs || changed) && (state.current.diffs[key] || state.current.diffErrors[key])) {
          void loadDiff(resolvedId, file.rel, true);
        }
      }
    } catch (error) {
      if (seq === detailSeq.current && state.current.selectedId === tid && (!silent || !state.current.detail)) {
        update({ detailError: errorText(error) });
      }
    } finally {
      if (
        seq === detailSeq.current
        && (state.current.selectedId === tid || state.current.selectedId === state.current.detail?.thread_id)
        && state.current.detailLoading
      ) {
        update({ detailLoading: false });
      }
    }
  }

  async function refreshDetail(tid = state.current.selectedId ?? undefined) {
    if (tid) await loadDetail(tid, { refreshDiffs: true });
  }

  async function loadDiff(tid: string, rel: string, silent = false) {
    const key = `${tid}::${rel}`;
    if (state.current.diffLoading[key]) return;
    const errors = { ...state.current.diffErrors };
    delete errors[key];
    update({ diffErrors: errors, diffLoading: { ...state.current.diffLoading, [key]: true } });

    const run = async () => {
      try {
        const diff = await callTool<Diff>("app_get_diff", { thread_id: tid, file: rel });
        update({ diffs: { ...state.current.diffs, [key]: diff ?? { diff: "", truncated: false } } });
      } catch (error) {
        if (!silent || !state.current.diffs[key]) update({ diffErrors: { ...state.current.diffErrors, [key]: errorText(error) } });
      } finally {
        setBusy("diffLoading", key, false);
        diffQueue.current.active = Math.max(0, diffQueue.current.active - 1);
        const next = diffQueue.current.tasks.shift();
        if (next) next();
      }
    };

    if (diffQueue.current.active >= 2) {
      await new Promise<void>((resolve) => {
        diffQueue.current.tasks.push(() => {
          diffQueue.current.active += 1;
          void run().finally(resolve);
        });
      });
    } else {
      diffQueue.current.active += 1;
      await run();
    }
  }

  async function sendGuidance(tid: string, text: string): Promise<boolean> {
    const message = text.trim();
    if (!message || state.current.sending) return false;
    const task = taskFor(tid);
    const runtime = task && originKind(task) === "headless" ? runtimeDrafts.current.get(tid) : undefined;
    const model = runtime?.model.trim();
    const effort = runtime?.effort.trim();
    update({ sending: true });
    try {
      const res = await callTool<{ model_note?: string; override_applied?: boolean; model_note_code?: string }>("app_send_guidance", {
        thread_id: tid, message, resume: true,
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      });
      if (drafts.current.get(tid) === text) {
        drafts.current.delete(tid);
        if (state.current.selectedId === tid) update({ draftText: "" });
      }
      const requestedOverride = Boolean(model || effort);
      const overrideNotApplied = requestedOverride && (
        res?.model_note_code === "queued_override_not_applied" || res?.override_applied === false
      );
      notifyToast(overrideNotApplied
        ? t("当前会话运行中，指令已排队（模型/思考强度切换未应用）。")
        : res?.model_note?.trim() || t("已发送指导"));
      void refreshList(true);
      return true;
    } catch (error) {
      notifyToast(t("发送失败: {error}", { error: errorText(error) }), true);
      return false;
    } finally {
      update({ sending: false });
    }
  }

  async function stopThread(tid: string) {
    if (state.current.stopping[tid]) return;
    setBusy("stopping", tid, true);
    try {
      await callTool("app_stop_task", { thread_id: tid });
      notifyToast(t("已请求停止"));
      await refreshList(true);
    } catch (error) {
      notifyToast(t("停止失败: {error}", { error: errorText(error) }), true);
    } finally {
      setBusy("stopping", tid, false);
    }
  }

  async function handoffThread(tid: string): Promise<ActionResult> {
    if (state.current.handingOff[tid]) return { ok: false };
    setBusy("handingOff", tid, true);
    try {
      const task = await callTool<SpawnedTask>("app_handoff_task", { thread_id: tid });
      if (task?.local_id) selectSpawn(task);
      notifyToast(t("已开启接力会话"));
      await refreshList(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: t("接力失败: {error}", { error: errorText(error) }) };
    } finally {
      setBusy("handingOff", tid, false);
    }
  }

  async function archiveThread(tid: string) {
    try {
      await callTool("app_archive_task", { thread_id: tid });
      drafts.current.delete(tid);
      runtimeDrafts.current.delete(tid);
      update({ tasks: state.current.tasks.filter((task) => task.thread_id !== tid) });
      if (state.current.selectedId === tid) selectThread(null);
      notifyToast(t("已归档会话"));
      await refreshList(true);
    } catch (error) {
      notifyToast(t("归档失败: {error}", { error: errorText(error) }), true);
    }
  }

  async function unarchiveThread(tid: string) {
    if (state.current.restoring[tid]) return;
    setBusy("restoring", tid, true);
    try {
      await callTool("app_unarchive_task", { thread_id: tid });
      update({ archivedTasks: state.current.archivedTasks.filter((task) => task.thread_id !== tid) });
      notifyToast(t("已恢复会话"));
      await Promise.all([refreshList(true), state.current.filter === "archived" ? refreshArchived() : undefined]);
    } catch (error) {
      notifyToast(t("恢复失败: {error}", { error: errorText(error) }), true);
    } finally {
      setBusy("restoring", tid, false);
    }
  }

  async function deleteThread(tid: string): Promise<ActionResult> {
    try {
      await callTool("app_delete_task", { thread_id: tid });
      drafts.current.delete(tid);
      runtimeDrafts.current.delete(tid);
      update({
        tasks: state.current.tasks.filter((task) => task.thread_id !== tid && task.local_id !== tid),
        archivedTasks: state.current.archivedTasks.filter((task) => task.thread_id !== tid && task.local_id !== tid),
      });
      if (state.current.selectedId === tid) selectThread(null);
      notifyToast(t("已永久删除会话"));
      await Promise.all([refreshList(true), state.current.filter === "archived" ? refreshArchived() : undefined]);
      return { ok: true };
    } catch (error) {
      const msg = errorText(error);
      notifyToast(t("删除失败: {error}", { error: msg }), true);
      return { ok: false, error: msg };
    }
  }

  async function setThreadRole(tid: string, role: WorkerRole) {
    try {
      const res = await callTool<{ role_label?: string }>("app_set_role", { thread_id: tid, role });
      const role_label = res?.role_label || ROLE_META[role].label;
      const { detail, tasks, archivedTasks } = state.current;
      const withRole = (task: TaskItem) => task.thread_id === tid ? { ...task, role, role_label } : task;
      update({
        tasks: tasks.map(withRole), archivedTasks: archivedTasks.map(withRole),
        detail: detail?.thread_id === tid ? { ...detail, role, role_label } : detail,
      });
      notifyToast(t("已切换为「{role}」", { role: t(ROLE_META[role].label) }));
    } catch (error) {
      notifyToast(t("更新角色失败: {error}", { error: errorText(error) }), true);
    }
  }

  async function cleanFolderHistory(cwd: string): Promise<ActionResult> {
    if (state.current.cleaning[cwd]) return { ok: false };
    setBusy("cleaning", cwd, true);
    try {
      const res = await callTool<{ archived_count: number; archived_ids: string[]; failed_ids?: string[] }>("app_archive_folder_history", { cwd, keep_recent: 3 });
      const archived = new Set(res?.archived_ids);
      for (const tid of archived) {
        drafts.current.delete(tid);
        runtimeDrafts.current.delete(tid);
      }
      const tid = state.current.selectedId;
      if (tid && archived.has(tid)) selectThread(null);
      const archivedCount = res?.archived_count ?? 0;
      const failedCount = res?.failed_ids?.length ?? 0;
      if (archivedCount > 0) await refreshList(true);
      if (failedCount > 0) {
        return {
          ok: false,
          error: archivedCount > 0
            ? t("已归档 {count} 条，但有 {failed} 条归档失败", { count: archivedCount, failed: failedCount })
            : t("清理失败：{failed} 条旧会话归档失败", { failed: failedCount }),
        };
      }
      notifyToast(t("已归档 {count} 条旧会话", { count: archivedCount }));
      if (archivedCount === 0) await refreshList(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: t("清理失败: {error}", { error: errorText(error) }) };
    } finally {
      setBusy("cleaning", cwd, false);
    }
  }

  async function spawnTask(input: SpawnTaskInput): Promise<ActionResult> {
    if (state.current.spawning) return { ok: false };
    const cwd = input.cwd.trim();
    const message = input.message.trim();
    if (!cwd || !message) {
      return { ok: false, error: t("请选择项目目录并输入任务描述") };
    }
    const files = input.allowedFiles?.map((file) => file.trim()).filter(Boolean);
    if (files?.length === 0) {
      return { ok: false, error: t("请填写允许修改的文件") };
    }
    update({ spawning: true });
    try {
      const task = await callTool<SpawnedTask>("app_spawn_task", {
        cwd, label: input.label?.trim() || undefined, role: input.role, sandbox: input.sandbox, worktree: input.worktree,
        model: input.model?.trim() || undefined, effort: input.effort?.trim() || undefined, allowed_files: files,
        message: files?.length ? `${message}\n\n约束：仅允许修改这些文件：\n${files.join("\n")}\n不要执行 git commit。` : message,
      });
      if (task?.local_id) selectSpawn(task);
      notifyToast(t("已派出新任务"));
      void refreshList(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: t("启动失败: {error}", { error: errorText(error) }) };
    } finally {
      update({ spawning: false });
    }
  }

  async function loadArenaDetails(arena: BoardController["arenas"][number]) {
    const seq = ++arenaDetailSeq.current;
    const outcomes = await Promise.all(arena.candidates.map(async ({ thread_id: tid }) => {
      if (!tid) return null;
      try {
        const detail = await callTool<ThreadDetail>("app_get_timeline", { thread_id: tid, limit: 60 });
        return detail ? { tid, detail } : { tid, error: t("暂无对话记录。") };
      } catch (error) {
        return { tid, error: errorText(error) };
      }
    }));
    if (seq !== arenaDetailSeq.current) return;
    const arenaDetails = { ...state.current.arenaDetails };
    const arenaDetailErrors = { ...state.current.arenaDetailErrors };
    for (const result of outcomes) {
      if (!result) continue;
      if (result.detail) {
        arenaDetails[result.tid] = result.detail;
        delete arenaDetailErrors[result.tid];
      } else {
        arenaDetailErrors[result.tid] = result.error;
      }
    }
    update({ arenaDetails, arenaDetailErrors });
  }

  async function refreshArenas(force = true) {
    const refresh = arenaRefresh.current;
    if (!force && refresh.running) return;
    const seq = ++refresh.seq;
    refresh.running = true;
    update({ arenaLoading: state.current.arenas.length === 0, arenaError: "" });
    try {
      const res = await callTool<{ arenas: BoardController["arenas"] }>("app_list_arenas");
      if (seq !== refresh.seq) return;
      const arenas = res?.arenas ?? [];
      const arena = arenas.find((item) => item.arena_id === state.current.selectedArenaId) ?? arenas[0];
      update({ arenas, selectedArenaId: arena?.arena_id ?? "" });
      if (arena) await loadArenaDetails(arena);
    } catch (error) {
      if (seq === refresh.seq) update({ arenaError: errorText(error) });
    } finally {
      if (seq === refresh.seq) {
        refresh.running = false;
        update({ arenaLoading: false });
      }
    }
  }

  async function spawnArena(input: SpawnArenaInput): Promise<ActionResult> {
    if (state.current.arenaSpawning) return { ok: false };
    const cwd = input.cwd.trim(), title = input.title.trim(), prompt = input.prompt.trim();
    if (!cwd || !title || !prompt) {
      return { ok: false, error: t("请填写目录、标题和公共指令") };
    }
    update({ arenaSpawning: true });
    try {
      const res = await callTool<{ arena_id: string }>("app_arena_spawn", {
        cwd, title, prompt, role_a: input.roleA, role_b: input.roleB,
        model_a: input.modelA?.trim() || undefined, model_b: input.modelB?.trim() || undefined,
        effort_a: input.effortA || undefined, effort_b: input.effortB || undefined,
        note_a: input.noteA?.trim() || undefined, note_b: input.noteB?.trim() || undefined,
      });
      update({ selectedArenaId: res?.arena_id ?? "", viewMode: "arena" });
      notifyToast(t("双路擂台已启动"));
      void refreshArenas();
      void refreshList(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: t("启动擂台失败：{error}", { error: errorText(error) }) };
    } finally {
      update({ arenaSpawning: false });
    }
  }

  async function resolveArena(arenaId: string, act: "a" | "b" | "discard"): Promise<ActionResult> {
    if (state.current.arenaResolving) return { ok: false };
    update({ arenaResolving: true });
    try {
      const res = await callTool<{
        status: string;
        conflicts?: string[];
        cleaned?: boolean;
        cleanup_errors?: string[];
        remaining_worktrees?: string[];
        remaining_branches?: string[];
      }>("app_arena_resolve", {
        arena_id: arenaId, action: act === "discard" ? "discard" : act === "a" ? "adopt_a" : "adopt_b",
      });
      await refreshArenas();
      void refreshList(true);
      if (res?.status === "conflict") {
        return { ok: false, error: t("合并冲突：{files}", { files: res.conflicts?.join(", ") ?? "" }) };
      }
      if (act !== "discard" && res?.cleaned === false) {
        const remaining = [...(res.remaining_worktrees ?? []), ...(res.remaining_branches ?? [])];
        const parts = [
          remaining.length ? t("残留项：{items}", { items: remaining.join(", ") }) : "",
          ...(res.cleanup_errors ?? []),
        ].filter(Boolean);
        notifyToast(t("已合并所选路线，但清理失败：{detail}", { detail: parts.join(" · ") || t("部分临时工作树或分支未清理") }), true);
        return { ok: true };
      }
      notifyToast(t(act === "discard" ? "擂台已清理" : "已合并所选路线"));
      return { ok: true };
    } catch (error) {
      return { ok: false, error: t("擂台操作失败：{error}", { error: errorText(error) }) };
    } finally {
      update({ arenaResolving: false });
    }
  }

  async function sendToGemini(prompt: string, { newConversation = false } = {}) {
    try {
      const payload: Record<string, unknown> = { role: "user", content: [{ type: "text", text: prompt }] };
      if (newConversation) {
        payload._meta = { "com.google.antigravity/message": { target: "new" } };
      }
      const res = await getApp().sendMessage(payload as Parameters<App["sendMessage"]>[0]);
      if (res?.isError) throw new Error(t("失败"));
      notifyToast(t(newConversation ? "已在新 Gemini 对话发起审阅" : "已发送到 Gemini"));
    } catch (error) {
      notifyToast(t("发送失败：{error}", { error: errorText(error) }), true);
    }
  }

  async function reviewInNewGeminiChat(detail: ThreadDetail) {
    if (!state.current.canMessageHost) return;
    const files = (detail.changed_files ?? []).slice(0, 12).map((file) => `${file.code} ${file.rel}`).join("\n");
    await sendToGemini([
      `请独立审阅 Codex 会话「${taskDisplayTitle(detail)}」(${detail.thread_id})：`,
      `- 目录：${detail.cwd}`,
      `- 状态：${statusLabel(detail.status)} · ${runtimeSummary(detail) || t("默认模型")}`,
      files ? `- 未提交改动：\n${files}` : "- 未提交改动：无",
      detail.last_reply && `- 最新回复：\n${detail.last_reply.slice(0, 1200)}`,
    ].filter(Boolean).join("\n"), { newConversation: true });
  }

  async function attachToGemini(detail: ThreadDetail, singleRel?: string) {
    if (!state.current.canUpdateContext) return;
    try {
      const title = taskDisplayTitle(detail);
      let text = [
        `Codex 会话「${title}」(${detail.thread_id})`,
        `目录：${detail.cwd}`,
        `状态：${statusLabel(detail.status)} · ${runtimeSummary(detail) || t("默认模型")}`,
        detail.last_reply ? `最新回复：\n${detail.last_reply.slice(0, 2000)}` : "",
      ].filter(Boolean).join("\n");
      let label = `Codex: ${title.slice(0, 24)}`;
      if (singleRel) {
        const res = await callTool<Diff>("app_get_diff", { thread_id: detail.thread_id, file: singleRel });
        if (res?.diff) {
          text = `Codex Diff (${singleRel} · ${detail.thread_id}):\n\n\`\`\`diff\n${res.diff}\n\`\`\``;
          label = `Diff: ${singleRel.split(/[\\/]/).pop()}`;
        }
      }
      await getApp().updateModelContext({
        content: [{
          type: "text",
          text,
          _meta: { "com.google.antigravity/ui": { label } },
        } as unknown as { type: "text"; text: string }],
      });
      notifyToast(t("已附加到 Gemini 输入框"));
    } catch (error) {
      notifyToast(t("发送失败：{error}", { error: errorText(error) }), true);
    }
  }

  async function forkThread(tid: string): Promise<ActionResult> {
    if (state.current.forking[tid]) return { ok: false };
    setBusy("forking", tid, true);
    try {
      const res = await callTool<{ thread_id: string }>("app_fork_task", { thread_id: tid });
      notifyToast(t("已分叉新会话（保留缓存）"));
      await refreshList(true);
      if (res?.thread_id) selectThread(res.thread_id);
      return { ok: true };
    } catch (error) {
      const msg = errorText(error);
      notifyToast(t("分叉失败：{error}", { error: msg }), true);
      return { ok: false, error: msg };
    } finally {
      setBusy("forking", tid, false);
    }
  }

  async function compactThread(tid: string): Promise<ActionResult> {
    if (state.current.compacting[tid]) return { ok: false };
    setBusy("compacting", tid, true);
    try {
      await callTool("app_compact_task", { thread_id: tid });
      notifyToast(t("已触发原生上下文压缩"));
      void refreshList(true);
      return { ok: true };
    } catch (error) {
      const msg = errorText(error);
      notifyToast(t("压缩失败：{error}", { error: msg }), true);
      return { ok: false, error: msg };
    } finally {
      setBusy("compacting", tid, false);
    }
  }

  async function startCodeReview(cwd: string): Promise<ActionResult> {
    const target = cwd.trim() || state.current.defaultCwd;
    if (!target || state.current.reviewStarting) return { ok: false };
    update({ reviewStarting: true });
    try {
      const res = await callTool<{ thread_id: string }>("app_review_start", { cwd: target, mode: "uncommitted" });
      notifyToast(t("已发起原生代码审查"));
      await refreshList(true);
      if (res?.thread_id) selectThread(res.thread_id);
      return { ok: true };
    } catch (error) {
      const msg = errorText(error);
      notifyToast(t("发起审查失败：{error}", { error: msg }), true);
      return { ok: false, error: msg };
    } finally {
      update({ reviewStarting: false });
    }
  }

  async function respondApproval(requestId: string, decision: "accept" | "acceptForSession" | "decline") {
    if (state.current.respondingApproval[requestId]) return;
    setBusy("respondingApproval", requestId, true);
    try {
      await callTool("app_respond_approval", { request_id: requestId, decision });
      update({ pendingApprovals: state.current.pendingApprovals.filter((a) => a.request_id !== requestId) });
      notifyToast(t("已提交审批决策"));
      void refreshList(true);
    } catch (error) {
      notifyToast(t("审批失败：{error}", { error: errorText(error) }), true);
    } finally {
      setBusy("respondingApproval", requestId, false);
    }
  }

  async function reconnectHost() {
    if (reconnectFn.current) await reconnectFn.current();
  }

  async function judgeArena(arenaId: string) {
    const { arenas, arenaDetails, canMessageHost, arenaJudging } = state.current;
    const arena = arenas.find((item) => item.arena_id === arenaId);
    if (!arena || !canMessageHost || arenaJudging) return;
    update({ arenaJudging: true });
    try {
      const lanes = arena.candidates.map((candidate, index) => {
        const detail = candidate.thread_id ? arenaDetails[candidate.thread_id] : undefined;
        const events = [...(detail?.timeline ?? [])].reverse();
        const elapsed = events.find((ev) => (ev.kind === "turn_done" || ev.kind === "complete") && ev.duration_ms != null)?.duration_ms;
        const test = events.find((ev) => ev.kind === "tool" && /(?:\b(?:pytest|vitest|jest|test|tests|tsc|typecheck)\b|测试|单测)/i.test(`${ev.title} ${ev.detail}`));
        const testOutput = test && (test.output || test.detail || test.title).slice(-1200);
        const alert = detail?.guard_alert ?? candidate.guard_alert;
        return [
          t(index === 0 ? "A 路" : "B 路"),
          candidate.thread_id,
          runtimeSummary(detail?.model ? detail : candidate),
          t(ROLE_META[candidate.role || "dev"]?.label || "开发"),
          candidate.note,
          `${statusLabel(candidate.status || "idle")} · ${formatDuration(elapsed) || "—"}`,
          `${t("改动 {count} 文件", { count: candidate.changed_count })} (+${candidate.added ?? "—"} / -${candidate.deleted ?? "—"})`,
          `${t("测试输出")}: ${testOutput || t("暂无测试输出")}`,
          alert && `${alert.title}: ${alert.detail}`,
          detail?.last_reply || candidate.last_reply_preview || t("等待结论..."),
        ].filter(Boolean).join("\n");
      });
      await sendToGemini([
        t("请对比两路实现，分析测试、耗时、改动与结论，推荐应采纳的路线及理由。"), arena.title, arena.repo_cwd, ...lanes,
      ].join("\n\n"));
    } finally {
      update({ arenaJudging: false });
    }
  }

  async function askGeminiReview(detail: ThreadDetail) {
    if (!state.current.canMessageHost) return;
    const files = (detail.changed_files ?? []).slice(0, 12).map((file) => `${file.code} ${file.rel}`).join("\n");
    await sendToGemini([
      `请帮我审阅 Codex 会话「${taskDisplayTitle(detail)}」(${detail.thread_id})：`,
      `- 目录：${detail.cwd}`,
      `- 状态：${statusLabel(detail.status)} · ${runtimeSummary(detail) || t("默认模型")}`,
      files ? `- 未提交改动：\n${files}` : "- 未提交改动：无",
      detail.last_reply && `- 最新回复：\n${detail.last_reply.slice(0, 800)}`,
    ].filter(Boolean).join("\n"));
  }

  async function askGuardIntervention(task: TaskItem) {
    const { thread_id: tid, guard_alert: alert } = task;
    if (!state.current.canMessageHost || !alert || state.current.guardBusy[tid]) return;
    setBusy("guardBusy", tid, true);
    try {
      await sendToGemini([
        t("请介入 Shadow Guard 预警并决定是否停止或换思路。"),
        `${taskDisplayTitle(task)} (${tid})`, `${alert.title}: ${alert.detail}`,
      ].join("\n\n"));
    } finally {
      setBusy("guardBusy", tid, false);
    }
  }

  async function sendDiffReview(detail: ThreadDetail, singleRel?: string) {
    const tid = detail.thread_id;
    const key = singleRel ? `${tid}::${singleRel}` : tid;
    if (!state.current.canMessageHost || state.current.reviewingDiff[key]) return;
    setBusy("reviewingDiff", key, true);
    try {
      const res = await callTool<Diff>("app_get_diff", { thread_id: tid, ...(singleRel ? { file: singleRel } : {}) });
      if (!res?.diff) { notifyToast(t("暂无文本 Diff")); return; }
      await sendToGemini(`请 Code Review Codex 会话「${taskDisplayTitle(detail)}」的 Git Diff${singleRel ? `（${singleRel}）` : ""}：\n\n\`\`\`diff\n${res.diff}\n\`\`\``);
    } catch (error) {
      notifyToast(t("发送失败：{error}", { error: errorText(error) }), true);
    } finally {
      setBusy("reviewingDiff", key, false);
    }
  }

  async function openFileInPane(uri: string) {
    try {
      const res = await getApp().request(
        { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri } },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      if (res.isError) notifyToast(t("当前视图不支持打开该文件"), true);
    } catch {
      notifyToast(t("当前视图不支持打开该文件"), true);
    }
  }

  async function openExternalLink(url: string) {
    try {
      const res = await getApp().openLink({ url });
      if (res.isError) notifyToast(t("发送失败：{error}", { error: url }), true);
    } catch (error) {
      notifyToast(t("发送失败：{error}", { error: errorText(error) }), true);
    }
  }

  async function savePrefs(patch: Partial<BoardPrefs>): Promise<ActionResult> {
    if (prefs.current.saving) return { ok: false };
    prefs.current.saving = true;
    const previous = state.current.prefs;
    const optimistic: BoardPrefs = { ...previous, ...patch };
    if (patch.default_model !== undefined && patch.default_effort === undefined && optimistic.default_effort) {
      const allowed = getEffortsForModel(optimistic.default_model, state.current.modelCatalog.default_model);
      if (!allowed.includes(optimistic.default_effort)) optimistic.default_effort = "";
    }
    prefs.current.override = optimistic.locale_override;
    prefs.current.themeOverride = optimistic.theme_override;
    update({ prefs: optimistic, notificationsEnabled: optimistic.notifications_enabled, savingPrefs: true });
    syncLocale();
    syncTheme();
    try {
      const saved = await callTool<Prefs>("app_set_prefs", patch);
      prefs.current.saving = false;
      if (saved) applyPrefsPayload(saved);
      return { ok: true };
    } catch (error) {
      prefs.current.saving = false;
      prefs.current.override = previous.locale_override;
      prefs.current.themeOverride = previous.theme_override;
      update({ prefs: previous, notificationsEnabled: previous.notifications_enabled });
      syncLocale();
      syncTheme();
      const msg = errorText(error);
      notifyToast(t("保存设置失败：{error}", { error: msg }), true);
      return { ok: false, error: msg };
    } finally {
      prefs.current.saving = false;
      update({ savingPrefs: false });
    }
  }

  async function toggleNotifications() {
    const previous = state.current.notificationsEnabled;
    const res = await savePrefs({ notifications_enabled: !previous });
    if (res.ok) notifyToast(t(previous ? "桌面通知已静音" : "已开启桌面通知"));
  }

  async function toggleLocale() {
    const next = state.current.locale === "en" ? "zh-CN" : "en";
    await savePrefs({ locale_override: next });
  }

  async function checkUpdate(force = false, silent = false): Promise<UpdateStatus | null> {
    if (state.current.checkingUpdate) return state.current.updateStatus;
    update({ checkingUpdate: true });
    try {
      const status = await callTool<UpdateStatus>("app_check_update", { force });
      if (status) {
        update({ updateStatus: status });
        if (!silent && status.error) {
          notifyToast(t("检查更新失败：{error}", { error: status.error }), true);
        }
        return status;
      }
      return null;
    } catch (error) {
      const msg = errorText(error);
      if (!silent) notifyToast(t("检查更新失败：{error}", { error: msg }), true);
      return null;
    } finally {
      update({ checkingUpdate: false });
    }
  }

  async function applyUpdate(): Promise<ActionResult> {
    if (state.current.applyingUpdate) return { ok: false };
    update({ applyingUpdate: true });
    try {
      const target_version = state.current.updateStatus?.latest_version || undefined;
      const res = await callTool<{
        ok: boolean;
        already_up_to_date?: boolean;
        to_version?: string;
        restart_required?: boolean;
        status?: UpdateStatus;
      }>("app_apply_update", target_version ? { target_version } : {});
      if (res?.status) {
        update({ updateStatus: res.status });
      }
      if (res?.already_up_to_date) {
        notifyToast(t("当前已是最新版本"));
        return { ok: true };
      }
      notifyToast(t("已升级至 v{version}，请在插件页关闭再重开本插件生效", { version: res?.to_version || target_version || "" }));
      return { ok: true };
    } catch (error) {
      const msg = errorText(error);
      notifyToast(t("升级失败：{error}", { error: msg }), true);
      // Sync latest cached version if GitHub published a newer release mid-flight
      void checkUpdate(false, true);
      return { ok: false, error: msg };
    } finally {
      update({ applyingUpdate: false });
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      notifyToast(t("已复制"));
    } catch {
      notifyToast(t("剪贴板不可用"), true);
    }
  }

  useEffect(() => {
    const app = new App({ name: "Codex Tasks", version: UI_VERSION }, {});
    appRef.current = app;
    prefs.current.hostLocale = navigator.language;
    syncLocale();

    const applyHostCtx = (ctx: ReturnType<App["getHostContext"]>) => {
      if (!ctx) return;
      if (ctx.theme === "light" || ctx.theme === "dark") {
        prefs.current.hostTheme = ctx.theme;
        syncTheme();
      }
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
      if (typeof ctx.locale === "string") {
        prefs.current.hostLocale = ctx.locale;
        syncLocale();
      }
    };
    app.ontoolinput = () => {};
    app.ontoolresult = (result) => applyInitialPayload(result.structuredContent as BoardPayload | undefined);
    app.onhostcontextchanged = applyHostCtx;

    let connected = false;
    let disposed = false;
    let reconnectTimer: number | undefined;
    let reconnectAttempt = 0;

    const connectHost = async (isManual = false) => {
      if (disposed || appRef.current !== app) return;
      try {
        await app.connect();
        if (disposed || appRef.current !== app) return;
        applyHostCtx(app.getHostContext());
        const caps = app.getHostCapabilities();
        connected = true;
        reconnectAttempt = 0;
        update({
          connected: true,
          listError: null,
          canMessageHost: Boolean(caps?.message),
          canUpdateContext: Boolean(caps?.updateModelContext),
        });
        if (isManual) notifyToast(t("已重新连接看板服务"));
        const prefsPromise = prefs.current.loaded
          ? Promise.resolve()
          : callTool<Prefs>("app_get_prefs")
            .then((payload) => { if (appRef.current === app) applyPrefsPayload(payload); })
            .catch(() => {});
        await Promise.all([prefsPromise, refreshList(true)]);
        if (appRef.current === app) void checkUpdate(false, true);
      } catch (error) {
        if (disposed || appRef.current !== app) return;
        connected = false;
        const msg = errorText(error);
        update({ connected: false, initialSettled: true, listError: msg });
        if (isManual) notifyToast(t("连接失败：{error}", { error: msg }), true);
        if (reconnectAttempt < 4) {
          const delay = Math.min(10000, 1500 * Math.pow(2, reconnectAttempt++));
          window.clearTimeout(reconnectTimer);
          reconnectTimer = window.setTimeout(() => { void connectHost(false); }, delay);
        }
      }
    };
    reconnectFn.current = () => connectHost(true);
    void connectHost(false);

    const poll = window.setInterval(() => {
      if (!connected || document.hidden) return;
      void refreshList(false);
      if (state.current.viewMode === "arena") void refreshArenas(false);
    }, 2500);

    let livePolling = false;
    const livePoll = window.setInterval(() => {
      if (!connected || document.hidden || livePolling) return;
      const { selectedId, detail, viewMode } = state.current;
      if (viewMode !== "tasks" || !selectedId || detail?.status !== "running" || detail?.engine !== "app-server") return;
      livePolling = true;
      void callTool<{
        managed?: boolean;
        unchanged?: boolean;
        rev?: number;
        streaming_text?: string;
        live_tail?: string[];
        approvals?: PendingApproval[];
      }>("app_poll_live", { thread_id: selectedId, since_rev: liveRevRef.current })
        .then((snap) => {
          if (!snap?.managed || snap.unchanged || state.current.selectedId !== selectedId || !state.current.detail) return;
          liveRevRef.current = snap.rev ?? liveRevRef.current;
          update({
            detail: {
              ...state.current.detail,
              streaming_text: snap.streaming_text ?? state.current.detail.streaming_text,
              live_tail: snap.live_tail?.length ? snap.live_tail : state.current.detail.live_tail,
              pending_approvals: snap.approvals ?? state.current.detail.pending_approvals,
            },
          });
        })
        .catch(() => {})
        .finally(() => { livePolling = false; });
    }, 750);

    const ticker = window.setInterval(() => {
      const { tasks, arenas, nowTick } = state.current;
      if (tasks.some((task) => task.status === "running") || arenas.some((arena) => arena.status === "running")) {
        update({ nowTick: nowTick + 1 });
      }
    }, 1000);

    return () => {
      disposed = true;
      window.clearInterval(poll);
      window.clearInterval(livePoll);
      window.clearInterval(ticker);
      window.clearTimeout(toastTimer.current);
      window.clearTimeout(reconnectTimer);
      reconnectFn.current = null;
      detailSeq.current++;
      doctorReq.current.seq++;
      arenaDetailSeq.current++;
      arenaRefresh.current.seq++;
      arenaRefresh.current.running = false;
      appRef.current = null;
      void app.close().catch(() => {});
    };
  }, []);

  const actions = useMemo(() => ({
    setViewMode: (viewMode: BoardController["viewMode"]) => {
      update({ viewMode });
      if (viewMode === "arena") void refreshArenas();
    },
    selectThread,
    setDetailTab: (detailTab: BoardController["detailTab"]) => update({ detailTab }),
    setFilter: (filter: BoardController["filter"]) => {
      update({ filter });
      if (filter === "archived") void refreshArchived();
    },
    setSearch: (search: string) => update({ search }),
    setSelectedArenaId: (selectedArenaId: string) => {
      update({ selectedArenaId });
      const arena = state.current.arenas.find((item) => item.arena_id === selectedArenaId);
      if (arena) void loadArenaDetails(arena);
    },
    setDraftText,
    setDraftModel,
    setDraftEffort: (effort: string) => setRuntimeDraft(state.current.draftModel, effort),
    refreshList, refreshArchived, refreshDetail, refreshArenas, loadDiff,
    sendGuidance, stopThread, handoffThread, archiveThread, unarchiveThread, deleteThread, setThreadRole, cleanFolderHistory,
    spawnTask, spawnArena, resolveArena, judgeArena, askGeminiReview, reviewInNewGeminiChat, attachToGemini, askGuardIntervention, sendDiffReview,
    forkThread, compactThread, startCodeReview, respondApproval, reconnectHost,
    openFileInPane, openExternalLink, toggleNotifications, toggleLocale, savePrefs, runDoctor, checkUpdate, applyUpdate, copyText, notifyToast, getEffortsForModel,
  }), []);

  return { ...snapshot, ...actions };
}
