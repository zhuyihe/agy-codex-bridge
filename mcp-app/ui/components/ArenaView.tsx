import { useEffect, useRef, useState } from "react";
import {
  Button, ScrollArea, SegmentedControl, Select, SidebarTrigger, Spinner, Toolbar, ToolbarTitle,
} from "glisse";
import {
  elapsedTime, formatDuration, formatNumber, handleMarkdownInteraction, handleMarkdownKeyDown,
  shortDirName, statusLabel,
} from "../helpers";
import { t } from "../i18n";
import type { BoardController } from "../hooks/boardContract";
import { ROLE_META, type Arena } from "../types";
import { AlertIcon, PlusIcon, RefreshIcon, SparklesIcon } from "./Icons";
import { MarkdownView } from "./MarkdownView";

interface ArenaViewProps {
  board: BoardController;
  onOpenNewArena: () => void;
  onRequestResolve: (arenaId: string, act: "a" | "b" | "discard", title: string) => void;
}

function arenaStatusLabel(s: string): string {
  const m: Record<string, string> = {
    running: "运行中", merged: "已合并", discarded: "已清理", conflict: "合并冲突", ready: "等待裁决",
  };
  return t(m[s] || "等待裁决");
}

function laneSnapshot(board: BoardController, arena: Arena, side: "a" | "b") {
  const c = arena.candidates[side === "a" ? 0 : 1];
  const d = c.thread_id ? board.arenaDetails[c.thread_id] : undefined;
  const events = d?.timeline || [];
  const dur = [...events].reverse().find((e) => ["turn_done", "complete"].includes(e.kind) && e.duration_ms != null)?.duration_ms;
  const testEv = [...events].reverse().find((e) => e.kind === "tool" && /(?:\b(?:pytest|vitest|jest|test|tests|tsc|typecheck)\b|测试|单测)/i.test(`${e.title} ${e.detail}`));
  const hasDetailModel = Boolean(d?.model);
  return {
    ...c,
    model: hasDetailModel ? d!.model : c.model,
    effort: hasDetailModel ? (d!.effort ?? undefined) : c.effort,
    turn_started_at: c.turn_started_at || arena.created_at,
    elapsed_ms: dur,
    guard_alert: d?.guard_alert ?? c.guard_alert,
    last_reply: d?.last_reply || c.last_reply_preview,
    test_result: testEv ? (testEv.output || testEv.detail || testEv.title).slice(-1200) : "",
    detailError: c.thread_id ? board.arenaDetailErrors[c.thread_id] : "",
  };
}

