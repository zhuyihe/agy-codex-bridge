import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button, Combobox, Glass, Menu, Progress, ScrollArea, SegmentedControl, Select,
  SidebarTrigger, Spinner, Toolbar, ToolbarTitle,
} from "glisse";
import {
  elapsedTime, formatClockTime, formatDuration, formatNumber, groupTimelineEvents,
  handleMarkdownInteraction, handleMarkdownKeyDown, originKind, originLabel, relativeAge,
  runtimeSummary, selectionInside, senderLabel, shortDirName, taskDisplayTitle,
} from "../helpers";
import { t } from "../i18n";
import type { BoardController } from "../hooks/boardContract";
import { ROLE_META, type DetailTab, type TaskItem, type ThreadDetail, type WorkerRole } from "../types";
import { FilesDiffView } from "./FilesDiffView";
import {
  AlertIcon, ArchiveIcon, CheckIcon, ChevronRightIcon, CodexIcon, CommandIcon, CopyIcon, FileIcon,
  HandoffIcon, PlusIcon, RestoreIcon, SendIcon, SparklesIcon, SplitIcon, StopIcon, TerminalIcon,
  TrashIcon, UserIcon,
} from "./Icons";
import { MarkdownView } from "./MarkdownView";

interface ThreadViewProps {
  board: BoardController;
  onOpenNewTask: () => void;
  onOpenNewArena: () => void;
  onOpenPalette: () => void;
  onRequestHandoff: (tid: string, title: string) => void;
  onRequestDelete: (tid: string, title: string) => void;
}

const QUICK_PROMPTS = ["继续往下做", "补全单测并跑通", "只检查不改文件", "总结结论"] as const;

function ThreadSkeleton() {
  return (
    <div className="reading-col detail-loading" aria-busy="true" aria-label={t("正在读取执行流...")}>
      <div className="sk-prompt-card">
        <div className="sk-bar sk-chip" />
        <div className="sk-bar sk-line-lg" />
        <div className="sk-bar sk-line-md" />
      </div>
      <div className="sk-codex-block">
        <div className="sk-role-row">
          <div className="sk-bar sk-chip" />
          <div className="sk-bar sk-tag" />
        </div>
        <div className="sk-bar sk-line-full" />
        <div className="sk-bar sk-line-lg" />
        <div className="sk-bar sk-line-sm" />
      </div>
    </div>
  );
}

