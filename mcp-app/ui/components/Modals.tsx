import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button, Checkbox, Combobox, Dialog, Input, Modal, SearchField, SegmentedControl, Select, Switch,
} from "glisse";
import { runtimeSummary, shortDirName, taskDisplayTitle } from "../helpers";
import { t, type LocaleOverride } from "../i18n";
import type { ActionResult, BoardController } from "../hooks/boardContract";
import { ROLE_META, type ThemeOverride, type WorkerRole } from "../types";

declare const __APP_VERSION__: string;
const UI_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.5.3";

export interface ConfirmState {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => Promise<ActionResult>;
}

interface ModalsProps {
  board: BoardController;
  spawnOpen: boolean;
  onSpawnOpenChange: (open: boolean) => void;
  arenaOpen: boolean;
  onArenaOpenChange: (open: boolean) => void;
  paletteOpen: boolean;
  onPaletteOpenChange: (open: boolean) => void;
  updateOpen: boolean;
  onUpdateOpenChange: (open: boolean) => void;
  settingsOpen: boolean;
  onSettingsOpenChange: (open: boolean) => void;
  confirm: ConfirmState | null;
  onCloseConfirm: () => void;
}

export function Modals({
  board,
  spawnOpen,
  onSpawnOpenChange,
  arenaOpen,
  onArenaOpenChange,
  paletteOpen,
  onPaletteOpenChange,
  updateOpen,
  onUpdateOpenChange,
  settingsOpen,
  onSettingsOpenChange,
  confirm,
  onCloseConfirm,
}: ModalsProps) {
  // Directory options shared by New Task & New Arena
  const dirOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (board.defaultCwd) map.set(board.defaultCwd, `${shortDirName(board.defaultCwd)} (${t("当前")})`);
    for (const p of board.projects) {
      if (p.cwd && p.cwd !== "(未指定目录)" && !map.has(p.cwd)) {
        map.set(p.cwd, shortDirName(p.cwd));
      }
    }
    return [
      ...Array.from(map.entries()).map(([value, label]) => ({ value, label })),
      { value: "__custom__", label: t("+ 手动输入目录...") },
    ];
  }, [board.defaultCwd, board.projects, board.locale]);

  const roleItems = useMemo(
    () => (Object.keys(ROLE_META) as WorkerRole[]).map((r) => ({ value: r, label: t(ROLE_META[r].label) })),
    [board.locale],
  );

  const modelItems = useMemo(
    () => board.modelCatalog.models.map((m) => ({ value: m.slug, label: m.display_name || m.slug })),
    [board.modelCatalog.models],
  );

  const effectiveDefaultModel = board.prefs.default_model || board.modelCatalog.default_model;

  const effortItemsFor = (slug: string) => {
    const list = board.getEffortsForModel(slug, effectiveDefaultModel);
    const prefEff = board.prefs.default_effort && list.includes(board.prefs.default_effort) ? board.prefs.default_effort : "";
    const effectiveEff = prefEff || board.modelCatalog.default_effort;
    const defLabel = effectiveEff
      ? t("默认 ({value})", { value: effectiveEff })
      : t("思考强度：默认");
    return [{ value: "", label: defLabel }, ...list.map((e) => ({ value: e, label: e }))];
  };

  const defaultSandboxForRole = (r: WorkerRole): "workspace-write" | "read-only" =>
    r === "research" || r === "review" ? "read-only" : board.prefs.default_sandbox;

  const modelItemsFor = (current: string) => {
    if (current.trim() && !modelItems.some((m) => m.value === current)) {
      return [...modelItems, { value: current, label: current }];
    }
    return modelItems;
  };

  // --- New Task Modal State ---
  const [spawnCwd, setSpawnCwd] = useState("");
  const [spawnCustomCwd, setSpawnCustomCwd] = useState("");
  const [spawnTitle, setSpawnTitle] = useState("");
  const [spawnMsg, setSpawnMsg] = useState("");
  const [spawnRole, setSpawnRole] = useState<WorkerRole>("dev");
  const [spawnModel, setSpawnModel] = useState("");
  const [spawnEffort, setSpawnEffort] = useState("");
  const [spawnSandbox, setSpawnSandbox] = useState<"workspace-write" | "read-only">("workspace-write");
  const [spawnWorktree, setSpawnWorktree] = useState(false);
  const [spawnScope, setSpawnScope] = useState(false);
  const [spawnFiles, setSpawnFiles] = useState("");
  const [spawnError, setSpawnError] = useState("");
  const spawnSessionRef = useRef(0);
  const spawnDraftSig = JSON.stringify([
    spawnCwd, spawnCustomCwd, spawnTitle, spawnMsg, spawnRole,
    spawnModel, spawnEffort, spawnSandbox, spawnWorktree, spawnScope, spawnFiles,
  ]);
  const latestSpawnDraftRef = useRef(spawnDraftSig);
  latestSpawnDraftRef.current = spawnDraftSig;

  // Separate error/session reset from defaultCwd init so 2.5s polling never clears form errors
  const prevSpawnOpenRef = useRef(false);
  useEffect(() => {
    spawnSessionRef.current += 1;
    if (spawnOpen && !prevSpawnOpenRef.current) {
      setSpawnError("");
      setSpawnSandbox(defaultSandboxForRole(spawnRole));
      setSpawnWorktree(board.prefs.default_worktree);
    }
    prevSpawnOpenRef.current = spawnOpen;
  }, [spawnOpen, spawnRole, board.prefs.default_sandbox, board.prefs.default_worktree]);

  useEffect(() => {
    if (spawnOpen && !spawnCwd) {
      setSpawnCwd(board.defaultCwd || dirOptions[0]?.value || "__custom__");
    }
  }, [spawnOpen, board.defaultCwd, dirOptions, spawnCwd]);

  const effectiveSpawnModel = spawnModel.trim();
  const spawnEffortItems = useMemo(() => effortItemsFor(effectiveSpawnModel), [effectiveSpawnModel, board.modelCatalog, board.prefs.default_model, board.prefs.default_effort, board.locale]);

  const updateSpawnModel = (next: string) => {
    setSpawnModel(next);
    const allowed = board.getEffortsForModel(next.trim());
    if (spawnEffort && !allowed.includes(spawnEffort)) {
      setSpawnEffort("");
    }
  };

  const handleSubmitSpawn = async () => {
    const cwd = spawnCwd === "__custom__" ? spawnCustomCwd.trim() : spawnCwd.trim();
    const message = spawnMsg.trim();
    if (!cwd || !message) {
      setSpawnError(t("请选择项目目录并输入任务描述"));
      return;
    }
    const files = spawnFiles.split(/[,\s]+/).filter(Boolean);
    if (spawnScope && files.length === 0) {
      setSpawnError(t("请填写允许修改的文件"));
      return;
    }
    setSpawnError("");
    const session = spawnSessionRef.current;
    const submittedSig = latestSpawnDraftRef.current;
    const res = await board.spawnTask({
      cwd,
      label: spawnTitle.trim() || undefined,
      role: spawnRole,
      sandbox: spawnSandbox,
      worktree: spawnWorktree,
      model: effectiveSpawnModel || undefined,
      effort: spawnEffort || undefined,
      allowedFiles: spawnScope ? files : undefined,
      message,
    });
    if (session !== spawnSessionRef.current || latestSpawnDraftRef.current !== submittedSig) return;
    if (res.ok) {
      setSpawnTitle("");
      setSpawnMsg("");
      setSpawnError("");
      onSpawnOpenChange(false);
    } else if (res.error) {
      setSpawnError(res.error);
    }
  };

  // --- New Arena Modal State ---
  const [arenaCwd, setArenaCwd] = useState("");
  const [arenaCustomCwd, setArenaCustomCwd] = useState("");
  const [arenaTitle, setArenaTitle] = useState("");
  const [arenaPrompt, setArenaPrompt] = useState("");
  const [roleA, setRoleA] = useState<WorkerRole>("dev");
  const [roleB, setRoleB] = useState<WorkerRole>("dev");
  const [modelA, setModelA] = useState("");
  const [modelB, setModelB] = useState("");
  const [effortA, setEffortA] = useState("");
  const [effortB, setEffortB] = useState("");
  const [noteA, setNoteA] = useState("");
  const [noteB, setNoteB] = useState("");
  const [arenaError, setArenaError] = useState("");
  const arenaSessionRef = useRef(0);
  const arenaDraftSig = JSON.stringify([
    arenaCwd, arenaCustomCwd, arenaTitle, arenaPrompt, roleA, roleB,
    modelA, modelB, effortA, effortB, noteA, noteB,
  ]);
  const latestArenaDraftRef = useRef(arenaDraftSig);
  latestArenaDraftRef.current = arenaDraftSig;

  useEffect(() => {
    arenaSessionRef.current += 1;
    if (arenaOpen) setArenaError("");
  }, [arenaOpen]);

  useEffect(() => {
    if (arenaOpen && !arenaCwd) {
      setArenaCwd(board.defaultCwd || dirOptions[0]?.value || "__custom__");
    }
  }, [arenaOpen, board.defaultCwd, dirOptions, arenaCwd]);

  const effModelA = modelA.trim();
  const effModelB = modelB.trim();

  const updateModelA = (next: string) => {
    setModelA(next);
    const allowed = board.getEffortsForModel(next.trim());
    if (effortA && !allowed.includes(effortA)) setEffortA("");
  };

  const updateModelB = (next: string) => {
    setModelB(next);
    const allowed = board.getEffortsForModel(next.trim());
    if (effortB && !allowed.includes(effortB)) setEffortB("");
  };

  const handleSubmitArena = async () => {
    const cwd = arenaCwd === "__custom__" ? arenaCustomCwd.trim() : arenaCwd.trim();
    if (!cwd || !arenaTitle.trim() || !arenaPrompt.trim()) {
      setArenaError(t("请填写目录、标题和公共指令"));
      return;
    }
    setArenaError("");
    const session = arenaSessionRef.current;
    const submittedSig = latestArenaDraftRef.current;
    const res = await board.spawnArena({
      cwd,
      title: arenaTitle.trim(),
      prompt: arenaPrompt.trim(),
      roleA,
      roleB,
      modelA: effModelA || undefined,
      modelB: effModelB || undefined,
      effortA: effortA || undefined,
      effortB: effortB || undefined,
      noteA: noteA.trim() || undefined,
      noteB: noteB.trim() || undefined,
    });
    if (session !== arenaSessionRef.current || latestArenaDraftRef.current !== submittedSig) return;
    if (res.ok) {
      setArenaTitle("");
      setArenaPrompt("");
      setArenaError("");
      onArenaOpenChange(false);
    } else if (res.error) {
      setArenaError(res.error);
    }
  };

  // --- Command Palette State ---
  const [palQuery, setPalQuery] = useState("");
  const [palIdx, setPalIdx] = useState(0);

  useEffect(() => {
    if (paletteOpen) {
      setPalQuery("");
      setPalIdx(0);
    }
  }, [paletteOpen]);

  const palItems = useMemo(() => {
    const actions = [
      { id: "new", label: t("新建 Codex 任务"), meta: "", search: "new spawn 新建", group: "actions" as const, run: () => onSpawnOpenChange(true) },
      { id: "arena-new", label: t("新建擂台"), meta: "", search: "arena new 擂台", group: "actions" as const, run: () => onArenaOpenChange(true) },
      { id: "arena", label: t("同题擂台"), meta: "", search: "arena compare 擂台", group: "actions" as const, run: () => board.setViewMode("arena") },
      { id: "refresh", label: t("刷新"), meta: "", search: "refresh reload 刷新", group: "actions" as const, run: () => void board.refreshList(true) },
      { id: "settings", label: t("设置"), meta: effectiveDefaultModel || "", search: "settings prefs config model effort theme 设置 偏好 模型 思考强度 主题", group: "actions" as const, run: () => onSettingsOpenChange(true) },
      { id: "locale", label: t("切换语言"), meta: board.locale === "en" ? "EN → 中文" : "中文 → EN", search: "language locale 语言 en zh", group: "actions" as const, run: () => void board.toggleLocale() },
      { id: "notify", label: t(board.notificationsEnabled ? "静音通知" : "开启通知"), meta: "", search: "notify mute 通知 静音", group: "actions" as const, run: () => void board.toggleNotifications() },
      {
        id: "update",
        label: t("检查更新"),
        meta: board.updateStatus?.has_update && board.updateStatus.latest_version
          ? `v${board.updateStatus.current_version} → v${board.updateStatus.latest_version}`
          : (board.updateStatus?.current_version ? `v${board.updateStatus.current_version}` : ""),
        search: "update upgrade version 更新 升级 版本",
        group: "actions" as const,
        run: () => {
          onUpdateOpenChange(true);
          if (!board.updateStatus?.has_update && !board.updateStatus?.restart_required) {
            void board.checkUpdate(true, true);
          }
        },
      },
    ];
    const sessions = Array.from(new Map([...board.archivedTasks, ...board.tasks].map((x) => [x.thread_id, x])).values()).map((x) => ({
      id: x.thread_id,
      label: taskDisplayTitle(x),
      meta: [shortDirName(x.cwd), runtimeSummary(x)].filter(Boolean).join(" · "),
      search: `${taskDisplayTitle(x)} ${x.cwd} ${x.model || ""} ${x.thread_id}`,
      group: "sessions" as const,
      run: () => {
        board.setViewMode("tasks");
        board.selectThread(x.thread_id);
      },
    }));
    const q = palQuery.trim().toLowerCase();
    return [...actions, ...sessions].filter((item) => {
      if (!q) return true;
      const hay = `${item.label} ${item.search}`.toLowerCase();
      return q.split(/\s+/).every((w) => {
        let pos = -1;
        return Array.from(w).every((ch) => (pos = hay.indexOf(ch, pos + 1)) >= 0);
      });
    });
  }, [board.tasks, board.archivedTasks, board.locale, board.notificationsEnabled, board.updateStatus, palQuery]);

  const [updateError, setUpdateError] = useState("");
  useEffect(() => {
    if (updateOpen) setUpdateError("");
  }, [updateOpen]);

  // --- Settings Modal Draft (for Combobox manual typing) ---
  const [settingsModelDraft, setSettingsModelDraft] = useState(board.prefs.default_model);
  const [settingsCheckedUpdate, setSettingsCheckedUpdate] = useState(false);
  const [settingsUpdateError, setSettingsUpdateError] = useState("");
  useEffect(() => {
    setSettingsModelDraft(board.prefs.default_model);
  }, [board.prefs.default_model, settingsOpen]);
  useEffect(() => {
    if (settingsOpen) {
      setSettingsCheckedUpdate(false);
      setSettingsUpdateError("");
    }
  }, [settingsOpen]);

  const settingsEffortItems = useMemo(() => {
    const list = board.getEffortsForModel(settingsModelDraft.trim(), board.modelCatalog.default_model);
    const codexDef = board.modelCatalog.default_effort && list.includes(board.modelCatalog.default_effort)
      ? board.modelCatalog.default_effort : "";
    const defLabel = codexDef
      ? t("跟随 Codex 默认 ({value})", { value: codexDef })
      : t("跟随 Codex 默认");
    return [{ value: "", label: defLabel }, ...list.map((e) => ({ value: e, label: e }))];
  }, [settingsModelDraft, board.modelCatalog, board.locale]);

  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState("");
  const confirmSessionRef = useRef(0);

  useEffect(() => {
    confirmSessionRef.current += 1;
    setConfirmBusy(false);
    setConfirmError("");
  }, [confirm]);

  return (
    <>
      {/* New Task Modal */}
      <Modal
        open={spawnOpen}
        onOpenChange={onSpawnOpenChange}
        size="sm"
        title={t("新建任务")}
        footer={
          <>
            <Modal.Close>{t("取消")}</Modal.Close>
            <Button variant="filled" loading={board.spawning} onClick={() => void handleSubmitSpawn()}>
              {t("启动任务")}
            </Button>
          </>
        }
      >
        <div className="modal-stack">
          {spawnError && <div className="modal-error" role="alert">{spawnError}</div>}
          <Input
            aria-label={t("任务标题（可选）")}
            placeholder={t("任务标题（可选）")}
            value={spawnTitle}
            onValueChange={setSpawnTitle}
          />
          <textarea
            className="glass-textarea"
            rows={4}
            aria-label={t("描述交给 Codex 执行的任务...")}
            placeholder={t("描述交给 Codex 执行的任务...")}
            value={spawnMsg}
            onChange={(e) => { setSpawnMsg(e.target.value); if (spawnError) setSpawnError(""); }}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleSubmitSpawn();
              }
            }}
          />
          <div className="modal-grid">
            <label className="form-field">
              <span>{t("项目目录")}</span>
              <Select
                aria-label={t("项目目录")}
                items={dirOptions}
                value={spawnCwd}
                onValueChange={(v) => { setSpawnCwd(v); if (spawnError) setSpawnError(""); }}
              />
            </label>
            <label className="form-field">
              <span>{t("角色")}</span>
              <Select
                aria-label={t("角色")}
                items={roleItems}
                value={spawnRole}
                onValueChange={(v) => {
                  const nextRole = v as WorkerRole;
                  setSpawnRole(nextRole);
                  setSpawnSandbox(defaultSandboxForRole(nextRole));
                }}
              />
            </label>
            <label className="form-field">
              <span>{t("模型")}</span>
              <Combobox
                aria-label={t("模型")}
                items={modelItemsFor(spawnModel)}
                value={spawnModel || null}
                onValueChange={(v) => updateSpawnModel(v ?? "")}
                inputValue={spawnModel}
                onInputValueChange={updateSpawnModel}
                onBlur={() => {
                  const trimmed = spawnModel.trim();
                  if (trimmed !== spawnModel) updateSpawnModel(trimmed);
                }}
                placeholder={effectiveDefaultModel ? t("默认 ({value})", { value: effectiveDefaultModel }) : t("默认模型")}
              />
            </label>
            <label className="form-field">
              <span>{t("思考强度")}</span>
              <Select aria-label={t("思考强度")} items={spawnEffortItems} value={spawnEffort} onValueChange={setSpawnEffort} />
            </label>
          </div>

          {spawnCwd === "__custom__" && (
            <Input
              aria-label={t("输入绝对路径，如 /Users/.../repo")}
              placeholder={t("输入绝对路径，如 /Users/.../repo")}
              value={spawnCustomCwd}
              onValueChange={(v) => { setSpawnCustomCwd(v); if (spawnError) setSpawnError(""); }}
            />
          )}

          <details className="modal-advanced">
            <summary>{t("高级隔离")}</summary>
            <div className="modal-advanced-body">
              <div className="modal-grid">
                <label className="form-field">
                  <span>Sandbox</span>
                  <Select
                    aria-label="Sandbox"
                    value={spawnSandbox}
                    onValueChange={(v) => setSpawnSandbox(v as "workspace-write" | "read-only")}
                    items={[
                      { value: "workspace-write", label: t("可写工作区") },
                      { value: "read-only", label: t("仅只读") },
                    ]}
                  />
                </label>
                <div className="check-row-align">
                  <label className="check-label">
                    <Checkbox checked={spawnWorktree} onCheckedChange={setSpawnWorktree} />
                    <span>{t("Worktree 隔离")}</span>
                  </label>
                </div>
              </div>
              <label className="check-label">
                <Checkbox
                  checked={spawnScope}
                  onCheckedChange={(checked) => { setSpawnScope(checked); if (spawnError) setSpawnError(""); }}
                />
                <span>{t("限定修改文件（不执行 git commit）")}</span>
              </label>
              {spawnScope && (
                <textarea
                  className="glass-textarea"
                  rows={2}
                  aria-label={t("允许修改的文件，如 src/app.ts, tests/app.test.ts")}
                  placeholder={t("允许修改的文件，如 src/app.ts, tests/app.test.ts")}
                  value={spawnFiles}
                  onChange={(e) => { setSpawnFiles(e.target.value); if (spawnError) setSpawnError(""); }}
                />
              )}
            </div>
          </details>
        </div>
      </Modal>

      {/* New Arena Modal */}
      <Modal
        open={arenaOpen}
        onOpenChange={onArenaOpenChange}
        size="sm"
        title={t("新建擂台")}
        footer={
          <>
            <Modal.Close>{t("取消")}</Modal.Close>
            <Button variant="filled" loading={board.arenaSpawning} onClick={() => void handleSubmitArena()}>
              {t("并行开跑")}
            </Button>
          </>
        }
      >
        <div className="modal-stack">
          {arenaError && <div className="modal-error" role="alert">{arenaError}</div>}
          <Input
            aria-label={t("任务标题")}
            placeholder={t("任务标题")}
            value={arenaTitle}
            onValueChange={(v) => { setArenaTitle(v); if (arenaError) setArenaError(""); }}
          />
          <textarea
            className="glass-textarea"
            rows={3}
            aria-label={t("公共任务指令")}
            placeholder={t("公共任务指令")}
            value={arenaPrompt}
            onChange={(e) => { setArenaPrompt(e.target.value); if (arenaError) setArenaError(""); }}
          />
          <label className="form-field">
            <span>{t("项目目录")}</span>
            <Select
              aria-label={t("项目目录")}
              items={dirOptions}
              value={arenaCwd}
              onValueChange={(v) => { setArenaCwd(v); if (arenaError) setArenaError(""); }}
            />
          </label>
          {arenaCwd === "__custom__" && (
            <Input
              aria-label={t("输入绝对路径，如 /Users/.../repo")}
              placeholder={t("输入绝对路径，如 /Users/.../repo")}
              value={arenaCustomCwd}
              onValueChange={(v) => { setArenaCustomCwd(v); if (arenaError) setArenaError(""); }}
            />
          )}
          <div className="modal-grid">
            <div className="lane-form-col">
              <div className="lane-form-title">{t("A 路")}</div>
              <Select aria-label={`${t("A 路")} ${t("角色")}`} items={roleItems} value={roleA} onValueChange={(v) => setRoleA(v as WorkerRole)} />
              <Combobox
                aria-label={`${t("A 路")} ${t("模型")}`}
                items={modelItemsFor(modelA)}
                value={modelA || null}
                onValueChange={(v) => updateModelA(v ?? "")}
                inputValue={modelA}
                onInputValueChange={updateModelA}
                onBlur={() => {
                  const trimmed = modelA.trim();
                  if (trimmed !== modelA) updateModelA(trimmed);
                }}
                placeholder={effectiveDefaultModel || t("默认模型")}
              />
              <Select aria-label={`${t("A 路")} ${t("思考强度")}`} items={effortItemsFor(effModelA)} value={effortA} onValueChange={setEffortA} />
              <Input aria-label={`${t("A 路")} ${t("思路备注（可选）")}`} placeholder={t("思路备注（可选）")} value={noteA} onValueChange={setNoteA} />
            </div>
            <div className="lane-form-col">
              <div className="lane-form-title">{t("B 路")}</div>
              <Select aria-label={`${t("B 路")} ${t("角色")}`} items={roleItems} value={roleB} onValueChange={(v) => setRoleB(v as WorkerRole)} />
              <Combobox
                aria-label={`${t("B 路")} ${t("模型")}`}
                items={modelItemsFor(modelB)}
                value={modelB || null}
                onValueChange={(v) => updateModelB(v ?? "")}
                inputValue={modelB}
                onInputValueChange={updateModelB}
                onBlur={() => {
                  const trimmed = modelB.trim();
                  if (trimmed !== modelB) updateModelB(trimmed);
                }}
                placeholder={effectiveDefaultModel || t("默认模型")}
              />
              <Select aria-label={`${t("B 路")} ${t("思考强度")}`} items={effortItemsFor(effModelB)} value={effortB} onValueChange={setEffortB} />
              <Input aria-label={`${t("B 路")} ${t("思路备注（可选）")}`} placeholder={t("思路备注（可选）")} value={noteB} onValueChange={setNoteB} />
            </div>
          </div>
        </div>
      </Modal>

      {/* Command Palette Modal */}
      <Modal open={paletteOpen} onOpenChange={onPaletteOpenChange} size="sm" title={t("命令面板")}>
        <div
          className="palette-wrap"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setPalIdx((i) => Math.min(i + 1, Math.max(0, palItems.length - 1)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setPalIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter" && palItems[palIdx]) {
              e.preventDefault();
              onPaletteOpenChange(false);
              palItems[palIdx].run();
            }
          }}
        >
          <SearchField
            aria-label={t("搜索命令或会话...")}
            placeholder={t("搜索命令或会话...")}
            value={palQuery}
            onValueChange={(v) => { setPalQuery(v); setPalIdx(0); }}
          />
          <div className="palette-list" role="listbox">
            {palItems.length === 0 ? (
              <div className="empty-state">{t("无匹配结果")}</div>
            ) : (
              (["actions", "sessions"] as const).map((group) => {
                const rows = palItems.map((item, idx) => ({ item, idx })).filter((x) => x.item.group === group);
                if (!rows.length) return null;
                return (
                  <div key={group}>
                    <div className="palette-group">{t(group === "actions" ? "快捷操作" : "跳转会话")}</div>
                    {rows.map(({ item, idx }) => (
                      <button
                        type="button"
                        key={item.id}
                        role="option"
                        aria-selected={idx === palIdx}
                        className={`palette-row ${idx === palIdx ? "selected" : ""}`}
                        onMouseEnter={() => setPalIdx(idx)}
                        onClick={() => { onPaletteOpenChange(false); item.run(); }}
                      >
                        <span className="palette-label">{item.label}</span>
                        {item.meta && <small className="palette-meta">{item.meta}</small>}
                      </button>
                    ))}
                  </div>
                );
              })
            )}
          </div>
          <div className="palette-hint">{t("↑↓ 选择 · Enter 执行 · Esc 关闭")}</div>
        </div>
      </Modal>

      {/* Native Glisse Confirmation Dialog */}
      <Dialog
        open={Boolean(confirm)}
        onOpenChange={(open) => { if (!open && !confirmBusy) onCloseConfirm(); }}
        title={confirm?.title || ""}
        description={confirm?.description}
        actions={
          <>
            <Button disabled={confirmBusy} onClick={onCloseConfirm}>{t("取消")}</Button>
            <Button
              variant={confirm?.destructive ? "glass" : "filled"}
              destructive={confirm?.destructive}
              loading={confirmBusy}
              onClick={async () => {
                if (!confirm) return;
                const session = confirmSessionRef.current;
                setConfirmBusy(true);
                setConfirmError("");
                try {
                  const res = await confirm.onConfirm();
                  if (session !== confirmSessionRef.current) return;
                  if (res.ok) onCloseConfirm();
                  else if (res.error) setConfirmError(res.error);
                } finally {
                  if (session === confirmSessionRef.current) setConfirmBusy(false);
                }
              }}
            >
              {confirm?.confirmLabel || t("启动任务")}
            </Button>
          </>
        }
      >
        {confirmError && <div className="modal-error dialog-error" role="alert">{confirmError}</div>}
      </Dialog>

      {/* Version Check & Auto-Upgrade Dialog */}
      <Dialog
        open={updateOpen}
        onOpenChange={(open) => { if (!open && !board.applyingUpdate) onUpdateOpenChange(false); }}
        title={
          board.updateStatus?.restart_required
            ? t("升级已完成")
            : board.updateStatus?.has_update
              ? t("发现新版本")
              : t("版本与更新")
        }
        description={(() => {
          const u = board.updateStatus;
          if (!u || board.checkingUpdate) return t("正在检查最新版本...");
          if (u.restart_required) {
            return t("已升级至 v{version}，请在插件页关闭再重开本插件生效", { version: u.current_version });
          }
          if (u.has_update && u.latest_version) {
            return t("当前 v{current}，可升级至 v{latest}", { current: u.current_version, latest: u.latest_version });
          }
          if (u.error && !u.latest_version) {
            return t("当前 v{version}（暂无法连接远端检查）", { version: u.current_version });
          }
          return t("当前已是最新版本 v{version}", { version: u.current_version });
        })()}
        actions={(() => {
          const u = board.updateStatus;
          if (u?.restart_required) {
            return (
              <Button variant="filled" onClick={() => onUpdateOpenChange(false)}>
                {t("关闭")}
              </Button>
            );
          }
          if (u?.has_update && u.can_auto_update) {
            return (
              <>
                <Button disabled={board.applyingUpdate} onClick={() => onUpdateOpenChange(false)}>
                  {t("稍后")}
                </Button>
                {u.release_url && (
                  <Button disabled={board.applyingUpdate} onClick={() => void board.openExternalLink(u.release_url)}>
                    {t("发布说明")}
                  </Button>
                )}
                <Button
                  variant="filled"
                  loading={board.applyingUpdate}
                  onClick={async () => {
                    setUpdateError("");
                    const res = await board.applyUpdate();
                    if (!res.ok && res.error) setUpdateError(res.error);
                  }}
                >
                  {t("立即升级")}
                </Button>
              </>
            );
          }
          return (
            <>
              <Button disabled={board.checkingUpdate} onClick={() => onUpdateOpenChange(false)}>
                {t("关闭")}
              </Button>
              {u?.has_update && u.release_url ? (
                <Button variant="filled" onClick={() => void board.openExternalLink(u.release_url)}>
                  {t("查看发布页")}
                </Button>
              ) : (
                <Button
                  variant="filled"
                  loading={board.checkingUpdate}
                  onClick={() => {
                    setUpdateError("");
                    void board.checkUpdate(true, true);
                  }}
                >
                  {t("重新检查")}
                </Button>
              )}
            </>
          );
        })()}
      >
        {(() => {
          const u = board.updateStatus;
          const modeLabel = u?.install_mode === "git"
            ? t("更新方式：Git 仓库快进拉取（自动跳过未提交修改）")
            : u?.install_mode === "git-copy"
              ? t("更新方式：Git 拉取并同步到插件目录")
              : u?.install_mode === "standalone"
                ? t("更新方式：从 GitHub 下载官方发布包自动覆盖")
                : u?.install_mode === "readonly"
                  ? t("当前安装目录只读，请前往发布页手动更新")
                  : "";
          const errText = updateError || u?.error || "";
          return (
            <div className="update-dialog-body">
              {modeLabel && <div className="update-meta">{modeLabel}</div>}
              {u?.release_notes && u.has_update && (
                <pre className="update-notes">{u.release_notes}</pre>
              )}
              {errText && <div className="modal-error dialog-error" role="alert">{errText}</div>}
            </div>
          );
        })()}
      </Dialog>

      {/* Settings Modal */}
      <Modal
        open={settingsOpen}
        onOpenChange={(open) => { if (!open && !board.applyingUpdate) onSettingsOpenChange(false); }}
        size="sm"
        title={t("设置")}
        footer={<Modal.Close variant="filled" disabled={board.applyingUpdate}>{t("完成")}</Modal.Close>}
      >
        <div className="settings-stack">
          <section className="settings-sec">
            <div className="settings-sec-title">{t("模型与执行")}</div>
            <div className="modal-grid">
              <label className="form-field">
                <span>{t("默认模型")}</span>
                <Combobox
                  aria-label={t("默认模型")}
                  items={modelItemsFor(settingsModelDraft)}
                  value={settingsModelDraft || null}
                  onValueChange={(v) => {
                    const next = (v ?? "").trim();
                    setSettingsModelDraft(next);
                    if (next !== board.prefs.default_model) void board.savePrefs({ default_model: next });
                  }}
                  inputValue={settingsModelDraft}
                  onInputValueChange={setSettingsModelDraft}
                  onBlur={() => {
                    const trimmed = settingsModelDraft.trim();
                    if (trimmed !== settingsModelDraft) setSettingsModelDraft(trimmed);
                    if (trimmed !== board.prefs.default_model) void board.savePrefs({ default_model: trimmed });
                  }}
                  placeholder={board.modelCatalog.default_model
                    ? t("跟随 Codex 默认 ({value})", { value: board.modelCatalog.default_model })
                    : t("跟随 Codex 默认")}
                />
              </label>
              <label className="form-field">
                <span>{t("默认思考强度")}</span>
                <Select
                  aria-label={t("默认思考强度")}
                  items={settingsEffortItems}
                  value={board.prefs.default_effort}
                  onValueChange={(v) => void board.savePrefs({ default_effort: v })}
                />
              </label>
            </div>
            <div className="settings-hint">
              {t("留空将跟随 Codex 全局配置；同时适用于面板新建任务、擂台及聊天派发（不修改 ~/.codex/config.toml）。")}
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("默认沙盒权限")}</strong>
                <span>{t("新建开发/测试/运维任务时的初始权限")}</span>
              </div>
              <div className="settings-seg-wrap settings-seg-2">
                <SegmentedControl
                  size="sm"
                  aria-label={t("默认沙盒权限")}
                  value={board.prefs.default_sandbox}
                  onValueChange={(v) => void board.savePrefs({ default_sandbox: v as "workspace-write" | "read-only" })}
                  items={[
                    { value: "workspace-write", label: t("可写工作区") },
                    { value: "read-only", label: t("仅只读") },
                  ]}
                />
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("新建任务默认 Worktree 隔离")}</strong>
                <span>{t("开启后新建任务自动勾选独立 Git Worktree")}</span>
              </div>
              <Switch
                aria-label={t("新建任务默认 Worktree 隔离")}
                checked={board.prefs.default_worktree}
                onCheckedChange={(checked) => void board.savePrefs({ default_worktree: checked })}
              />
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("执行引擎")}</strong>
              </div>
              <Select
                size="sm"
                aria-label={t("执行引擎")}
                value={board.prefs.engine_mode || "auto"}
                onValueChange={(v) => void board.savePrefs({ engine_mode: v as "auto" | "app-server" | "cli" })}
                items={[
                  { value: "auto", label: t("自动（优先 App-Server）") },
                  { value: "app-server", label: t("仅 App-Server") },
                  { value: "cli", label: t("兼容 CLI 模式") },
                ]}
              />
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("审批策略")}</strong>
              </div>
              <Select
                size="sm"
                aria-label={t("审批策略")}
                value={board.prefs.approval_mode || "guardian"}
                onValueChange={(v) => void board.savePrefs({ approval_mode: v as "guardian" | "interactive" })}
                items={[
                  { value: "guardian", label: t("Guardian 自动审查") },
                  { value: "interactive", label: t("看板人工审批") },
                ]}
              />
            </div>
          </section>

          <section className="settings-sec">
            <div className="settings-sec-title">{t("界面与通知")}</div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("界面语言")}</strong>
              </div>
              <div className="settings-seg-wrap settings-seg-3">
                <SegmentedControl
                  size="sm"
                  aria-label={t("界面语言")}
                  value={board.prefs.locale_override}
                  onValueChange={(v) => void board.savePrefs({ locale_override: v as LocaleOverride })}
                  items={[
                    { value: "auto", label: t("跟随宿主") },
                    { value: "zh-CN", label: "中文" },
                    { value: "en", label: "EN" },
                  ]}
                />
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("外观主题")}</strong>
              </div>
              <div className="settings-seg-wrap settings-seg-3">
                <SegmentedControl
                  size="sm"
                  aria-label={t("外观主题")}
                  value={board.prefs.theme_override}
                  onValueChange={(v) => void board.savePrefs({ theme_override: v as ThemeOverride })}
                  items={[
                    { value: "auto", label: t("跟随宿主") },
                    { value: "light", label: t("浅色") },
                    { value: "dark", label: t("深色") },
                  ]}
                />
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("桌面通知")}</strong>
                <span>{t("任务完成或 Shadow Guard 预警时发送系统通知")}</span>
              </div>
              <Switch
                aria-label={t("桌面通知")}
                checked={board.prefs.notifications_enabled}
                onCheckedChange={(checked) => void board.savePrefs({ notifications_enabled: checked })}
              />
            </div>
          </section>

          <section className="settings-sec">
            <div className="settings-sec-title">{t("版本与环境")}</div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong className="num">
                  agy-codex-bridge v{board.updateStatus?.current_version || UI_VERSION}
                </strong>
                <span>
                  {board.checkingUpdate
                    ? t("正在检查最新版本...")
                    : board.updateStatus?.restart_required
                      ? t("已升级至 v{version}，请在插件页关闭再重开本插件生效", { version: board.updateStatus.current_version })
                      : board.updateStatus?.has_update && board.updateStatus.latest_version
                        ? t("发现新版本 v{version}", { version: board.updateStatus.latest_version })
                        : settingsCheckedUpdate && board.updateStatus && !board.updateStatus.error
                          ? t("当前已是最新版本 v{version}", { version: board.updateStatus.current_version })
                          : t("后台每 6 小时静默检测 GitHub 新版本")}
                </span>
              </div>
              <div className="settings-inline-actions">
                {board.updateStatus?.has_update && !board.updateStatus.restart_required ? (
                  board.updateStatus.can_auto_update ? (
                    <Button
                      size="sm"
                      variant="filled"
                      loading={board.applyingUpdate}
                      onClick={async () => {
                        setSettingsUpdateError("");
                        const res = await board.applyUpdate();
                        if (!res.ok && res.error) setSettingsUpdateError(res.error);
                      }}
                    >
                      {t("立即升级")}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="filled"
                      onClick={() => { if (board.updateStatus?.release_url) void board.openExternalLink(board.updateStatus.release_url); }}
                    >
                      {t("查看发布页")}
                    </Button>
                  )
                ) : (
                  <Button
                    size="sm"
                    loading={board.checkingUpdate}
                    onClick={async () => {
                      setSettingsUpdateError("");
                      setSettingsCheckedUpdate(true);
                      const st = await board.checkUpdate(true, true);
                      if (st?.error) setSettingsUpdateError(st.error);
                    }}
                  >
                    {t("检查更新")}
                  </Button>
                )}
              </div>
            </div>

            {board.updateStatus?.has_update && !board.updateStatus.restart_required && board.updateStatus.release_notes && (
              <pre className="update-notes">{board.updateStatus.release_notes}</pre>
            )}
            {settingsUpdateError && (
              <div className="modal-error" role="alert">{settingsUpdateError}</div>
            )}

            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{t("环境自检")}</strong>
                <span>{t("检查 Python、Codex CLI 与 Git 运行环境")}</span>
              </div>
              <Button size="sm" loading={board.doctorLoading} onClick={() => void board.runDoctor()}>
                {t("运行自检")}
              </Button>
            </div>

            {board.doctor && (
              <div className="settings-doctor-list">
                {board.doctor.checks.map((c) => (
                  <div key={c.name} className={`settings-doc-item${c.ok ? "" : " fail"}`}>
                    <span className="settings-doc-mark">{c.ok ? "✓" : "✗"}</span>
                    <div className="settings-doc-copy">
                      <strong>{c.name}</strong>
                      <span>{c.detail}</span>
                      {!c.ok && c.fix_hint && <em>{c.fix_hint}</em>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </Modal>
    </>
  );
}
