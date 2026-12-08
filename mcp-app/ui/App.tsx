import { useEffect, useRef, useState } from "react";
import { Glass, SidebarInset, SidebarProvider } from "glisse";
import { t } from "./i18n";
import { useBoard } from "./hooks/useBoard";
import { ArenaView } from "./components/ArenaView";
import { Modals, type ConfirmState } from "./components/Modals";
import { SessionSidebar } from "./components/SessionSidebar";
import { ThreadView } from "./components/ThreadView";

export function App() {
  const board = useBoard();
  const appRootRef = useRef<HTMLDivElement>(null);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [arenaOpen, setArenaOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("agy-codex-bridge.rail-width"));
      if (Number.isFinite(saved) && saved >= 260 && saved <= 480) return saved;
    } catch {}
    return 324;
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleStartResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    const root = appRootRef.current;
    const target = e.currentTarget;
    const activePointerId = e.pointerId;
    const clamp = (x: number) => Math.max(260, Math.min(480, Math.round(x - 8)));
    let latestW = clamp(e.clientX);

    root?.setAttribute("data-resizing", "");
    try { target.setPointerCapture(activePointerId); } catch {}

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      latestW = clamp(ev.clientX);
      root?.style.setProperty("--lg-sidebar-width", `${latestW}px`);
    };
    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      root?.removeAttribute("data-resizing");
      try { target.releasePointerCapture(activePointerId); } catch {}
      setSidebarWidth(latestW);
      try { localStorage.setItem("agy-codex-bridge.rail-width", String(latestW)); } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const handleStepResize = (delta: number) => {
    setSidebarWidth((prev) => {
      const next = Math.max(260, Math.min(480, prev + delta));
      appRootRef.current?.style.setProperty("--lg-sidebar-width", `${next}px`);
      try { localStorage.setItem("agy-codex-bridge.rail-width", String(next)); } catch {}
      return next;
    });
  };

  const handleResetResize = () => {
    appRootRef.current?.style.setProperty("--lg-sidebar-width", "324px");
    setSidebarWidth(324);
    try { localStorage.setItem("agy-codex-bridge.rail-width", "324"); } catch {}
  };

  return (
    <div
      ref={appRootRef}
      className="app-root"
      style={{ "--lg-sidebar-width": `${sidebarWidth}px` } as React.CSSProperties}
    >
      <SidebarProvider defaultOpen breakpoint={860} shortcut="b">
        <SessionSidebar
          board={board}
          sidebarWidth={sidebarWidth}
          onOpenNewTask={() => setSpawnOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenUpdate={() => {
            setUpdateOpen(true);
            if (!board.updateStatus?.has_update && !board.updateStatus?.restart_required) {
              void board.checkUpdate(true, true);
            }
          }}
          onStartResize={handleStartResize}
          onStepResize={handleStepResize}
          onResetResize={handleResetResize}
          onRequestCleanFolder={(cwd, count) => {
            setConfirm({
              title: t("清理"),
              description: `${cwd} (${count})`,
              confirmLabel: t("确认清旧?"),
              destructive: true,
              onConfirm: () => board.cleanFolderHistory(cwd),
            });
          }}
          onRequestDelete={(tid, title) => {
            setConfirm({
              title: t("永久删除会话"),
              description: t("确定永久删除「{title}」？此操作不可恢复。", { title }),
              confirmLabel: t("确认删除"),
              destructive: true,
              onConfirm: () => board.deleteThread(tid),
            });
          }}
        />

        <SidebarInset>
          {board.viewMode === "arena" ? (
            <ArenaView
              board={board}
              onOpenNewArena={() => setArenaOpen(true)}
              onRequestResolve={(arenaId, act, title) => {
                setConfirm({
                  title: t(act === "discard" ? "放弃并清理" : act === "a" ? "采纳 A 并合并" : "采纳 B 并合并"),
                  description: title,
                  confirmLabel: t(act === "discard" ? "放弃并清理" : act === "a" ? "采纳 A 并合并" : "采纳 B 并合并"),
                  destructive: act === "discard",
                  onConfirm: () => board.resolveArena(arenaId, act),
                });
              }}
            />
          ) : (
            <ThreadView
              board={board}
              onOpenNewTask={() => setSpawnOpen(true)}
              onOpenNewArena={() => setArenaOpen(true)}
              onOpenPalette={() => setPaletteOpen(true)}
              onRequestHandoff={(tid, title) => {
                setConfirm({
                  title: t("接力"),
                  description: title,
                  confirmLabel: t("确认接力?"),
                  onConfirm: () => board.handoffThread(tid),
                });
              }}
              onRequestDelete={(tid, title) => {
                setConfirm({
                  title: t("永久删除会话"),
                  description: t("确定永久删除「{title}」？此操作不可恢复。", { title }),
                  confirmLabel: t("确认删除"),
                  destructive: true,
                  onConfirm: () => board.deleteThread(tid),
                });
              }}
            />
          )}
        </SidebarInset>
      </SidebarProvider>

      <Modals
        board={board}
        spawnOpen={spawnOpen}
        onSpawnOpenChange={setSpawnOpen}
        arenaOpen={arenaOpen}
        onArenaOpenChange={setArenaOpen}
        paletteOpen={paletteOpen}
        onPaletteOpenChange={setPaletteOpen}
        updateOpen={updateOpen}
        onUpdateOpenChange={setUpdateOpen}
        settingsOpen={settingsOpen}
        onSettingsOpenChange={setSettingsOpen}
        confirm={confirm}
        onCloseConfirm={() => setConfirm(null)}
      />

      {board.toast && (
        <div className="toast-host" role="status" aria-live="polite">
          <Glass
            variant="regular"
            tint={board.toast.isErr ? "rgb(220 38 38 / 0.16)" : undefined}
            className={`toast-pill ${board.toast.isErr ? "err" : ""}`}
          >
            {board.toast.message}
          </Glass>
        </div>
      )}
    </div>
  );
}
