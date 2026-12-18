export type WorkerRole = "dev" | "research" | "review" | "test" | "ops";
export type FilterMode = "all" | "running" | "archived";
export type ViewMode = "tasks" | "arena";
export type DetailTab = "chat" | "files";
export type ThemeOverride = "auto" | "light" | "dark";

export interface BoardPrefs {
  notifications_enabled: boolean;
  locale_override: "auto" | "zh-CN" | "en";
  theme_override: ThemeOverride;
  default_model: string;
  default_effort: string;
  default_sandbox: "workspace-write" | "read-only";
  default_worktree: boolean;
  sidebar_width?: number;
  engine_mode?: "auto" | "app-server" | "cli";
  approval_mode?: "guardian" | "interactive";
}

export interface PendingApproval {
  request_id: string;
  method: string;
  thread_id?: string | null;
  turn_id?: string | null;
  title: string;
  detail: string;
  created_at: number;
}

export interface EngineStatus {
  running: boolean;
  degraded: boolean;
  degraded_reason?: string;
  active_turns?: number;
  detail?: string;
}

export const ROLE_META: Record<WorkerRole, { label: string }> = {
  dev: { label: "开发" },
  research: { label: "调研" },
  review: { label: "审查" },
  test: { label: "测试" },
  ops: { label: "运维" },
};

interface GuardAlert {
  kind: string;
  level: string;
  title: string;
  detail: string;
  count?: number;
  files?: string[];
}

export interface TaskItem {
  thread_id: string;
  local_id?: string | null;
  thread_name?: string;
  label: string;
  cwd: string;
  originator?: string;
  originator_kind?: "desktop" | "headless" | "cli" | string;
  status: "running" | "idle" | "aborted" | "stale" | "failed" | string;
  role?: WorkerRole;
  role_label?: string;
  size_bytes?: number;
  mtime?: number;
  last_reply_preview?: string;
  tracked?: boolean;
  spawning?: boolean;
  archived?: boolean;
  context_usage?: { used_tokens: number; context_window: number; percent: number } | null;
  idle_seconds?: number;
  stalled?: boolean;
  stoppable?: boolean;
  last_turn_id?: string | null;
  model?: string | null;
  effort?: string | null;
  handoff_from?: string;
  turn_started_at?: number | null;
  active_step?: string;
  guard_alert?: GuardAlert | null;
  error?: string;
}

export interface BoardMetrics {
  total_threads?: number;
  today_active_threads?: number;
  total_input_tokens?: number;
  total_cached_tokens?: number;
  cache_hit_rate?: number | null;
}

export interface ModelCatalog {
  default_model: string;
  default_effort: string;
  models: { slug: string; display_name?: string; priority?: number; default_effort?: string; efforts: string[] }[];
}

export interface TimelineEvent {
  kind: string;
  event_id?: string;
  work_group_id?: string;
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

export interface ThreadDetail extends TaskItem {
  live_tail?: string[];
  streaming_text?: string;
  pending_approvals?: PendingApproval[];
  live_rev?: number;
  engine?: string;
  turn_id?: string;
  tool_count_in_turn?: number;
  last_user?: string;
  last_reply?: string;
  timeline?: TimelineEvent[];
  changed_files?: ChangedFile[];
}

export interface DoctorReport {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string; fix_hint: string }[];
}

export interface UpdateStatus {
  current_version: string;
  running_version: string;
  latest_version: string | null;
  tag_name?: string | null;
  has_update: boolean;
  restart_required: boolean;
  install_mode: "git" | "git-copy" | "standalone" | "readonly";
  can_auto_update: boolean;
  release_url: string;
  release_notes?: string;
  published_at?: string;
  checked_at: number;
  source?: "github-release" | "github-main" | "cache";
  error?: string;
}

export interface ProjectGroup {
  cwd: string;
  name: string;
  running_count: number;
  total_count: number;
  latest_mtime: number;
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

export interface Arena {
  arena_id: string;
  title: string;
  repo_cwd: string;
  status: string;
  created_at: number;
  cleaned?: boolean;
  cleanup_errors?: string[];
  remaining_worktrees?: string[];
  remaining_branches?: string[];
  candidates: [ArenaLane, ArenaLane];
}
