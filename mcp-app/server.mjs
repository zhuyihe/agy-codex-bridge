import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let PLUGIN_ROOT = __dirname;
while (!fs.existsSync(path.join(PLUGIN_ROOT, "plugin.json"))) {
  const parent = path.dirname(PLUGIN_ROOT);
  if (parent === PLUGIN_ROOT) throw new Error("Cannot locate plugin.json above the server entry point");
  PLUGIN_ROOT = parent;
}
const CODEX_CTL = path.join(PLUGIN_ROOT, "skills", "codex-bridge", "scripts", "codex_ctl.py");
const BOARD_HTML_PATH = process.env.CODEX_BOARD_HTML || path.join(PLUGIN_ROOT, "mcp-app", "dist", "board.html");
const APP_URI = "ui://codex-bridge/board.html";

function parseDataDir() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--data_dir=")) return arg.slice("--data_dir=".length);
  }
  return path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-bridge");
}

const DATA_DIR = parseDataDir();
const TASKS_FILE = path.join(DATA_DIR, "tasks.json");
const ARENAS_FILE = path.join(DATA_DIR, "arenas.json");
const PREFS_FILE = path.join(DATA_DIR, "prefs.json");
let prefs = loadPrefs();
const notifiedEvents = new Set();
const activeChildren = new Map();
const liveLogBuffers = new Map();
let workerSequence = 0;
const CODEX_HOME = path.resolve((process.env.CODEX_HOME || path.join(os.homedir(), ".codex")).replace(/^~(?=$|[\\/])/, os.homedir()));
const threadSummaryCache = new Map();
const threadTimelineCache = new Map();
let sessionNamesCache = { mtimeMs: -1, size: -1, names: new Map() };
let sessionMetrics;

function loadPrefs() {
  try {
    const data = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8"));
    return {
      notifications_enabled: typeof data.notifications_enabled === "boolean" ? data.notifications_enabled : true,
      locale_override: ["auto", "zh-CN", "en"].includes(data.locale_override) ? data.locale_override : "auto",
    };
  } catch { return { notifications_enabled: true, locale_override: "auto" }; }
}

function parseJsonLines(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) events.push(value);
    } catch {}
  }
  return events;
}

function sessionNames() {
  const index = path.join(CODEX_HOME, "session_index.jsonl");
  const stat = fs.statSync(index, { throwIfNoEntry: false });
  if (!stat) {
    sessionNamesCache = { mtimeMs: -1, size: -1, names: new Map() };
  } else if (stat.mtimeMs !== sessionNamesCache.mtimeMs || stat.size !== sessionNamesCache.size) {
    const names = new Map();
    for (const event of parseJsonLines(fs.readFileSync(index, "utf8"))) {
      if (event.id && typeof event.thread_name === "string") names.set(String(event.id), event.thread_name);
    }
    sessionNamesCache = { mtimeMs: stat.mtimeMs, size: stat.size, names };
  }
  return sessionNamesCache.names;
}

function stripPreview(text) {
  let clean = String(text).replace(/\n/g, " ");
  for (const token of ["**", "__", "```", "`", "## ", "### ", "# "]) clean = clean.split(token).join("");
  return Array.from(clean.trim().replace(/\s+/g, " ")).slice(0, 140).join("");
}

function assistantText(payload) {
  return Array.isArray(payload.content) ? payload.content
    .filter((item) => item && ["output_text", "text"].includes(item.type) && typeof item.text === "string" && item.text)
    .map((item) => item.text).join("\n").trim() : "";
}