export function ThreadView({
  board,
  onOpenNewTask,
  onOpenNewArena,
  onOpenPalette,
  onRequestHandoff,
  onRequestDelete,
}: ThreadViewProps) {
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [dockHeight, setDockHeight] = useState(118);
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const bottomDockRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastScrollKeyRef = useRef<string | null>(null);
  const wasNearBottomRef = useRef(true);

  const listSummary = useMemo(
    () => [...board.tasks, ...board.archivedTasks].find((x) => x.thread_id === board.selectedId),
    [board.tasks, board.archivedTasks, board.selectedId],
  );
  const detail: ThreadDetail | null = board.selectedId && board.detail?.thread_id === board.selectedId ? board.detail : null;
  const summary: TaskItem | undefined = listSummary ?? (detail ?? undefined);
  const merged = detail
    ? { ...(listSummary || {}), ...detail, stoppable: detail.stoppable ?? listSummary?.stoppable }
    : listSummary;
  const archived = Boolean(
    merged?.archived ?? (
      board.selectedId
      && !board.tasks.some((x) => x.thread_id === board.selectedId)
      && board.archivedTasks.some((x) => x.thread_id === board.selectedId)
    ),
  );
  const showComposer = Boolean(summary && !archived && !summary.spawning && board.detailTab === "chat");

  // Auto-resize composer textarea when draftText changes
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 36), 140)}px`;
  }, [board.draftText, board.selectedId, showComposer]);

  // Keep ScrollArea foot clearance matched to actual floating bottom dock height
  useEffect(() => {
    if (!showComposer) return;
    const el = bottomDockRef.current;
    if (!el) return;
    const update = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) setDockHeight(h);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [showComposer, summary?.thread_id]);

  // Track actual tail content fingerprints (and full short live_tail window) so sliding windows always follow
  const lastEv = detail?.timeline?.[detail.timeline.length - 1];
  const tailSig = lastEv
    ? `${lastEv.event_id || ""}:${lastEv.turn_id || ""}:${lastEv.ts}:${lastEv.kind}:${(lastEv.detail || lastEv.title).length}:${(lastEv.output || "").length}`
    : "";
  const liveSig = detail?.live_tail?.length ? detail.live_tail.join("\n") : "";

  // Scroll to bottom when opening a thread's chat, and follow updates only when near bottom without selection
  useEffect(() => {
    if (!summary || board.detailTab !== "chat" || !detail) return;
    const el = scrollAreaRef.current;
    if (!el) return;
    const scrollKey = `${summary.thread_id}:${board.detailTab}`;
    const isFirstOpen = lastScrollKeyRef.current !== scrollKey;
    if (isFirstOpen) {
      lastScrollKeyRef.current = scrollKey;
      wasNearBottomRef.current = true;
      requestAnimationFrame(() => {
        const node = scrollAreaRef.current;
        if (node) node.scrollTop = node.scrollHeight;
      });
      return;
    }
    if (wasNearBottomRef.current && !selectionInside(el)) {
      requestAnimationFrame(() => {
        const node = scrollAreaRef.current;
        if (node && wasNearBottomRef.current && !selectionInside(node)) {
          node.scrollTop = node.scrollHeight;
        }
      });
    }
  }, [summary?.thread_id, tailSig, liveSig, board.detailTab, dockHeight]);

  const handleScroll = () => {
    const el = scrollAreaRef.current;
    if (!el) return;
    wasNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  // Delegate markdown code copy and safe link click / keyboard activation
  const activeCwd = detail?.cwd || summary?.cwd;
  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    handleMarkdownInteraction(e.target, activeCwd, board);
  };
  const handleBodyKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    handleMarkdownKeyDown(e, activeCwd, board);
  };

  // --- Deep-linked / non-top-150 thread still loading or failed ---
  if (!summary && board.selectedId && (board.detailLoading || board.detailError)) {
    return (
      <div className="stage-shell">
        <div className="floating-top-bar">
          <Toolbar
            aria-label={board.selectedId}
            items={[
              <SidebarTrigger key="sb-trig" />,
              <ToolbarTitle key="title" title={board.selectedId.slice(0, 8)} subtitle={t("会话")} />,
              "spacer",
            ]}
          />
        </div>
        <ScrollArea className="stage-scroll" bar={64} foot={24}>
          <div className="stage-paper">
            {board.detailError ? (
              <div className="empty-state err">
                <p>{t("读取失败：{error}", { error: board.detailError })}</p>
                <Button size="sm" onClick={() => void board.refreshDetail(board.selectedId!)}>{t("重试")}</Button>
              </div>
            ) : (
              <ThreadSkeleton />
            )}
          </div>
        </ScrollArea>
      </div>
    );
  }

  // --- Home Studio View (No thread selected) ---
  if (!summary) {
    // Only Home view renders live elapsed timers every 1s
    void board.nowTick;
    const running = board.tasks.filter((x) => x.status === "running");
    const recent = board.tasks.filter((x) => x.status !== "running").slice(0, 5);
    const m = board.metrics;
    const hit = m?.cache_hit_rate != null ? `${m.cache_hit_rate.toFixed(1)}%` : "—";
    const loadingHome = !board.initialSettled && board.tasks.length === 0;

    return (
      <div className="stage-shell">
        <div className="floating-top-bar">
          <Toolbar
            aria-label="agy-codex-bridge"
            items={[
              <SidebarTrigger key="sb-trig" />,
              <ToolbarTitle key="title" title="Codex Tasks" subtitle={t("会话")} />,
              "spacer",
              <Button key="new" size="sm" variant="filled" icon={<PlusIcon />} onClick={onOpenNewTask}>
                {t("新建任务")}
              </Button>,
            ]}
          />
        </div>

        <ScrollArea className="stage-scroll" bar={64} foot={24}>
          <div className="home-canvas">
            {loadingHome ? (
              <div className="boot-stage" role="status" aria-busy="true">
                <Glass variant="regular" className="boot-emblem-glass" aria-hidden="true">
                  <CodexIcon className="boot-emblem-ico" />
                </Glass>
                <div className="boot-stage-title">Codex Tasks</div>
                <div className="boot-stage-sub">{t("正在同步本地会话...")}</div>
                <div className="boot-stage-prog">
                  <Progress aria-label={t("正在同步本地会话...")} />
                </div>
              </div>
            ) : (
              <section className="home-view stage-fade-in">
                <div className="home-stats">
                  <div className="home-stat"><span>{t("今日活跃")}</span><strong className="num">{formatNumber(m?.today_active_threads)}</strong></div>
                  <div className="home-stat"><span>{t("Cache 命中")}</span><strong className="num">{hit}</strong></div>
                  <div className="home-stat"><span>{t("运行中")}</span><strong className="num">{running.length}</strong></div>
                  <div className="home-stat"><span>{t("会话")}</span><strong className="num">{formatNumber(m?.total_threads ?? board.tasks.length)}</strong></div>
                </div>

                <div>
                  <div className="home-sec-head">
                    <span>{t("运行中 Worker")}</span>
                    <span className="num">{running.length}</span>
                  </div>
                  {running.length > 0 ? (
                    <div className="home-worker-list">
                      {running.map((item) => (
                        <button
                          type="button"
                          key={item.thread_id}
                          className="home-worker-row"
                          onClick={() => board.selectThread(item.thread_id)}
                        >
                          <span className="pulse-dot running" />
                          <span className="home-worker-main">
                            <span className="home-worker-title">{taskDisplayTitle(item)}</span>
                            <span className="home-worker-step">{item.active_step || runtimeSummary(item) || shortDirName(item.cwd)}</span>
                          </span>
                          {item.turn_started_at != null && (
                            <span className="sb-row-time num">{elapsedTime(item.turn_started_at)}</span>
                          )}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="muted-copy">{t("暂无运行中的任务")}</p>
                  )}
                </div>

                {recent.length > 0 && (
                  <div>
                    <div className="home-sec-head">
                      <span>{t("最近会话")}</span>
                      <span className="num">{recent.length}</span>
                    </div>
                    <div className="home-worker-list">
                      {recent.map((item) => (
                        <button
                          type="button"
                          key={item.thread_id}
                          className="home-worker-row"
                          onClick={() => board.selectThread(item.thread_id)}
                        >
                          <span className="home-worker-main">
                            <span className="home-worker-title">{taskDisplayTitle(item)}</span>
                            <span className="home-worker-step">
                              {[t(ROLE_META[item.role || "dev"]?.label || "开发"), runtimeSummary(item), shortDirName(item.cwd)]
                                .filter(Boolean).join(" · ")}
                            </span>
                          </span>
                          <span className="sb-row-time num">{relativeAge(item.mtime)}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="home-actions">
                  <Button variant="filled" icon={<PlusIcon />} onClick={onOpenNewTask}>{t("新建任务")}</Button>
                  <Button icon={<SplitIcon />} onClick={onOpenNewArena}>{t("发起双路擂台")}</Button>
                  {board.defaultCwd && (
                    <Button
                      icon={<SparklesIcon />}
                      loading={board.reviewStarting}
                      onClick={() => void board.startCodeReview(board.defaultCwd)}
                    >
                      {t("一键代码审查")}
                    </Button>
                  )}
                  <Button icon={<CommandIcon />} onClick={onOpenPalette}>{t("命令面板")}</Button>
                </div>

                {board.doctor && !board.doctor.ok && (
                  <div className="doctor-box">
                    <strong>{t("环境自检异常")}</strong>
                    <ul>
                      {board.doctor.checks.filter((c) => !c.ok).map((c) => (
                        <li key={c.name}><strong>{c.name}</strong>: {c.detail} — {c.fix_hint}</li>
                      ))}
                    </ul>
                    <Button size="sm" onClick={() => void board.refreshList(true)}>{t("重新检查")}</Button>
                  </div>
                )}
              </section>
            )}
          </div>
        </ScrollArea>
      </div>
    );
  }

  // --- Active Thread Detail View ---
  const role: WorkerRole = (merged?.role && ROLE_META[merged.role] ? merged.role : "dev") as WorkerRole;
  const fileCount = detail?.changed_files?.length ?? 0;
  const canStop = Boolean(merged?.stoppable && merged?.status === "running" && !archived);
  const ctxPct = merged?.context_usage?.percent ?? null;
  const metaSubtitle = [
    originLabel(merged!),
    runtimeSummary(merged!),
    shortDirName(merged!.cwd),
  ].filter(Boolean).join(" · ");
  const subtitle = (
    <span className="tb-sub-row">
      <span className="tb-role-pill">{t(ROLE_META[role].label)}</span>
      <span className="tb-sub-text">{metaSubtitle}</span>
    </span>
  );

  const menuItems: any[] = [
    ...(Object.keys(ROLE_META) as WorkerRole[]).map((r) => ({
      label: t(ROLE_META[r].label),
      icon: r === role ? <CheckIcon /> : undefined,
      onSelect: () => void board.setThreadRole(summary.thread_id, r),
    })),
    "separator",
    ...(!archived ? [{
      label: t("接力"),
      icon: <HandoffIcon />,
      disabled: !detail || Boolean(board.handingOff[summary.thread_id]),
      onSelect: () => onRequestHandoff(summary.thread_id, taskDisplayTitle(merged!)),
    }, {
      label: t("分叉会话"),
      icon: <SplitIcon />,
      disabled: !detail || Boolean(board.forking[summary.thread_id]),
      onSelect: () => void board.forkThread(summary.thread_id),
    }, {
      label: t("压缩上下文"),
      disabled: !detail || Boolean(board.compacting[summary.thread_id]),
      onSelect: () => void board.compactThread(summary.thread_id),
    }] : []),
    ...(board.canMessageHost && detail ? [{
      label: t("新对话审阅"),
      icon: <SparklesIcon />,
      onSelect: () => void board.reviewInNewGeminiChat(detail),
    }] : []),
    ...(!summary.spawning ? [archived ? {
      label: t("恢复"),
      icon: <RestoreIcon />,
      disabled: Boolean(board.restoring[summary.thread_id]),
      onSelect: () => void board.unarchiveThread(summary.thread_id),
    } : {
      label: t("归档"),
      icon: <ArchiveIcon />,
      onSelect: () => void board.archiveThread(summary.thread_id),
    }] : []),
    {
      label: `${t("复制 ID")} (${summary.thread_id.slice(0, 8)})`,
      icon: <FileIcon />,
      onSelect: () => void board.copyText(summary.thread_id),
    },
    "separator",
    {
      label: t("删除会话"),
      icon: <TrashIcon />,
      destructive: true,
      onSelect: () => onRequestDelete(summary.thread_id, taskDisplayTitle(merged!)),
    },
  ];

  const isHeadless = originKind(merged!) === "headless";
  const baseModelItems = board.modelCatalog.models.map((m) => ({ value: m.slug, label: m.display_name || m.slug }));
  const modelItems = board.draftModel.trim() && !baseModelItems.some((m) => m.value === board.draftModel)
    ? [...baseModelItems, { value: board.draftModel, label: board.draftModel }]
    : baseModelItems;
  const fallbackModel = merged?.model || board.prefs.default_model || board.modelCatalog.default_model;
  const composerAllowedEfforts = board.getEffortsForModel(board.draftModel.trim(), fallbackModel);
  const effectiveComposerDefaultEffort = (board.prefs.default_effort && composerAllowedEfforts.includes(board.prefs.default_effort) ? board.prefs.default_effort : "")
    || board.modelCatalog.default_effort;
  const effortItems = [
    {
      value: "",
      label: effectiveComposerDefaultEffort
        ? t("默认 ({value})", { value: effectiveComposerDefaultEffort })
        : t("思考强度：默认"),
    },
    ...composerAllowedEfforts.map((e) => ({ value: e, label: e })),
  ];

  const handleDraftModelChange = (next: string) => {
    board.setDraftModel(next);
    const allowed = board.getEffortsForModel(next.trim(), fallbackModel);
    if (board.draftEffort && !allowed.includes(board.draftEffort)) {
      board.setDraftEffort("");
    }
  };

  const groupedEvents = detail?.timeline ? groupTimelineEvents(detail.timeline) : [];
  const liveLines = merged?.status === "running" && detail?.live_tail?.length ? detail.live_tail : [];
  const seenMsgKeys = new Map<string, number>();
  const stableMsgKey = (prefix: string, turnId?: string, ts?: string, head?: string) => {
    const base = `${summary.thread_id}:${prefix}:${turnId || ""}:${ts || ""}:${(head || "").slice(0, 24)}`;
    const n = (seenMsgKeys.get(base) || 0) + 1;
    seenMsgKeys.set(base, n);
    return n > 1 ? `${base}#${n}` : base;
  };

  return (
    <div className="stage-shell">
      {/* Floating Liquid Glass Toolbar (fixed slot indices so Menu never unmounts) */}
      <div className="floating-top-bar">
        <Toolbar
          aria-label={taskDisplayTitle(merged!)}
          items={[
            <SidebarTrigger key="sb-trig" />,
            <ToolbarTitle key="title" className="stage-toolbar-title" title={taskDisplayTitle(merged!)} subtitle={subtitle} />,
            "spacer",
            <SegmentedControl
              key="tabs"
              className="stage-tabs-seg"
              size="sm"
              aria-label={t("对话")}
              value={board.detailTab}
              onValueChange={(v) => board.setDetailTab(v as DetailTab)}
              items={[
                { value: "chat", label: t("对话") },
                { value: "files", label: fileCount > 0 ? t("改动文件 ({count})", { count: fileCount }) : t("改动文件") },
              ]}
            />,
            ctxPct != null ? (
              <div
                key="ctx"
                className={`ctx-pill num ${ctxPct >= 90 ? "danger" : ctxPct >= 75 ? "warn" : ""}`}
                title={ctxPct >= 75 ? t("上下文偏高，建议接力") : t("上下文 {percent}%", { percent: Math.round(ctxPct) })}
              >
                <div className="ctx-prog-wrap">
                  <Progress aria-label={t("上下文")} max={100} value={Math.min(100, Math.round(ctxPct))} />
                </div>
                <span>{Math.round(ctxPct)}%</span>
              </div>
            ) : null,
            canStop ? (
              <Button
                key="stop"
                size="sm"
                destructive
                icon={<StopIcon />}
                loading={Boolean(board.stopping[summary.thread_id])}
                onClick={() => void board.stopThread(summary.thread_id)}
              >
                {t("停止")}
              </Button>
            ) : null,
            <Menu key="more" aria-label={t("更多操作")} align="end" items={menuItems} />,
          ]}
        />
      </div>

      {/* Pure White Reading ScrollArea */}
      <ScrollArea
        ref={scrollAreaRef}
        className="stage-scroll"
        bar={64}
        foot={showComposer ? dockHeight + 20 : 24}
        onScroll={handleScroll}
      >
        <div
          className="stage-paper"
          onClick={handleBodyClick}
          onKeyDown={handleBodyKeyDown}
        >
          {merged?.guard_alert && (
            <div className="reading-col guard-wrap">
              <div className="guard-inline" role="status">
                <div className="guard-copy">
                  <strong><AlertIcon className="ui-ico" /> {merged.guard_alert.title}</strong>
                  <p>{merged.guard_alert.detail}</p>
                  {merged.guard_alert.files?.length ? (
                    <p className="mono">{merged.guard_alert.files.join(" · ")}</p>
                  ) : null}
                </div>
                <div className="guard-actions">
                  {canStop && (
                    <Button
                      size="sm"
                      destructive
                      loading={Boolean(board.stopping[summary.thread_id])}
                      onClick={() => void board.stopThread(summary.thread_id)}
                    >
                      {t("立即停止")}
                    </Button>
                  )}
                  {board.canMessageHost && (
                    <Button
                      size="sm"
                      loading={Boolean(board.guardBusy[summary.thread_id])}
                      onClick={() => void board.askGuardIntervention(merged as TaskItem)}
                    >
                      {t("让 Gemini 介入")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}

          {(detail?.pending_approvals?.length ?? 0) > 0 && (
            <div className="reading-col guard-wrap">
              {detail!.pending_approvals!.map((req) => (
                <div key={req.request_id} className="guard-inline" role="alert">
                  <div className="guard-copy">
                    <strong><AlertIcon className="ui-ico" /> {req.title}</strong>
                    <p className="mono">{req.detail}</p>
                  </div>
                  <div className="guard-actions">
                    <Button
                      size="sm"
                      variant="filled"
                      loading={Boolean(board.respondingApproval[req.request_id])}
                      onClick={() => void board.respondApproval(req.request_id, "accept")}
                    >
                      {t("允许本次")}
                    </Button>
                    <Button
                      size="sm"
                      loading={Boolean(board.respondingApproval[req.request_id])}
                      onClick={() => void board.respondApproval(req.request_id, "acceptForSession")}
                    >
                      {t("本会话允许")}
                    </Button>
                    <Button
                      size="sm"
                      destructive
                      loading={Boolean(board.respondingApproval[req.request_id])}
                      onClick={() => void board.respondApproval(req.request_id, "decline")}
                    >
                      {t("拒绝")}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {summary.spawning ? (
            <div className="reading-col detail-loading">
              <div className="sb-loading-pill">
                <Spinner size="sm" aria-label={t("正在初始化会话...")} />
                <span>{t("正在初始化会话...")}</span>
              </div>
              <div className="sk-bar sk-p1" />
              <div className="sk-bar sk-p2" />
            </div>
          ) : board.detailError && !detail ? (
            <div className="empty-state err">
              <p>{t("读取失败：{error}", { error: board.detailError })}</p>
              <Button size="sm" onClick={() => void board.refreshDetail(summary.thread_id)}>{t("重试")}</Button>
            </div>
          ) : !detail || board.detailLoading ? (
            <ThreadSkeleton />
          ) : board.detailTab === "files" ? (
            <FilesDiffView board={board} detail={detail} />
          ) : groupedEvents.length === 0 ? (
            <div className="reading-col"><div className="empty-state">{t("暂无对话记录。")}</div></div>
          ) : (
            <div className="reading-col stage-fade-in">
              {groupedEvents.map((item, idx) => {
                if (item.type === "aborted") {
                  return <div key={stableMsgKey("ab", item.ev.turn_id, item.ev.ts, item.ev.title)} className="turn-divider">{item.ev.title || t("执行已中断")}</div>;
                }
                if (item.type === "compacted") {
                  return <div key={stableMsgKey("cp", item.ev.turn_id, item.ev.ts, item.ev.title)} className="turn-divider">{t("上下文已压缩")}</div>;
                }
                if (item.type === "work") {
                  const isActive = idx === groupedEvents.length - 1 && merged?.status === "running";
                  const tools = item.steps.filter((s) => s.kind === "tool");
                  const dur = formatDuration(item.duration_ms);
                  const label = isActive
                    ? (tools.length ? t("正在执行 · {count} 步", { count: tools.length }) : t("正在执行"))
                    : [tools.length ? t("已完成 {count} 步", { count: tools.length }) : t("思考与过程"), dur].filter(Boolean).join(" · ");
                  let n = 0;
                  const seenStepKeys = new Map<string, number>();
                  const stepKey = (s: { kind: string; event_id?: string; ts: string; tool_name?: string; title: string }) => {
                    if (s.event_id) return s.event_id;
                    const base = `${s.kind}:${s.ts || ""}:${s.tool_name || ""}:${s.title.slice(0, 32)}`;
                    const cnt = (seenStepKeys.get(base) || 0) + 1;
                    seenStepKeys.set(base, cnt);
                    return cnt > 1 ? `${base}#${cnt}` : base;
                  };
                  return (
                    <details key={item.key} className="work-group">
                      <summary>
                        <ChevronRightIcon className="ui-ico chev" />
                        {isActive && <Spinner size="sm" aria-label={t("正在执行")} />}
                        <span>{label}</span>
                      </summary>
                      <div className="work-rail">
                        {item.steps.map((s) => {
                          const sKey = stepKey(s);
                          if (s.kind === "assistant") {
                            const txt = (s.detail || s.title || "").trim();
                            return txt ? <div key={sKey} className="work-commentary">{txt}</div> : null;
                          }
                          n += 1;
                          const dTxt = (s.detail || "").trim();
                          const oTxt = (s.output || "").trim();
                          const bodyTxt = dTxt && oTxt && dTxt !== oTxt ? `${dTxt}\n\n${oTxt}` : (dTxt || oTxt);
                          if (!bodyTxt) {
                            return <div key={sKey} className="step-item"><span className="step-num num">{n}.</span><span>{s.title}</span></div>;
                          }
                          return (
                            <details key={sKey} className="step-detail">
                              <summary><span className="step-num num">{n}.</span><span>{s.title}</span></summary>
                              <pre className="step-pre">{bodyTxt}</pre>
                            </details>
                          );
                        })}
                      </div>
                    </details>
                  );
                }

                const ev = item.ev;
                const raw = ev.detail || ev.title;
                const clock = formatClockTime(ev.ts);
                if (ev.kind === "user") {
                  const sender = ev.sender || "user";
                  const senderIcon = sender === "gemini"
                    ? <SparklesIcon className="ui-ico" />
                    : sender === "board"
                      ? <TerminalIcon className="ui-ico" />
                      : <UserIcon className="ui-ico" />;
                  const long = raw.length > 260 || raw.split("\n").length > 5;
                  const pKey = stableMsgKey("u", ev.turn_id, ev.ts, raw);
                  const isOpen = Boolean(expandedPrompts[pKey]);
                  return (
                    <article key={pKey} className={`msg-user sender-${sender}`}>
                      <header className="msg-role-head">
                        <span className={`role-chip sender-${sender}`}>
                          {senderIcon}
                          <span>{senderLabel(ev.sender)}</span>
                        </span>
                        {clock && <time className="msg-time num">{clock}</time>}
                      </header>
                      {long && !isOpen ? (
                        <div className="prompt-preview collapsed">{raw}</div>
                      ) : (
                        <MarkdownView content={raw} locale={board.locale} className="md-body prompt-content" />
                      )}
                      {long && (
                        <button
                          type="button"
                          className="prompt-toggle"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedPrompts((prev) => ({ ...prev, [pKey]: !isOpen }))}
                        >
                          {t(isOpen ? "收起全文" : "展开全文")}
                        </button>
                      )}
                    </article>
                  );
                }
                return (
                  <article key={stableMsgKey("a", ev.turn_id, ev.ts, raw)} className="msg-codex">
                    <header className="msg-role-head codex">
                      <span className="role-chip sender-codex">
                        <CodexIcon className="ui-ico" />
                        <span>Codex</span>
                      </span>
                      <span className="msg-role-tag">{t(ROLE_META[role].label)}</span>
                      {clock && <time className="msg-time num">{clock}</time>}
                      <button
                        type="button"
                        className="msg-copy-btn"
                        aria-label={t("复制回复")}
                        onClick={() => void board.copyText(raw)}
                      >
                        <CopyIcon className="ui-ico" />
                        <span>{t("复制回复")}</span>
                      </button>
                    </header>
                    <MarkdownView content={raw} locale={board.locale} />
                  </article>
                );
              })}

              {merged?.status === "running" && detail?.streaming_text && (
                <article className="msg-codex">
                  <header className="msg-role-head codex">
                    <span className="role-chip sender-codex">
                      <Spinner size="sm" aria-label={t("正在执行")} />
                      <span>Codex</span>
                    </span>
                    <span className="msg-role-tag">{t("正在执行")}</span>
                  </header>
                  <MarkdownView content={detail.streaming_text} locale={board.locale} />
                </article>
              )}

              {liveLines.length > 0 && (
                <section className="live-terminal">
                  <div className="live-terminal-head">
                    <TerminalIcon className="ui-ico" />
                    <span>{t("实时输出")}</span>
                  </div>
                  <pre>{liveLines.join("\n")}</pre>
                </section>
              )}
            </div>
          )}
        </div>
      </ScrollArea>

      {/* Floating Bottom Composer Island (plain frosted surface hosting Glisse controls — no glass-on-glass) */}
      {showComposer && (
        <div className="floating-bottom-dock" ref={bottomDockRef}>
          <div className="composer-island-wrap">
            {board.draftText.trim().length === 0 && (
              <div className="quick-hints">
                {QUICK_PROMPTS.map((key) => (
                  <button
                    type="button"
                    key={key}
                    className="quick-hint"
                    onClick={() => {
                      board.setDraftText(t(key));
                      textareaRef.current?.focus();
                    }}
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
            )}

            <div className="composer-dock">
              <textarea
                ref={textareaRef}
                className="composer-textarea"
                rows={1}
                aria-label={t("发送指导（⌘/Ctrl + Enter）...")}
                placeholder={t("发送指导（⌘/Ctrl + Enter）...")}
                value={board.draftText}
                onChange={(e) => board.setDraftText(e.target.value)}
                onKeyDown={(e) => {
                  if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void board.sendGuidance(summary.thread_id, board.draftText);
                  }
                }}
              />
              <div className="composer-foot">
                <div className="composer-left">
                  {isHeadless ? (
                    <>
                      <div className="composer-model-pick">
                        <Combobox
                          size="sm"
                          aria-label={t("下轮模型")}
                          items={modelItems}
                          value={board.draftModel || null}
                          onValueChange={(v) => handleDraftModelChange(v ?? "")}
                          inputValue={board.draftModel}
                          onInputValueChange={handleDraftModelChange}
                          onBlur={() => {
                            const trimmed = board.draftModel.trim();
                            if (trimmed !== board.draftModel) handleDraftModelChange(trimmed);
                          }}
                          placeholder={fallbackModel ? t("默认 ({value})", { value: fallbackModel }) : t("默认模型")}
                        />
                      </div>
                      <Select
                        size="sm"
                        aria-label={t("思考强度")}
                        items={effortItems}
                        value={board.draftEffort}
                        onValueChange={board.setDraftEffort}
                      />
                    </>
                  ) : (
                    <span className="desktop-note">
                      {runtimeSummary(merged!) ? `${originLabel(merged!)} · ${runtimeSummary(merged!)}` : t("跟随 Desktop 窗口")}
                    </span>
                  )}
                </div>

                <div className="composer-right">
                  {board.canUpdateContext && detail && (
                    <Button
                      size="sm"
                      onClick={() => void board.attachToGemini(detail)}
                    >
                      {t("附加上下文")}
                    </Button>
                  )}
                  {board.canMessageHost && detail && (
                    <Button
                      size="sm"
                      icon={<SparklesIcon />}
                      onClick={() => void board.askGeminiReview(detail)}
                    >
                      {t("发给 Gemini 审阅")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="filled"
                    icon={<SendIcon />}
                    aria-label={t("发送指导（⌘/Ctrl + Enter）...")}
                    loading={board.sending}
                    disabled={!board.draftText.trim()}
                    onClick={() => void board.sendGuidance(summary.thread_id, board.draftText)}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
