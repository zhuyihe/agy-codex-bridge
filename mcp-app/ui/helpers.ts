import { getLocale, t } from "./i18n";
import type { TaskItem, TimelineEvent } from "./types";

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatNumber(n?: number | null): string {
  return n == null || !Number.isFinite(n) ? "—" : n.toLocaleString(getLocale());
}

export function formatDuration(ms?: number | null): string {
  if (ms == null || ms < 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

export function elapsedTime(startedAt: number): string {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return "";
  const startedMs = startedAt < 1e12 ? startedAt * 1000 : startedAt;
  const sec = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function relativeAge(mtimeSec?: number): string {
  if (!mtimeSec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - mtimeSec));
  if (diff < 60) return "<1m";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function formatClockTime(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function originKind(item: { originator_kind?: string; originator?: string }): "desktop" | "headless" | "cli" {
  if (item.originator_kind === "desktop" || item.originator_kind === "headless" || item.originator_kind === "cli") {
    return item.originator_kind;
  }
  const orig = String(item.originator || "");
  if (/^codex_exec$/i.test(orig)) return "headless";
  if (/desktop/i.test(orig)) return "desktop";
  return "cli";
}

export function originLabel(item: { originator_kind?: string; originator?: string }): string {
  const k = originKind(item);
  return k === "desktop" ? "Desktop" : k === "headless" ? "Headless" : "CLI";
}

export function runtimeSummary(item: { model?: string | null; effort?: string | null }): string {
  return [item.model, item.effort].filter(Boolean).join(" · ");
}

export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    running: "运行中",
    aborted: "已中断",
    failed: "失败",
    stale: "已失联",
    archived: "已归档",
    idle: "空闲",
  };
  return t(map[status] || "空闲");
}

export function shortDirName(cwd: string): string {
  if (!cwd) return t("(未指定目录)");
  return cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || cwd;
}

export function renderDiffHtml(diff: string): string {
  let oldLine: number | null = null;
  let newLine: number | null = null;
  return diff.split("\n").map((line) => {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    let oldN = "", newN = "", cls = "";
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); cls = "diff-hunk"; }
    else if (line.startsWith("diff ")) { oldLine = null; newLine = null; }
    else if (oldLine !== null && newLine !== null) {
      if (line.startsWith("+")) { cls = "diff-add"; newN = String(newLine++); }
      else if (line.startsWith("-")) { cls = "diff-del"; oldN = String(oldLine++); }
      else if (line.startsWith(" ")) { oldN = String(oldLine++); newN = String(newLine++); }
    }
    return `<span class="diff-line ${cls}"><span class="diff-ln num" aria-hidden="true">${oldN}</span><span class="diff-ln num" aria-hidden="true">${newN}</span><span class="diff-code">${esc(line)}</span></span>`;
  }).join("");
}

type GroupedItem =
  | { type: "message"; ev: TimelineEvent }
  | { type: "work"; key: string; steps: TimelineEvent[]; duration_ms?: number }
  | { type: "aborted"; ev: TimelineEvent }
  | { type: "compacted"; ev: TimelineEvent };

