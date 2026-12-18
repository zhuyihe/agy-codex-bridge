import { useMemo, useState } from "react";
import {
  Button, ContextMenu, ScrollArea, SearchField, SegmentedControl, Sidebar, SidebarContent, SidebarFooter,
  SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel, SidebarHeader,
  SidebarMenu, SidebarMenuAction, SidebarMenuButton, SidebarMenuItem, useSidebar,
} from "glisse";
import {
  elapsedTime, originKind, originLabel, relativeAge, runtimeSummary, shortDirName, taskDisplayTitle,
} from "../helpers";
import { t } from "../i18n";
import type { BoardController } from "../hooks/boardContract";
import { ROLE_META, type FilterMode, type TaskItem, type ViewMode } from "../types";
import {
  ArchiveIcon, CommandIcon, MoreIcon, PlusIcon, RefreshIcon, RestoreIcon, SettingsIcon, StopIcon, TrashIcon,
} from "./Icons";

declare const __APP_VERSION__: string;
const UI_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.5.3";
const DEFAULT_VISIBLE_PER_FOLDER = 5;

interface SessionSidebarProps {
  board: BoardController;
  sidebarWidth: number;
  onOpenNewTask: () => void;
  onOpenPalette: () => void;
  onOpenSettings: () => void;
  onOpenUpdate: () => void;
  onRequestCleanFolder: (cwd: string, historyCount: number) => void;
  onRequestDelete: (tid: string, title: string) => void;
  onStartResize: (e: React.PointerEvent<HTMLDivElement>) => void;
  onStepResize: (delta: number) => void;
  onResetResize: () => void;
}

