# Changelog

All notable changes to `agy-codex-bridge` are documented in this file.

## [0.6.0] - 2026-12-15

### Architecture & Platform Upgrades
- **Pure-Node Unified Core (`core/`, zero Python dependency)**: Extracted modular core engines (`paths.mjs`, `store.mjs`, `guard.mjs`, `git.mjs`, `arena.mjs`, `timeline.mjs`, `doctor.mjs`) and migrated MCP board `timeline`, `diff`, `doctor`, `archive`, `delete`, and `arena-*` paths off Python subprocesses.
- **Unified Pure-Node CLI (`bin/codex-ctl.mjs`)**: Added zero-Python CLI with native cross-platform `fs.watch` (including Windows), full subcommand parity with `codex_ctl.py`, plus new `fork` and `review` subcommands. Updated `install.mjs` and `SKILL.md` accordingly while retaining `codex_ctl.py` for backward compatibility.
- **Codex `0.177.4` App-Server v2 Dual Engine (`core/engines/`)**:
  - Added lazy-started `AppServerClient` (idle auto-shutdown, 3-failure circuit breaker with automatic CLI fallback) and `AppServerEngine`, plus `EngineRouter` preserving Desktop-First routing via `thread-writer-locks` inspection.
  - Added 6 new app-only tools and UI flows: `app_fork_task` (`thread/fork`), `app_review_start` (`review/start` + Home quick action), `app_compact_task` (`thread/compact/start`), `app_poll_live` (750ms streaming text & live tail), `app_respond_approval` (interactive Approve / Allow for session / Decline cards + Guardian setting), and `app_get_rate_limits` (`account/rateLimits/read`).
  - Added live mid-turn steering (`turn/steer`) and cross-platform graceful cancellation (`turn/interrupt`) for managed workers.
- **Antigravity `v2.41+` Native Integration**:
  - Enabled `aux_pane.hideFloatingComposer: true` on `open_codex_board` so maximized side panes do not overlap the bottom guidance dock.
  - Added **Attach to prompt** (`app.updateModelContext` with friendly label chips) on threads and single file diffs, plus **Review in new chat** (`_meta["com.google.antigravity/message"].target = "new"`).
  - Bundled read-only custom agent `agents/codex-reviewer.md`.
  - Updated `plugin.json` (`$schema`, `displayName: "Codex Bridge"`, `license`, `keywords`) and `mcp_config.json` (`timeoutSeconds: 120`).

### Stability & Bug Fixes
- **Crash & Windows Lock Immunity**: Added `uncaughtException` / `unhandledRejection` / `stdin` EOF cleanup guards, rolling `server.log` (2MB cap), `try/catch` around child process callbacks, and `atomicWriteFileSync` with unique temp names + Windows `EPERM`/`EBUSY` retry backoff.
- **~30x Rollout Cache Reduction**: Stripped ~28KB `base_instructions` blobs from `rollout-summary-cache.json` via `sanitizeMetaForCache()`.
- **Async Event Loop & Null Safety**: Replaced remaining synchronous `listRolloutThreads` calls in tool handlers with `listRolloutThreadsAsync` and added null-safe `threadSummaryCache.get()` checks.
- **Windows Path & Diff Fixes**: Fixed Windows drive-letter case mismatch (`d:\` vs `D:\`) in workspace filtering and sidebar current-project highlighting, fixed `~\` home expansion, and fixed single-file diff returning empty for untracked files inside subdirectories (both Node `core/git.mjs` and Python `codex_ctl.py`).
- **Codex `0.177.4` Schema Parity**: Added `persistent` reasoning effort support (`gpt-6.3-astra`), `turn_context.cwd` sync, `compacted` / `response_item:compaction` timeline dividers, rich model catalog (`display_name`, `priority`, `visibility`), and native `codex doctor --json` enrichment.
- **Frontend Resilience**: Added `app.connect()` exponential-backoff auto-reconnect + manual Reconnect button, `loadDiff` concurrency queue (max 2 concurrent calls to stay under Antigravity's per-view cap), and server-side `sidebar_width` persistence in `prefs.json`.

---

## [0.5.3] - 2026-12-08
- Windows atomic install, instant MCP cold-start prewarm, permanent session deletion, and unified sidebar context menu.

## [0.5.2] - 2026-12-07
- Added Settings modal with unified default model, reasoning effort, sandbox, worktree, theme, and language preferences.

## [0.5.1] - 2026-12-07
- Fixed elapsed timers, refined Liquid Glass surfaces, and added built-in GitHub release auto-updater.

## [0.5.0] - 2026-12-07
- Apple Liquid Glass MCP App UI, dual-agent collaboration playbooks, Dual-Worktree Arena, Shadow Guard, and cross-platform install.
