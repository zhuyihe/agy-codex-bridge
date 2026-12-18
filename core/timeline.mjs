import fs from "node:fs";
import path from "node:path";
import { assistantText, detectShadowGuardFromEvents, embeddedCommand } from "./guard.mjs";

const EXT_BLOCK_RE = /\[external_agent_tool_call:\s*([^\]]+)\]([\s\S]*?)\[\/external_agent_tool_call\]|\[external_agent_tool_result\]([\s\S]*?)\[\/external_agent_tool_result\]/g;
const EXT_FIELD_KEYS = new Set(["description", "command", "file", "file_path", "path", "input"]);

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

function parseContextUsage(payload, meta) {
  const info = payload?.info;
  if (!info || typeof info !== "object") return null;
  const used = positiveInt(info.last_token_usage?.input_tokens);
  const win = positiveInt(info.model_context_window ?? meta?.context_window);
  if (used <= 0 || win <= 0) return null;
  return { used_tokens: used, context_window: win, percent: Math.round((used * 1000) / win) / 10 };
}

function readFirstMeta(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n <= 0) return {};
      const chunk = buf.subarray(0, n);
      const nl = chunk.indexOf(10);
      const line = (nl >= 0 ? chunk.subarray(0, nl) : chunk).toString("utf8").trim();
      if (!line) return {};
      const obj = JSON.parse(line);
      return obj?.type === "session_meta" && obj.payload && typeof obj.payload === "object" ? obj.payload : {};
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {};
  }
}

function splitShellTokens(str) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return tokens;
}

