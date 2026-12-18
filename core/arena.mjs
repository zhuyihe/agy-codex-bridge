import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { expandHome, getCodexHome, normalizeDisplayPath, normalizePathForCompare } from "./paths.mjs";

const execFileAsync = promisify(execFile);

async function arenaGit(repo, args, { check = true, execImpl = execFileAsync } = {}) {
  try {
    const { stdout, stderr } = await execImpl("git", ["-C", repo, ...args], {
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { returncode: 0, stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (err) {
    const stdout = String(err?.stdout || "");
    const stderr = String(err?.stderr || "");
    const returncode = typeof err?.code === "number" ? err.code : 1;
    if (check) {
      throw new Error(`git ${args.join(" ")}: ${(stderr || stdout || err.message).trim()}`);
    }
    return { returncode, stdout, stderr };
  }
}

async function listArenaWorktrees(repo, execImpl = execFileAsync) {
  const { stdout } = await arenaGit(repo, ["worktree", "list", "--porcelain", "-z"], { execImpl });
  const worktrees = new Map();
  for (const record of stdout.split("\0\0")) {
    const fields = {};
    for (const field of record.split("\0")) {
      const sp = field.indexOf(" ");
      if (sp > 0) fields[field.slice(0, sp)] = field.slice(sp + 1);
    }
    if (fields.worktree) {
      const key = normalizePathForCompare(fields.worktree);
      worktrees.set(key, (fields.branch || "").replace(/^refs\/heads\//, ""));
    }
  }
  return worktrees;
}

async function validateArenaTargets(repo, codexHome, worktrees, branches, execImpl = execFileAsync) {
  const root = normalizePathForCompare(path.join(getCodexHome(codexHome), "worktrees", "arenas"));
  const repoNorm = normalizePathForCompare(repo);
  const registered = await listArenaWorktrees(repo, execImpl);
  for (const wt of worktrees) {
    const norm = normalizePathForCompare(wt);
    if (norm === root || !norm.startsWith(root + path.sep) || norm === repoNorm) {
      throw new Error(`Arena worktree must be inside ${root}: ${wt}`);
    }
    if (registered.has(norm) && !registered.get(norm).startsWith("codex-arena/")) {
      throw new Error(`Arena worktree branch must start with codex-arena/: ${registered.get(norm)}`);
    }
  }
  for (const branch of branches) {
    if (!branch.startsWith("codex-arena/")) {
      throw new Error(`Arena branch must start with codex-arena/: ${branch}`);
    }
  }
  return registered;
}

async function cleanupArena(repo, worktrees, branches, execImpl = execFileAsync) {
  const registered = await listArenaWorktrees(repo, execImpl);
  const removedWorktrees = [];
  const errors = [];
  const uniqueWorktrees = Array.from(new Map(worktrees.map((wt) => [normalizePathForCompare(wt), normalizeDisplayPath(wt)])).entries());
  for (const [norm, display] of uniqueWorktrees) {
    if (registered.has(norm)) {
      try {
        await arenaGit(repo, ["worktree", "remove", "--force", "--", display], { execImpl });
        removedWorktrees.push(display);
      } catch (err) {
        errors.push(err.message);
      }
    }
  }
  const removedBranches = [];
  for (const branch of Array.from(new Set(branches))) {
    try {
      const exists = await arenaGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { check: false, execImpl });
      if (exists.returncode === 0) {
        await arenaGit(repo, ["branch", "-D", "--", branch], { execImpl });
        removedBranches.push(branch);
      }
    } catch (err) {
      errors.push(err.message);
    }
  }
  return { removedWorktrees, removedBranches, errors };
}

export async function arenaPrep({ cwd, arenaId, codexHome, execImpl = execFileAsync }) {
  if (!arenaId || arenaId.includes("/") || arenaId.includes("\\")) {
    throw new Error("arena-id must be a directory name without path separators");
  }
  const repoDir = normalizeDisplayPath(
    (await arenaGit(path.resolve(expandHome(cwd)), ["rev-parse", "--show-toplevel"], { execImpl })).stdout.trim(),
  );
  const head = await arenaGit(repoDir, ["rev-parse", "--verify", "HEAD"], { check: false, execImpl });
  if (head.returncode !== 0) {
    throw new Error("arena-prep requires a Git repository with at least one HEAD commit");
  }
  const baseSha = head.stdout.trim();
  const sym = await arenaGit(repoDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], { check: false, execImpl });
  const baseBranch = sym.stdout.trim() || baseSha;
  const root = path.resolve(getCodexHome(codexHome), "worktrees", "arenas");
  let safeId = arenaId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!safeId) {
    safeId = "arena-" + crypto.createHash("sha256").update(arenaId, "utf8").digest("hex").slice(0, 12);
  }
  const branches = [`codex-arena/${safeId}-a`, `codex-arena/${safeId}-b`];
  const worktrees = [path.join(root, `${safeId}-a`), path.join(root, `${safeId}-b`)];
  await validateArenaTargets(repoDir, codexHome, worktrees, branches, execImpl);
  for (let i = 0; i < 2; i++) {
    await arenaGit(repoDir, ["check-ref-format", "--branch", branches[i]], { execImpl });
    const refExists = (await arenaGit(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branches[i]}`], { check: false, execImpl })).returncode === 0;
    if (fs.existsSync(worktrees[i]) || refExists) {
      throw new Error(`Arena already exists: ${branches[i]} or ${worktrees[i]}`);
    }
  }
  fs.mkdirSync(root, { recursive: true });
  try {
    for (let i = 0; i < 2; i++) {
      await arenaGit(repoDir, ["worktree", "add", "-b", branches[i], worktrees[i], baseSha], { execImpl });
    }
  } catch (err) {
    const { errors } = await cleanupArena(repoDir, worktrees, branches, execImpl);
    if (errors.length) {
      throw new Error(`${err.message}; rollback errors: ${errors.join("; ")}`);
    }
    throw err;
  }
  return {
    status: "prepared",
    arena_id: arenaId,
    repo: repoDir,
    base_branch: baseBranch,
    base_sha: baseSha,
    worktree_a: worktrees[0],
    branch_a: branches[0],
    worktree_b: worktrees[1],
    branch_b: branches[1],
  };
}

export async function arenaMerge({
  repo, worktree, branch, expectedBranch, expectedSha, cleanupWorktree, cleanupBranch, codexHome, execImpl = execFileAsync,
}) {
  const repoDir = normalizeDisplayPath(
    (await arenaGit(path.resolve(expandHome(repo)), ["rev-parse", "--show-toplevel"], { execImpl })).stdout.trim(),
  );
  const currentSha = (await arenaGit(repoDir, ["rev-parse", "HEAD"], { execImpl })).stdout.trim();
  const currentBranch = (await arenaGit(repoDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], { check: false, execImpl })).stdout.trim() || currentSha;
  if (expectedBranch && currentBranch !== expectedBranch) {
    throw new Error(`arena-merge refused: expected branch ${expectedBranch}, found ${currentBranch}`);
  }
  if (expectedSha && currentSha !== expectedSha) {
    throw new Error(`arena-merge refused: expected SHA ${expectedSha}, found ${currentSha}`);
  }
  if ((await arenaGit(repoDir, ["status", "--porcelain"], { execImpl })).stdout.trim()) {
    throw new Error("arena-merge refused: main repository has uncommitted changes; commit or stash them first");
  }
  const winnerDisplay = normalizeDisplayPath(worktree);
  const winnerNorm = normalizePathForCompare(worktree);
  const worktrees = [winnerDisplay, ...(cleanupWorktree ? [normalizeDisplayPath(cleanupWorktree)] : [])];
  const branches = [branch, ...(cleanupBranch ? [cleanupBranch] : [])];
  const registered = await validateArenaTargets(repoDir, codexHome, worktrees, branches, execImpl);
  if (winnerNorm === normalizePathForCompare(repoDir) || registered.get(winnerNorm) !== branch) {
    throw new Error("Winner must be a separate worktree of this repository checked out on --branch");
  }
  if ((await arenaGit(winnerDisplay, ["status", "--porcelain"], { execImpl })).stdout.trim()) {
    await arenaGit(winnerDisplay, ["add", "-A"], { execImpl });
    await arenaGit(winnerDisplay, ["commit", "-m", "chore(arena): snapshot winner changes"], { execImpl });
  }
  const merge = await arenaGit(repoDir, ["merge", "--no-ff", branch, "-m", `Merge codex arena winner (${branch})`], { check: false, execImpl });
  if (merge.returncode !== 0) {
    const conflictsRaw = (await arenaGit(repoDir, ["diff", "--name-only", "--diff-filter=U", "-z"], { execImpl })).stdout;
    const conflicts = conflictsRaw.replace(/\0+$/, "").split("\0").filter(Boolean);
    if (conflicts.length) {
      await arenaGit(repoDir, ["merge", "--abort"], { execImpl });
      return { status: "conflict", conflicts };
    }
    throw new Error((merge.stderr || merge.stdout).trim() || "git merge failed");
  }

  const result = { status: "merged", merged_branch: branch };
  let errors = [];
  try {
    ({ errors } = await cleanupArena(repoDir, worktrees, branches, execImpl));
    if (errors.length) {
      const remainingReg = await listArenaWorktrees(repoDir, execImpl);
      result.remaining_worktrees = worktrees.filter((wt) => remainingReg.has(normalizePathForCompare(wt)));
      result.remaining_branches = [];
      for (const b of Array.from(new Set(branches))) {
        const exists = await arenaGit(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${b}`], { check: false, execImpl });
        if (exists.returncode === 0) result.remaining_branches.push(b);
      }
    }
  } catch (err) {
    errors.push(err.message);
  }
  result.cleaned = errors.length === 0;
  if (errors.length) result.cleanup_errors = errors;
  return result;
}

export async function arenaDiscard({ repo, worktrees = [], branches = [], codexHome, execImpl = execFileAsync }) {
  const repoDir = normalizeDisplayPath(
    (await arenaGit(path.resolve(expandHome(repo)), ["rev-parse", "--show-toplevel"], { execImpl })).stdout.trim(),
  );
  await validateArenaTargets(repoDir, codexHome, worktrees, branches, execImpl);
  const { removedWorktrees, removedBranches, errors } = await cleanupArena(repoDir, worktrees, branches, execImpl);
  if (errors.length) {
    throw new Error(errors.join("; "));
  }
  return {
    status: "discarded",
    removed_worktrees: removedWorktrees,
    removed_branches: removedBranches,
  };
}
