import path from "node:path";
import { normalizePathForCompare } from "./paths.mjs";
import { sanitizeMetaForCache } from "./store.mjs";

export function parseJsonLines(text) {
  const events = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) events.push(value);
    } catch {}
  }
  return events;
}

export function assistantText(payload) {
  return Array.isArray(payload?.content)
    ? payload.content
        .filter((item) => item && ["output_text", "text"].includes(item.type) && typeof item.text === "string" && item.text)
        .map((item) => item.text)
        .join("\n")
        .trim()
    : "";
}

export function embeddedCommand(text) {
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

export function writeTargets(name, raw) {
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
    if (typeof args === "string") {
      for (const match of args.matchAll(/^(?:file_path|path|file):\s*(.+)$/gm)) files.add(match[1].trim());
    }
    return Array.from(files);
  }
  const shell = /(?:^|[._])(?:exec_command|shell_command|shell|bash)$/i.test(name) || embedded || externalCommand;
  let executable = String(command);
  if (shell) {
    const tokens = Array.from(executable.matchAll(/\d*>>?&\d+|\d*>>?|&>>?|(?:[^\s"';&|<>\\]+|\\.|"(?:\\.|[^"\\])*"|'[^']*')+|<<?|[;&|\n]/g), (m) => m[0]);
    const unquote = (token) => token.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g, (_, dbl, sgl, esc) => dbl?.replace(/\\(["\\$`])/g, "$1") ?? sgl ?? esc);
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

export function isFailedToolOutput(raw, exitCode) {
  const output = typeof raw === "string"
    ? raw
    : Array.isArray(raw)
      ? raw.map((item) => item?.text || "").join("\n")
      : String(raw?.output ?? raw?.text ?? "");
  if (/\bExit code[: ]+0\b|Wall time[\s\S]*Script completed|\b0 failures\b/i.test(output)) return false;
  const code = exitCode ?? (raw && typeof raw === "object" && !Array.isArray(raw) ? raw.exit_code : undefined);
  if (code != null) return Number(code) !== 0;
  return /\bExit code[: ]+[1-9]\d*\b|\b(?:Command|Process) exited with code [1-9]\d*\b|\bexit status[: ]+-?[1-9]\d*\b|\bScript failed\b|\bTraceback\b|\bFAILED\b/i.test(output);
}

export function newShadowGuard(meta = {}) {
  return { meta: sanitizeMetaForCache(meta), failures: 0, files: new Set(), pending: Buffer.alloc(0), calls: new Map(), lastCommand: "", lastFailure: "" };
}

export function updateShadowGuard(state, event) {
  const p = event?.payload;
  if (event?.type === "event_msg" && p?.type === "task_started") {
    state.failures = 0;
    state.files.clear();
    state.calls.clear();
    state.lastCommand = state.lastFailure = "";
    state.partial = false;
  } else if (event?.type === "event_msg" && p?.type === "task_complete") {
    state.failures = 0;
    state.lastFailure = "";
  } else if (event?.type === "response_item" && p) {
    if (p.type === "message" && p.role === "assistant") {
      for (const block of assistantText(p).matchAll(/\[external_agent_tool_call:\s*([^\]]+)\]([\s\S]*?)\[\/external_agent_tool_call\]|\[external_agent_tool_result\]([\s\S]*?)\[\/external_agent_tool_result\]/g)) {
        updateShadowGuard(state, {
          type: "response_item",
          payload: block[1]
            ? { type: "function_call", name: block[1].trim(), input: block[2].trim() }
            : { type: "function_call_output", output: block[3].trim() },
        });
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

export function shadowGuardAlert(state, task = {}) {
  if (!state) return null;
  const meta = { ...state.meta, ...task };
  const readonly = ["research", "review"].includes(meta.role);
  const baseCwd = meta.cwd || ".";
  const allowed = Array.isArray(meta.allowed_files) && meta.allowed_files.length
    ? new Set(meta.allowed_files.map((file) => normalizePathForCompare(path.resolve(baseCwd, file))))
    : null;
  const files = readonly || allowed
    ? Array.from(state.files).filter((file) => readonly || !allowed.has(normalizePathForCompare(path.resolve(baseCwd, file))))
    : [];
  if (files.length) return { level: "danger", kind: "scope_violation", files, title: "越界修改警告", detail: `检测到修改范围外的文件：${files.join(", ")}` };
  if (state.failures >= 3) return { level: "danger", kind: "doom_loop", count: state.failures, title: "疑似连续报错死循环", detail: `本轮最近连续 ${state.failures} 次命令失败：${state.lastFailure}` };
  return null;
}

export function detectShadowGuardFromEvents(events, roleOrScope = {}) {
  const scope = roleOrScope && typeof roleOrScope === "object" ? roleOrScope : { role: roleOrScope };
  const state = newShadowGuard(scope);
  for (const ev of events || []) {
    if (ev?.type === "session_meta" && ev.payload?.cwd && !state.meta.cwd) {
      state.meta.cwd = ev.payload.cwd;
    }
    updateShadowGuard(state, ev);
  }
  return shadowGuardAlert(state, scope);
}
