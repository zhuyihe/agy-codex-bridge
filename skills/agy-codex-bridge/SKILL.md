---
name: agy-codex-bridge
description: Dispatch tasks to and collaborate with local Codex CLI/Desktop sessions via `codex queue` / `codex exec` + native `kqueue`/`inotify` watching, plus the Codex Tasks visual board. Use only when the user explicitly asks to work with Codex (delegating tasks to Codex, parallel split coding with Codex / 和 Codex 分工并行, Codex independent read-only review / 派 Codex 独立审查, Codex Dual-Worktree Arena / 双路擂台), inspect/resume local Codex threads, or open the Codex Tasks board.
---

# agy-codex-bridge

Orchestrate real Gemini ↔ Codex collaboration while preserving Codex's live conversation context, using `codex queue` / `codex exec resume` for delivery and native OS watching (macOS `kqueue`, Linux `inotify` with periodic fallback checks, Windows 0.25s polling) on `~/.codex/sessions/**/rollout-*.jsonl`.

## Script Path

Locate `scripts/codex_ctl.py` relative to this loaded `SKILL.md` whenever `GEMINI_CONFIG_DIR` or the install path is customized.

- **macOS / Linux (default install — keep this fixed command prefix so the user can approve it once)**:
  ```bash
  python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py <subcommand> ...
  ```