function extractReadFilename(tokens) {
  if (!tokens.length) return "";
  const cmd = path.basename(tokens[0]);
  const args = tokens.slice(1);
  if (cmd === "cat") {
    for (const tok of args) if (!tok.startsWith("-")) return path.basename(tok.replace(/[/\\]+$/, "")) || tok;
    return "";
  }
  if (cmd === "head" || cmd === "tail") {
    let skip = false;
    for (const tok of args) {
      if (skip) { skip = false; continue; }
      if (["-n", "-c", "--lines", "--bytes"].includes(tok)) { skip = true; continue; }
      if (!tok.startsWith("-")) return path.basename(tok.replace(/[/\\]+$/, "")) || tok;
    }
    return "";
  }
  if (cmd === "sed") {
    let skip = false, sawExpr = false;
    const pos = [];
    for (const tok of args) {
      if (skip) { skip = false; continue; }
      if (["-e", "-f", "--expression", "--file"].includes(tok)) { sawExpr = true; skip = true; continue; }
      if (!tok.startsWith("-")) pos.push(tok);
    }
    const target = sawExpr && pos.length ? pos[0] : pos.length >= 2 ? pos[1] : "";
    return target ? path.basename(target.replace(/[/\\]+$/, "")) : "";
  }
  if (cmd === "rg") {
    if (args.includes("--files")) return "";
    let skip = false, sawPat = false;
    const pos = [];
    for (const tok of args) {
      if (skip) { skip = false; continue; }
      if (["-e", "--regexp", "-f", "--file"].includes(tok)) { sawPat = true; skip = true; continue; }
      if (["-g", "--glob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "-m", "--max-count", "--pre"].includes(tok)) { skip = true; continue; }
      if (!tok.startsWith("-")) pos.push(tok);
    }
    const target = sawPat && pos.length ? pos[0] : pos.length >= 2 ? pos[1] : "";
    if (!target || target === "." || target === "..") return "";
    return path.basename(target.replace(/[/\\]+$/, "")) || target;
  }
  return "";
}

function summarizeShellCmd(cmd) {
  const oneLine = String(cmd || "").trim().replace(/\s+/g, " ");
  if (!oneLine) return "运行命令";
  const check = oneLine.replace(/^cd\s+[^&;]+\s*&&\s*/, "");
  if (!check.includes("&&") && !check.includes(";") && !check.includes(">")) {
    const headSeg = check.split("|")[0].trim();
    const fname = extractReadFilename(splitShellTokens(headSeg));
    if (fname) return `查看 ${fname}`;
  }
  return `运行 ${oneLine.slice(0, 110)}`;
}

function extractPatchFilename(text) {
  const match = String(text || "").match(/\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s*([^\r\n]+)/);
  if (!match) return "";
  const p = match[1].trim().replace(/^["']|["']$/g, "");
  return path.basename(p.replace(/[/\\]+$/, "")) || p;
}

export function summarizeToolCall(name, rawInput) {
  let parsed = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : null;
  const text = parsed ? JSON.stringify(parsed) : String(rawInput || "").trim();
  if (!parsed && text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj;
    } catch {}
  }
  const lname = String(name || "").trim().toLowerCase();
  if (lname === "update_plan" || lname.endsWith("update_plan")) return "更新计划进度";
  if (lname === "write_stdin") return "读取终端输出";
  if (lname === "apply_patch") {
    const patchText = parsed ? (parsed.patch || parsed.input || text) : text;
    const fname = extractPatchFilename(patchText);
    return fname ? `修改 ${fname}` : "修改代码";
  }
  if (["exec_command", "shell_command", "shell", "bash"].includes(lname)) {
    const cmd = parsed ? (parsed.cmd || parsed.command || "") : (embeddedCommand(text) || text);
    return cmd ? summarizeShellCmd(cmd) : "运行命令";
  }
  if (text.includes("*** Update File:") || text.includes("*** Add File:") || text.includes("*** Delete File:")) {
    const fname = extractPatchFilename(text);
    return fname ? `修改 ${fname}` : "修改代码";
  }
  const emb = embeddedCommand(text);
  if (emb) return summarizeShellCmd(emb);
  if (text.includes("write_stdin")) return "读取终端输出";
  if (text.includes("update_plan")) return "更新计划进度";
  if (text.includes("apply_patch")) return "修改代码";
  if (!text || text === "{}") return name || "tool";
  if (parsed) {
    const label = parsed.title || parsed.description;
    if (typeof label === "string" && label.trim()) return `${name}: ${label.trim().slice(0, 100)}`;
  }
  return `${name}: ${text.slice(0, 100).replace(/\n/g, " ")}`;
}

function parseExternalToolCall(toolName, body) {
  const fields = new Map();
  let currentKey = null;
  for (const line of String(body || "").split(/\r?\n/)) {
    let matchedKey = null;
    if (!line.startsWith(" ") && !line.startsWith("\t") && line.includes(":")) {
      const idx = line.indexOf(":");
      const k = line.slice(0, idx).trim();
      if (EXT_FIELD_KEYS.has(k)) {
        matchedKey = k;
        currentKey = k;
        if (!fields.has(k)) fields.set(k, []);
        fields.get(k).push(line.slice(idx + 1).trimStart());
      }
    }
    if (!matchedKey && currentKey) fields.get(currentKey).push(line);
  }
  const get = (k) => (fields.get(k) || []).join("\n").trim();
  const lname = toolName.toLowerCase();
  const desc = get("description").split(/\r?\n/)[0]?.trim() || "";
  const cmd = get("command");
  const fpath = get("file") || get("file_path") || get("path");
  const inp = get("input");
  let title;
  if (lname === "update_plan" || lname.endsWith("update_plan")) title = "更新计划进度";
  else if ((toolName === "Read" || toolName === "View") && fpath) title = `查看 ${path.basename(fpath.replace(/[/\\]+$/, "")) || fpath}`;
  else if (["Edit", "Write", "MultiEdit"].includes(toolName) && fpath) title = `修改 ${path.basename(fpath.replace(/[/\\]+$/, "")) || fpath}`;
  else if (desc) title = `运行 ${desc.slice(0, 110)}`;
  else if (cmd) title = summarizeShellCmd(cmd);
  else if (fpath) title = `查看 ${path.basename(fpath.replace(/[/\\]+$/, "")) || fpath}`;
  else title = toolName;
  const detail = (cmd || inp || fpath || body).trim().slice(0, 600);
  return { title, detail };
}

function extractToolOutputText(rawOutput) {
  if (typeof rawOutput === "string") return rawOutput.trim();
  if (Array.isArray(rawOutput)) {
    return rawOutput.map((e) => (e && typeof e === "object" && typeof e.text === "string" ? e.text : e != null ? String(e) : "")).filter(Boolean).join("\n").trim();
  }
  if (rawOutput && typeof rawOutput === "object") {
    const val = rawOutput.output ?? rawOutput.text;
    return val !== undefined ? String(val).trim() : JSON.stringify(rawOutput).trim();
  }
  return String(rawOutput || "").trim();
}

function formatToolDetail(rawInput) {
  if (rawInput == null) return "";
  if (typeof rawInput === "string") return rawInput.trim().slice(0, 600);
  return JSON.stringify(rawInput).slice(0, 600);
}

function classifyUserMessage(rawText) {
  const text = String(rawText || "").trim();
  if (text.startsWith("[From Antigravity Gemini]")) return ["gemini", text.slice("[From Antigravity Gemini]".length).trim()];
  if (text.startsWith("[From Antigravity Codex Board]")) return ["board", text.slice("[From Antigravity Codex Board]".length).trim()];
  return ["user", text];
}

function findPrecedingTool(items, requireEmptyOutput = true) {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (["user", "turn_done", "aborted"].includes(item.kind)) break;
    if (item.kind === "tool" && (!requireEmptyOutput || !item.output)) return item;
  }
  return null;
}

function assistantLastBoundarySub(txt, phase) {
  if (phase === "commentary" || !txt) return null;
  if (!txt.includes("[external_agent_tool_")) return 0;
  let sub = 0, lastNonWork = null, pos = 0;
  EXT_BLOCK_RE.lastIndex = 0;
  for (const m of txt.matchAll(EXT_BLOCK_RE)) {
    if (txt.slice(pos, m.index).trim()) { lastNonWork = sub; sub++; }
    if (m[1] !== undefined) sub++;
    pos = m.index + m[0].length;
  }
  if (txt.slice(pos).trim()) lastNonWork = sub;
  return lastNonWork;
}

function recoverPrefixState(fd, endOffset) {
  let pos = endOffset;
  let carry = Buffer.alloc(0);
  let boundaryTag = null;
  let turnId = null;
  let fallbackTurnId = null;
  const chunkSize = 256 * 1024;

  while (pos > 0 && (boundaryTag === null || turnId === null)) {
    const readStart = Math.max(0, pos - chunkSize);
    const len = pos - readStart;
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, readStart);
    const block = Buffer.concat([buf.subarray(0, read), carry]);
    let body, bodyOffset;
    if (readStart > 0) {
      const nl = block.indexOf(10);
      if (nl < 0) { carry = block; pos = readStart; continue; }
      carry = block.subarray(0, nl + 1);
      body = block.subarray(nl + 1);
      bodyOffset = readStart + nl + 1;
    } else {
      carry = Buffer.alloc(0);
      body = block;
      bodyOffset = 0;
    }
    const lines = [];
    let off = bodyOffset;
    let cursor = 0;
    while (cursor < body.length) {
      const nl = body.indexOf(10, cursor);
      const end = nl >= 0 ? nl + 1 : body.length;
      lines.push([off, body.subarray(cursor, end)]);
      off += end - cursor;
      cursor = end;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      const [lineOff, rawLine] = lines[i];
      const str = rawLine.toString("utf8").trim();
      if (!str) continue;
      let obj;
      try { obj = JSON.parse(str); } catch { continue; }
      if (!obj || typeof obj !== "object") continue;
      const t = obj.type, p = obj.payload;
      if (!p || typeof p !== "object") continue;
      if (t === "turn_context") {
        if (turnId === null && p.turn_id) turnId = String(p.turn_id);
      } else if (t === "event_msg") {
        if (p.type === "task_started") {
          if (boundaryTag === null) boundaryTag = String(lineOff);
          if (turnId === null) turnId = String(p.turn_id || `turn-${lineOff}`);
        } else if (p.type === "task_complete" || p.type === "turn_aborted") {
          if (boundaryTag === null) boundaryTag = String(lineOff);
          if (turnId === null && fallbackTurnId !== null) turnId = fallbackTurnId;
        }
      } else if (t === "response_item" && p.type === "message") {
        if (p.role === "user") {
          const rawTxt = (Array.isArray(p.content) ? p.content : []).filter((x) => x?.text).map((x) => x.text).join("\n").trim();
          if (rawTxt && !rawTxt.startsWith("<environment_context") && !rawTxt.startsWith("<INSTRUCTIONS")) {
            if (boundaryTag === null) boundaryTag = String(lineOff);
            if (turnId === null) {
              if (p.turn_id) turnId = String(p.turn_id);
              else if (fallbackTurnId === null) fallbackTurnId = `turn-${lineOff}`;
            }
          }
        } else if (p.role === "assistant") {
          const bsub = assistantLastBoundarySub(assistantText(p), p.phase || "final_answer");
          if (bsub !== null && boundaryTag === null) boundaryTag = bsub === 0 ? String(lineOff) : `${lineOff}-${bsub}`;
        }
      }
      if (boundaryTag !== null && turnId !== null) break;
    }
    pos = readStart;
  }
  return [turnId || fallbackTurnId, boundaryTag || "0"];
}

export function readThreadTimelineNative(filePath, { limit = 80, roleOrScope = null } = {}) {
  const items = [];
  const toolItemsByCallId = new Map();
  let status = "idle";
  let currentTurnId = null;
  let turnStart = 0;
  let boundaryTag = "0";
  let turnStartedAt = null;
  let toolCountInTurn = 0;
  let lastReply = "";
  let lastUser = "";
  const meta = readFirstMeta(filePath);
  let contextUsage = null;
  const guardEvents = [];

  const maxBytes = 2048 * 1024;
  let startOffset = 0;
  let rawChunk = Buffer.alloc(0);
  let mtimeMs = Date.now();
  try {
    const stat = fs.statSync(filePath);
    mtimeMs = stat.mtimeMs;
    const fd = fs.openSync(filePath, "r");
    try {
      if (stat.size > maxBytes) {
        const probeOffset = stat.size - maxBytes;
        const probeBuf = Buffer.allocUnsafe(Math.min(65536, stat.size - probeOffset));
        const probeRead = fs.readSync(fd, probeBuf, 0, probeBuf.length, probeOffset);
        const nl = probeBuf.subarray(0, probeRead).indexOf(10);
        startOffset = nl >= 0 ? probeOffset + nl + 1 : probeOffset + probeRead;
        [currentTurnId, boundaryTag] = recoverPrefixState(fd, startOffset);
      }
      const len = stat.size - startOffset;
      if (len > 0) {
        rawChunk = Buffer.allocUnsafe(len);
        let readTotal = 0;
        while (readTotal < len) {
          const n = fs.readSync(fd, rawChunk, readTotal, len - readTotal, startOffset + readTotal);
          if (n <= 0) break;
          readTotal += n;
        }
        rawChunk = rawChunk.subarray(0, readTotal);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    rawChunk = Buffer.alloc(0);
  }

  let curLineOffset = startOffset;
  let lineSubIdx = 0;

  function startTurn(turnId = null, anchorOffset = 0) {
    currentTurnId = turnId ? String(turnId) : `turn-${anchorOffset}`;
    turnStart = items.length;
    boundaryTag = String(anchorOffset);
  }

  function appendItem(item, nativeId = null) {
    if (currentTurnId === null) startTurn(null, curLineOffset);
    const sub = lineSubIdx++;
    item.event_id = nativeId || (sub === 0 ? `off:${curLineOffset}` : `off:${curLineOffset}:${sub}`);
    item.turn_id = currentTurnId;
    const isWork = item.kind === "tool" || (item.kind === "assistant" && item.phase === "commentary");
    if (isWork) item.work_group_id = `${currentTurnId}:wg-${boundaryTag}`;
    else boundaryTag = sub === 0 ? String(curLineOffset) : `${curLineOffset}-${sub}`;
    items.push(item);
  }

  function emitAssistant(text, tsVal, phaseVal) {
    lastReply = text;
    appendItem({
      kind: "assistant",
      sender: "codex",
      ts: tsVal,
      title: "",
      detail: text.slice(0, 20000),
      phase: phaseVal,
    });
  }

  let offsetCursor = startOffset;
  let cursor = 0;
  while (cursor < rawChunk.length) {
    const nl = rawChunk.indexOf(10, cursor);
    const end = nl >= 0 ? nl + 1 : rawChunk.length;
    const rawLine = rawChunk.subarray(cursor, end);
    curLineOffset = offsetCursor;
    offsetCursor += end - cursor;
    cursor = end;
    lineSubIdx = 0;

    const line = rawLine.toString("utf8").trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    guardEvents.push(obj);
    const ts = obj.timestamp || "";
    const t = obj.type;
    const p = obj.payload;

    if (t === "compacted" || (t === "response_item" && p?.type === "compaction")) {
      appendItem({ kind: "compacted", sender: "system", ts, title: "上下文已压缩", detail: "" });
      continue;
    }
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;

    if (t === "turn_context") {
      if (p.turn_id) currentTurnId = String(p.turn_id);
    } else if (t === "event_msg") {
      if (p.type === "token_count") {
        contextUsage = parseContextUsage(p, meta);
      } else if (p.type === "task_started") {
        status = "running";
        startTurn(p.turn_id, curLineOffset);
        turnStartedAt = typeof p.started_at === "number" ? p.started_at : null;
        toolCountInTurn = 0;
      } else if (p.type === "task_complete") {
        status = "idle";
        if (currentTurnId === null) startTurn(p.turn_id, curLineOffset);
        const msg = typeof p.last_agent_message === "string" ? p.last_agent_message : "";
        if (msg) {
          lastReply = msg;
          const prev = items.at(-1);
          if (!(prev && prev.kind === "assistant" && prev.detail === msg.slice(0, 20000))) {
            emitAssistant(msg, ts, "final_answer");
          }
        }
        appendItem({
          kind: "turn_done",
          sender: "system",
          ts,
          title: "",
          detail: "",
          duration_ms: p.duration_ms ?? null,
        });
      } else if (p.type === "turn_aborted") {
        status = "aborted";
        const reason = p.reason || "unknown";
        if (currentTurnId === null) startTurn(p.turn_id, curLineOffset);
        appendItem({ kind: "aborted", sender: "system", ts, title: `执行中断 (${reason})`, detail: "" });
      }
    } else if (t === "response_item") {
      if (p.type === "message") {
        if (p.role === "user") {
          const rawTxt = (Array.isArray(p.content) ? p.content : []).filter((x) => x?.text).map((x) => x.text).join("\n").trim();
          if (rawTxt && !rawTxt.startsWith("<environment_context") && !rawTxt.startsWith("<INSTRUCTIONS")) {
            const [sender, cleanTxt] = classifyUserMessage(rawTxt);
            lastUser = cleanTxt;
            if (currentTurnId === null || items.length !== turnStart) startTurn(p.turn_id, curLineOffset);
            else if (p.turn_id) currentTurnId = String(p.turn_id);
            appendItem({ kind: "user", sender, ts, title: "", detail: cleanTxt.slice(0, 8000) });
          }
        } else if (p.role === "assistant") {
          const txt = assistantText(p);
          if (txt) {
            const phase = p.phase || "final_answer";
            if (txt.includes("[external_agent_tool_")) {
              let pos = 0;
              for (const m of txt.matchAll(EXT_BLOCK_RE)) {
                const prose = txt.slice(pos, m.index).trim();
                if (prose) emitAssistant(prose, ts, phase);
                if (m[1] !== undefined) {
                  status = "running";
                  toolCountInTurn++;
                  const parsedExt = parseExternalToolCall(m[1].trim(), (m[2] || "").trim());
                  appendItem({ kind: "tool", sender: "tool", ts, title: parsedExt.title, detail: parsedExt.detail, output: "" });
                } else {
                  const cleanedOut = (m[3] || "").trim().slice(0, 1200);
                  if (cleanedOut) {
                    const target = findPrecedingTool(items, true);
                    if (target) target.output = cleanedOut;
                  }
                }
                pos = m.index + m[0].length;
              }
              const tail = txt.slice(pos).trim();
              if (tail) emitAssistant(tail, ts, phase);
            } else {
              emitAssistant(txt, ts, phase);
            }
          }
        }
      } else if (p.type === "custom_tool_call" || p.type === "function_call") {
        status = "running";
        toolCountInTurn++;
        const rawArg = p.input ?? p.arguments;
        const summary = summarizeToolCall(String(p.name || "tool"), rawArg);
        const cid = typeof p.call_id === "string" && p.call_id ? p.call_id : null;
        const toolItem = { kind: "tool", sender: "tool", ts, title: summary, detail: formatToolDetail(rawArg), output: "" };
        appendItem(toolItem, cid ? `call:${cid}` : null);
        if (cid) toolItemsByCallId.set(cid, toolItem);
      } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
        status = "running";
        const outTxt = extractToolOutputText(p.output);
        if (outTxt) {
          const cid = typeof p.call_id === "string" && p.call_id ? p.call_id : null;
          let target = cid ? toolItemsByCallId.get(cid) : null;
          if (!target || target.output) target = findPrecedingTool(items, true);
          if (target && !target.output) target.output = outTxt.slice(0, 1000);
        }
      }
    }
  }

  const idleSeconds = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (status === "running" && String(meta.originator || "").toLowerCase() === "codex_exec" && idleSeconds >= 1800) {
    status = "stale";
  }

  return {
    status,
    context_usage: contextUsage,
    idle_seconds: idleSeconds,
    stalled: status === "running" && idleSeconds >= 90,
    turn_id: currentTurnId,
    turn_started_at: turnStartedAt,
    tool_count_in_turn: toolCountInTurn,
    last_user: lastUser.slice(0, 500),
    last_reply: lastReply.slice(0, 20000),
    timeline: limit > 0 ? items.slice(-limit) : items,
    guard_alert: detectShadowGuardFromEvents(guardEvents, roleOrScope ?? meta),
  };
}
