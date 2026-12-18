import fs from "node:fs";
import path from "node:path";

let tmpCounter = 0;
const RETRYABLE_WIN_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function busyWaitMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Tiny synchronous backoff only on Windows transient file-lock collision.
  }
}

export function atomicWriteFileSync(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
  const writeOpts = typeof options === "string" ? { encoding: options } : { encoding: "utf8", ...options };
  try {
    fs.writeFileSync(tmp, content, writeOpts);
    let lastErr;
    const attempts = process.platform === "win32" ? 4 : 1;
    for (let i = 0; i < attempts; i++) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (process.platform === "win32" && RETRYABLE_WIN_CODES.has(err?.code) && i + 1 < attempts) {
          busyWaitMs(15 * (i + 1));
          continue;
        }
        break;
      }
    }
    if (process.platform === "win32" && RETRYABLE_WIN_CODES.has(lastErr?.code)) {
      fs.writeFileSync(filePath, content, writeOpts);
      try { fs.rmSync(tmp, { force: true }); } catch {}
      return;
    }
    throw lastErr;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function sanitizeMetaForCache(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const keep = [
    "id",
    "session_id",
    "cwd",
    "originator",
    "cli_version",
    "parent_thread_id",
    "thread_source",
    "source",
    "agent_role",
    "model",
    "role",
    "allowed_files",
    "context_window",
    "history_mode",
    "forked_from_id",
  ];
  const out = {};
  for (const key of keep) {
    if (meta[key] !== undefined) out[key] = meta[key];
  }
  return out;
}

const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function createRollingLogger(dataDir, filename = "server.log") {
  const logPath = path.join(dataDir, filename);
  function write(level, message, extra) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const stat = fs.statSync(logPath, { throwIfNoEntry: false });
      if (stat && stat.size >= MAX_LOG_BYTES) {
        const rotated = `${logPath}.1`;
        try { fs.rmSync(rotated, { force: true }); } catch {}
        try { fs.renameSync(logPath, rotated); } catch {}
      }
      const detail = extra instanceof Error
        ? `${extra.message}${extra.stack ? `\n${extra.stack}` : ""}`
        : extra !== undefined
          ? (typeof extra === "string" ? extra : JSON.stringify(extra))
          : "";
      const line = `[${new Date().toISOString()}] [${level}] ${message}${detail ? ` | ${detail}` : ""}\n`;
      fs.appendFileSync(logPath, line, "utf8");
    } catch {}
  }
  return {
    logPath,
    info: (msg, extra) => write("INFO", msg, extra),
    warn: (msg, extra) => write("WARN", msg, extra),
    error: (msg, extra) => write("ERROR", msg, extra),
  };
}
