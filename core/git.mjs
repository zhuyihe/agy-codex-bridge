import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { toPosixRel } from "./paths.mjs";

const execFileAsync = promisify(execFile);

export async function gitStatusShort(cwd, execImpl = execFileAsync) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  try {
    const { stdout } = await execImpl("git", ["-c", "core.quotepath=false", "-C", cwd, "status", "--short"], {
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return String(stdout || "").split(/\r?\n/).filter((line) => line.trim());
  } catch {
    return null;
  }
}

export async function readGitChanges(cwd, execImpl = execFileAsync) {
  if (!cwd || !fs.existsSync(cwd)) return { git_status: null, git_numstat: {} };
  try {
    const outputs = await Promise.all([
      execImpl("git", ["-c", "core.quotepath=false", "-C", cwd, "status", "--short"], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }),
      ...[[], ["--cached"]].map((extra) =>
        execImpl("git", ["-C", cwd, "diff", ...extra, "--relative", "--numstat", "-z", "--"], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }),
      ),
    ]);
    const stats = new Map();
    for (const { stdout } of outputs.slice(1)) {
      const records = String(stdout || "").split("\0");
      for (let i = 0; i < records.length; i++) {
        if (!records[i]) continue;
        let [added, deleted, file] = records[i].split("\t");
        if (!file) { i++; file = records[++i]; }
        if (!file) continue;
        const counts = stats.get(file) || { added: 0, deleted: 0 };
        counts.added = (added === "-" || counts.added === null) ? null : counts.added + Number(added);
        counts.deleted = (deleted === "-" || counts.deleted === null) ? null : counts.deleted + Number(deleted);
        stats.set(file, counts);
      }
    }
    return {
      git_status: String(outputs[0].stdout || "").split(/\r?\n/).filter((line) => line.trim()),
      git_numstat: Object.fromEntries(stats),
    };
  } catch {
    return { git_status: null, git_numstat: {} };
  }
}

export function parseGitFiles(cwd, lines) {
  if (!Array.isArray(lines) || !cwd) return [];
  return lines
    .map((line) => {
      const code = line.slice(0, 2).trim() || "M";
      let rel = line.slice(3).trim();
      if (rel.includes(" -> ")) rel = rel.split(" -> ").pop().trim();
      rel = rel.replace(/^"|"$/g, "");
      const abs = path.resolve(cwd, rel);
      return { code, rel, abs, uri: pathToFileURL(abs).href };
    })
    .filter((f) => f.rel);
}

export async function gitNumstat(cwd, baseRef = "HEAD", execImpl = execFileAsync) {
  const [{ stdout: diff }, { stdout: untracked }] = await Promise.all([
    execImpl("git", ["-C", cwd, "diff", baseRef, "--numstat", "-z", "--"], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }),
    execImpl("git", ["-C", cwd, "ls-files", "--others", "--exclude-standard", "-z"], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }),
  ]);
  let added = 0, deleted = 0, changed_count = 0;
  const records = String(diff || "").split("\0");
  for (let i = 0; i < records.length; i++) {
    if (!records[i]) continue;
    const [plus, minus, file] = records[i].split("\t");
    if (!file) i += 2;
    changed_count++;
    added += plus === "-" ? 0 : Number(plus);
    deleted += minus === "-" ? 0 : Number(minus);
  }
  for (const file of String(untracked || "").split("\0").filter(Boolean)) {
    const full = path.join(cwd, file);
    let stat;
    try { stat = fs.lstatSync(full); } catch { continue; }
    if (!stat.isFile()) continue;
    changed_count++;
    const bytes = fs.readFileSync(full);
    if (!bytes.includes(0)) {
      for (const byte of bytes) if (byte === 10) added++;
      if (bytes.length && bytes.at(-1) !== 10) added++;
    }
  }
  return { changed_count, added, deleted };
}

function isWithinDir(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveWorkspaceDiffPath(root, rel) {
  const posix = toPosixRel(rel);
  if (!posix || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || posix.split("/").includes("..")) {
    throw new Error("--file must be a relative path within the thread workspace");
  }
  const parts = posix.split("/").filter(Boolean);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    try {
      if (fs.lstatSync(parent).isSymbolicLink() && !isWithinDir(root, fs.realpathSync(parent))) {
        throw new Error("--file must be a relative path within the thread workspace");
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
  return path.join(root, ...parts);
}

export async function readWorkspaceDiff(cwd, file = undefined, execImpl = execFileAsync) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Thread workspace does not exist: ${cwd || "(empty)"}`);
  }
  const root = fs.realpathSync(cwd);
  let normalizedPosix = null;
  let requestedPath = null;
  if (file) {
    normalizedPosix = toPosixRel(path.normalize(file));
    requestedPath = resolveWorkspaceDiffPath(root, normalizedPosix);
  }

  const limit = normalizedPosix ? 16000 : 32000;
  const parts = [];
  for (const extra of [[], ["--cached"]]) {
    const args = [
      "--literal-pathspecs", "-C", cwd, "diff", ...extra,
      "--relative", "--no-ext-diff", "--no-color", "--",
      ...(normalizedPosix ? [normalizedPosix] : []),
    ];
    const { stdout } = await execImpl("git", args, {
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    parts.push(String(stdout || ""));
  }

  let remaining = limit - parts.reduce((sum, p) => sum + p.length, 0);
  let truncated = remaining < 0;

  if (remaining >= 0) {
    const { stdout: untrackedOut } = await execImpl(
      "git",
      ["--literal-pathspecs", "-C", cwd, "ls-files", "--others", "--exclude-standard", "-z", "--", ...(normalizedPosix ? [normalizedPosix] : [])],
      { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    const untracked = String(untrackedOut || "").split("\0").filter(Boolean);
    for (const rawRel of untracked) {
      const rel = toPosixRel(rawRel);
      if (normalizedPosix && rel !== normalizedPosix) continue;
      let entry = "";
      try {
        const rawTarget = normalizedPosix ? requestedPath : resolveWorkspaceDiffPath(root, rel);
        const lstat = fs.lstatSync(rawTarget);
        if (lstat.isSymbolicLink()) {
          entry = `new symlink: ${rel} -> ${fs.readlinkSync(rawTarget)}\n`;
        } else {
          const target = fs.realpathSync(rawTarget);
          if (!isWithinDir(root, target) || !fs.statSync(target).isFile()) continue;
          if (remaining === 0) {
            truncated = true;
            break;
          }
          const header = `new file: ${rel}\n`;
          const fd = fs.openSync(target, "r");
          try {
            const readCap = Math.min(remaining + 4096, 65536);
            const buf = Buffer.allocUnsafe(readCap);
            const n = fs.readSync(fd, buf, 0, readCap, 0);
            const slice = buf.subarray(0, n);
            if (slice.includes(0)) {
              entry = `new binary file: ${rel}\n`;
            } else {
              entry = `${header}${slice.toString("utf8")}\n`;
            }
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch {
        continue;
      }
      parts.push(entry.slice(0, remaining));
      if (entry.length > remaining) {
        truncated = true;
        break;
      }
      remaining -= entry.length;
    }
  }

  const diff = parts.join("");
  return {
    cwd,
    file: normalizedPosix,
    diff: diff.slice(0, limit),
    truncated: truncated || diff.length > limit,
  };
}