- **Windows PowerShell** (do **not** pass unexpanded `~`, Bash `\` line continuations, or CMD `%VAR%` syntax):
  ```powershell
  $cfg = if ($env:GEMINI_CONFIG_DIR) { $env:GEMINI_CONFIG_DIR } else { Join-Path $HOME '.gemini\config' }
  $ctl = Join-Path $cfg 'plugins\agy-codex-bridge\skills\agy-codex-bridge\scripts\codex_ctl.py'
  $python = if ($env:PYTHON_BIN) { $env:PYTHON_BIN } else { 'python' }
  & $python $ctl doctor --json
  ```
  *(If `python` points to the Microsoft Store alias, set `$env:PYTHON_BIN` or use `py -3`.)*

## Collaboration Playbooks

Pick the collaboration mode that fits the user's request instead of ad-hoc back-and-forth:

### 1. Parallel Split Ownership (契约先行 · 零重叠并行开发)
Use when splitting a medium/large feature or refactor between Gemini and Codex:
1. **Lock the contract first**: Define/write shared interfaces, types, or schemas before fanning out.
2. **Record baseline & enforce disjoint file ownership**: Capture `git rev-parse HEAD`, `git status --short`, and an initial `git diff HEAD -- <worker_paths>` snapshot (covering both staged and unstaged tracked edits; ensure untracked worker paths are clean) before dispatching. Partition files into non-overlapping sets — Gemini edits Set A, Codex edits Set B — and explicitly forbid Codex from running `git commit` or `git push`.
3. **Send a bounded brief**: Include `Strict File Boundary` (exact allowed paths), no-commit rule, acceptance criteria, verification commands, and the return contract below. Dispatch Codex asynchronously (pass full `thread_id` + explicit `--cwd`; reuse a confirmed-idle worker or start `new` for parallel workers), then build Gemini's side in parallel.
4. **Verify attribution on wakeup**: Remember shared-workspace `git_status` includes Gemini's own uncommitted edits; verify `HEAD` is unchanged, compare diffs on worker paths against the pre-dispatch snapshot, and run unified build/tests. When strict per-worker attribution is required, isolate workers in separate worktrees (`arena-prep` or `new --worktree`) and review each worktree's full diff before integrating.

### 2. Independent Read-Only Review Gate (写-审分离 · 只读门禁)
Use when the user asks Codex to independently review or audit code:
1. **Read-only enforcement overrides Desktop-First reuse**: Never target a Codex Desktop or currently running session with `--sandbox read-only` (`codex queue` cannot enforce read-only; `send` fails closed with `sandbox_not_enforced`). Start a fresh `new --sandbox read-only` whenever no clean idle headless `codex_exec` read-only reviewer exists or the existing reviewer's context is `> 75%`. On follow-up re-reviews against that idle headless reviewer, always pass `--sandbox read-only` explicitly (`send` also preserves `sandbox_mode="read-only"` from `turn_context`).
2. **Require structured verdict**: Ask Codex to inspect actual files/diffs and return `P0 / P1 / P2` findings (`file:line`, root cause, concrete fix) plus a final verdict: `Pass | Pass with minor notes | Hold`.
3. **Report first, fix only when authorized**: For a pure review request (e.g., *"派 Codex 审核下"*), report the findings and `Verdict` to the user without editing files. Enter the fix → re-review loop on the same read-only reviewer thread until `Pass` only after the user authorizes fixes.

### 3. Dual-Worktree Arena (同题双路擂台)
Use for uncertain architectures, refactors, or performance optimizations:
- **Board UI (recommended)**: Call `open_codex_board` so the user can launch and compare 2 isolated worktree lanes in **擂台 / Arena**, trigger **Gemini 裁判**, and click **采纳 A 并合并** / **采纳 B 并合并** / **放弃并清理** (each opens a confirmation dialog). Note that **Gemini 裁判** sends lane stats, test excerpts, and conclusions (not full raw Diffs) — inspect actual Diffs before recommending a merge.
- **CLI workflow**:
  1. Prepare lanes via `arena-prep --cwd "<repo>" --arena-id "<id>" --json` (requires at least one `HEAD` commit; branches from committed `HEAD` and excludes uncommitted changes in the main repo). Save `base_branch`, `base_sha`, `worktree_a`, `branch_a`, `worktree_b`, `branch_b`. Note: `new --worktree` paths/branches do **not** match `arena-merge` / `arena-discard` conventions.
  2. Launch each lane with `new --cwd "<worktree_a|b>" ...` and wait until **both** finish.
  3. Inspect real diffs and test results, then present your recommendation.
  4. **Only after explicit user confirmation**:
     - Merge winner (precondition: the main repository must have a clean working tree — `arena-merge` refuses when the main repo has uncommitted changes): `arena-merge --repo "<repo>" --worktree "<win_wt>" --branch "<win_branch>" --expected-branch "<base_branch>" --expected-sha "<base_sha>" --cleanup-worktree "<lose_wt>" --cleanup-branch "<lose_branch>" --json`. Check `status == "conflict"` (report `conflicts`) and `cleaned == false` (report `cleanup_errors`, `remaining_worktrees`, `remaining_branches`).
     - Discard both: `arena-discard --repo "<repo>" --worktree "<wt_a>" --worktree "<wt_b>" --branch "<branch_a>" --branch "<branch_b>" --json`.

### 4. Standard Codex Return Contract
For coding or review briefs, append:
> End your reply with 4 concise lines: `Changed` (files touched or `read-only`), `Verified` (exact commands + pass/fail), `Risks` (edge cases or `none`), `Verdict` (`Done` / `Blocked` for coding; `Pass` / `Pass with minor notes` / `Hold` for review).

Cross-check `Changed` against actual workspace/worktree diffs (`--verify-cwd` `git_status` + `git diff`) rather than trusting prose alone.
- `new --worktree --verify-cwd` resolves and checks the created worktree's `cwd` (if an early timeout occurs before the worktree resolves, it emits `verify_cwd_note` instead of parent-repo `git_status`).
- `send --cd <dir> --verify-cwd` checks `<dir>`; `--no-wait` returns before execution completes, so verify afterwards via `watch --verify-cwd` or `status --verify-cwd`.

## Session Dispatch & Watching

**Desktop-First & Thread Reuse Policy (Default Desktop, Rare `new`)**:
- For **writable** tasks, prefer an existing **confirmed-idle** Codex Desktop session (`originator_kind: "desktop"`) in the same workspace via `codex_ctl.py send --thread <FULL_THREAD_ID> --cwd "<workspace_path>" --resume ...` (`--thread latest` prioritizes Desktop over headless `codex_exec`). Desktop sessions use the model/effort selected in the Codex Desktop window.
- Keep **at most one in-flight task per confirmed-idle thread** (check `threads`/`status` first; `send` queue watching requires a fresh `task_started` to avoid stale prior-turn replies, but avoid stacking concurrent prompts on a busy thread).
- **Do NOT call `new` for every sequential small subtask** — creating dozens of 1-turn headless threads wastes Prompt Cache, loses Desktop visibility, and floods the Codex Tasks board.
- Only call `codex_ctl.py new` (optionally with `--sandbox`, `--model`, `--effort`, `--worktree`) when: (1) enforcing `--sandbox read-only` without an idle headless read-only reviewer, (2) no thread exists for this workspace yet, (3) you need **parallel** workers concurrently, or (4) the user explicitly asks for a fresh headless session or a different model/effort.

Choose the most frictionless entry point based on what the user said — never force the user to manually create a session or copy a UUID when you can resolve or create one yourself:

1. **Flexible Thread Discovery (auto-match `cwd`, fuzzy search by name, or create a new one)**
   - **By current workspace**:
     ```bash
     python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py threads --cwd "<workspace_path>" --json
     ```
   - **By session title / keyword** (reads `~/.codex/session_index.jsonl`):
     ```bash
     python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py threads --query "<keyword>" --json
     ```
     (`send --thread "<name_or_keyword>"` also resolves unique fuzzy matches directly.)
   - **No existing session (or user wants a fresh Codex worker) — start one directly**:
     ```bash
     python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py new \
       --cwd "<workspace_path>" \
       --message "<clear, self-contained task instruction>" \
       --verify-cwd \
       --json
     ```
     This persists a real Codex session (visible in Codex Desktop too) and returns its `thread_id` + first-turn reply. All follow-ups then reuse that `thread_id` via `send --thread "<thread_id>" --resume`.

2. **Send a task and wait asynchronously (Reactive Wakeup + Proactive Check-in)**
   Call `run_command` with `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 300` (5-minute non-destructive check-in):
   ```bash
   python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py send \
     --thread "<THREAD_ID>" \
     --message "<clear, self-contained task instruction>" \
     --verify-cwd \
     --json
   ```
   - Add `--resume` if the target Codex thread is unloaded/closed and should be woken up (`send` automatically routes idle `codex_exec` threads or warned `--resume` queues to `codex exec resume`, preserving full context without stalling).
   - If Codex finishes within 10s, the result returns inline in the same turn.
   - If Codex takes longer, `run_command` backgrounds automatically. **Do not poll or sleep** — end your turn (or do unrelated parallel work) and Antigravity will wake you automatically when `kqueue` sees `task_complete` and the script exits.
   - **Proactive Check-in Policy (Never Kill on Timeout)**: `codex_ctl.py` defaults to `--timeout 0` (never kills Codex), and even with a positive `--timeout`, it detaches cleanly without killing Codex. When `NotificationTimeoutSeconds` fires while Codex is still running, **do NOT kill the task** — proactively inspect progress via `status` / `timeline` (below), update the user on what Codex is currently working on, and either let it continue or send guidance if it is genuinely stuck.

3. **Handle edge cases**
   - `status == "completed"`: Review both `reply` (what Codex claimed) and `git_status` (what actually changed on disk when `--verify-cwd` is set), then report clearly to the user or dispatch the next step.
   - `status == "aborted"`: Report the abort `reason` and ask whether to retry.
   - `status == "failed"` (`new` / `exec_resume` non-zero exit): Report `returncode` and `stderr` before retrying.
   - `status == "queue_failed"`: Report `stderr`/`stdout` and check whether Codex Desktop/CLI is healthy (`doctor --json`).
   - `status == "message_too_long"`: On Windows, `codex queue` rejects prompts whose serialized full-argv UTF-16 command line exceeds the safe limit (`30000` UTF-16 units) or hits an OS command-line length error; shorten the guidance message or use headless `new` / `exec_resume` (which streams prompts via stdin `-`).
   - `status == "sandbox_not_enforced"`: Target was an active or Desktop session that cannot enforce `--sandbox read-only`; start a fresh `new --sandbox read-only` or wait for the idle headless read-only thread.
   - `status == "timeout"` (`still_running == true`): Codex is **still running (not killed)**. Inspect live state via `status` / `timeline` first, report progress, and continue listening without re-sending:
     - From `send` (returns `thread_id`, `offset`, `require_task_started`, `ignore_turn_id`, and `turn_id`): preserve the returned turn constraints so stale prior turns cannot be mistaken for the new task:
       ```bash
       # If require_task_started is true (timed out before new task_started, or from --no-wait):
       python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py watch --thread "<THREAD_ID>" --offset <returned_offset> --require-task-started [--ignore-turn-id "<ignore_turn_id>"] --verify-cwd --json
       # If turn_id is already non-null (new turn already started):
       python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py watch --thread "<THREAD_ID>" --offset <returned_offset> --turn-id "<turn_id>" [--ignore-turn-id "<ignore_turn_id>"] --verify-cwd --json
       ```
     - From `new` (no `offset`; `thread_id` may be `null` on very early timeout): if `thread_id` is non-null, inspect with `status`/`timeline` or listen via `watch --thread "<THREAD_ID>" --verify-cwd --json`; if `thread_id` is `null`, rediscover the new session via `threads --cwd "<workspace_path>" --json`.
   - `status` / `timeline` / `diff` check-in at any time (read-only):
     ```bash
     python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py status --thread "<THREAD_ID>" --verify-cwd --json
     python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py timeline --thread "<THREAD_ID>" --limit 10 --json
     python3 ~/.gemini/config/plugins/agy-codex-bridge/skills/agy-codex-bridge/scripts/codex_ctl.py diff --thread "<THREAD_ID>" --json
     ```

## Visual Task Board (MCP App)

When dispatching one or multiple Codex workers (or when the user asks to monitor, review, or run an Arena visually), call the `open_codex_board` MCP tool (optional `cwd` / `focus_thread`) to open or refresh **Codex Tasks** (`aux_pane` side pane or `global` full-page view). In the board, the user can inspect live tool timelines, inject live guidance (`codex queue`), trigger clean-context **接力 (Handoff)** (highlighted at `>= 75%` context and manually invocable at any time), review heuristic **Shadow Guard** alerts (**立即停止** stops workers launched by the current board process; **让 Gemini 介入** sends context to Gemini), send replies (**发给 Gemini 审阅**) or diffs (**审阅** / **全部 Diff 发给 Gemini**) back to Gemini, and run **擂台 / Arena** + **Gemini 裁判** (sends lane stats, test excerpts, and conclusions — inspect full diffs separately).

## Guardrails

- Never read or modify `~/.codex/auth.json` or any SQLite database (`state_*.sqlite`, `queue_*.sqlite`).
- When starting a new Codex session (`new`), place a short, natural human-readable task title on the **first line** (e.g., `跨平台发版收口` or `v0.5.0 发布前审查`), and put file boundaries or read-only constraints starting on line 2 so Codex Desktop and the Codex Tasks sidebar show clean task titles instead of boilerplate headers.
- Keep instructions sent to Codex self-contained (strict file boundary, acceptance criteria, verification commands) so Codex does not stall asking ambiguous questions.
- For long, multi-line, or backtick-containing instructions, write them to a temp file and pass `--message-file <path>` instead of inline `--message "..."` so the shell never strips backticks (`new` and headless `exec_resume` stream prompts to Codex via stdin `-`, avoiding Windows 32KB command-line limits).
- By default, `send` prepends `[From Antigravity Gemini]` so Codex knows the message comes from a peer agent; pass `--no-prefix` only if the user explicitly requests raw prompt injection.
- Never run `arena-merge` or `arena-discard` without explicit user confirmation.