export function SessionSidebar({
  board,
  sidebarWidth,
  onOpenNewTask,
  onOpenPalette,
  onOpenSettings,
  onOpenUpdate,
  onRequestCleanFolder,
  onRequestDelete,
  onStartResize,
  onStepResize,
  onResetResize,
}: SessionSidebarProps) {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [dismissedBanner, setDismissedBanner] = useState<string>("");
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const { isMobile, setOpenMobile } = useSidebar();

  // Touch nowTick so live timers tick smoothly every 1s
  void board.nowTick;

  const grouped = useMemo(() => {
    const q = board.search.trim().toLowerCase();
    const source = board.filter === "archived" ? board.archivedTasks : board.tasks;
    const visible = source.filter((item) => {
      if (board.filter === "running" && item.status !== "running") return false;
      if (q) {
        const hay = `${taskDisplayTitle(item)} ${item.cwd} ${item.model || ""} ${item.thread_id} ${ROLE_META[item.role || "dev"]?.label || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const map = new Map<string, TaskItem[]>();
    for (const item of visible) {
      const key = item.cwd || "(未指定目录)";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    }
    const sameDir = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const keys = Array.from(map.keys()).sort((a, b) => {
      if (sameDir(a, b)) return 0;
      if (board.defaultCwd && sameDir(a, board.defaultCwd)) return -1;
      if (board.defaultCwd && sameDir(b, board.defaultCwd)) return 1;
      const aRun = board.tasks.filter((x) => (x.cwd || "(未指定目录)") === a && x.status === "running").length;
      const bRun = board.tasks.filter((x) => (x.cwd || "(未指定目录)") === b && x.status === "running").length;
      if (aRun !== bRun) return bRun - aRun;
      return (map.get(b)![0]?.mtime || 0) - (map.get(a)![0]?.mtime || 0);
    });
    return { map, keys };
  }, [board.tasks, board.archivedTasks, board.filter, board.search, board.defaultCwd]);

  const handleSelectThread = (tid: string) => {
    board.setViewMode("tasks");
    board.selectThread(tid);
    if (isMobile) setOpenMobile(false);
  };

  const isFirstLoad = (!board.initialSettled && board.tasks.length === 0)
    || (board.filter === "archived" && board.archivedLoading && board.archivedTasks.length === 0);

  return (
    <Sidebar
      collapsible="offcanvas"
      value={board.selectedId}
      onValueChange={(val) => { if (val) handleSelectThread(val); }}
    >
      <SidebarHeader>
        <div className="sb-top-row">
          <div className="sb-seg-grow">
            <SegmentedControl
              size="sm"
              aria-label={t("会话")}
              value={board.viewMode}
              onValueChange={(v) => {
                board.setViewMode(v as ViewMode);
                if (isMobile && v === "arena") setOpenMobile(false);
              }}
              items={[
                { value: "tasks", label: t("会话") },
                { value: "arena", label: t("擂台") },
              ]}
            />
          </div>
          <Button
            size="sm"
            variant="filled"
            icon={<PlusIcon />}
            aria-label={t("新建任务")}
            onClick={onOpenNewTask}
          />
        </div>

        <SearchField
          size="sm"
          aria-label={t("搜索会话或项目...")}
          placeholder={t("搜索会话或项目...")}
          value={board.search}
          onValueChange={board.setSearch}
          trailing={<kbd className="kbd-hint">⌘K</kbd>}
        />

        <div className="sb-seg-wrap">
          <SegmentedControl
            size="sm"
            aria-label={t("全部")}
            value={board.filter}
            onValueChange={(v) => board.setFilter(v as FilterMode)}
            items={[
              { value: "all", label: t("全部") },
              { value: "running", label: t("运行中") },
              { value: "archived", label: t("已归档") },
            ]}
          />
        </div>
      </SidebarHeader>

      <ScrollArea className="sb-scroll" bar={118} foot={48}>
        <SidebarContent>
          {(() => {
            const u = board.updateStatus;
            if (!u) return null;
            if (u.restart_required && dismissedBanner !== `done:${u.current_version}`) {
              return (
                <div className="sb-update-banner updated" role="status">
                  <button type="button" className="sb-update-info" onClick={onOpenUpdate}>
                    <span className="sb-update-tag">{t("已更新")}</span>
                    <span className="sb-update-text num">{t("已升级 v{version}，重开生效", { version: u.current_version })}</span>
                  </button>
                  <button
                    type="button"
                    className="sb-update-close"
                    aria-label={t("关闭")}
                    onClick={() => setDismissedBanner(`done:${u.current_version}`)}
                  >
                    ×
                  </button>
                </div>
              );
            }
            if (u.has_update && u.latest_version && dismissedBanner !== u.latest_version) {
              return (
                <div className="sb-update-banner" role="status">
                  <button type="button" className="sb-update-info" onClick={onOpenUpdate} title={t("查看发布说明")}>
                    <span className="sb-update-tag">{t("新版")}</span>
                    <span className="sb-update-text num">v{u.latest_version}</span>
                  </button>
                  <div className="sb-update-actions">
                    <Button
                      size="sm"
                      variant="filled"
                      loading={board.applyingUpdate}
                      onClick={async () => {
                        if (!u.can_auto_update) {
                          if (u.release_url) void board.openExternalLink(u.release_url);
                          else onOpenUpdate();
                          return;
                        }
                        const res = await board.applyUpdate();
                        if (!res.ok) onOpenUpdate();
                      }}
                    >
                      {t(u.can_auto_update ? "立即升级" : "查看发布页")}
                    </Button>
                    <button
                      type="button"
                      className="sb-update-close"
                      aria-label={t("稍后提醒")}
                      disabled={board.applyingUpdate}
                      onClick={() => setDismissedBanner(u.latest_version!)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            }
            return null;
          })()}
          {isFirstLoad ? (
            <div className="sb-skeleton-wrap" aria-busy="true" aria-label={t("正在同步本地会话...")}>
              {[
                { folder: "40%", rows: [["78%", "52%"], ["64%", "44%"], ["84%", "58%"]] },
                { folder: "34%", rows: [["70%", "48%"], ["82%", "54%"]] },
              ].map((g, gi) => (
                <div key={gi} className="sk-group">
                  <div className="sk-folder-row">
                    <div className="sk-bar sk-folder" style={{ width: g.folder }} />
                    <div className="sk-bar sk-cnt" />
                  </div>
                  {g.rows.map(([tw, sw], ri) => (
                    <div key={ri} className="sk-row">
                      <div className="sk-row-top">
                        <div className="sk-bar sk-title" style={{ width: tw }} />
                        <div className="sk-bar sk-time" />
                      </div>
                      <div className="sk-bar sk-sub" style={{ width: sw }} />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : board.filter === "archived" && board.archivedError ? (
            <div className="empty-state err">
              <p>{board.archivedError}</p>
              <Button size="sm" onClick={() => void board.refreshArchived()}>{t("重试")}</Button>
            </div>
          ) : board.listError && board.tasks.length === 0 ? (
            <div className="empty-state err">
              <p>{t("加载失败：{error}", { error: board.listError })}</p>
              <Button size="sm" onClick={() => void (board.connected ? board.refreshList(true) : board.reconnectHost())}>
                {t(board.connected ? "重试" : "重新连接")}
              </Button>
            </div>
          ) : grouped.keys.length === 0 ? (
            <div className="empty-state">
              <p>{t(board.filter === "archived" ? "暂无已归档会话" : "暂无会话")}</p>
              {board.filter !== "archived" && (
                <p className="muted-copy">{t("点击「新建」或让 Gemini 派发任务。")}</p>
              )}
            </div>
          ) : (
            grouped.keys.map((dir) => {
              const items = grouped.map.get(dir)!;
              const runCnt = board.filter === "archived" ? 0 : items.filter((i) => i.status === "running").length;
              const historyCnt = board.tasks.filter((x) => (x.cwd || "(未指定目录)") === dir && x.status !== "running").length;
              const showAll = Boolean(expandedFolders[dir]) || Boolean(board.search.trim());
              const isCurrent = Boolean(board.defaultCwd && dir.toLowerCase() === board.defaultCwd.toLowerCase());

              let shown = items;
              let hiddenCnt = 0;
              if (!showAll && items.length > DEFAULT_VISIBLE_PER_FOLDER) {
                const running = items.filter((i) => i.status === "running");
                const idle = items.filter((i) => i.status !== "running").slice(0, Math.max(DEFAULT_VISIBLE_PER_FOLDER - running.length, 3));
                shown = [...running, ...idle];
                if (board.selectedId && !shown.some((i) => i.thread_id === board.selectedId)) {
                  const hit = items.find((i) => i.thread_id === board.selectedId);
                  if (hit) shown.push(hit);
                }
                hiddenCnt = items.length - shown.length;
              }

              return (
                <SidebarGroup key={dir} collapsible defaultOpen>
                  <SidebarGroupLabel title={dir} className="sb-group-label">
                    <span className="sb-folder-title">{shortDirName(dir)}</span>
                    {isCurrent && <span className="sb-folder-cur">{t("当前")}</span>}
                    <span className={`sb-folder-cnt num ${runCnt > 0 ? "running" : ""}`}>
                      {runCnt > 0 ? runCnt : items.length}
                    </span>
                  </SidebarGroupLabel>
                  {board.filter !== "archived" && historyCnt > 5 && (
                    <SidebarGroupAction
                      className="sb-group-clean"
                      aria-label={t("归档旧会话")}
                      title={t("归档旧会话")}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestCleanFolder(dir, historyCnt);
                      }}
                    >
                      <ArchiveIcon className="ui-ico" />
                    </SidebarGroupAction>
                  )}
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {shown.map((item) => {
                        const dotCls = item.guard_alert || item.status === "aborted" || item.status === "failed"
                          ? "err" : item.stalled ? "stalled" : item.status === "running" ? "running" : item.status === "stale" ? "stale" : "";
                        const rt = runtimeSummary(item);
                        const roleTxt = t(ROLE_META[item.role || "dev"]?.label || "开发");
                        const subLeft = board.filter !== "archived" && item.status === "running" && item.active_step
                          ? item.active_step
                          : [rt, roleTxt].filter(Boolean).join(" · ") || item.last_reply_preview || "";
                        const kind = originKind(item);
                        const showOrigin = kind !== "headless";
                        const timeText = item.status === "running" && item.turn_started_at != null
                          ? elapsedTime(item.turn_started_at)
                          : relativeAge(item.mtime);

                        const rowTitle = taskDisplayTitle(item);
                        const rowMenuItems: any[] = board.filter === "archived"
                          ? [
                              {
                                label: t("恢复"),
                                icon: <RestoreIcon />,
                                disabled: Boolean(board.restoring[item.thread_id]),
                                onSelect: () => void board.unarchiveThread(item.thread_id),
                              },
                              "separator",
                              {
                                label: t("永久删除"),
                                icon: <TrashIcon />,
                                destructive: true,
                                onSelect: () => onRequestDelete(item.thread_id, rowTitle),
                              },
                            ]
                          : [
                              ...(item.stoppable && item.status === "running" ? [{
                                label: t("停止"),
                                icon: <StopIcon />,
                                disabled: Boolean(board.stopping[item.thread_id]),
                                onSelect: () => void board.stopThread(item.thread_id),
                              }] : []),
                              ...(!item.spawning ? [{
                                label: t("归档"),
                                icon: <ArchiveIcon />,
                                onSelect: () => void board.archiveThread(item.thread_id),
                              }] : []),
                              ...((!item.spawning || (item.stoppable && item.status === "running")) ? ["separator"] : []),
                              {
                                label: t("永久删除"),
                                icon: <TrashIcon />,
                                destructive: true,
                                onSelect: () => onRequestDelete(item.thread_id, rowTitle),
                              },
                            ];

                        return (
                          <SidebarMenuItem key={item.thread_id}>
                            <ContextMenu
                              aria-label={t("更多操作")}
                              className="sb-row-ctx"
                              items={rowMenuItems}
                              onOpenChange={(open) => setMenuOpenId((cur) => (open ? item.thread_id : cur === item.thread_id ? null : cur))}
                            >
                              <SidebarMenuButton
                                value={item.thread_id}
                                size="lg"
                                isActive={board.viewMode === "tasks" && board.selectedId === item.thread_id}
                                onClick={() => handleSelectThread(item.thread_id)}
                              >
                                {dotCls && <span className={`pulse-dot sb-status-dot ${dotCls}`} aria-hidden="true" />}
                                <div className="sb-row">
                                  <div className="sb-row-top">
                                    <span className="sb-row-title">{rowTitle}</span>
                                    {board.filter !== "archived" && (
                                      <span className="sb-row-time num">{timeText}</span>
                                    )}
                                  </div>
                                  <div className="sb-row-sub">
                                    <span className="sb-row-meta">{subLeft}</span>
                                    {showOrigin && (
                                      <span className={`sb-origin-pill ${kind === "desktop" ? "desktop" : ""}`}>
                                        {originLabel(item)}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </SidebarMenuButton>
                              <SidebarMenuAction
                                showOnHover
                                className="sb-row-more"
                                aria-label={t("更多操作")}
                                title={t("更多操作")}
                                aria-expanded={menuOpenId === item.thread_id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  e.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
                                    bubbles: true,
                                    cancelable: true,
                                    button: 2,
                                    clientX: rect.right,
                                    clientY: rect.bottom + 4,
                                  }));
                                }}
                              >
                                <MoreIcon className="ui-ico" />
                              </SidebarMenuAction>
                            </ContextMenu>
                          </SidebarMenuItem>
                        );
                      })}
                    </SidebarMenu>
                    {hiddenCnt > 0 && (
                      <button
                        type="button"
                        className="sb-more-btn"
                        onClick={() => setExpandedFolders((prev) => ({ ...prev, [dir]: true }))}
                      >
                        {t("展开其余 {count} 条", { count: hiddenCnt })}
                      </button>
                    )}
                    {showAll && !board.search.trim() && items.length > DEFAULT_VISIBLE_PER_FOLDER && (
                      <button
                        type="button"
                        className="sb-more-btn"
                        onClick={() => setExpandedFolders((prev) => ({ ...prev, [dir]: false }))}
                      >
                        {t("收起")}
                      </button>
                    )}
                  </SidebarGroupContent>
                </SidebarGroup>
              );
            })
          )}
        </SidebarContent>
      </ScrollArea>

      <SidebarFooter>
        <div className="sb-foot-row">
          <div className="sb-foot-left">
            <Button size="sm" icon={<CommandIcon />} aria-label={t("命令面板")} onClick={onOpenPalette}>
              K
            </Button>
            {(() => {
              const u = board.updateStatus;
              const cur = u?.current_version || UI_VERSION;
              const hasUp = Boolean(u?.has_update && u.latest_version);
              const needsRestart = Boolean(u?.restart_required);
              const label = hasUp ? `↑ v${u!.latest_version}` : needsRestart ? `✓ v${cur}` : `v${cur}`;
              const tip = hasUp
                ? t("发现新版本 v{version}，点击升级", { version: u!.latest_version! })
                : needsRestart
                  ? t("已升级至 v{version}，请在插件页关闭再重开本插件生效", { version: cur })
                  : t("检查更新");
              return (
                <button
                  type="button"
                  className={`sb-ver-pill num${hasUp ? " has-update" : needsRestart ? " updated" : ""}`}
                  title={tip}
                  aria-label={tip}
                  onClick={onOpenUpdate}
                >
                  {label}
                </button>
              );
            })()}
          </div>
          <div className="sb-foot-right">
            <Button
              size="sm"
              icon={<RefreshIcon />}
              aria-label={t("刷新")}
              onClick={() => {
                void board.refreshList(true);
                if (board.filter === "archived") void board.refreshArchived();
              }}
            />
            <Button
              size="sm"
              icon={<SettingsIcon />}
              aria-label={t("设置")}
              onClick={onOpenSettings}
            />
          </div>
        </div>
      </SidebarFooter>

      <div
        className="rail-resizer"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-valuemin={260}
        aria-valuemax={480}
        aria-valuenow={sidebarWidth}
        aria-label={t("双击恢复默认宽度")}
        title={t("双击恢复默认宽度")}
        onPointerDown={onStartResize}
        onDoubleClick={onResetResize}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            onStepResize(-16);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            onStepResize(16);
          } else if (e.key === "Home" || e.key === "Enter") {
            e.preventDefault();
            onResetResize();
          }
        }}
      />
    </Sidebar>
  );
}
