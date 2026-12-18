#!/usr/bin/env node
/**
 * agy-codex-bridge unified pure-Node CLI (zero Python dependency).
 * Drop-in compatible with codex_ctl.py subcommands + native fs.watch on Windows/macOS/Linux + fork & review.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { arenaDiscard, arenaMerge, arenaPrep } from "../core/arena.mjs";
import { runNativeDoctor } from "../core/doctor.mjs";
import { gitNumstat, gitStatusShort, readWorkspaceDiff } from "../core/git.mjs";
import { assistantText, detectShadowGuardFromEvents, parseJsonLines } from "../core/guard.mjs";
import {
  WINDOWS_CMDLINE_UTF16_LIMIT,
  expandHome,
  findCodexBin,
  getCodexHome,
  normalizePathForCompare,
  resolveCodexCommand,
  winCmdlineUtf16Len,
} from "../core/paths.mjs";
import { readThreadTimelineNative } from "../core/timeline.mjs";

const execFileAsync = promisify(execFile);
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

function emit(data, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (Array.isArray(data)) {
    if (!data.length) {
      console.log("No Codex threads found.");
      return;
    }
    for (const t of data) {
      const title = t.thread_name ? `  "${t.thread_name}"` : "";
      const rt = [t.originator, t.model, t.effort].filter(Boolean).join(" · ");
      console.log(`${t.thread_id}  [${t.status}]${title}  ${t.cwd}  (${rt})`);
      if (t.last_reply_preview) console.log(`  last: ${t.last_reply_preview}`);
    }
    return;
  }
  if (data && typeof data === "object") {
    for (const [k, v] of Object.entries(data)) {
      if (k === "reply") console.log(`\n--- Codex Reply ---\n${v}`);
      else console.log(`${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`);
    }
  }
}

function loadSessionNames(codexHome) {
  const indexPath = path.join(codexHome, "session_index.jsonl");
  const names = new Map();
  if (!fs.existsSync(indexPath)) return names;
  try {
    for (const ev of parseJsonLines(fs.readFileSync(indexPath, "utf8"))) {
      if (ev.id && typeof ev.thread_name === "string") names.set(String(ev.id), ev.thread_name);
    }
  } catch {}
  return names;
}

function walkRollouts(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && /^rollout-.*\.jsonl$/.test(item.name)) {
        try {
          const stat = fs.statSync(full);
          out.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {}
      }
    }
  };
  walk(root);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function stripPreview(text) {
  let clean = String(text || "").replace(/\n/g, " ");
  for (const token of ["**", "__", "```", "`", "## ", "### ", "# "]) clean = clean.split(token).join("");
  return Array.from(clean.trim().replace(/\s+/g, " ")).slice(0, 140).join("");
}

function inspectRolloutQuick(filePath, stat, names) {
  const fd = fs.openSync(filePath, "r");
  try {
    const headLen = Math.min(stat.size, 65536);
    const headBuf = Buffer.allocUnsafe(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const headEvents = parseJsonLines(headBuf.toString("utf8"));
    const meta = headEvents[0]?.type === "session_meta" ? headEvents[0].payload || {} : {};
    const id = meta.id || meta.session_id;
    if (!id) return null;

    const tailLen = Math.min(stat.size, 65536);
    const tailStart = Math.max(0, stat.size - tailLen);
    const tailBuf = tailStart === 0 ? headBuf : Buffer.allocUnsafe(tailLen);
    if (tailStart > 0) fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
    const tailStr = tailBuf.toString("utf8");
    const tailEvents = parseJsonLines(tailStart > 0 ? tailStr.slice(tailStr.indexOf("\n") + 1) : tailStr);

    let status = "idle", terminal = false, lastReply = "", lastTurnId = null;
    let model = null, effort = null, sandboxMode = null, latestCwd = null;
    let turnStartedAt = null;
    for (const ev of tailEvents) {
      const p = ev.payload;
      if (!p || typeof p !== "object") continue;
      if (ev.type === "turn_context") {
        if (typeof p.model === "string" && p.model.trim()) model = p.model.trim();
        if (typeof p.effort === "string") effort = p.effort.trim() || null;
        if (typeof p.cwd === "string" && p.cwd.trim()) latestCwd = p.cwd.trim();
        const pt = p.sandbox_policy?.type || p.sandbox_policy;
        if (typeof pt === "string") {
          const norm = pt.trim().toLowerCase().replace(/_/g, "-");
          if (["read-only", "workspace-write", "danger-full-access"].includes(norm)) sandboxMode = norm;
        }
      } else if (ev.type === "event_msg") {
        if (p.type === "task_started") {
          status = "running"; terminal = false;
          lastTurnId = p.turn_id || lastTurnId;
          turnStartedAt = typeof p.started_at === "number" ? p.started_at : null;
        } else if (p.type === "task_complete") {
          status = "idle"; terminal = true;
          lastTurnId = p.turn_id || lastTurnId;
          if (typeof p.last_agent_message === "string") lastReply = p.last_agent_message;
        } else if (p.type === "turn_aborted") {
          status = "aborted"; terminal = true;
          lastTurnId = p.turn_id || lastTurnId;
        }
      } else if (ev.type === "response_item") {
        if (["custom_tool_call", "function_call", "custom_tool_call_output", "function_call_output", "reasoning"].includes(p.type)) {
          status = "running"; terminal = false;
        } else if (p.type === "message" && p.role === "assistant") {
          const txt = assistantText(p);
          if (txt) lastReply = txt;
          if (!terminal) status = "running";
        }
      }
    }

    const originator = meta.originator || "";
    const originatorKind = /^codex_exec$/i.test(originator) ? "headless" : /desktop/i.test(originator) ? "desktop" : "cli";
    const idleSeconds = Math.max(0, Math.floor((Date.now() - stat.mtimeMs) / 1000));
    if (status === "running" && originator.toLowerCase() === "codex_exec" && idleSeconds >= 1800) status = "stale";
    const isSubthread = Boolean(meta.parent_thread_id)
      || ["thread_source", "source", "originator", "agent_role", "model"]
        .some((k) => /review|subagent/i.test(typeof meta[k] === "object" ? JSON.stringify(meta[k]) : String(meta[k] || "")))
      || lastReply.includes('"risk_level"');

    return {
      thread_id: String(id),
      thread_name: names.get(String(id)) || "",
      cwd: latestCwd || meta.cwd || "",
      originator,
      originator_kind: originatorKind,
      model,
      effort,
      sandbox_mode: sandboxMode,
      cli_version: meta.cli_version || "",
      is_subthread: isSubthread,
      status,
      turn_started_at: turnStartedAt,
      idle_seconds: idleSeconds,
      stalled: status === "running" && idleSeconds >= 90,
      last_turn_id: lastTurnId,
      size_bytes: stat.size,
      mtime: Math.floor(stat.mtimeMs / 1000),
      rollout_path: filePath,
      last_reply_preview: stripPreview(lastReply),
      guard_alert: detectShadowGuardFromEvents(tailEvents, meta),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function listThreads({ codexHome, cwd = null, query = null, includeAll = false, limit = 10, archived = false }) {
  const root = path.join(codexHome, archived ? "archived_sessions" : "sessions");
  const names = loadSessionNames(codexHome);
  const normCwd = cwd ? normalizePathForCompare(cwd) : null;
  const q = query ? query.trim().toLowerCase() : null;
  const seen = new Map();
  for (const file of walkRollouts(root)) {
    let info;
    try { info = inspectRolloutQuick(file.path, file, names); } catch { continue; }
    if (!info || seen.has(info.thread_id)) continue;
    if (!includeAll && info.is_subthread) continue;
    if (normCwd && normalizePathForCompare(info.cwd) !== normCwd) continue;
    if (q && !`${info.thread_id} ${info.thread_name} ${info.cwd} ${info.last_reply_preview}`.toLowerCase().includes(q)) continue;
    if (archived) info.archived = true;
    seen.set(info.thread_id, info);
    if (limit > 0 && seen.size >= limit) break;
  }
  return Array.from(seen.values());
}

function resolveThread(ref, { codexHome, cwd = null, allowGlobalFallback = true }) {
  const strictCwd = cwd && !allowGlobalFallback ? cwd : null;
  const threads = listThreads({ codexHome, cwd: strictCwd, includeAll: true, limit: 0 });
  if (ref === "latest") {
    const filtered = cwd ? threads.filter((t) => !t.is_subthread && normalizePathForCompare(t.cwd) === normalizePathForCompare(cwd)) : threads.filter((t) => !t.is_subthread);
    const pool = filtered.length ? filtered : (allowGlobalFallback ? threads.filter((t) => !t.is_subthread) : []);
    const hit = pool.find((t) => t.originator_kind === "desktop") || pool[0];
    if (!hit) throw new Error(`No matching Codex sessions${cwd ? ` for --cwd ${cwd}` : ""}`);
    return hit;
  }
  const exact = threads.filter((t) => t.thread_id === ref || t.thread_name === ref);
  if (exact.length === 1) return exact[0];
  const lower = ref.toLowerCase();
  const fuzzy = threads.filter((t) => t.thread_id.startsWith(ref) || (t.thread_name || "").toLowerCase().includes(lower));
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) throw new Error(`Ambiguous thread '${ref}' matched ${fuzzy.length} threads`);
  const archived = listThreads({ codexHome, cwd: strictCwd, includeAll: true, limit: 0, archived: true });
  const aExact = archived.filter((t) => t.thread_id === ref || t.thread_name === ref);
  if (aExact.length === 1) return aExact[0];
  const aFuzzy = archived.filter((t) => t.thread_id.startsWith(ref) || (t.thread_name || "").toLowerCase().includes(lower));
  if (aFuzzy.length === 1) return aFuzzy[0];
  throw new Error(`Thread '${ref}' not found`);
}

async function watchRolloutNative(rolloutPath, startOffset, { timeoutSec = 0, requireTaskStarted = false, ignoreTurnId = null, expectedTurnId = null } = {}) {
  const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : null;
  const state = {
    sawTaskStarted: Boolean(expectedTurnId),
    requireTaskStarted: Boolean(requireTaskStarted && !expectedTurnId),
    ignoreTurnId,
    expectedTurnId,
    turnId: expectedTurnId,
    lastAssistantText: "",
    toolCalls: 0,
  };
  let offset = startOffset;
  let pendingBuf = "";

  const processLine = (line) => {
    if (!line.trim()) return null;
    let obj;
    try { obj = JSON.parse(line); } catch { return null; }
    const t = obj?.type, p = obj?.payload;
    if (!p || typeof p !== "object") return null;
    if (t === "response_item") {
      if (p.type === "message" && p.role === "assistant") {
        const txt = assistantText(p);
        if (txt) state.lastAssistantText = txt;
      } else if (p.type === "custom_tool_call" || p.type === "function_call") {
        state.toolCalls++;
      }
    } else if (t === "event_msg") {
      const etid = p.turn_id || null;
      if (p.type === "task_started") {
        if (state.expectedTurnId) return null;
        if (state.requireTaskStarted) {
          if (!state.sawTaskStarted && (!state.ignoreTurnId || etid !== state.ignoreTurnId)) {
            state.sawTaskStarted = true;
            state.turnId = etid;
            state.lastAssistantText = "";
            state.toolCalls = 0;
          }
          return null;
        }
        if (state.ignoreTurnId && etid === state.ignoreTurnId) return null;
        state.sawTaskStarted = true;
        state.turnId = etid || state.turnId;
        return null;
      }
      if (p.type === "task_complete" || p.type === "turn_aborted") {
        if (state.ignoreTurnId && etid === state.ignoreTurnId) { state.lastAssistantText = ""; state.toolCalls = 0; return null; }
        if (state.requireTaskStarted && !state.sawTaskStarted) { state.lastAssistantText = ""; state.toolCalls = 0; return null; }
        const locked = state.expectedTurnId || (state.requireTaskStarted ? state.turnId : null);
        if (locked && etid && locked !== etid) return null;
        if (p.type === "task_complete") {
          return {
            status: "completed",
            turn_id: etid || state.turnId,
            duration_ms: p.duration_ms ?? null,
            reply: p.last_agent_message || state.lastAssistantText || "",
            tool_calls: state.toolCalls,
            offset,
            watch_mode: "fs.watch",
          };
        }
        return {
          status: "aborted",
          turn_id: etid || state.turnId,
          reason: p.reason || "unknown",
          duration_ms: p.duration_ms ?? null,
          reply: state.lastAssistantText,
          tool_calls: state.toolCalls,
          offset,
          watch_mode: "fs.watch",
        };
      }
    }
    return null;
  };

  const drain = () => {
    try {
      const stat = fs.statSync(rolloutPath);
      if (stat.size <= offset) return null;
      const fd = fs.openSync(rolloutPath, "r");
      try {
        const len = stat.size - offset;
        const buf = Buffer.allocUnsafe(len);
        const read = fs.readSync(fd, buf, 0, len, offset);
        offset += read;
        pendingBuf += buf.subarray(0, read).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      while (pendingBuf.includes("\n")) {
        const nl = pendingBuf.indexOf("\n");
        const line = pendingBuf.slice(0, nl);
        pendingBuf = pendingBuf.slice(nl + 1);
        const done = processLine(line);
        if (done) return done;
      }
    } catch {}
    return null;
  };

  const immediate = drain();
  if (immediate) return immediate;

  return new Promise((resolve) => {
    let watcher = null;
    let pollTimer = null;
    let deadlineTimer = null;
    const finish = (res) => {
      try { watcher?.close(); } catch {}
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      resolve(res);
    };
    const check = () => {
      const done = drain();
      if (done) finish(done);
    };
    try {
      watcher = fs.watch(rolloutPath, { persistent: true }, () => check());
      watcher.on("error", () => {});
    } catch {}
    // Safety net periodic drain in case OS coalesces or rotates file
    pollTimer = setInterval(check, 500);
    if (deadline) {
      deadlineTimer = setTimeout(() => {
        finish({
          status: "timeout",
          still_running: true,
          saw_task_started: state.sawTaskStarted,
          require_task_started: Boolean(state.requireTaskStarted && !state.sawTaskStarted),
          ignore_turn_id: ignoreTurnId,
          turn_id: state.turnId,
          partial_reply: state.lastAssistantText,
          tool_calls: state.toolCalls,
          offset,
          watch_mode: watcher ? "fs.watch" : "poll",
        });
      }, Math.max(10, deadline - Date.now()));
    }
  });
}

function parseExecJsonl(stdout) {
  let threadId = null;
  const replies = [];
  for (const ev of parseJsonLines(stdout)) {
    if (ev.type === "thread.started" && ev.thread_id) threadId = ev.thread_id;
    else if (ev.type === "item.completed" && ["agent_message", "message"].includes(ev.item?.type) && ev.item?.text) {
      replies.push(ev.item.text);
    }
  }
  return { threadId, reply: replies.join("\n").trim() };
}

async function runExecProcess(codexArgs, { cwd, inputText, timeoutSec = 0 }) {
  const codexBin = findCodexBin();
  const { command, args } = resolveCodexCommand(codexBin, codexArgs);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "", stderr = "";
    let settled = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.stdin.on("error", () => {});
    if (inputText != null) child.stdin.end(inputText, "utf8");
    else child.stdin.end();

    let timer = null;
    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.unref?.();
        resolve({ timedOut: true, rc: null, stdout, stderr, pid: child.pid });
      }, timeoutSec * 1000);
    }
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ timedOut: false, rc: code ?? 1, stdout, stderr, pid: child.pid });
    });
  });
}

function parseArgs(argv) {
  const opts = { _: [], worktreeList: [], branchList: [] };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (!a.startsWith("-")) { opts._.push(a); i++; continue; }
    const flag = a;
    if (["--json", "--all", "--worktree", "--no-prefix", "--verify-cwd", "--resume", "--no-wait", "--require-task-started", "--uncommitted"].includes(flag)) {
      opts[flag.slice(2)] = true;
      i++;
    } else if (flag === "-m" || flag === "--message") { opts.message = argv[++i]; i++; }
    else if (flag === "-q" || flag === "--query") { opts.query = argv[++i]; i++; }
    else if (flag === "--worktree" && opts._[0] === "arena-discard") { opts.worktreeList.push(argv[++i]); i++; }
    else if (flag === "--branch" && opts._[0] === "arena-discard") { opts.branchList.push(argv[++i]); i++; }
    else if (flag.startsWith("--")) {
      const eq = flag.indexOf("=");
      if (eq > 0) { opts[flag.slice(2, eq)] = flag.slice(eq + 1); i++; }
      else {
        const key = flag.slice(2);
        const val = argv[++i];
        if (key === "worktree" && opts._[0] === "arena-discard") opts.worktreeList.push(val);
        else if (key === "branch" && opts._[0] === "arena-discard") opts.branchList.push(val);
        else opts[key] = val;
        i++;
      }
    } else { i++; }
  }
  return opts;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const codexHome = getCodexHome(args["codex-home"]);
  const asJson = Boolean(args.json);

  if (!cmd || cmd === "help" || args.help) {
    console.log("Usage: node bin/codex-ctl.mjs <doctor|threads|archived|status|timeline|diff|new|send|watch|fork|review|archive|unarchive|delete|arena-prep|arena-merge|arena-discard> [options]");
    return 0;
  }

  if (cmd === "doctor") {
    const report = await runNativeDoctor({ codexHome });
    emit(report, asJson);
    return 0;
  }
  if (cmd === "threads") {
    emit(listThreads({ codexHome, cwd: args.cwd, query: args.query, includeAll: Boolean(args.all), limit: Number(args.limit ?? 10) }), asJson);
    return 0;
  }
  if (cmd === "archived") {
    emit(listThreads({ codexHome, limit: Number(args.limit ?? 30), archived: true, includeAll: true }), asJson);
    return 0;
  }
  if (cmd === "status") {
    const info = resolveThread(args.thread || "latest", { codexHome, cwd: args.cwd });
    if (args["verify-cwd"]) info.git_status = await gitStatusShort(info.cwd);
    emit(info, asJson);
    return 0;
  }
  if (cmd === "timeline") {
    const info = resolveThread(args.thread || "latest", { codexHome, cwd: args.cwd });
    const tl = readThreadTimelineNative(info.rollout_path, { limit: Number(args.limit ?? 40) });
    const out = { ...info, ...tl };
    if (args["verify-cwd"]) {
      out.git_status = await gitStatusShort(info.cwd);
      out.git_numstat = await gitNumstat(info.cwd).catch(() => ({}));
    }
    emit(out, asJson);
    return 0;
  }
  if (cmd === "diff") {
    const info = resolveThread(args.thread, { codexHome });
    const diff = await readWorkspaceDiff(info.cwd, args.file);
    emit({ thread_id: info.thread_id, ...diff }, asJson);
    return 0;
  }
  if (cmd === "watch") {
    const info = resolveThread(args.thread || "latest", { codexHome, cwd: args.cwd });
    const offset = args.offset !== undefined ? Number(args.offset) : fs.statSync(info.rollout_path).size;
    const res = await watchRolloutNative(info.rollout_path, offset, {
      timeoutSec: Number(args.timeout ?? 0),
      requireTaskStarted: Boolean(args["require-task-started"]),
      ignoreTurnId: args["ignore-turn-id"] || null,
      expectedTurnId: args["turn-id"] || null,
    });
    res.thread_id = info.thread_id;
    res.cwd = info.cwd;
    if (args["verify-cwd"]) res.git_status = await gitStatusShort(info.cwd);
    emit(res, asJson);
    return res.status === "completed" ? 0 : res.status === "timeout" ? 124 : 2;
  }
  if (cmd === "new") {
    let message = args["message-file"] ? fs.readFileSync(args["message-file"], "utf8") : args.message;
    if (!message) throw new Error("--message or --message-file is required");
    if (!args["no-prefix"]) message = `[From Antigravity Gemini]\n${message}`;
    const targetCwd = path.resolve(expandHome(args.cwd || process.cwd()));
    const sandbox = args.sandbox || "workspace-write";
    const codexArgs = ["exec", "--json", "--skip-git-repo-check", "-C", targetCwd, "-s", sandbox];
    if (args.model) codexArgs.push("-m", args.model);
    if (args.effort && VALID_EFFORTS.has(args.effort.toLowerCase())) {
      codexArgs.push("-c", `model_reasoning_effort="${args.effort.toLowerCase()}"`);
    }
    if (args.worktree) codexArgs.push("--worktree");
    codexArgs.push("-");
    const run = await runExecProcess(codexArgs, { cwd: targetCwd, inputText: message, timeoutSec: Number(args.timeout ?? 0) });
    const { threadId, reply } = parseExecJsonl(run.stdout);
    const out = { thread_id: threadId, cwd: targetCwd };
    if (args["verify-cwd"]) out.git_status = await gitStatusShort(targetCwd);
    if (run.timedOut) {
      emit({ ...out, status: "timeout", still_running: true, pid: run.pid, partial_reply: reply }, asJson);
      return 124;
    }
    emit({ ...out, status: run.rc === 0 ? "completed" : "failed", returncode: run.rc, reply, ...(run.rc !== 0 && run.stderr.trim() ? { stderr: run.stderr.trim().slice(0, 800) } : {}) }, asJson);
    return run.rc === 0 ? 0 : run.rc || 1;
  }
  if (cmd === "fork") {
    const info = resolveThread(args.thread || "latest", { codexHome, cwd: args.cwd });
    let message = args["message-file"] ? fs.readFileSync(args["message-file"], "utf8") : args.message;
    if (message && !args["no-prefix"]) message = `[From Antigravity Gemini]\n${message}`;
    const codexArgs = ["exec", "fork", "--json", "--skip-git-repo-check"];
    if (args.model) codexArgs.push("-m", args.model);
    if (args.worktree) codexArgs.push("--worktree");
    codexArgs.push(info.thread_id, ...(message ? ["-"] : []));
    const run = await runExecProcess(codexArgs, { cwd: info.cwd || process.cwd(), inputText: message || null, timeoutSec: Number(args.timeout ?? 0) });
    const { threadId, reply } = parseExecJsonl(run.stdout);
    emit({ status: run.rc === 0 ? "completed" : "failed", forked_from: info.thread_id, thread_id: threadId, reply, returncode: run.rc }, asJson);
    return run.rc === 0 ? 0 : run.rc || 1;
  }
  if (cmd === "review") {
    const targetCwd = path.resolve(expandHome(args.cwd || process.cwd()));
    const codexArgs = ["exec", "review", "--json", "--skip-git-repo-check"];
    if (args.uncommitted || (!args.base && !args.commit)) codexArgs.push("--uncommitted");
    if (args.base) codexArgs.push("--base", args.base);
    if (args.commit) codexArgs.push("--commit", args.commit);
    if (args.model) codexArgs.push("-m", args.model);
    const message = args["message-file"] ? fs.readFileSync(args["message-file"], "utf8") : args.message;
    if (message) codexArgs.push("-");
    const run = await runExecProcess(codexArgs, { cwd: targetCwd, inputText: message || null, timeoutSec: Number(args.timeout ?? 0) });
    const { threadId, reply } = parseExecJsonl(run.stdout);
    emit({ status: run.rc === 0 ? "completed" : "failed", thread_id: threadId, cwd: targetCwd, reply, returncode: run.rc }, asJson);
    return run.rc === 0 ? 0 : run.rc || 1;
  }
  if (cmd === "send") {
    let message = args["message-file"] ? fs.readFileSync(args["message-file"], "utf8") : args.message;
    if (!message) throw new Error("--message or --message-file is required");
    if (!args["no-prefix"]) message = `[From Antigravity Gemini]\n${message}`;
    const info = resolveThread(args.thread || "latest", { codexHome, cwd: args.cwd, allowGlobalFallback: false });
    const effectiveCwd = args.cd ? path.resolve(expandHome(args.cd)) : info.cwd;
    const isIdleHeadless = info.originator_kind === "headless" && info.status !== "running";
    if (!isIdleHeadless && args.sandbox === "read-only") {
      emit({ status: "sandbox_not_enforced", thread_id: info.thread_id, error: "codex queue cannot enforce --sandbox read-only on active/Desktop session" }, asJson);
      return 2;
    }
    const startOffset = fs.statSync(info.rollout_path).size;
    if (isIdleHeadless) {
      const sandbox = args.sandbox || info.sandbox_mode || "workspace-write";
      const codexArgs = ["exec", "resume", "-c", `sandbox_mode="${sandbox}"`, "--json", "--skip-git-repo-check"];
      if (args.model) codexArgs.push("-m", args.model);
      if (args.effort && VALID_EFFORTS.has(args.effort.toLowerCase())) codexArgs.push("-c", `model_reasoning_effort="${args.effort.toLowerCase()}"`);
      codexArgs.push(info.thread_id, "-");
      const run = await runExecProcess(codexArgs, { cwd: effectiveCwd, inputText: message, timeoutSec: Number(args.timeout ?? 0) });
      const { threadId, reply } = parseExecJsonl(run.stdout);
      const out = { status: run.timedOut ? "timeout" : run.rc === 0 ? "completed" : "failed", mode: "exec_resume", thread_id: threadId || info.thread_id, cwd: effectiveCwd, reply, returncode: run.rc };
      if (args["verify-cwd"]) out.git_status = await gitStatusShort(effectiveCwd);
      emit(out, asJson);
      return run.timedOut ? 124 : run.rc === 0 ? 0 : run.rc || 1;
    }
    const codexBin = findCodexBin();
    const qArgs = ["queue", "--thread", info.thread_id, "--message", message];
    if (args.resume) qArgs.push("--resume");
    if (args.cd) qArgs.push("-C", effectiveCwd);
    const { command, args: resolvedArgs } = resolveCodexCommand(codexBin, qArgs);
    if (process.platform === "win32" && winCmdlineUtf16Len([command, ...resolvedArgs]) > WINDOWS_CMDLINE_UTF16_LIMIT) {
      emit({ status: "message_too_long", thread_id: info.thread_id }, asJson);
      return 2;
    }
    const { stdout, stderr } = await execFileAsync(command, resolvedArgs, { timeout: 20000, windowsHide: true });
    if (args["no-wait"]) {
      emit({ status: "queued", mode: "queue", thread_id: info.thread_id, cwd: effectiveCwd, offset: startOffset, require_task_started: true, ignore_turn_id: info.last_turn_id, queue_output: stdout.trim() }, asJson);
      return 0;
    }
    const res = await watchRolloutNative(info.rollout_path, startOffset, { timeoutSec: Number(args.timeout ?? 0), requireTaskStarted: true, ignoreTurnId: info.last_turn_id });
    res.mode = "queue";
    res.thread_id = info.thread_id;
    res.cwd = effectiveCwd;
    res.queue_output = stdout.trim();
    if (args["verify-cwd"]) res.git_status = await gitStatusShort(effectiveCwd);
    emit(res, asJson);
    return res.status === "completed" ? 0 : res.status === "timeout" ? 124 : 2;
  }
  if (cmd === "archive" || cmd === "unarchive" || cmd === "delete") {
    const codexBin = findCodexBin();
    let threadId = args.thread;
    let rolloutPath = null;
    try {
      const info = resolveThread(args.thread, { codexHome, cwd: args.cwd });
      threadId = info.thread_id;
      rolloutPath = info.rollout_path;
    } catch {}
    const sub = cmd === "delete" ? ["delete", "--force", threadId] : [cmd, threadId];
    const { command, args: resolvedArgs } = resolveCodexCommand(codexBin, sub);
    try {
      const { stdout } = await execFileAsync(command, resolvedArgs, { timeout: 20000, windowsHide: true, env: { ...process.env, CODEX_HOME: codexHome } });
      emit({ status: cmd === "delete" ? "deleted" : `${cmd}d`, thread_id: threadId, stdout: stdout.trim() }, asJson);
      return 0;
    } catch (err) {
      if (cmd === "delete" && rolloutPath && fs.existsSync(rolloutPath)) {
        fs.unlinkSync(rolloutPath);
        emit({ status: "deleted", method: "rollout-unlink", thread_id: threadId }, asJson);
        return 0;
      }
      throw err;
    }
  }
  if (cmd === "arena-prep") {
    emit(await arenaPrep({ cwd: args.cwd, arenaId: args["arena-id"], codexHome }), asJson);
    return 0;
  }
  if (cmd === "arena-merge") {
    const res = await arenaMerge({
      repo: args.repo, worktree: args.worktree, branch: args.branch,
      expectedBranch: args["expected-branch"], expectedSha: args["expected-sha"],
      cleanupWorktree: args["cleanup-worktree"], cleanupBranch: args["cleanup-branch"], codexHome,
    });
    emit(res, asJson);
    return res.status === "conflict" ? 2 : 0;
  }
  if (cmd === "arena-discard") {
    emit(await arenaDiscard({ repo: args.repo, worktrees: args.worktreeList, branches: args.branchList, codexHome }), asJson);
    return 0;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  });