export function groupTimelineEvents(events: TimelineEvent[]): GroupedItem[] {
  const out: GroupedItem[] = [];
  const turnSegmentCounts = new Map<string, number>();
  let workBuf: TimelineEvent[] = [];
  let workKey = "";
  let lastAnchor = "init";

  const flush = (durationMs?: number) => {
    if (workBuf.length === 0) return;
    out.push({ type: "work", key: workKey, steps: workBuf, duration_ms: durationMs });
    workBuf = [];
    workKey = "";
  };

  for (const ev of events) {
    if (ev.kind === "user") {
      flush();
      lastAnchor = ev.turn_id || ev.ts || lastAnchor;
      out.push({ type: "message", ev });
    } else if (ev.kind === "tool" || (ev.kind === "assistant" && ev.phase === "commentary")) {
      if (workBuf.length === 0) {
        if (ev.work_group_id) {
          workKey = ev.work_group_id;
        } else {
          const turnAnchor = ev.turn_id || lastAnchor;
          const seg = turnSegmentCounts.get(turnAnchor) || 0;
          turnSegmentCounts.set(turnAnchor, seg + 1);
          workKey = `work:${turnAnchor}:${seg}`;
        }
      }
      workBuf.push(ev);
    } else if (ev.kind === "assistant") {
      flush();
      out.push({ type: "message", ev });
    } else if (ev.kind === "turn_done" || ev.kind === "complete") {
      if (workBuf.length > 0) flush(ev.duration_ms);
      else if (ev.duration_ms != null) {
        const last = out[out.length - 1];
        if (last?.type === "work" && last.duration_ms == null) last.duration_ms = ev.duration_ms;
      }
    } else if (ev.kind === "aborted") {
      flush();
      out.push({ type: "aborted", ev });
    } else if (ev.kind === "compacted") {
      flush();
      out.push({ type: "compacted", ev });
    }
  }
  flush();
  return out;
}

export function selectionInside(el: HTMLElement | null): boolean {
  if (!el) return false;
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && (el.contains(sel.anchorNode) || el.contains(sel.focusNode)));
}

export function resolveWorkspaceUri(href: string, cwd?: string): string | null {
  if (/^file:\/\//i.test(href)) {
    try {
      const u = new URL(href);
      return u.protocol === "file:" && (!u.hostname || u.hostname.toLowerCase() === "localhost") ? u.href : null;
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z]:[\\/]/.test(href)) return encodeURI(`file:///${href.replace(/\\/g, "/")}`);
  if (href.startsWith("/")) return encodeURI(`file://${href}`);
  const base = (cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!base) return null;
  const prefix = /^[A-Za-z]:\//.test(base) ? "file:///" : "file://";
  return encodeURI(`${prefix}${base}/${href.replace(/\\/g, "/").replace(/^\.\//, "")}`);
}

export interface MarkdownLinkHandlers {
  copyText: (text: string) => Promise<void>;
  openExternalLink: (url: string) => Promise<void>;
  openFileInPane: (uri: string) => Promise<void>;
}

export function handleMarkdownInteraction(
  target: EventTarget | null,
  cwd: string | undefined,
  handlers: MarkdownLinkHandlers,
): boolean {
  const el = target instanceof HTMLElement ? target : null;
  if (!el) return false;
  const copyBtn = el.closest<HTMLButtonElement>(".md-copy-btn");
  if (copyBtn) {
    const code = copyBtn.closest(".md-code-wrap")?.querySelector("pre code")?.textContent || "";
    void handlers.copyText(code);
    return true;
  }
  const link = el.closest<HTMLElement>("[data-md-href]");
  if (link) {
    const href = link.dataset.mdHref || "";
    if (/^https?:\/\//i.test(href)) {
      void handlers.openExternalLink(href);
    } else {
      const uri = resolveWorkspaceUri(href, cwd);
      if (uri) void handlers.openFileInPane(uri);
    }
    return true;
  }
  return false;
}

export function handleMarkdownKeyDown(
  e: { key: string; target: EventTarget | null; preventDefault: () => void },
  cwd: string | undefined,
  handlers: MarkdownLinkHandlers,
): void {
  if (e.key !== "Enter" && e.key !== " ") return;
  const el = e.target instanceof HTMLElement ? e.target : null;
  const link = el?.closest<HTMLElement>("[data-md-href]");
  if (!link) return;
  e.preventDefault();
  handleMarkdownInteraction(link, cwd, handlers);
}

export function senderLabel(sender?: TimelineEvent["sender"]): string {
  if (sender === "gemini") return "Gemini";
  if (sender === "board") return t("看板指导");
  return t("你");
}

export function taskDisplayTitle(task: TaskItem): string {
  return task.thread_name || task.label || task.thread_id.slice(0, 8);
}
