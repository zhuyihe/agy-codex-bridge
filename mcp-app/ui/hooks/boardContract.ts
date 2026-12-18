import type { Locale } from "../i18n";
import type {
  Arena, BoardMetrics, BoardPrefs, DetailTab, DoctorReport, EngineStatus, FilterMode, ModelCatalog,
  PendingApproval, ProjectGroup, TaskItem, ThreadDetail, UpdateStatus, ViewMode, WorkerRole,
} from "../types";

export interface SpawnTaskInput {
  cwd: string;
  label?: string;
  role: WorkerRole;
  sandbox: "workspace-write" | "read-only";
  worktree: boolean;
  model?: string;
  effort?: string;
  allowedFiles?: string[];
  message: string;
}

export interface SpawnArenaInput {
  cwd: string;
  title: string;
  prompt: string;
  roleA: WorkerRole;
  roleB: WorkerRole;
  modelA?: string;
  modelB?: string;
  effortA?: string;
  effortB?: string;
  noteA?: string;
  noteB?: string;
}

export interface ToastNotice {
  id: number;
  message: string;
  isErr: boolean;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface BoardController {
  // Data
  tasks: TaskItem[];
  archivedTasks: TaskItem[];
  projects: ProjectGroup[];
  metrics: BoardMetrics | null;
  modelCatalog: ModelCatalog;
  doctor: DoctorReport | null;
  prefs: BoardPrefs;
  updateStatus: UpdateStatus | null;
  arenas: Arena[];
  arenaDetails: Record<string, ThreadDetail>;
  arenaDetailErrors: Record<string, string>;
  selectedArenaId: string;
  arenaLoading: boolean;
  arenaError: string;

  // Navigation & UI state
  viewMode: ViewMode;
  selectedId: string | null;
  detail: ThreadDetail | null;
  detailLoading: boolean;
  detailTab: DetailTab;
  detailError: string | null;
  filter: FilterMode;
  search: string;
  archivedLoading: boolean;
  archivedError: string | null;
  initialSettled: boolean;
  listError: string | null;
  defaultCwd: string;
  connected: boolean;
  canMessageHost: boolean;
  canUpdateContext: boolean;
  pendingApprovals: PendingApproval[];
  engineStatus: EngineStatus | null;
  notificationsEnabled: boolean;
  locale: Locale;
  nowTick: number;
  toast: ToastNotice | null;

  // Per-thread guidance drafts (strictly isolated by thread_id)
  draftText: string;
  draftModel: string;
  draftEffort: string;

  // Busy flags
  sending: boolean;
  spawning: boolean;
  arenaSpawning: boolean;
  arenaResolving: boolean;
  arenaJudging: boolean;
  checkingUpdate: boolean;
  applyingUpdate: boolean;
  savingPrefs: boolean;
  doctorLoading: boolean;
  stopping: Record<string, boolean>;
  handingOff: Record<string, boolean>;
  restoring: Record<string, boolean>;
  cleaning: Record<string, boolean>;
  guardBusy: Record<string, boolean>;
  reviewingDiff: Record<string, boolean>;
  forking: Record<string, boolean>;
  compacting: Record<string, boolean>;
  respondingApproval: Record<string, boolean>;
  reviewStarting: boolean;

  // Diff cache (keyed by `${threadId}::${rel}`)
  diffs: Record<string, { diff: string; truncated: boolean }>;
  diffLoading: Record<string, boolean>;
  diffErrors: Record<string, string>;

  // State setters
  setViewMode: (mode: ViewMode) => void;
  selectThread: (tid: string | null) => void;
  setDetailTab: (tab: DetailTab) => void;
  setFilter: (filter: FilterMode) => void;
  setSearch: (q: string) => void;
  setSelectedArenaId: (id: string) => void;
  setDraftText: (text: string) => void;
  setDraftModel: (model: string) => void;
  setDraftEffort: (effort: string) => void;

  // Async actions
  refreshList: (force?: boolean) => Promise<void>;
  refreshArchived: () => Promise<void>;
  refreshDetail: (tid?: string) => Promise<void>;
  refreshArenas: () => Promise<void>;
  loadDiff: (tid: string, rel: string, silent?: boolean) => Promise<void>;
  sendGuidance: (tid: string, text: string) => Promise<boolean>;
  stopThread: (tid: string) => Promise<void>;
  handoffThread: (tid: string) => Promise<ActionResult>;
  archiveThread: (tid: string) => Promise<void>;
  unarchiveThread: (tid: string) => Promise<void>;
  deleteThread: (tid: string) => Promise<ActionResult>;
  setThreadRole: (tid: string, role: WorkerRole) => Promise<void>;
  cleanFolderHistory: (cwd: string) => Promise<ActionResult>;
  spawnTask: (input: SpawnTaskInput) => Promise<ActionResult>;
  spawnArena: (input: SpawnArenaInput) => Promise<ActionResult>;
  resolveArena: (arenaId: string, act: "a" | "b" | "discard") => Promise<ActionResult>;
  judgeArena: (arenaId: string) => Promise<void>;
  askGeminiReview: (detail: ThreadDetail) => Promise<void>;
  reviewInNewGeminiChat: (detail: ThreadDetail) => Promise<void>;
  attachToGemini: (detail: ThreadDetail, singleRel?: string) => Promise<void>;
  askGuardIntervention: (task: TaskItem) => Promise<void>;
  sendDiffReview: (detail: ThreadDetail, singleRel?: string) => Promise<void>;
  forkThread: (tid: string) => Promise<ActionResult>;
  compactThread: (tid: string) => Promise<ActionResult>;
  startCodeReview: (cwd: string) => Promise<ActionResult>;
  respondApproval: (requestId: string, decision: "accept" | "acceptForSession" | "decline") => Promise<void>;
  reconnectHost: () => Promise<void>;
  openFileInPane: (uri: string) => Promise<void>;
  openExternalLink: (url: string) => Promise<void>;
  toggleNotifications: () => Promise<void>;
  toggleLocale: () => Promise<void>;
  savePrefs: (patch: Partial<BoardPrefs>) => Promise<ActionResult>;
  runDoctor: () => Promise<void>;
  checkUpdate: (force?: boolean, silent?: boolean) => Promise<UpdateStatus | null>;
  applyUpdate: () => Promise<ActionResult>;
  copyText: (text: string) => Promise<void>;
  notifyToast: (message: string, isErr?: boolean) => void;
  getEffortsForModel: (modelSlug: string, fallbackModel?: string) => string[];
}
