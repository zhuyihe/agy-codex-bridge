---
name: codex-bridge
description: Dispatch tasks to an existing local Codex CLI/Desktop session via `codex queue` and asynchronously receive its real-time result via macOS `kqueue` rollout JSONL watching (zero polling, zero SQLite). Use when the user asks Gemini to delegate work to Codex, inspect active Codex threads, send a follow-up to a Codex Thread ID, or check Codex execution results.
---

# Codex Bridge

Delegate tasks from Antigravity to an existing local Codex session while preserving Codex's live conversation context, using `codex queue` for delivery and macOS `kqueue` on `~/.codex/sessions/**/rollout-*.jsonl` for zero-polling result capture.

## Script Path

Always invoke the bundled script with this exact fixed command prefix (so the user can approve it once):

```bash
python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py <subcommand> ...
```

## Workflow

**Thread Reuse Policy (Default Reuse, Rare `new`)**:
- **Always prefer reusing an existing thread in the same workspace** via `codex_ctl.py send --thread <ID> --resume ...` (which automatically uses `codex exec resume` for headless `codex_exec` threads, preserving full context and Prompt Cache).
- **Do NOT call `new` for every sequential small subtask** — creating dozens of 1-turn threads wastes Prompt Cache, loses context, and floods the Codex Tasks board.
- Only call `codex_ctl.py new` when: (1) no thread exists for this workspace yet, (2) you intentionally need **parallel** workers running concurrently (e.g., separate roles or `--worktree`), or (3) the user explicitly asks for a fresh session or the old thread is too long.

Choose the most frictionless entry point based on what the user said — never force the user to manually create a session or copy a UUID when you can resolve or create one yourself:

1. **Flexible Thread Discovery (auto-match `cwd`, fuzzy search by name, or create a new one)**
   - **By current workspace**:
     ```bash
     python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py threads --cwd "<workspace_path>" --json
     ```
   - **By session title / keyword** (reads `~/.codex/session_index.jsonl`):
     ```bash
     python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py threads --query "<keyword>" --json
     ```
     (`send --thread "<name_or_keyword>"` also resolves unique fuzzy matches directly.)
   - **No existing session (or user wants a fresh Codex worker) — start one directly**:
     ```bash
     python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py new \
       --cwd "<workspace_path>" \
       --message "<clear, self-contained task instruction>" \
       --verify-cwd \
       --json
     ```
     This persists a real Codex session (visible in Codex Desktop too) and returns its `thread_id` + first-turn reply. All follow-ups then reuse that `thread_id` via `send --thread "<thread_id>" --resume`.

2. **Send a task and wait asynchronously (Reactive Wakeup + Proactive Check-in)**
   Call `run_command` with `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 300` (5-minute non-destructive check-in):
   ```bash
   python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py send \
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
   - `status == "timeout"` (`still_running == true`): Codex is **still running (not killed)**. Proactively inspect its live state via `status` / `timeline` first, report progress to the user, and continue listening without re-sending via:
     ```bash
     python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py watch --thread "<THREAD_ID>" --offset <returned_offset> --verify-cwd --json
     ```
   - `status` / `timeline` check-in at any time (read-only):
     ```bash
     python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py status --thread "<THREAD_ID>" --verify-cwd --json
     python3 ~/.gemini/config/plugins/codex-bridge/skills/codex-bridge/scripts/codex_ctl.py timeline --thread "<THREAD_ID>" --limit 10 --json
     ```

## Visual Task Board (MCP App)

When dispatching one or multiple Codex workers (or when the user asks to monitor progress visually), you can call the `open_codex_board` MCP tool (optional `cwd` / `focus_thread`) to open or refresh the **Codex Tasks** interactive side pane (`aux_pane`) / sidebar full-page view (`global`). The user can inspect live tool-call timelines, click changed files, inject live guidance via `codex queue`, spawn new Codex workers, or send a worker's progress back to Gemini for review.

## Guardrails

- Never read or modify `~/.codex/auth.json` or any SQLite database (`state_*.sqlite`, `queue_*.sqlite`).
- Keep instructions sent to Codex self-contained (files to touch, acceptance criteria, commands to verify) so Codex does not stall asking ambiguous questions.
- For long, multi-line, or backtick-containing instructions, write them to a temp file and pass `--message-file <path>` instead of inline `--message "..."` so the shell never strips backticks.
- By default, `send` prepends `[From Antigravity Gemini]` so Codex knows the message comes from a peer agent; pass `--no-prefix` only if the user explicitly requests raw prompt injection.
