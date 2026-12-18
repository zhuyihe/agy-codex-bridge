import fs from "node:fs";
import path from "node:path";

export function hasExternalWriterLock(codexHome, threadId) {
  if (!codexHome || !threadId) return false;
  const lockPath = path.join(codexHome, "thread-writer-locks", `${threadId}.lock`);
  try {
    const stat = fs.statSync(lockPath);
    // Treat recent lock files (modified within 2 hours) as potentially active external writers.
    return Date.now() - stat.mtimeMs < 2 * 60 * 60 * 1000;
  } catch {
    return false;
  }
}

export function chooseExecutionEngine({
  appServerEngine,
  enginePref = "auto", // "auto" | "app-server" | "cli"
  worktree = false,
  isDesktopThread = false,
  threadId = null,
  codexHome = null,
} = {}) {
  if (enginePref === "cli" || !appServerEngine) return "cli";
  if (appServerEngine.status().degraded) return "cli";
  // `codex exec --worktree` manages Git worktrees directly; Arena lanes already pass pre-created worktree cwds.
  if (worktree) return "cli";
  // Preserve Desktop-First workflow: never fight Codex Desktop's writer lock.
  if (isDesktopThread) return "cli";
  if (threadId && !appServerEngine.getManagedState(threadId) && hasExternalWriterLock(codexHome, threadId)) {
    return "cli";
  }
  return "app-server";
}