function firstUserTitle(events) {
  for (const event of events) {
    const p = event.payload;
    if (event.type !== "response_item" || p?.type !== "message" || p.role !== "user") continue;
    const raw = (Array.isArray(p.content) ? p.content : []).filter((item) => item?.text).map((item) => item.text).join("\n").trim();
    if (!raw || /^(?:<environment_context|<INSTRUCTIONS|# AGENTS)/.test(raw)) continue;
    const clean = raw.replace(/^\[From Antigravity (?:Gemini|Codex Board)\]\s*/, "")
      .replace(/^\s*你是[^。\n]*?(?:工程师|专家|助手|审查员|开发者)[^。\n]*[。\n]\s*/, "")
      .replace(/^\s*请你承担[^。\n]*[。\n]\s*/, "")
      .replace(/^\s*继续在当前仓库[\s\S]*?实施\s*/, "")
      .replace(/^\s*(?:请你|请)\s*/, "");
    const first = stripPreview(clean.split("\n").find((line) => line.trim())?.trim() || "");
    if (first) return Array.from(first).slice(0, 32).join("") + (Array.from(first).length > 32 ? "…" : "");
  }
  return "";
}

function positiveInt(value) {
  if (value && typeof value === "object") {
    for (const key of ["context_window", "max_tokens", "window", "limit", "value", "total"]) {
      const n = positiveInt(value[key]);
      if (n > 0) return n;
    }
    return 0;
  }
  const n = typeof value === "boolean" ? 0 : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function contextUsage(payload, meta) {
  const info = payload.info;
  if (!info || typeof info !== "object") return null;
  const used = positiveInt(info.last_token_usage?.input_tokens);
  const window = positiveInt(info.model_context_window ?? meta.context_window);
  if (used <= 0 || window <= 0) return null;
  // Match Python round(value, 1), including half-even ties in the binary float.
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, used * 100 / window);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const shift = exponent ? 1075 - exponent : 1074;
  let units = ((bits & ((1n << 52n) - 1n)) | (exponent ? 1n << 52n : 0n)) * 10n;
  if (shift > 0) {
    const divisor = 1n << BigInt(shift);
    const remainder = units % divisor;
    units /= divisor;
    if (remainder * 2n > divisor || (remainder * 2n === divisor && units % 2n)) units++;
  } else units <<= BigInt(-shift);
  return { used_tokens: used, context_window: window, percent: Number(units) / 10 };
}

function embeddedCommand(text) {
  for (const marker of ['cmd:"', "cmd:'", '"cmd": "', '"cmd":"', '"command": "', '"command":"']) {
    const start = text.indexOf(marker);
    if (start < 0) continue;
    let command = "";
    for (let i = start + marker.length; i < text.length; i++) {
      if (text[i] === "\\" && i + 1 < text.length) {
        const next = text[++i];
        command += next === "n" ? "\n" : next === "t" ? "\t" : next;
      } else if (text[i] === marker.at(-1)) break;
      else command += text[i];
    }
    return command;
  }
  return "";
}

function activityHint(calls) {
  const activities = [];
  for (const [name, raw] of calls) {
    const text = raw && typeof raw === "object" ? JSON.stringify(raw) : String(raw || "");
    const command = (raw && typeof raw === "object" ? String(raw.cmd || raw.command || "") : embeddedCommand(text) || text)
      .replace(/\d?>{1,2}\s*\/dev\/null\b/g, "");
    const nativeShell = ["exec_command", "shell_command", "shell", "bash"].includes(name.toLowerCase());
    if (/apply_patch|write_file|edit_file|multiedit|^write$|^edit$/i.test(name) || text.includes("*** Begin Patch")
      || (!nativeShell && /\*\*\*\s+(?:Update|Add|Delete)\s+File:|apply_patch/.test(text))
      || /\.(?:write_text|write_bytes|writeFile(?:Sync)?)\s*\(|(?:^|[\s;])(?:tee|touch)\s|\b(?:sed|perl)\s+-i|>{1,2}\s*[^&\s]/.test(command)) activities.push("write");
    else if (["read", "view", "read_file", "list_files", "search", "glob", "grep"].includes(name.toLowerCase())) activities.push("readonly");
    else if (/(?:^|[;&|\n])\s*(?:python3?\s+-m\s+|npx\s+)?(?:pytest|vitest|unittest)\b|(?:^|[;&|\n])\s*(?:(?:python3?|bash|sh)\s+)?[\w./-]*run_all(?:\.\w+)?\b|(?:^|[;&|\n])\s*(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/i.test(command)) activities.push("test");
    else if (command.trim() && command.split(/&&|\|\||[;\n]/).filter((part) => part.trim())
      .every((part) => /^\s*(?:cat|head|tail|rg|grep|sed|ls|pwd|cd|find|stat|git\s+(?:status|diff|log|show))\b/.test(part))) activities.push("readonly");
    else if (!/(?:update_plan|write_stdin)$/i.test(name)) activities.push("unknown");
  }
  return activities.includes("write") ? "write" : activities.includes("test") ? "test" : activities.length && activities.every((a) => a === "readonly") ? "readonly" : "none";
}

function refreshRolloutState(summary, mtimeMs) {
  const idle_seconds = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  const status = summary.status === "running" && String(summary.originator || "").toLowerCase() === "codex_exec" && idle_seconds >= 1800 ? "stale" : summary.status;
  return { ...summary, status, idle_seconds, stalled: status === "running" && idle_seconds >= 90 };
}

function writeTargets(name, raw) {
  let args = raw;
  if (typeof raw === "string" && raw.trimStart().startsWith("{")) {
    try { args = JSON.parse(raw); } catch {}
  }
  const text = typeof args === "string" ? args : JSON.stringify(args || {});
  const embedded = embeddedCommand(text);
  const externalCommand = text.match(/(?:^|\n)(?:command|input):[ \t]*([\s\S]*?)(?=\n(?:description|command|input|file|file_path|path):|$)/)?.[1];
  const command = args && typeof args === "object" ? args.cmd || args.command || text : embedded || externalCommand || text;
  const files = new Set();
  if (/(?:^|[._])(?:write_file|edit_file|multiedit|write|edit)$/i.test(name)) {
    for (const match of text.matchAll(/["']?(?:path|file_path|file|filename)["']?\s*:\s*["']([^"']+)["']/g)) files.add(match[1]);
    if (typeof args === "string") for (const match of args.matchAll(/^(?:file_path|path|file):\s*(.+)$/gm)) files.add(match[1].trim());
    return Array.from(files);
  }
  const shell = /(?:^|[._])(?:exec_command|shell_command|shell|bash)$/i.test(name) || embedded || externalCommand;
  let executable = String(command);
  if (shell) {
    // Quoted strings stay whole, so search patterns cannot become shell operators.
    const tokens = Array.from(executable.matchAll(/\d*>>?&\d+|\d*>>?|&>>?|(?:[^\s"';&|<>\\]+|\\.|"(?:\\.|[^"\\])*"|'[^']*')+|<<?|[;&|\n]/g), (m) => m[0]);
    const unquote = (token) => token.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g, (_, double, single, escaped) => double?.replace(/\\(["\\$`])/g, "$1") ?? single ?? escaped);
    const code = [];
    for (let start = 0; start < tokens.length;) {
      let end = start;
      while (end < tokens.length && !/^[;&|\n]$/.test(tokens[end])) end++;
      const part = tokens.slice(start, end);
      const words = [];
      for (let i = 0; i < part.length; i++) {
        if (/^(?:\d*>>?|&>>?)$/.test(part[i])) {
          const target = part[i + 1];
          if (target && !/^[;&|<>\n]$/.test(target) && unquote(target) !== "/dev/null") files.add(unquote(target));
          i++;
        } else if (!/^\d*>>?&\d+$/.test(part[i])) words.push(unquote(part[i]));
      }
      const cmd = path.basename(words[0] || "");
      const readonly = ["rg", "grep"].includes(cmd) || (cmd === "git" && words[1] === "grep") || (cmd === "sed" && words.includes("-n"));
      if (!readonly) {
        code.push(part.join(" "));
        if (["rm", "touch", "tee"].includes(cmd)) {
          for (const file of words.slice(1)) if (!file.startsWith("-") && file !== "/dev/null") files.add(file);
        }
      }
      start = end + 1;
    }
    executable = code.join("\n");
  }
  const patch = shell ? executable : text;
  for (const match of patch.replace(/\\n/g, "\n").matchAll(/\*\*\* (?:Update File|Add File|Delete File|Move to):\s*([^\n\r]+)/g)) files.add(match[1].trim());
  for (const pattern of [
    /\b(?:sed|perl)\s+-i(?:\S*)?\s+(?:'[^']*'|"[^"]*"|\S+)\s+("[^"]+"|'[^']+'|[^\s;|&<>]+)/g,
    /\b(?:writeFile(?:Sync)?|write_file)\s*\(\s*["']([^"']+)["']/g,
    /\b(?:Path|open)\s*\(\s*["']([^"']+)["']\s*\)\s*\.write_(?:text|bytes)\s*\(/g,
    /\bopen\s*\(\s*["']([^"']+)["']\s*,\s*["'][wax+][^"']*["']/g,
  ]) {
    for (const match of executable.matchAll(pattern)) files.add(match[1].replace(/^["']|["']$/g, ""));
  }
  return Array.from(files);
}

function isFailedToolOutput(raw, exitCode) {
  const output = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((item) => item?.text || "").join("\n") : String(raw?.output ?? raw?.text ?? "");
  if (/\bExit code[: ]+0\b|Wall time[\s\S]*Script completed|\b0 failures\b/i.test(output)) return false;
  const code = exitCode ?? (raw && typeof raw === "object" && !Array.isArray(raw) ? raw.exit_code : undefined);
  if (code != null) return Number(code) !== 0;
  return /\bExit code[: ]+[1-9]\d*\b|\b(?:Command|Process) exited with code [1-9]\d*\b|\bexit status[: ]+-?[1-9]\d*\b|\bScript failed\b|\bTraceback\b|\bFAILED\b/i.test(output);
}

function newShadowGuard(meta = {}) {
  return { meta, failures: 0, files: new Set(), pending: Buffer.alloc(0), calls: new Map(), lastCommand: "", lastFailure: "" };
}

function updateShadowGuard(state, event) {
  const p = event.payload;
  if (event.type === "event_msg" && p?.type === "task_started") {
    state.failures = 0;
    state.files.clear();
    state.calls.clear();
    state.lastCommand = state.lastFailure = "";
  } else if (event.type === "response_item" && p) {
    if (p.type === "message" && p.role === "assistant") {
      for (const block of assistantText(p).matchAll(/\[external_agent_tool_call:\s*([^\]]+)\]([\s\S]*?)\[\/external_agent_tool_call\]|\[external_agent_tool_result\]([\s\S]*?)\[\/external_agent_tool_result\]/g)) {
        updateShadowGuard(state, { type: "response_item", payload: block[1]
          ? { type: "function_call", name: block[1].trim(), input: block[2].trim() }
          : { type: "function_call_output", output: block[3].trim() } });
      }
    } else if (["function_call", "custom_tool_call"].includes(p.type)) {
      for (const file of writeTargets(String(p.name || ""), p.input || p.arguments)) state.files.add(file);
      const raw = p.input || p.arguments || "";
      const text = typeof raw === "string" ? raw : JSON.stringify(raw);
      state.lastCommand = embeddedCommand(text) || text || p.name || "";
      if (p.call_id) state.calls.set(p.call_id, state.lastCommand);
    } else if (["function_call_output", "custom_tool_call_output"].includes(p.type)) {
      const output = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
      const failed = isFailedToolOutput(p.output, p.exit_code);
      state.failures = failed ? state.failures + 1 : 0;
      if (failed) state.lastFailure = `${state.calls.get(p.call_id) || state.lastCommand} ${output}`.trim().replace(/\s+/g, " ").slice(0, 240);
    }
  }
}

function consumeGuardBytes(state, bytes) {
  const data = Buffer.concat([state.pending, bytes]);
  const end = data.lastIndexOf(10);
  if (end >= 0) for (const event of parseJsonLines(data.subarray(0, end).toString("utf8"))) updateShadowGuard(state, event);
  state.pending = data.subarray(end + 1);
}

function shadowGuardAlert(state, task = {}) {
  const meta = { ...state.meta, ...task };
  const readonly = ["research", "review"].includes(meta.role);
  const allowed = Array.isArray(meta.allowed_files) && meta.allowed_files.length ? new Set(meta.allowed_files.map((file) => path.resolve(meta.cwd || ".", file))) : null;
  const files = readonly || allowed ? Array.from(state.files).filter((file) => readonly || !allowed.has(path.resolve(meta.cwd || ".", file))) : [];
  if (files.length) return { level: "danger", kind: "scope_violation", files, title: "越界修改警告", detail: `检测到修改范围外的文件：${files.join(", ")}` };
  if (state.failures >= 3) return { level: "danger", kind: "doom_loop", count: state.failures, title: "疑似连续报错死循环", detail: `本轮最近连续 ${state.failures} 次命令失败：${state.lastFailure}` };
  return null;
}

function summarizeRolloutContent(head, tail, file, stat, guardState) {
  const first = parseJsonLines(head.split("\n", 1)[0])[0];
  const meta = first?.type === "session_meta" ? first.payload : null;
  const id = meta?.id || meta?.session_id;
  let summary = null;
  if (id) {
    if (!guardState) {
      guardState = newShadowGuard(meta);
      for (const event of parseJsonLines(tail)) updateShadowGuard(guardState, event);
    }
    let status = "idle", terminal = false, reply = "", turnId = null, usage = null;
    let turnStartedAt = null, activeStep = "", tokenStats = null;
    const calls = [];
    for (const event of parseJsonLines(tail)) {
      const p = event.payload;
      if (!p || typeof p !== "object" || Array.isArray(p)) continue;
      if (event.type === "event_msg") {
        if (p.type === "token_count") {
          usage = contextUsage(p, meta);
          const total = p.info?.total_token_usage;
          tokenStats = total && typeof total === "object" && !Array.isArray(total) ? {
            input_tokens: positiveInt(total.input_tokens),
            cached_input_tokens: positiveInt(total.cached_input_tokens),
            output_tokens: positiveInt(total.output_tokens),
            total_tokens: positiveInt(total.total_tokens),
          } : null;
        }
        else if (["task_started", "task_complete", "turn_aborted"].includes(p.type)) {
          status = p.type === "task_started" ? "running" : p.type === "task_complete" ? "idle" : "aborted";
          terminal = p.type !== "task_started";
          turnId = p.turn_id || turnId;
          activeStep = "";
          if (p.type === "task_started") turnStartedAt = typeof p.started_at === "number" && Number.isFinite(p.started_at) ? p.started_at : null;
          if (p.type === "task_complete" && typeof p.last_agent_message === "string") reply = p.last_agent_message;
        }
      } else if (event.type === "response_item") {
        if (["custom_tool_call", "function_call"].includes(p.type)) {
          const name = String(p.name || "");
          const raw = p.input || p.arguments;
          calls.push([name, raw]);
          let args = raw;
          if (typeof raw === "string" && raw.trimStart().startsWith("{")) {
            try { args = JSON.parse(raw); } catch {}
          }
          const text = typeof raw === "string" ? raw : JSON.stringify(raw || "");
          const detail = args && typeof args === "object" ? args.cmd || args.command || args.path || args.file_path || args.file || args.pattern || args.query : "";
          const target = detail || text.match(/\*\*\* (?:Update|Add|Delete) File:\s*([^\n]+)/)?.[1] || embeddedCommand(text) || text || name;
          const hint = activityHint([[name, raw]]);
          activeStep = stripPreview(`${hint === "write" ? "修改" : hint === "readonly" ? "查看" : "运行"} ${target}`);
        }
        if (["custom_tool_call", "function_call", "custom_tool_call_output", "function_call_output", "reasoning"].includes(p.type)) {
          status = "running"; terminal = false;
        } else if (p.type === "message" && p.role === "assistant") {
          const text = assistantText(p);
          if (text) {
            reply = text;
            for (const block of text.matchAll(/\[external_agent_tool_call:\s*([^\]]+)\]([\s\S]*?)\[\/external_agent_tool_call\]/g)) calls.push([block[1].trim(), block[2]]);
          }
          if (!terminal) status = "running";
        }
      }
    }
    summary = { thread_id: String(id), thread_name: firstUserTitle(parseJsonLines(head)), cwd: meta.cwd || "", originator: meta.originator || "",
      cli_version: meta.cli_version || "", is_subthread: Boolean(meta.parent_thread_id) || ["thread_source", "source", "originator", "agent_role", "model"]
        .some((key) => /review|subagent/i.test(typeof meta[key] === "object" ? JSON.stringify(meta[key]) : String(meta[key] || ""))) || reply.includes('"risk_level"'),
      status, activity_hint: activityHint(calls), context_usage: usage, last_turn_id: turnId,
      turn_started_at: turnStartedAt, active_step: activeStep, token_stats: tokenStats, guard_alert: shadowGuardAlert(guardState),
      size_bytes: stat.size, mtime: Math.floor(stat.mtimeMs / 1000), rollout_path: file, last_reply_preview: stripPreview(reply) };
  }
  return summary;
}

function cachedRollout(file, stat, names, tracked) {
  let entry = threadSummaryCache.get(file);
  if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
    const fd = fs.openSync(file, "r");
    let head, tail, guardState;
    try {
      const headBuffer = Buffer.alloc(Math.min(stat.size, 262144));
      const headBytes = headBuffer.subarray(0, fs.readSync(fd, headBuffer, 0, headBuffer.length, 0));
      head = headBytes.toString("utf8");
      const tailStart = Math.max(0, stat.size - 65536);
      const tailBuffer = Buffer.alloc(stat.size - tailStart);
      const tailBytes = tailBuffer.subarray(0, fs.readSync(fd, tailBuffer, 0, tailBuffer.length, tailStart));
      tail = tailBytes.toString("utf8");
      if (tailStart > 0) tail = tail.includes("\n") ? tail.slice(tail.indexOf("\n") + 1) : "";
      // Guard state consumes only appended bytes; metadata-only changes rebuild it.
      const append = entry?.guardState && stat.size > entry.size;
      guardState = append ? entry.guardState : newShadowGuard(parseJsonLines(head.split("\n", 1)[0])[0]?.payload);
      let offset = append ? entry.size : 0;
      while (offset < stat.size) {
        let bytes;
        if (offset < headBytes.length) bytes = headBytes.subarray(offset);
        else if (offset >= tailStart) bytes = tailBytes.subarray(offset - tailStart);
        else {
          const buffer = Buffer.alloc(Math.min(65536, tailStart - offset));
          bytes = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, offset));
        }
        consumeGuardBytes(guardState, bytes);
        offset += bytes.length;
      }
    } finally { fs.closeSync(fd); }
    const summary = summarizeRolloutContent(head, tail, file, stat, guardState);
    entry = { mtimeMs: stat.mtimeMs, size: stat.size, summary, guardState };
    threadSummaryCache.set(file, entry);
    threadTimelineCache.delete(file);
  }
  return entry.summary ? refreshRolloutState({ ...entry.summary, guard_alert: shadowGuardAlert(entry.guardState, tracked.get(entry.summary.thread_id)), thread_name: names.get(entry.summary.thread_id) || entry.summary.thread_name }, stat.mtimeMs) : null;
}

function listRolloutThreads({ cwd, query, limit = 150, includeAll = false, archived = false } = {}) {
  const names = sessionNames();
  const tracked = new Map(loadTrackedTasks().filter((task) => task.thread_id).map((task) => [task.thread_id, task]));
  const sessionRoot = path.join(CODEX_HOME, archived ? "archived_sessions" : "sessions");
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.isFile() && /^rollout-.*\.jsonl$/.test(item.name)) {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat) files.push([file, stat]);
      }
    }
  };
  walk(sessionRoot);
  const present = new Set(files.map(([file]) => file));
  for (const file of threadSummaryCache.keys()) {
    if (file.startsWith(sessionRoot + path.sep) && !present.has(file)) { threadSummaryCache.delete(file); threadTimelineCache.delete(file); }
  }
  files.sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
  const normCwd = cwd ? (fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd)) : null;
  const q = query?.trim().toLowerCase();
  const seen = new Map();
  const indexedIds = new Set();
  const midnight = new Date(Date.now());
  midnight.setHours(0, 0, 0, 0);
  const metrics = { total_threads: 0, today_active_threads: 0, total_input_tokens: 0, total_cached_tokens: 0, cache_hit_rate: null };
  for (const [file, stat] of files) {
    let summary;
    try { summary = cachedRollout(file, stat, names, tracked); } catch { continue; }
    if (!summary || indexedIds.has(summary.thread_id)) continue;
    indexedIds.add(summary.thread_id);
    metrics.total_threads++;
    if (stat.mtimeMs >= midnight.getTime()) metrics.today_active_threads++;
    metrics.total_input_tokens += summary.token_stats?.input_tokens || 0;
    metrics.total_cached_tokens += summary.token_stats?.cached_input_tokens || 0;
    if (!includeAll && summary.is_subthread) continue;
    if (normCwd && (summary.cwd && fs.existsSync(summary.cwd) ? fs.realpathSync(summary.cwd) : summary.cwd) !== normCwd) continue;
    if (q && !`${summary.thread_id} ${summary.thread_name} ${summary.cwd} ${summary.last_reply_preview}`.toLowerCase().includes(q)) continue;
    seen.set(summary.thread_id, summary);
  }
  if (!archived) {
    if (metrics.total_input_tokens > 0) metrics.cache_hit_rate = Math.round(metrics.total_cached_tokens * 1000 / metrics.total_input_tokens) / 10;
    sessionMetrics = metrics;
  }
  return Array.from(seen.values()).slice(0, limit > 0 ? limit : undefined);
}

async function gitChanges(cwd) {
  try {
    const outputs = await Promise.all([
      execFileAsync("git", ["-c", "core.quotepath=false", "-C", cwd, "status", "--short"], { timeout: 5000 }),
      ...[[], ["--cached"]].map((extra) => execFileAsync("git", ["-C", cwd, "diff", ...extra, "--relative", "--numstat", "-z", "--"], { timeout: 5000 })),
    ]);
    const stats = new Map();
    for (const { stdout } of outputs.slice(1)) {
      const records = stdout.split("\0");
      for (let i = 0; i < records.length; i++) {
        if (!records[i]) continue;
        let [added, deleted, file] = records[i].split("\t");
        if (!file) { i++; file = records[++i]; }
        const counts = stats.get(file) || { added: 0, deleted: 0 };
        counts.added += added === "-" ? 0 : Number(added);
        counts.deleted += deleted === "-" ? 0 : Number(deleted);
        stats.set(file, counts);
      }
    }
    return { git_status: outputs[0].stdout.split(/\r?\n/).filter((line) => line.trim()), git_numstat: Object.fromEntries(stats) };
  } catch { return { git_status: null, git_numstat: {} }; }
}

function loadTrackedTasks() {
  try {
    const raw = fs.readFileSync(TASKS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveTrackedTasks(tasks) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${TASKS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tasks.slice(0, 50), null, 2), "utf8");
  fs.renameSync(tmp, TASKS_FILE);
}

function upsertTrackedTask(entry) {
  const tasks = loadTrackedTasks();
  const idx = tasks.findIndex((t) => (entry.thread_id && t.thread_id === entry.thread_id) || (entry.local_id && t.local_id === entry.local_id));
  if (idx >= 0) {
    const [previous] = tasks.splice(idx, 1);
    tasks.unshift({ ...previous, ...entry, updated_at: Date.now() });
  } else {
    tasks.unshift({ ...entry, created_at: Date.now(), updated_at: Date.now() });
  }
  saveTrackedTasks(tasks);
  return tasks;
}

function pushLiveLog(key, line) {
  const lines = liveLogBuffers.get(key) || [];
  lines.push(...String(line).split(/\r?\n/).filter((part) => part.trim()));
  liveLogBuffers.set(key, lines.slice(-30));
}

function migrateLiveLogs(localId, threadId) {
  const lines = [...(liveLogBuffers.get(localId) || []), ...(liveLogBuffers.get(threadId) || [])];
  liveLogBuffers.delete(localId);
  liveLogBuffers.set(threadId, lines.slice(-30));
}

function logWorkerEvent(key, event) {
  if (!["item.started", "item.completed"].includes(event.type)) return;
  const item = event.item;
  if (item?.type === "command_execution") {
    if (event.type === "item.started" && item.command) pushLiveLog(key, `$ ${item.command}`);
    if (event.type === "item.completed") {
      if (item.command) pushLiveLog(key, `$ ${item.command}`);
      if (item.aggregated_output) pushLiveLog(key, item.aggregated_output.split(/\r?\n/).filter((line) => line.trim()).slice(-6).join("\n"));
    }
  } else if (item?.type === "file_change") {
    for (const change of item.changes || []) pushLiveLog(key, `${change.kind || "update"} ${change.path}`);
  } else if (item?.type === "agent_message" && item.text) {
    pushLiveLog(key, stripPreview(item.text));
  }
}

function liveTail(threadId, status) {
  return status === "running" ? (liveLogBuffers.get(threadId) || []).slice(-20) : [];
}

async function runCtl(args, timeoutMs = 15000) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3"), [CODEX_CTL, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    }));
  } catch (err) {
    if (args[0] === "arena-merge" && err.stdout) {
      let result;
      try { result = JSON.parse(err.stdout.toString()); } catch {}
      if (result?.status === "conflict") return result;
    }
    const details = [];
    for (const stream of ["stdout", "stderr"]) {
      const output = err[stream]?.toString().trim();
      if (!output) continue;
      let detail = output;
      try {
        detail = JSON.stringify(JSON.parse(output), null, 2);
      } catch {}
      details.push(`${stream}: ${detail}`);
    }
    throw new Error(`codex_ctl ${args[0]} failed (${err.code ?? "unknown exit"}):\n${details.join("\n") || err.message}`, { cause: err });
  }
  return JSON.parse(stdout);
}

function findCodexBin() {
  const candidates = [
    process.env.CODEX_BIN,
    ...(process.env.PATH || "").split(path.delimiter).flatMap((dir) => (process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"]).map((name) => path.join(dir, name))),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    path.join(os.homedir(), ".npm-global", "bin", "codex"),
    path.join(os.homedir(), ".local", "bin", "codex"),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, "npm", "codex.cmd")] : []),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "npm", "codex.cmd"), path.join(process.env.LOCALAPPDATA, "Programs", "codex", "codex.exe")] : []),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  return "codex";
}

function parseGitFiles(cwd, lines) {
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

const WORKER_ROLES = {
  dev: { label: "开发", defaultSandbox: "workspace-write", instruction: "简洁实施需求，完成必要自测并汇报结果。" },
  research: { label: "调研", defaultSandbox: "read-only", instruction: "仅做只读调研与事实引用，不要修改文件。" },
  review: { label: "审查", defaultSandbox: "read-only", instruction: "仅做代码/方案风险审查并按 P0/P1 分级输出，不要修改文件。" },
  test: { label: "测试", defaultSandbox: "workspace-write", instruction: "重点编写/运行验证测试并汇报实测结果。" },
  ops: { label: "运维", defaultSandbox: "workspace-write", instruction: "关注配置、部署与可回滚验证。" },
};

function inferRole(t, meta) {
  if (meta?.role && WORKER_ROLES[meta.role]) return meta.role;
  const title = (t.thread_name || "").toLowerCase();
  const ops = /服务器|迁移|部署|\b(?:migration|deploy(?:ment)?)\b|(?:^|[ /])servers?(?:[ /]|$)/i.test(`${t.cwd || ""} ${title}`);
  const review = /^(?:请|帮我|继续)?\s*(?:审阅|审查|代码审查|review\b|code review\b)/i.test(title);
  if (t.activity_hint === "write") return ops ? "ops" : review ? "review" : "dev";
  if (ops) return "ops";
  if (review) return "review";
  if (t.activity_hint === "test" || /^(?:请)?(?:测试|单测|运行测试|验证)|\b(?:pytest|vitest|unittest)\b/.test(title)) return "test";
  if (t.activity_hint === "readonly" || /^(?:请|帮我)?(?:分析|调研|查看|排查|查找|熟悉)/.test(title)) return "research";
  return "dev";
}

function taskMetadata(summary, meta) {
  const role = inferRole(summary, meta);
  const terminal = ["aborted", "failed"].includes(meta?.status) && meta.updated_at >= summary.mtime * 1000;
  return {
    status: terminal ? meta.status : activeChildren.has(summary.thread_id) && !activeChildren.get(summary.thread_id).stopped ? "running" : summary.status,
    error: terminal ? meta.error : summary.error,
    tracked: Boolean(meta),
    thread_name: meta?.label || summary.thread_name,
    role, role_label: WORKER_ROLES[role].label,
    label: meta?.label || summary.thread_name || path.basename(summary.cwd || "") || summary.thread_id.slice(0, 8),
    model: meta?.model,
    sandbox: meta?.sandbox || WORKER_ROLES[role].defaultSandbox,
    allowed_files: meta?.allowed_files,
    arena_id: meta?.arena_id, arena_side: meta?.arena_side, handoff_from: meta?.handoff_from,
    source_tag: meta ? "gemini" : "local",
    archived: Boolean(summary.archived),
    stoppable: Boolean(activeChildren.has(summary.thread_id)),
  };
}

async function loadTaskBoard(args) {
  let data;
  try {
    data = await buildTaskList(args);
  } catch (err) {
    data = { generated_at: Date.now(), tasks: [], projects: [], running_count: 0, total_count: 0, error: err.message };
  }
  if (data.tasks.length === 0 || data.error) {
    data.doctor_hint = "可运行 app_doctor 或 codex_ctl.py doctor --json 检查环境。";
    try {
      data.doctor = await runCtl(["doctor", "--json"]);
    } catch (err) {
      data.doctor = { ok: false, checks: [{ name: "doctor", ok: false, detail: err.message,
        fix_hint: "检查 python3（>=3.9）是否在 PATH 中，以及插件脚本路径是否正确。" }] };
    }
  }
  data.prefs = { ...prefs };
  return data;
}

async function buildTaskList({ cwd, query, limit = 150, archived = false } = {}) {
  const liveThreads = listRolloutThreads({ cwd, query, limit, archived, includeAll: archived });
  if (archived) listRolloutThreads({ limit: 0 });
  const tracked = loadTrackedTasks();
  const byId = new Map(tracked.filter((t) => t.thread_id).map((t) => [t.thread_id, t]));

  const merged = liveThreads.map((t) => {
    const meta = byId.get(t.thread_id);
    return {
      ...t,
      ...taskMetadata({ ...t, archived }, meta),
      guard_alert: shadowGuardAlert(threadSummaryCache.get(t.rollout_path).guardState, { ...meta, role: inferRole(t, meta) }),
    };
  });

  // Include tasks awaiting rollout files and recent failures.
  const liveIds = new Set(merged.map((t) => t.thread_id));
  const now = Date.now();
  for (const t of archived ? [] : tracked) {
    if (t.archived) continue;
    const age = now - (t.updated_at || 0);
    const keepPending = ["spawning", "running"].includes(t.status) && age < 10 * 60 * 1000;
    const keepFailed = t.status === "failed" && age < 2 * 60 * 1000;
    if ((!t.thread_id || !liveIds.has(t.thread_id)) && (keepPending || keepFailed)) {
      const role = t.role && WORKER_ROLES[t.role] ? t.role : "dev";
      merged.unshift({
        thread_id: t.thread_id || t.local_id,
        thread_name: t.label || "新启动的 Codex 任务",
        label: t.label || "新启动的 Codex 任务",
        cwd: t.cwd || "",
        originator: "Codex Bridge",
        status: t.status === "failed" ? "failed" : "running",
        error: t.error,
        model: t.model,
        sandbox: t.sandbox || WORKER_ROLES[role].defaultSandbox,
        allowed_files: t.allowed_files,
        archived: false,
        handoff_from: t.handoff_from,
        role,
        role_label: WORKER_ROLES[role].label,
        size_bytes: 0,
        turn_started_at: null,
        active_step: "",
        token_stats: null,
        guard_alert: null,
        arena_id: t.arena_id,
        arena_side: t.arena_side,
        mtime: Math.floor((t.updated_at || now) / 1000),
        last_reply_preview: t.status === "failed" ? (t.error || "Codex 启动失败") : (t.prompt_preview || "正在启动 Codex 会话..."),
        tracked: true,
        source_tag: "gemini",
        spawning: t.status === "spawning",
      });
    }
  }

  // Group known project directories for folder sidebar & spawn directory picker
  const projMap = new Map();
  for (const t of merged) {
    t.stoppable = Boolean(activeChildren.has(t.thread_id));
    const dir = t.cwd || "(未指定目录)";
    if (!projMap.has(dir)) {
      projMap.set(dir, {
        cwd: dir,
        name: t.cwd ? path.basename(t.cwd) : "未指定目录",
        running_count: 0,
        total_count: 0,
        latest_mtime: 0,
      });
    }
    const p = projMap.get(dir);
    p.total_count += 1;
    if (t.status === "running") p.running_count += 1;
    if ((t.mtime || 0) > p.latest_mtime) p.latest_mtime = t.mtime || 0;
  }
  const projects = Array.from(projMap.values()).sort(
    (a, b) => (b.running_count - a.running_count) || (b.latest_mtime - a.latest_mtime),
  );

  return {
    generated_at: Date.now(),
    running_count: merged.filter((t) => t.status === "running").length,
    total_count: merged.length,
    projects,
    tasks: merged,
    metrics: sessionMetrics,
  };
}

const server = new McpServer({
  name: "codex-bridge",
  version: "0.2.0",
});

server.registerResource(
  "codex-board-ui",
  APP_URI,
  {
    title: "Codex Tasks Board",
    description: "Real-time multi-Codex task monitor and live guidance console",
    mimeType: "text/html;profile=mcp-app",
    _meta: { ui: { prefersBorder: false } },
  },
  async () => {
    const html = fs.existsSync(BOARD_HTML_PATH)
      ? fs.readFileSync(BOARD_HTML_PATH, "utf8")
      : "<html><body><h3>board.html not built yet</h3></body></html>";
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html,
        },
      ],
    };
  },
);

server.registerTool(
  "open_codex_board",
  {
    title: "Codex Tasks",
    description:
      "Open or refresh the interactive Codex Tasks side pane / dashboard to monitor multiple local Codex workers in real time and send live guidance.",
    inputSchema: {
      cwd: z.string().optional().describe("Optional workspace path filter"),
      focus_thread: z.string().optional().describe("Optional Thread ID to focus in the board"),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex Tasks" },
          { type: "global", title: "Codex Tasks" },
        ],
      },
    },
  },
  async (args = {}) => {
    const data = await loadTaskBoard({ cwd: args.cwd });
    const summary = `${data.error || `Codex Tasks board ready: ${data.running_count} running, ${data.total_count} recent local threads.`} ${data.doctor_hint || ""}`.trim();
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        ...data,
        focus_thread: args.focus_thread || null,
        default_cwd: args.cwd || "",
      },
    };
  },
);

server.registerTool(
  "app_list_tasks",
  {
    title: "List Codex Tasks",
    description: "App-only tool to refresh live Codex threads and tracked tasks.",
    inputSchema: {
      cwd: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args = {}) => {
    const data = await loadTaskBoard(args);
    return {
      content: [{ type: "text", text: `${data.error || `${data.running_count}/${data.total_count}`} ${data.doctor_hint || ""}`.trim() }],
      structuredContent: data,
    };
  },
);

server.registerTool(
  "app_list_archived",
  {
    title: "List Archived Codex Tasks",
    description: "App-only tool to list archived Codex threads, newest first.",
    inputSchema: { limit: z.number().int().min(1).max(200).optional() },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ limit = 30 } = {}) => {
    const data = await buildTaskList({ archived: true, limit: 0 });
    return {
      content: [{ type: "text", text: `${data.total_count} archived threads` }],
      structuredContent: { total_count: data.total_count, tasks: data.tasks.slice(0, limit) },
    };
  },
);

server.registerTool(
  "app_unarchive_task",
  {
    title: "Restore Archived Codex Task",
    description: "App-only tool to restore a Codex thread via native codex unarchive.",
    inputSchema: { thread_id: z.string().min(1) },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id }) => {
    let command = findCodexBin();
    const args = ["unarchive", thread_id];
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
      const launcher = path.join(path.dirname(command), "node_modules", "@openai", "codex", "bin", "codex.js");
      if (!fs.existsSync(launcher)) throw new Error("Cannot resolve the npm Codex launcher; reinstall @openai/codex or set CODEX_BIN to codex.exe");
      command = process.execPath;
      args.unshift(launcher);
    }
    await execFileAsync(command, args, { timeout: 15000, windowsHide: true });
    if (loadTrackedTasks().some((task) => task.thread_id === thread_id)) upsertTrackedTask({ thread_id, archived: false });
    const archivedRoot = path.join(CODEX_HOME, "archived_sessions") + path.sep;
    for (const [file, entry] of threadSummaryCache) {
      if (file.startsWith(archivedRoot) && entry.summary?.thread_id === thread_id) {
        threadSummaryCache.delete(file);
        threadTimelineCache.delete(file);
      }
    }
    return { content: [{ type: "text", text: `Restored ${thread_id}` }], structuredContent: { status: "unarchived", thread_id } };
  },
);