export function ArenaView({ board, onOpenNewArena, onRequestResolve }: ArenaViewProps) {
  const [mobileLane, setMobileLane] = useState<"a" | "b">("a");
  const [dockHeight, setDockHeight] = useState(56);
  const arenaDockRef = useRef<HTMLDivElement>(null);
  const arena = board.arenas.find((a) => a.arena_id === board.selectedArenaId) || board.arenas[0];
  const selectItems = board.arenas.length
    ? board.arenas.map((a) => ({ value: a.arena_id, label: `${a.title} · ${arenaStatusLabel(a.status)}` }))
    : [{ value: "", label: t("选择擂台"), disabled: true }];

  const resolved = arena ? ["merged", "discarded"].includes(arena.status) : true;
  const anyRunning = arena ? arena.candidates.some((c) => c.status === "running" || c.spawning) : false;
  const actionsDisabled = !arena || board.arenaResolving || resolved || anyRunning;

  useEffect(() => {
    if (!arena) return;
    const el = arenaDockRef.current;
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
  }, [arena?.arena_id]);

  // Touch nowTick so running elapsed counters update smoothly every 1s
  void board.nowTick;

  return (
    <div className="stage-shell">
      <div className="floating-top-bar">
        <Toolbar
          aria-label={t("同题擂台")}
          items={[
            <SidebarTrigger key="sb-trig" />,
            <ToolbarTitle
              key="title"
              title={t("同题擂台")}
              subtitle={arena ? `${shortDirName(arena.repo_cwd)} · ${arenaStatusLabel(arena.status)}` : undefined}
            />,
            "spacer",
            board.arenas.length > 0 ? (
              <Select
                key="picker"
                size="sm"
                aria-label={t("选择擂台")}
                items={selectItems}
                value={arena?.arena_id || ""}
                onValueChange={board.setSelectedArenaId}
              />
            ) : null,
            [{ label: t("刷新"), icon: <RefreshIcon />, onSelect: () => void board.refreshArenas() }],
            <Button key="new-arena" size="sm" variant="filled" icon={<PlusIcon />} onClick={onOpenNewArena}>
              {t("新建擂台")}
            </Button>,
          ]}
        />
      </div>

      <ScrollArea className="stage-scroll" bar={64} foot={arena ? dockHeight + 20 : 16}>
        {board.arenaLoading && !arena ? (
          <div className="center-loading">
            <Spinner size="md" aria-label={t("正在加载...")} />
            <span>{t("正在加载...")}</span>
          </div>
        ) : !arena ? (
          <div className="empty-state arena-empty-wrap">
            <p>{board.arenaError || t("暂无擂台，点击「新建擂台」发起双路对比。")}</p>
            <Button variant="filled" icon={<PlusIcon />} onClick={onOpenNewArena}>
              {t("新建擂台")}
            </Button>
          </div>
        ) : (
          <div className="arena-content" data-glisse-backdrop="">
            {arena.cleaned === false && (
              <div className="guard-inline" role="alert">
                <strong><AlertIcon className="ui-ico" /> {t("部分临时工作树或分支未清理")}</strong>
                {((arena.remaining_worktrees?.length ?? 0) > 0 || (arena.remaining_branches?.length ?? 0) > 0) && (
                  <p>{t("残留项：{items}", { items: [...(arena.remaining_worktrees ?? []), ...(arena.remaining_branches ?? [])].join(", ") })}</p>
                )}
                {(arena.cleanup_errors ?? []).map((err, idx) => (
                  <p key={idx}>{err}</p>
                ))}
              </div>
            )}
            <div className="arena-mobile-switch">
              <SegmentedControl
                size="sm"
                aria-label={t("同题擂台")}
                value={mobileLane}
                onValueChange={(v) => setMobileLane(v as "a" | "b")}
                items={[
                  { value: "a", label: t("A 路") },
                  { value: "b", label: t("B 路") },
                ]}
              />
            </div>

            <div className="arena-split" data-lane={mobileLane}>
              {(["a", "b"] as const).map((side) => {
                const d = laneSnapshot(board, arena, side);
                const rt = [d.model || t("默认模型"), d.effort].filter(Boolean).join(" · ");
                const elapsed = d.status === "running" && d.turn_started_at != null
                  ? elapsedTime(d.turn_started_at)
                  : formatDuration(d.elapsed_ms) || "—";
                return (
                  <article key={side} className="arena-col" data-side={side}>
                    <header className="lane-head">
                      <h2>{t(side === "a" ? "A 路" : "B 路")}</h2>
                      <span className="lane-status num">
                        {d.status === "running" && <span className="pulse-dot running" />}
                        <span>{statusLabel(d.status || "idle")}</span>
                        <span>·</span>
                        <span>{elapsed}</span>
                      </span>
                    </header>

                    <div className="lane-meta">
                      <span className="mono">{rt}</span>
                      <span>
                        {t(ROLE_META[d.role || "dev"]?.label || "开发")}
                        {d.note ? ` · ${d.note}` : ""}
                      </span>
                      <span className="num">
                        {t("改动 {count} 文件", { count: d.changed_count })}{" "}
                        <span className="stat-add">+{formatNumber(d.added)}</span>{" "}
                        <span className="stat-del">-{formatNumber(d.deleted)}</span>
                      </span>
                    </div>

                    <div className="lane-step">{d.active_step || t("等待进度...")}</div>

                    {d.guard_alert && (
                      <div className="guard-inline">
                        <strong><AlertIcon className="ui-ico" /> {d.guard_alert.title}</strong>
                        <p>{d.guard_alert.detail}</p>
                      </div>
                    )}

                    {d.detailError && <div className="inline-err">{d.detailError}</div>}

                    <div>
                      <div className="lane-label">{t("测试输出")}</div>
                      <pre className="lane-test">{d.test_result || t("暂无测试输出")}</pre>
                    </div>

                    <div>
                      <div className="lane-label">{t("最新结论")}</div>
                      {d.last_reply ? (
                        <div
                          onClick={(e) => handleMarkdownInteraction(e.target, d.worktree_path || arena.repo_cwd, board)}
                          onKeyDown={(e) => handleMarkdownKeyDown(e, d.worktree_path || arena.repo_cwd, board)}
                        >
                          <MarkdownView content={d.last_reply} locale={board.locale} />
                        </div>
                      ) : (
                        <p className="muted-copy">{t("等待结论...")}</p>
                      )}
                    </div>

                    <div>
                      <Button
                        size="sm"
                        disabled={!d.thread_id}
                        onClick={() => {
                          if (d.thread_id) {
                            board.setViewMode("tasks");
                            board.selectThread(d.thread_id);
                          }
                        }}
                      >
                        {t("查看完整对话")}
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </ScrollArea>

      {arena && (
        <div className="floating-bottom-dock" ref={arenaDockRef}>
          <Toolbar
            aria-label={t("同题擂台")}
            className="arena-dock-toolbar"
            items={[
              <Button
                key="merge-a"
                size="sm"
                variant="filled"
                disabled={actionsDisabled}
                loading={board.arenaResolving}
                onClick={() => onRequestResolve(arena.arena_id, "a", arena.title)}
              >
                {t("采纳 A 并合并")}
              </Button>,
              <Button
                key="merge-b"
                size="sm"
                disabled={actionsDisabled}
                loading={board.arenaResolving}
                onClick={() => onRequestResolve(arena.arena_id, "b", arena.title)}
              >
                {t("采纳 B 并合并")}
              </Button>,
              "spacer",
              board.canMessageHost ? (
                <Button
                  key="judge"
                  size="sm"
                  icon={<SparklesIcon />}
                  loading={board.arenaJudging}
                  onClick={() => void board.judgeArena(arena.arena_id)}
                >
                  {t("Gemini 裁判")}
                </Button>
              ) : null,
              <Button
                key="discard"
                size="sm"
                destructive
                disabled={actionsDisabled}
                onClick={() => onRequestResolve(arena.arena_id, "discard", arena.title)}
              >
                {t("放弃并清理")}
              </Button>,
            ]}
          />
        </div>
      )}
    </div>
  );
}