server.registerTool(
  "app_get_prefs",
  { title: "Get Board Preferences", description: "App-only tool to read persisted board preferences.",
    inputSchema: {}, _meta: { ui: { visibility: ["app"] } } },
  async () => ({ content: [{ type: "text", text: prefs.notifications_enabled ? "桌面通知已开启" : "桌面通知已静音" }], structuredContent: { ...prefs } }),
);

server.registerTool(
  "app_set_prefs",
  { title: "Set Board Preferences", description: "App-only tool to persist desktop notification and language preferences.",
    inputSchema: { notifications_enabled: z.boolean().optional(), locale_override: z.enum(["auto", "zh-CN", "en"]).optional() }, _meta: { ui: { visibility: ["app"] } } },
  async ({ notifications_enabled, locale_override }) => {
    const next = { notifications_enabled: notifications_enabled ?? prefs.notifications_enabled, locale_override: locale_override ?? prefs.locale_override };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${PREFS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    fs.renameSync(tmp, PREFS_FILE);
    prefs = next;
    return { content: [{ type: "text", text: "已保存看板偏好" }], structuredContent: { ...prefs } };
  },
);

server.registerTool(
  "app_notify",
  { title: "Notify Task Update", description: "App-only tool to queue a native notification; repeated event keys are deduplicated.",
    inputSchema: { title: z.string().min(1), body: z.string(), event_key: z.string().optional() },
    _meta: { ui: { visibility: ["app"] } } },
  async ({ title, body, event_key }) => {
    let queued = false;
    const key = event_key || JSON.stringify([title, body]);
    if (prefs.notifications_enabled && !notifiedEvents.has(key) && process.platform !== "win32") {
      notifiedEvents.add(key);
      if (notifiedEvents.size > 500) notifiedEvents.delete(notifiedEvents.values().next().value);
      const mac = process.platform === "darwin";
      const script = "on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run";
      try {
        execFile(mac ? "/usr/bin/osascript" : "notify-send", mac ? ["-e", script, "--", title, body] : ["--", title, body],
          { timeout: 3000, windowsHide: true }, () => {});
        queued = true;
      } catch {}
    }
    return { content: [{ type: "text", text: queued ? "通知已排队" : "通知已静默跳过" }], structuredContent: { queued } };
  },
);

server.registerTool(
  "app_doctor",
  {
    title: "Check Codex Bridge Environment",
    description: "App-only tool to check Codex, login, sessions, Python and kqueue availability.",
    inputSchema: {},
    _meta: { ui: { visibility: ["app"] } },
  },
  async () => {
    const data = await runCtl(["doctor", "--json"]);
    return {
      content: [{ type: "text", text: data.ok ? "环境自检通过" : `环境自检异常：${data.checks.filter((check) => !check.ok).map((check) => check.name).join("、")}` }],
      structuredContent: data,
    };
  },
);

async function readThreadTimeline(thread_id, limit = 40) {
  let threads = listRolloutThreads({ limit: 0, includeAll: true });
  const matches = (t) => t.thread_id === thread_id || t.thread_name === thread_id || t.thread_id.startsWith(thread_id) || t.thread_name.toLowerCase().includes(thread_id.toLowerCase());
  if (thread_id !== "latest" && !threads.some(matches)) {
    threads = listRolloutThreads({ limit: 0, includeAll: true, archived: true }).map((t) => ({ ...t, archived: true }));
  }
  const tracked = loadTrackedTasks();
  const exact = threads.find((t) => t.thread_id === thread_id || t.thread_name === thread_id);
  const candidates = thread_id === "latest" ? threads.slice(0, 1) : threads.filter((t) => t.thread_id.startsWith(thread_id) || t.thread_name.toLowerCase().includes(thread_id.toLowerCase()));
  const summary = exact || (candidates.length === 1 ? candidates[0] : null);
  if (!summary) {
    const pending = tracked.find((task) => task.thread_id === thread_id || task.local_id === thread_id);
    if (!pending) throw new Error(`Thread '${thread_id}' not found or ambiguous`);
    const status = pending.status === "spawning" ? "running" : pending.status;
    const id = pending.thread_id || pending.local_id;
    return { ...pending, ...taskMetadata({ ...pending, thread_id: id, status }, pending), thread_id: id, timeline: [], changed_files: [], guard_alert: null, live_tail: liveTail(id, status) };
  }
  const file = summary.rollout_path;
  const { mtimeMs, size } = threadSummaryCache.get(file);
  let cached = threadTimelineCache.get(file);
  if (!cached || cached.mtimeMs !== mtimeMs || cached.size !== size) {
    cached = { mtimeMs, size, timelines: new Map() };
    threadTimelineCache.set(file, cached);
  }
  if (!cached.timelines.has(limit)) {
    let timeline;
    if (summary.archived) {
      // The CLI resolver only searches sessions; reuse its parser with the located archive path.
      const script = "import sys,json; sys.path.insert(0,sys.argv[1]); import codex_ctl; print(json.dumps(codex_ctl.read_thread_timeline(sys.argv[2],limit=int(sys.argv[3])),ensure_ascii=False))";
      const { stdout } = await execFileAsync(process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3"),
        ["-c", script, path.dirname(CODEX_CTL), file, String(limit)], { timeout: 15000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
      timeline = JSON.parse(stdout);
    } else timeline = await runCtl(["timeline", "--thread", summary.thread_id, "--limit", String(limit), "--json"]);
    cached.timelines.set(limit, { ...timeline, status: timeline.status === "stale" ? "running" : timeline.status });
  }
  const meta = tracked.find((task) => task.thread_id === summary.thread_id);
  const tl = { ...refreshRolloutState({ ...summary, ...cached.timelines.get(limit), thread_name: summary.thread_name }, mtimeMs), ...await gitChanges(summary.cwd) };
  Object.assign(tl, taskMetadata({ ...tl, archived: summary.archived }, meta));
  tl.guard_alert = shadowGuardAlert(threadSummaryCache.get(file).guardState, { ...meta, role: tl.role });
  const files = parseGitFiles(tl.cwd, tl.git_status).map((file) => ({
    ...file,
    added: tl.git_numstat?.[file.rel]?.added || 0,
    deleted: tl.git_numstat?.[file.rel]?.deleted || 0,
  }));
  return { ...tl, changed_files: files, live_tail: liveTail(summary.thread_id, tl.status) };
}

server.registerTool(
  "app_get_timeline",
  {
    title: "Get Codex Thread Timeline",
    description: "App-only tool to fetch live execution timeline and changed git files for one Codex thread.",
    inputSchema: {
      thread_id: z.string().min(1),
      limit: z.number().int().min(5).max(100).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id, limit = 40 }) => {
    const out = await readThreadTimeline(thread_id, limit);
    return {
      content: [{ type: "text", text: `${out.status} (${(out.timeline || []).length} events)` }],
      structuredContent: out,
    };
  },
);

server.registerTool(
  "app_get_diff",
  {
    title: "Get Codex Workspace Diff",
    description: "App-only tool to read staged, unstaged, or new-file changes in a thread workspace.",
    inputSchema: {
      thread_id: z.string().min(1),
      file: z.string().min(1).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id, file }) => {
    const args = ["diff", "--thread", thread_id, "--json"];
    if (file) args.push("--file", file);
    const data = await runCtl(args);
    return {
      content: [{ type: "text", text: data.diff || "No changes." }],
      structuredContent: data,
    };
  },
);

server.registerTool(
  "app_stop_task",
  {
    title: "Stop Codex Worker",
    description: "App-only tool to stop a worker started by this board server.",
    inputSchema: { thread_id: z.string().min(1) },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id }) => {
    const worker = activeChildren.get(thread_id);
    if (!worker) throw new Error("仅支持停止由当前看板服务启动且仍在运行的 Codex 进程。");
    if (!worker.stopped) {
      if (!worker.child.kill("SIGINT")) throw new Error("Codex 进程已退出，无法发送停止信号。");
      worker.stopped = true;
      upsertTrackedTask({ local_id: worker.localId, thread_id: worker.threadId || undefined, status: "aborted" });
      worker.stopTimer = setTimeout(() => {
        if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill("SIGTERM");
      }, 3000);
      worker.stopTimer.unref();
    }
    return {
      content: [{ type: "text", text: `Stopped ${thread_id}` }],
      structuredContent: { stopped: true, thread_id },
    };
  },
);

server.registerTool(
  "app_archive_task",
  {
    title: "Archive Codex Thread",
    description: "App-only tool to archive a finished Codex thread via native codex archive.",
    inputSchema: {
      thread_id: z.string().min(1),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id }) => {
    const res = await runCtl(["archive", "--thread", thread_id, "--json"], 15000);
    if (loadTrackedTasks().some((task) => task.thread_id === thread_id)) upsertTrackedTask({ thread_id, archived: true });
    return {
      content: [{ type: "text", text: `Archived ${thread_id}` }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  "app_archive_folder_history",
  {
    title: "Archive Folder History",
    description: "App-only tool to archive older non-running threads in a folder, keeping the most recent history.",
    inputSchema: {
      cwd: z.string().min(1),
      keep_recent: z.number().int().min(0).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ cwd, keep_recent = 3 }) => {
    const resolvedCwd = path.resolve(cwd.replace(/^~(?=$|\/)/, os.homedir()));
    const threads = listRolloutThreads({ cwd: resolvedCwd, limit: 0, includeAll: true });
    const history = threads
      .filter((t) => t.status !== "running" && !activeChildren.has(t.thread_id))
      .sort((a, b) => b.mtime - a.mtime);
    const archived_ids = [];
    const failed_ids = [];
    for (const t of history.slice(keep_recent)) {
      try {
        await runCtl(["archive", "--thread", t.thread_id, "--json"]);
        archived_ids.push(t.thread_id);
      } catch {
        failed_ids.push(t.thread_id);
      }
    }
    const archived = new Set(archived_ids);
    saveTrackedTasks(loadTrackedTasks().map((t) => archived.has(t.thread_id) || archived.has(t.local_id) ? { ...t, archived: true } : t));
    const data = { cwd: resolvedCwd, archived_count: archived_ids.length,
      kept_count: Math.min(keep_recent, history.length), archived_ids, failed_ids };
    return {
      content: [{ type: "text", text: `Archived ${data.archived_count} threads; kept ${data.kept_count}; failed ${failed_ids.length}.` }],
      structuredContent: data,
    };
  },
);

server.registerTool(
  "app_set_role",
  {
    title: "Set Codex Worker Role",
    description: "App-only tool to assign a persona/role tag to a Codex thread.",
    inputSchema: {
      thread_id: z.string().min(1),
      role: z.enum(["dev", "research", "review", "test", "ops"]),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id, role }) => {
    upsertTrackedTask({ thread_id, role });
    return {
      content: [{ type: "text", text: `Updated role of ${thread_id} to ${role}` }],
      structuredContent: { thread_id, role, role_label: WORKER_ROLES[role].label },
    };
  },
);

server.registerTool(
  "app_send_guidance",
  {
    title: "Send Live Guidance to Codex",
    description: "App-only tool to queue a follow-up instruction to a Codex thread via codex queue.",
    inputSchema: {
      thread_id: z.string().min(1),
      message: z.string().min(1),
      resume: z.boolean().optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id, message, resume = true }) => {
    const threads = listRolloutThreads({ limit: 0, includeAll: true });
    const summary = threads.find((t) => t.thread_id === thread_id);
    const meta = loadTrackedTasks().find((t) => t.thread_id === thread_id);
    if (!summary && !meta) throw new Error(`Thread '${thread_id}' not found`);
    const role = inferRole(summary || meta, meta);
    const sandbox = meta?.sandbox || WORKER_ROLES[role].defaultSandbox;
    const allowed_files = meta?.allowed_files;
    const boardMessage = `[From Antigravity Codex Board]\n${WORKER_ROLES[role].instruction}\n${allowed_files?.length ? `只允许修改以下文件：\n${allowed_files.map((file) => `- ${file}`).join("\n")}\n` : ""}\n${message}`;
    let res;
    let needsResume = String(summary?.originator || "").toLowerCase() === "codex_exec" && !activeChildren.has(thread_id);
    if (!needsResume) {
      let command = findCodexBin();
      const args = ["queue", "--thread", thread_id, "--message", boardMessage];
      if (resume) args.push("--resume");
      if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
        const launcher = path.join(path.dirname(command), "node_modules", "@openai", "codex", "bin", "codex.js");
        if (!fs.existsSync(launcher)) throw new Error("Cannot resolve the npm Codex launcher; reinstall @openai/codex or set CODEX_BIN to codex.exe");
        command = process.execPath;
        args.unshift(launcher);
      }
      const { stdout, stderr } = await execFileAsync(command, args, { timeout: 20000, windowsHide: true });
      const output = `${stdout}\n${stderr}`;
      needsResume = resume && !activeChildren.has(thread_id) && /warning[\s\S]*(?:resume|daemon|not running)|failed to resume|no active session/i.test(output);
      res = { status: "queued", mode: "queue", thread_id, queue_output: stdout.trim() };
    }
    if (needsResume) {
      const worker = await spawnCodexWorker({ cwd: summary?.cwd || meta.cwd, message, label: meta?.label || summary?.thread_name,
        role, sandbox, allowed_files, model: meta?.model, resume_thread_id: thread_id });
      res = { ...worker, status: "resuming", mode: "exec_resume", thread_id };
    }
    upsertTrackedTask({
      thread_id,
      status: needsResume ? "running" : activeChildren.has(thread_id) ? "running" : "queued",
      role, sandbox, allowed_files,
      last_guidance: message.slice(0, 160),
    });
    return {
      content: [{ type: "text", text: `Queued guidance for ${thread_id}` }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  "app_handoff_task",
  {
    title: "Handoff to a Fresh Codex Session",
    description: "App-only tool to start a clean session from the latest two turns and current Git changes.",
    inputSchema: {
      thread_id: z.string().min(1), extra_instruction: z.string().optional(),
      role: z.enum(["dev", "research", "review", "test", "ops"]).optional(), model: z.string().min(1).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ thread_id, extra_instruction, role, model }) => {
    const detail = await readThreadTimeline(thread_id, 10000);
    const meta = loadTrackedTasks().find((t) => t.thread_id === detail.thread_id);
    const inheritedRole = role || inferRole(detail, meta);
    const title = meta?.label || detail.thread_name || detail.thread_id;
    const turns = [];
    for (const event of detail.timeline || []) {
      if (event.kind === "user") turns.push({ task: event.detail || event.title, replies: [] });
      else if (event.kind === "assistant" && event.phase !== "commentary") {
        if (turns.length === 0) turns.push({ task: "", replies: [] });
        turns.at(-1).replies.push(event.detail || event.title);
      }
    }
    const recent = turns.slice(-2);
    const prompt = [
      "这是一个全新的接力会话。请根据以下摘要继续工作，先核对当前文件状态。",
      `## 前序会话背景与目标\n标题：${title}\n前序会话：${detail.thread_id}\n工作目录：${detail.cwd}\n${recent.map((turn, i) => `任务 ${i + 1}：${turn.task || "未记录用户任务"}`).join("\n\n")}`,
      `## 已完成结论\n${recent.map((turn, i) => `第 ${i + 1} 轮 Codex 回复：\n${turn.replies.join("\n\n") || "尚无结论"}`).join("\n\n") || detail.last_reply || "尚无结论"}`,
      `## 当前改动文件\n${detail.git_status?.join("\n") || "暂无未提交改动，或当前目录不是 Git 仓库。"}`,
      `## 用户补充要求\n${extra_instruction?.trim() || "继续完成前序任务的未完成工作，并汇报验证结果。"}`,
    ].join("\n\n");
    return spawnTask({ cwd: detail.cwd, message: prompt, label: `${title} · 接力`, role: inheritedRole,
      sandbox: (!role || role === detail.role) ? detail.sandbox : WORKER_ROLES[inheritedRole].defaultSandbox,
      allowed_files: meta?.allowed_files, model: model || meta?.model, handoff_from: detail.thread_id });
  },
);

server.registerTool(
  "app_spawn_task",
  {
    title: "Spawn New Codex Worker",
    description: "App-only tool to launch a new persistent Codex worker in the background.",
    inputSchema: {
      cwd: z.string().min(1),
      message: z.string().min(1),
      label: z.string().optional(),
      role: z.enum(["dev", "research", "review", "test", "ops"]).optional(),
      sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
      worktree: z.boolean().optional(),
      model: z.string().min(1).optional(),
      allowed_files: z.array(z.string()).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  spawnTask,
);

function parseAllowedFiles(message) {
  const files = [];
  let collecting = false;
  for (const line of message.split(/\r?\n/)) {
    const header = /allowed_files|(?:只|仅)允许(?:修改|编辑|写入)|(?:只|仅)(?:能)?(?:修改|编辑)|限定文件|only\s+(?:modify|edit|write)/i.exec(line);
    if (header) collecting = true;
    if (!collecting) continue;
    const text = header ? line.slice(header.index + header[0].length).replace(/^\s*(?:以下)?文件\s*/, "") : line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "");
    const quoted = Array.from(text.matchAll(/[`"']([^`"'\n]+)[`"']/g), (m) => m[1]);
    const unquoted = text.replace(/[`"'][^`"'\n]+[`"']/g, " ");
    const paths = Array.from(unquoted.matchAll(/(?:^|[\s:：\[,，、])(\/?(?:[\p{L}\p{N}_@.+~-]+\/)*[\p{L}\p{N}_@.+~-]+\.[\w-]+)(?=$|[\s\],，、。;；])/gu), (m) => m[1]);
    if (!header && !quoted.length && !paths.length) {
      if (!line.trim() && !files.length) continue;
      break;
    }
    files.push(...quoted, ...paths);
  }
  return Array.from(new Set(files));
}

async function spawnTask(args) {
  const payload = await spawnCodexWorker(args);
  return {
    content: [{ type: "text", text: `Spawned ${WORKER_ROLES[payload.role].label} Codex worker in ${payload.cwd}` }],
    structuredContent: payload,
  };
}

async function spawnCodexWorker({ cwd, message, label, role = "dev", sandbox, worktree = false, model, handoff_from, allowed_files, arena_id, arena_side, resume_thread_id }) {
  const resolvedCwd = path.resolve(cwd.replace(/^~(?=$|\/)/, os.homedir()));
  if (!fs.existsSync(resolvedCwd)) {
    throw new Error(`Directory does not exist: ${resolvedCwd}`);
  }
  const effectiveSandbox = sandbox || WORKER_ROLES[role]?.defaultSandbox || "workspace-write";
  const localId = `spawn-${Date.now()}-${++workerSequence}`;
  const taskLabel = (label || message.slice(0, 32)).trim();
  const allowedFiles = allowed_files ?? parseAllowedFiles(message);
  upsertTrackedTask({
    local_id: localId,
    ...(resume_thread_id ? { thread_id: resume_thread_id, archived: false } : {}),
    label: taskLabel,
    role,
    cwd: resolvedCwd,
    status: "spawning",
    prompt_preview: message.slice(0, 140),
    model,
    sandbox: effectiveSandbox,
    ...(allowed_files !== undefined || allowedFiles.length ? { allowed_files: allowedFiles } : {}),
    ...(arena_id ? { arena_id, arena_side } : {}),
    ...(handoff_from ? { handoff_from } : {}),
  });

  const codexBin = findCodexBin();
  const fullMsg = `[From Antigravity Codex Board]\n${WORKER_ROLES[role].instruction}\n${allowedFiles.length ? `只允许修改以下文件：\n${allowedFiles.map((file) => `- ${file}`).join("\n")}\n` : ""}\n${message}`;
  const cmdArgs = resume_thread_id
    ? ["exec", "resume", "-c", `sandbox_mode="${effectiveSandbox}"`, "--json", "--skip-git-repo-check"]
    : ["exec", "--json", "--skip-git-repo-check", "-C", resolvedCwd, "-s", effectiveSandbox];
  if (worktree) cmdArgs.push("--worktree");
  if (model) cmdArgs.push("-m", model);
  if (resume_thread_id) cmdArgs.push(resume_thread_id);
  cmdArgs.push(fullMsg);

  let command = codexBin;
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(codexBin)) {
    const launcher = path.join(path.dirname(codexBin), "node_modules", "@openai", "codex", "bin", "codex.js");
    if (!fs.existsSync(launcher)) {
      const error = "Cannot resolve the npm Codex launcher; reinstall @openai/codex or set CODEX_BIN to codex.exe";
      upsertTrackedTask({ local_id: localId, status: "failed", error });
      throw new Error(error);
    }
    command = process.execPath;
    cmdArgs.unshift(launcher);
  }
  const child = spawn(command, cmdArgs, {
    cwd: resolvedCwd,
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
    windowsHide: true,
  });
  const worker = { child, localId, threadId: resume_thread_id || null, stopped: false, stopTimer: null };
  activeChildren.set(localId, worker);
  liveLogBuffers.set(resume_thread_id || localId, []);
  if (resume_thread_id) activeChildren.set(resume_thread_id, worker);

  let processError = "";
  child.on("error", (err) => {
    processError = err.message;
    upsertTrackedTask({ local_id: localId, status: "failed", error: err.message });
  });
  let stderr = "";
  let stderrBuf = "";
  let boundThreadId = resume_thread_id || null;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-1000);
    stderrBuf += chunk;
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop();
    for (const line of lines) pushLiveLog(boundThreadId || localId, line);
  });

  let lineBuf = "";
  const consumeLine = (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === "thread.started" && ev.thread_id && !boundThreadId) {
      boundThreadId = ev.thread_id;
      worker.threadId = boundThreadId;
      migrateLiveLogs(localId, boundThreadId);
      activeChildren.set(boundThreadId, worker);
      upsertTrackedTask({
        local_id: localId,
        thread_id: boundThreadId,
        label: taskLabel,
        role,
        cwd: resolvedCwd,
        status: worker.stopped ? "aborted" : "running",
      });
    }
    logWorkerEvent(boundThreadId || localId, ev);
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    lineBuf += chunk;
    while (lineBuf.includes("\n")) {
      const idx = lineBuf.indexOf("\n");
      consumeLine(lineBuf.slice(0, idx));
      lineBuf = lineBuf.slice(idx + 1);
    }
  });

  child.on("close", (code, signal) => {
    if (lineBuf.trim()) consumeLine(lineBuf);
    if (stderrBuf.trim()) pushLiveLog(boundThreadId || localId, stderrBuf);
    activeChildren.delete(localId);
    if (boundThreadId) activeChildren.delete(boundThreadId);
    clearTimeout(worker.stopTimer);
    upsertTrackedTask({
      local_id: localId,
      thread_id: boundThreadId || undefined,
      role,
      status: worker.stopped ? "aborted" : (code === 0 ? "idle" : "failed"),
      error: worker.stopped || code === 0 ? undefined : (processError || stderr.trim() || `Codex exited with ${signal ? `signal ${signal}` : `code ${code}`}`),
    });
    const cleanup = setTimeout(() => {
      liveLogBuffers.delete(localId);
      if (boundThreadId) liveLogBuffers.delete(boundThreadId);
    }, 60000);
    cleanup.unref();
  });

  const payload = {
    status: "spawning",
    local_id: localId,
    label: taskLabel,
    role,
    cwd: resolvedCwd,
    ...(handoff_from ? { handoff_from } : {}),
  };
  return payload;
}

function loadArenas() {
  if (!fs.existsSync(ARENAS_FILE)) return [];
  const arenas = JSON.parse(fs.readFileSync(ARENAS_FILE, "utf8"));
  if (!Array.isArray(arenas)) throw new Error("arenas.json must contain an array");
  return arenas;
}

function saveArenas(arenas) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${ARENAS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(arenas, null, 2), "utf8");
  fs.renameSync(tmp, ARENAS_FILE);
}

async function gitNumstat(cwd, baseRef = "HEAD") {
  const [{ stdout: diff }, { stdout: untracked }] = await Promise.all([
    execFileAsync("git", ["-C", cwd, "diff", baseRef, "--numstat", "-z", "--"], { timeout: 5000 }),
    execFileAsync("git", ["-C", cwd, "ls-files", "--others", "--exclude-standard", "-z"], { timeout: 5000 }),
  ]);
  let added = 0, deleted = 0, changed_count = 0;
  const records = diff.split("\0");
  for (let i = 0; i < records.length; i++) {
    if (!records[i]) continue;
    const [plus, minus, file] = records[i].split("\t");
    if (!file) i += 2; // Rename records carry two following NUL-delimited paths.
    changed_count++;
    added += plus === "-" ? 0 : Number(plus);
    deleted += minus === "-" ? 0 : Number(minus);
  }
  for (const file of untracked.split("\0").filter(Boolean)) {
    const stat = fs.lstatSync(path.join(cwd, file));
    if (!stat.isFile()) continue;
    changed_count++;
    const bytes = fs.readFileSync(path.join(cwd, file));
    if (!bytes.includes(0)) {
      for (const byte of bytes) if (byte === 10) added++;
      if (bytes.length && bytes.at(-1) !== 10) added++;
    }
  }
  return { changed_count, added, deleted };
}

function aggregateArena(arena, threads, tracked, stats, children = activeChildren) {
  const candidates = arena.candidates.map((candidate) => {
    const task = tracked.find((task) => (candidate.local_id && task.local_id === candidate.local_id) || (candidate.thread_id && task.thread_id === candidate.thread_id));
    const threadId = task?.thread_id || candidate.thread_id;
    const thread = threads.get(threadId);
    const alive = children.has(candidate.local_id) || children.has(threadId);
    const taskIsLatest = task && (!thread || task.updated_at >= thread.mtime * 1000);
    let status = alive ? "running" : taskIsLatest ? task.status : thread?.status || candidate.status;
    if (status === "spawning") status = "running";
    return { ...candidate, thread_id: threadId || null, status: status || "unknown", archived: Boolean(thread?.archived || task?.archived), error: task?.error,
      idle_seconds: thread?.idle_seconds ?? Math.max(0, Math.floor((Date.now() - (task?.updated_at || arena.created_at)) / 1000)),
      turn_started_at: thread?.turn_started_at ?? null,
      active_step: thread?.active_step || "",
      guard_alert: thread?.guard_alert || null,
      last_reply_preview: thread?.last_reply_preview || task?.error || candidate.last_reply_preview || "",
      changed_count: candidate.changed_count || 0, added: candidate.added || 0, deleted: candidate.deleted || 0,
      ...stats.get(candidate.side),
    };
  });
  return { ...arena, candidates, status: arena.status === "running" && candidates.every((candidate) => candidate.status !== "running") ? "ready" : arena.status };
}

server.registerTool(
  "app_arena_spawn",
  {
    title: "Start Codex Arena",
    description: "App-only tool to run two Codex workers on the same task in isolated Git worktrees.",
    inputSchema: {
      cwd: z.string().min(1), prompt: z.string().min(1), title: z.string().optional(),
      role_a: z.enum(["dev", "research", "review", "test", "ops"]).optional(),
      role_b: z.enum(["dev", "research", "review", "test", "ops"]).optional(),
      model_a: z.string().min(1).optional(), model_b: z.string().min(1).optional(),
      note_a: z.string().optional(), note_b: z.string().optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ cwd, prompt, title, role_a = "dev", role_b = "dev", model_a, model_b, note_a, note_b }) => {
    const resolvedCwd = path.resolve(cwd.replace(/^~(?=$|\/)/, os.homedir()));
    const arena_id = `arena-${Date.now().toString(36)}`;
    const prep = await runCtl(["arena-prep", "--cwd", resolvedCwd, "--arena-id", arena_id, "--json"]);
    const arena = { arena_id, title: title?.trim() || stripPreview(prompt).slice(0, 48), repo_cwd: prep.repo,
      base_branch: prep.base_branch, base_sha: prep.base_sha, prompt, status: "running", created_at: Date.now(),
      candidates: [
        { side: "A", worktree_path: prep.worktree_a, branch_name: prep.branch_a, role: role_a, model: model_a, note: note_a },
        { side: "B", worktree_path: prep.worktree_b, branch_name: prep.branch_b, role: role_b, model: model_b, note: note_b },
      ] };
    saveArenas([...loadArenas(), arena]);
    try {
      for (const candidate of arena.candidates) {
        const worker = await spawnCodexWorker({ cwd: candidate.worktree_path,
          message: `你是同题擂台 ${candidate.side} 路，请独立完成以下任务。\n\n${prompt}${candidate.note ? `\n\n本路补充要求：\n${candidate.note}` : ""}`,
          label: `${arena.title} · ${candidate.side}`, role: candidate.role, model: candidate.model, arena_id, arena_side: candidate.side });
        Object.assign(candidate, { local_id: worker.local_id, thread_id: null, status: "running" });
      }
    } catch (error) {
      await Promise.all(arena.candidates.map((candidate) => {
        const worker = activeChildren.get(candidate.local_id);
        if (!worker) return;
        worker.stopped = true;
        return new Promise((resolve) => { worker.child.once("close", resolve); worker.child.kill("SIGTERM"); });
      }));
      await runCtl(["arena-discard", "--repo", prep.repo, "--worktree", prep.worktree_a, "--worktree", prep.worktree_b,
        "--branch", prep.branch_a, "--branch", prep.branch_b, "--json"], 60000);
      saveArenas(loadArenas().filter((entry) => entry.arena_id !== arena_id));
      throw error;
    }
    saveArenas(loadArenas().map((entry) => entry.arena_id === arena_id ? arena : entry));
    return { content: [{ type: "text", text: `Started ${arena.title}` }], structuredContent: arena };
  },
);

server.registerTool(
  "app_list_arenas",
  { title: "List Codex Arenas", description: "App-only tool to refresh arena progress and Git change totals.",
    inputSchema: {}, _meta: { ui: { visibility: ["app"] } } },
  async () => {
    const stored = loadArenas();
    const threads = new Map([
      ...listRolloutThreads({ limit: 0, includeAll: true, archived: true }).map((thread) => [thread.thread_id, { ...thread, archived: true }]),
      ...listRolloutThreads({ limit: 0, includeAll: true }).map((thread) => [thread.thread_id, thread]),
    ]);
    const observations = new Map(await Promise.all(stored.map(async (arena) => {
      const stats = new Map();
      if (!["merged", "discarded"].includes(arena.status)) {
        await Promise.all(arena.candidates.map(async (candidate) => {
          try {
            stats.set(candidate.side, { ...await gitNumstat(candidate.worktree_path, arena.base_sha || arena.base_branch), stats_error: undefined });
          } catch (error) { stats.set(candidate.side, { stats_error: error.message }); }
        }));
      }
      return [arena.arena_id, stats];
    })));
    // Git awaits may overlap a resolve or a new arena. Merge only a real transition into the latest records.
    const latest = loadArenas();
    const tracked = loadTrackedTasks();
    let advanced = false;
    const arenas = latest.map((arena, index) => {
      if (["merged", "discarded"].includes(arena.status)) return arena;
      const out = aggregateArena(arena, threads, tracked, observations.get(arena.arena_id) || new Map());
      if (arena.status === "running" && out.status === "ready") {
        latest[index] = { ...arena, status: "ready", candidates: out.candidates };
        advanced = true;
      }
      return out;
    });
    if (advanced) saveArenas(latest);
    return { content: [{ type: "text", text: `${arenas.length} arenas` }], structuredContent: { arenas } };
  },
);

server.registerTool(
  "app_arena_resolve",
  { title: "Resolve Codex Arena", description: "App-only tool to adopt an arena candidate or discard both worktrees.",
    inputSchema: { arena_id: z.string().min(1), action: z.enum(["adopt_a", "adopt_b", "discard"]) },
    _meta: { ui: { visibility: ["app"] } } },
  async ({ arena_id, action }) => {
    const arenas = loadArenas();
    const arena = arenas.find((entry) => entry.arena_id === arena_id);
    if (!arena) throw new Error(`Arena '${arena_id}' not found`);
    if (["merged", "discarded"].includes(arena.status)) throw new Error(`Arena is already ${arena.status}`);
    if (arena.candidates.some((candidate) => activeChildren.has(candidate.local_id) || activeChildren.has(candidate.thread_id))) {
      throw new Error("请先停止擂台中仍在运行的 Codex Worker，再采纳或丢弃结果。");
    }
    const [a, b] = arena.candidates;
    let result;
    if (action === "discard") {
      result = await runCtl(["arena-discard", "--repo", arena.repo_cwd, "--worktree", a.worktree_path, "--worktree", b.worktree_path,
        "--branch", a.branch_name, "--branch", b.branch_name, "--json"], 60000);
    } else {
      const win = action === "adopt_a" ? a : b;
      const lose = action === "adopt_a" ? b : a;
      result = await runCtl(["arena-merge", "--repo", arena.repo_cwd, "--worktree", win.worktree_path, "--branch", win.branch_name,
        "--expected-branch", arena.base_branch, "--cleanup-worktree", lose.worktree_path, "--cleanup-branch", lose.branch_name, "--json"], 60000);
      if (result.status === "conflict") return { content: [{ type: "text", text: `Merge conflict: ${(result.conflicts || []).join(", ")}` }], structuredContent: { ...result, arena_id } };
      arena.winner_side = win.side;
    }
    arena.status = result.status;
    saveArenas(loadArenas().map((entry) => entry.arena_id === arena_id ? arena : entry));
    return { content: [{ type: "text", text: `Arena ${arena.status}` }], structuredContent: { ...arena, ...result } };
  },
);


const transport = new StdioServerTransport();
await server.connect(transport);
