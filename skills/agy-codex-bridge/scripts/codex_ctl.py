#!/usr/bin/env python3
"""Antigravity <-> Codex bridge using native kqueue/inotify or polling fallback."""

import argparse
import codecs
import ctypes
import errno
import glob
import hashlib
import json
import os
import re
import select
import shlex
import shutil
import subprocess
import struct
import sys
import tempfile
import time
from itertools import chain
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

DEFAULT_CODEX_HOME = os.path.expanduser(os.environ.get("CODEX_HOME", "~/.codex"))
VALID_EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultra", "persistent")
ROLLOUT_TAIL_BYTES = 65536
WINDOWS_CMDLINE_UTF16_LIMIT = 30000
BUNDLED_CODEX_CANDIDATES = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
]


def find_codex_bin() -> Optional[str]:
    env_bin = os.environ.get("CODEX_BIN")
    if env_bin and os.path.isfile(env_bin) and os.access(env_bin, os.X_OK):
        return env_bin
    which_bin = shutil.which("codex")
    if which_bin:
        return which_bin
    candidates = BUNDLED_CODEX_CANDIDATES + [
        os.path.expanduser("~/.npm-global/bin/codex"),
        os.path.expanduser("~/.local/bin/codex"),
    ]
    for variable, suffix in (("APPDATA", "npm/codex.cmd"), ("LOCALAPPDATA", "npm/codex.cmd"),
                             ("LOCALAPPDATA", "Programs/codex/codex.exe")):
        if os.environ.get(variable):
            candidates.append(os.path.join(os.environ[variable], *suffix.split("/")))
    for candidate in candidates:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def codex_command(binary: str, args: List[str]) -> List[str]:
    if sys.platform == "win32" and binary.lower().endswith((".cmd", ".bat")):
        launcher = os.path.join(os.path.dirname(binary), "node_modules", "@openai", "codex", "bin", "codex.js")
        node = shutil.which("node")
        if not node or not os.path.isfile(launcher):
            raise FileNotFoundError("Cannot resolve the npm Codex launcher; reinstall @openai/codex or set CODEX_BIN to codex.exe")
        return [node, launcher, *args]
    return [binary, *args]


def sessions_root(codex_home: str = DEFAULT_CODEX_HOME) -> str:
    return os.path.join(os.path.expanduser(codex_home), "sessions")


def extract_assistant_text(payload: Dict[str, Any]) -> str:
    content = payload.get("content")
    if not isinstance(content, list):
        return ""
    parts: List[str] = []
    for item in content:
        if isinstance(item, dict) and item.get("type") in ("output_text", "text"):
            txt = item.get("text")
            if isinstance(txt, str) and txt:
                parts.append(txt)
    return "\n".join(parts).strip()


def read_first_meta(path: str) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            first = fh.readline()
        if not first:
            return {}
        obj = json.loads(first)
        if obj.get("type") == "session_meta" and isinstance(obj.get("payload"), dict):
            return obj["payload"]
    except Exception:
        return {}
    return {}


def read_tail_events(path: str, max_bytes: int = ROLLOUT_TAIL_BYTES) -> List[Dict[str, Any]]:
    events: List[Dict[str, Any]] = []
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
                fh.readline()  # discard partial first line
            chunk = fh.read().decode("utf-8", errors="replace")
        for line in chunk.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
                if isinstance(event, dict):
                    events.append(event)
            except Exception:
                continue
    except Exception:
        pass
    return events


def _older_turn_contexts(path: str, size: int) -> Iterator[Dict[str, Any]]:
    """Read older blocks in reverse, reassembling JSONL records split by a block boundary."""
    block_size = ROLLOUT_TAIL_BYTES
    if size <= block_size:
        return
    try:
        with open(path, "rb") as fh:
            # Match read_tail_events' boundary, including the line it skipped.
            fh.seek(size - block_size)
            fh.readline()
            end = fh.tell()
            fragments = []
            while end > 0:
                start = max(0, end - block_size)
                fh.seek(start)
                lines = fh.read(end - start).split(b"\n")
                end = start
                if len(lines) == 1 and start:
                    fragments.append(lines[0])
                    continue
                if fragments:
                    lines[-1] += b"".join(reversed(fragments))
                fragments = [lines.pop(0)] if start else []
                for raw in reversed(lines):
                    if b'"turn_context"' not in raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except ValueError:
                        continue
                    if isinstance(obj, dict):
                        yield obj
    except OSError:
        pass


def is_review_or_subagent(meta: Dict[str, Any], last_reply: str = "") -> bool:
    if meta.get("parent_thread_id"):
        return True
    for key in ("thread_source", "source", "originator", "agent_role", "model"):
        val = str(meta.get(key) or "").lower()
        if "review" in val or "subagent" in val:
            return True
    if '"risk_level"' in last_reply:
        return True
    return False


def load_session_names(codex_home: str = DEFAULT_CODEX_HOME) -> Dict[str, str]:
    """Read append-only session_index.jsonl; last thread_name per id wins."""
    index_path = os.path.join(os.path.expanduser(codex_home), "session_index.jsonl")
    names: Dict[str, str] = {}
    if not os.path.isfile(index_path):
        return names
    try:
        with open(index_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                tid = obj.get("id")
                tname = obj.get("thread_name")
                if tid and isinstance(tname, str):
                    names[str(tid)] = tname
    except Exception:
        pass
    return names


def _extract_first_user_title(path: str, max_bytes: int = 262144) -> str:
    """Fallback title from the first real user prompt when session_index.jsonl has no thread_name."""
    read_bytes = 0
    try:
        with open(path, "rb") as fh:
            for raw_line in fh:
                read_bytes += len(raw_line)
                if read_bytes > max_bytes:
                    break
                if b'"user"' not in raw_line or b'"response_item"' not in raw_line:
                    continue
                try:
                    obj = json.loads(raw_line.decode("utf-8", errors="replace"))
                except Exception:
                    continue
                if obj.get("type") != "response_item":
                    continue
                p = obj.get("payload")
                if not isinstance(p, dict) or p.get("type") != "message" or p.get("role") != "user":
                    continue
                content = p.get("content")
                parts = [x.get("text", "") for x in (content or []) if isinstance(x, dict) and x.get("text")]
                raw = "\n".join(parts).strip()
                if not raw or raw.startswith("<environment_context") or raw.startswith("<INSTRUCTIONS") or raw.startswith("# AGENTS"):
                    continue
                _, clean = _classify_user_message(raw)
                clean = re.sub(r"^\s*你是[^。\n]*?(?:工程师|专家|助手|审查员|开发者)[^。\n]*[。\n]\s*", "", clean)
                clean = re.sub(r"^\s*请你承担[^。\n]*[。\n]\s*", "", clean)
                clean = re.sub(r"^\s*继续在当前仓库[\s\S]*?实施\s*", "", clean)
                clean = re.sub(r"^\s*(?:请你|请)\s*", "", clean)
                first_line = next((ln.strip() for ln in clean.splitlines() if ln.strip()), "")
                if not first_line:
                    continue
                stripped = _strip_md_preview(first_line)
                if stripped:
                    return stripped[:32] + ("…" if len(stripped) > 32 else "")
    except Exception:
        return ""
    return ""


def _safe_positive_int(val: Any) -> int:
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, (int, float)):
        try:
            return int(val) if val > 0 else 0
        except (ValueError, OverflowError):
            return 0
    if isinstance(val, str):
        try:
            n = int(float(val))
            return n if n > 0 else 0
        except (ValueError, OverflowError):
            return 0
    if isinstance(val, dict):
        for k in ("context_window", "max_tokens", "window", "limit", "value", "total"):
            v = _safe_positive_int(val.get(k))
            if v > 0:
                return v
    return 0


def parse_context_usage(payload: Dict[str, Any], meta: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    info = payload.get("info")
    if not isinstance(info, dict):
        return None
    last_usage = info.get("last_token_usage")
    used = _safe_positive_int(last_usage.get("input_tokens") if isinstance(last_usage, dict) else 0)
    raw_window = info.get("model_context_window")
    if raw_window is None:
        raw_window = meta.get("context_window")
    window = _safe_positive_int(raw_window)
    if used <= 0 or window <= 0:
        return None
    return {"used_tokens": used, "context_window": window, "percent": round(used * 100 / window, 1)}


def parse_token_stats(payload: Dict[str, Any]) -> Optional[Dict[str, int]]:
    info = payload.get("info")
    usage = info.get("total_token_usage") if isinstance(info, dict) else None
    if not isinstance(usage, dict):
        return None
    return {key: _safe_positive_int(usage.get(key)) for key in (
        "input_tokens", "cached_input_tokens", "output_tokens", "total_tokens",
    )}


def inspect_rollout(path: str, session_names: Optional[Dict[str, str]] = None) -> Optional[Dict[str, Any]]:
    meta = read_first_meta(path)
    thread_id = meta.get("id") or meta.get("session_id")
    if not thread_id:
        return None
    try:
        st = os.stat(path)
    except OSError:
        return None

    tail = read_tail_events(path)
    status = "idle"
    saw_terminal = False
    last_reply = ""
    last_turn_id = None
    context_usage = None
    token_stats = None
    turn_started_at = None
    active_step = None
    model = None
    effort = None
    sandbox_mode = None
    latest_cwd = None
    saw_context = False
    for obj in chain(reversed(tail), _older_turn_contexts(path, st.st_size)):
        if obj.get("type") != "turn_context":
            continue
        p = obj.get("payload")
        if not isinstance(p, dict):
            continue
        if not saw_context:
            policy = p.get("sandbox_policy")
            policy_type = policy.get("type") if isinstance(policy, dict) else None
            if isinstance(policy_type, str):
                candidate = policy_type.replace("_", "-")
                if candidate in ("read-only", "workspace-write", "danger-full-access"):
                    sandbox_mode = candidate
            saw_context = True
        if latest_cwd is None:
            raw_cwd = p.get("cwd")
            if isinstance(raw_cwd, str) and raw_cwd.strip():
                latest_cwd = raw_cwd.strip()
        if isinstance(p.get("model"), str) and p["model"].strip():
            model = p["model"].strip()
            raw_effort = p.get("effort")
            effort = (raw_effort.strip() or None) if isinstance(raw_effort, str) else None
            break
    tool_calls: List[Tuple[str, Any]] = []
    for obj in tail:
        t = obj.get("type")
        p = obj.get("payload")
        if not isinstance(p, dict):
            continue
        if t == "event_msg":
            pt = p.get("type")
            if pt == "token_count":
                context_usage = parse_context_usage(p, meta)
                stats = parse_token_stats(p)
                if stats is not None:
                    token_stats = stats
            elif pt == "task_started":
                status = "running"
                saw_terminal = False
                last_turn_id = p.get("turn_id") or last_turn_id
                turn_started_at = p.get("started_at")
                active_step = None
            elif pt == "task_complete":
                status = "idle"
                saw_terminal = True
                last_turn_id = p.get("turn_id") or last_turn_id
                if isinstance(p.get("last_agent_message"), str):
                    last_reply = p["last_agent_message"]
            elif pt == "turn_aborted":
                status = "aborted"
                saw_terminal = True
                last_turn_id = p.get("turn_id") or last_turn_id
        elif t == "response_item":
            pt = p.get("type")
            if pt in ("custom_tool_call", "function_call"):
                tool_calls.append((str(p.get("name") or ""), p.get("input") or p.get("arguments")))
                active_step = summarize_tool_call(*tool_calls[-1])
            if pt in ("custom_tool_call", "function_call", "custom_tool_call_output", "function_call_output", "reasoning"):
                # Active tool/reasoning traffic after last terminal event (or when task_started is >64KB ago)
                status = "running"
                saw_terminal = False
            elif pt == "message" and p.get("role") == "assistant":
                txt = extract_assistant_text(p)
                if txt:
                    last_reply = txt
                    for block in _EXT_BLOCK_RE.finditer(txt):
                        if block.group(1):
                            tool_calls.append((block.group(1).strip(), block.group(2)))
                if not saw_terminal:
                    status = "running"

    resolved_name = (session_names or {}).get(str(thread_id), "")
    if not resolved_name:
        resolved_name = _extract_first_user_title(path)
    idle_seconds = max(0, int(time.time() - st.st_mtime))
    if status == "running" and str(meta.get("originator") or "").lower() == "codex_exec" and idle_seconds >= 1800:
        status = "stale"
    activities = []
    for name, raw_input in tool_calls:
        text = json.dumps(raw_input, ensure_ascii=False) if isinstance(raw_input, dict) else str(raw_input or "")
        command = str(raw_input.get("cmd") or raw_input.get("command") or "") if isinstance(raw_input, dict) else (_extract_embedded_cmd(text) or text)
        command = re.sub(r"\d?>{1,2}\s*/dev/null\b", "", command)
        label = summarize_tool_call(name, raw_input)
        if (label.startswith("修改") or re.search(r"(?:apply_patch|write_file|edit_file|multiedit|^write$|^edit$)", name, re.I)
                or "*** Begin Patch" in text or re.search(r"\.(?:write_text|write_bytes|writeFile(?:Sync)?)\s*\(|(?:^|[\s;])(?:tee|touch)\s|\b(?:sed|perl)\s+-i|>{1,2}\s*[^&\s]", command)):
            activities.append("write")
        elif name.lower() in ("read", "view", "read_file", "list_files", "search", "glob", "grep"):
            activities.append("readonly")
        elif re.search(
            r"(?:^|[;&|\n])\s*(?:python3?\s+-m\s+|npx\s+)?(?:pytest|vitest|unittest)\b"
            r"|(?:^|[;&|\n])\s*(?:(?:python3?|bash|sh)\s+)?[\w./-]*run_all(?:\.\w+)?\b"
            r"|(?:^|[;&|\n])\s*(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b", command, re.I,
        ):
            activities.append("test")
        elif (label.startswith("查看") and not re.search(r"&&|\|\||[;\n]", command)) or (command.strip() and all(
            re.match(r"\s*(?:cat|head|tail|rg|grep|sed|ls|pwd|cd|find|stat|git\s+(?:status|diff|log|show))\b", part)
            for part in re.split(r"&&|\|\||[;\n]", command) if part.strip()
        )):
            activities.append("readonly")
        elif name.lower().endswith(("update_plan", "write_stdin")):
            continue
        else:
            activities.append("unknown")
    activity_hint = "write" if "write" in activities else "test" if "test" in activities else "readonly" if activities and all(a == "readonly" for a in activities) else "none"
    originator = meta.get("originator") or ""
    originator_name = str(originator).lower()
    originator_kind = "desktop" if "desktop" in originator_name else "headless" if originator_name == "codex_exec" else "cli"
    return {
        "thread_id": str(thread_id),
        "thread_name": resolved_name,
        "cwd": latest_cwd or meta.get("cwd") or "",
        "originator": originator,
        "originator_kind": originator_kind,
        "model": model,
        "effort": effort,
        "sandbox_mode": sandbox_mode,
        "cli_version": meta.get("cli_version") or "",
        "is_subthread": is_review_or_subagent(meta, last_reply),
        "status": status,
        "activity_hint": activity_hint,
        "context_usage": context_usage,
        "token_stats": token_stats,
        "turn_started_at": turn_started_at,
        "active_step": active_step if status == "running" else None,
        "idle_seconds": idle_seconds,
        "stalled": status == "running" and idle_seconds >= 90,
        "last_turn_id": last_turn_id,
        "size_bytes": st.st_size,
        "mtime": int(st.st_mtime),
        "rollout_path": path,
        "last_reply_preview": _strip_md_preview(last_reply),
        "guard_alert": detect_shadow_guard(tail),
    }


def summarize_rollout(path: str, session_names: Optional[Dict[str, str]] = None) -> Optional[Dict[str, Any]]:
    """Keep the shared Node/Python summary shape separate from CLI dispatch metadata."""
    info = inspect_rollout(path, session_names)
    if info is not None:
        info.pop("sandbox_mode")
    return info


def list_threads(
    codex_home: str = DEFAULT_CODEX_HOME,
    cwd_filter: Optional[str] = None,
    query: Optional[str] = None,
    include_all: bool = False,
    limit: int = 10,
) -> List[Dict[str, Any]]:
    root = sessions_root(codex_home)
    names = load_session_names(codex_home)
    files = sorted(
        glob.glob(os.path.join(root, "**", "rollout-*.jsonl"), recursive=True),
        key=lambda p: os.path.getmtime(p),
        reverse=True,
    )
    norm_cwd = os.path.realpath(cwd_filter) if cwd_filter else None
    q_lower = query.lower().strip() if query else None
    seen: Dict[str, Dict[str, Any]] = {}
    scan_cap = None if limit == 0 else (max(limit * 3, 60) if not q_lower else max(limit * 4, 250))
    for path in files:
        if scan_cap is not None and len(seen) >= scan_cap:
            break
        info = inspect_rollout(path, session_names=names)
        if not info:
            continue
        tid = info["thread_id"]
        if tid in seen:
            continue  # newest rollout file wins (handles thread/revert)
        if not include_all and info["is_subthread"]:
            continue
        if norm_cwd:
            info_cwd = os.path.realpath(info["cwd"]) if info["cwd"] else ""
            if info_cwd != norm_cwd:
                continue
        if q_lower:
            haystack = " ".join([
                info["thread_id"],
                info.get("thread_name", ""),
                info.get("cwd", ""),
                info.get("last_reply_preview", ""),
            ]).lower()
            if q_lower not in haystack:
                continue
        seen[tid] = info
    return list(seen.values()) if limit == 0 else list(seen.values())[:limit]


def list_archived_threads(codex_home: str = DEFAULT_CODEX_HOME, limit: int = 30) -> List[Dict[str, Any]]:
    root = os.path.join(os.path.expanduser(codex_home), "archived_sessions")
    names = load_session_names(codex_home)
    files = sorted(
        glob.glob(os.path.join(root, "**", "rollout-*.jsonl"), recursive=True),
        key=os.path.getmtime,
        reverse=True,
    )
    seen: Dict[str, Dict[str, Any]] = {}
    for path in files:
        info = inspect_rollout(path, session_names=names)
        if not info or info["thread_id"] in seen:
            continue
        info["archived"] = True
        seen[info["thread_id"]] = info
        if limit > 0 and len(seen) >= limit:
            break
    return list(seen.values())


def _resolve_latest_thread(
    codex_home: str,
    cwd: Optional[str],
    allow_global_fallback: bool,
) -> Dict[str, Any]:
    root = sessions_root(codex_home)
    names = load_session_names(codex_home)
    files = sorted(
        glob.glob(os.path.join(root, "**", "rollout-*.jsonl"), recursive=True),
        key=lambda p: os.path.getmtime(p),
        reverse=True,
    )

    def scan(target_cwd: Optional[str]) -> Optional[Dict[str, Any]]:
        norm_cwd = os.path.realpath(target_cwd) if target_cwd else None
        seen_ids = set()
        fallback: Optional[Dict[str, Any]] = None
        for path in files:
            info = inspect_rollout(path, session_names=names)
            if not info or info["thread_id"] in seen_ids or info["is_subthread"]:
                continue
            if norm_cwd:
                info_cwd = os.path.realpath(info["cwd"]) if info["cwd"] else ""
                if not info_cwd or info_cwd != norm_cwd:
                    continue
            seen_ids.add(info["thread_id"])
            if info["originator_kind"] == "desktop":
                return info
            if fallback is None:
                fallback = info
        return fallback

    hit = scan(cwd)
    if hit is None and cwd and allow_global_fallback:
        hit = scan(None)
    if hit is None:
        if cwd and not allow_global_fallback:
            raise FileNotFoundError(f"No matching Codex sessions for --cwd {cwd}")
        raise FileNotFoundError(f"No rollout files found under {root}")
    return hit


def resolve_thread(
    thread_ref: str, codex_home: str = DEFAULT_CODEX_HOME, cwd: Optional[str] = None,
    allow_global_fallback: bool = True,
) -> Dict[str, Any]:
    strict_cwd = os.path.realpath(cwd) if cwd is not None and not allow_global_fallback else None
    cwd = strict_cwd or cwd
    if thread_ref == "latest":
        return _resolve_latest_thread(codex_home, cwd, allow_global_fallback)

    def in_scope(thread: Dict[str, Any]) -> bool:
        return strict_cwd is None or bool(thread["cwd"] and os.path.realpath(thread["cwd"]) == strict_cwd)

    names = load_session_names(codex_home)
    root = sessions_root(codex_home)
    # 1. Fast filename match for UUID or prefix
    candidates = sorted(
        glob.glob(os.path.join(root, "**", f"rollout-*{thread_ref}*.jsonl"), recursive=True),
        key=lambda p: os.path.getmtime(p),
        reverse=True,
    )
    for path in candidates:
        info = inspect_rollout(path, session_names=names)
        if info and info["thread_id"].startswith(thread_ref) and in_scope(info):
            return info

    # 2. Match by exact/fuzzy thread_name or UUID prefix across recent threads
    all_threads = list_threads(codex_home=codex_home, cwd_filter=strict_cwd, include_all=True, limit=200)
    exact_hits = [
        t for t in all_threads
        if t["thread_id"] == thread_ref or t.get("thread_name") == thread_ref
    ]
    if len(exact_hits) == 1:
        return exact_hits[0]

    ref_lower = thread_ref.lower()
    fuzzy_hits = [
        t for t in all_threads
        if t["thread_id"].startswith(thread_ref) or ref_lower in (t.get("thread_name") or "").lower()
    ]
    if len(fuzzy_hits) == 1:
        return fuzzy_hits[0]
    if len(fuzzy_hits) > 1:
        preview = ", ".join(f"{t['thread_id'][:8]}({t.get('thread_name') or t['cwd']})" for t in fuzzy_hits[:5])
        raise ValueError(f"Ambiguous thread '{thread_ref}' matched {len(fuzzy_hits)} threads: {preview}")
    archived = [t for t in list_archived_threads(codex_home, limit=0) if in_scope(t)]
    exact_hits = [t for t in archived if t["thread_id"] == thread_ref or t.get("thread_name") == thread_ref]
    if len(exact_hits) == 1:
        return exact_hits[0]
    fuzzy_hits = [t for t in archived if t["thread_id"].startswith(thread_ref)
                  or ref_lower in (t.get("thread_name") or "").lower()]
    if len(fuzzy_hits) == 1:
        return fuzzy_hits[0]
    if len(fuzzy_hits) > 1:
        raise ValueError(f"Ambiguous archived thread '{thread_ref}' matched {len(fuzzy_hits)} threads")
    if strict_cwd:
        raise FileNotFoundError(f"No matching Codex session '{thread_ref}' for --cwd {cwd}")
    raise FileNotFoundError(f"Thread '{thread_ref}' not found under {root} or archived_sessions")


def git_status_short(cwd: str) -> Optional[List[str]]:
    if not cwd or not os.path.isdir(cwd):
        return None
    try:
        out = subprocess.check_output(
            ["git", "-c", "core.quotepath=false", "-C", cwd, "status", "--short"],
            stderr=subprocess.DEVNULL,
            timeout=5,
            text=True, encoding="utf-8", errors="replace",
        )
        return [line for line in out.splitlines() if line.strip()]
    except Exception:
        return None


def git_numstat(cwd: str) -> Dict[str, Dict[str, int]]:
    stats: Dict[str, Dict[str, int]] = {}
    if not cwd or not os.path.isdir(cwd):
        return stats
    try:
        for extra in ([], ["--cached"]):
            out = subprocess.check_output(
                ["git", "-C", cwd, "diff", *extra, "--relative", "--numstat", "-z", "--"],
                stderr=subprocess.DEVNULL, timeout=5, text=True, encoding="utf-8", errors="replace",
            )
            entries = iter(out.split("\0"))
            for entry in entries:
                if not entry:
                    continue
                added, deleted, rel = entry.split("\t", 2)
                if not rel:  # -z represents renames as counts\0old_path\0new_path\0.
                    next(entries)
                    rel = next(entries)
                counts = stats.setdefault(rel, {"added": 0, "deleted": 0})
                counts["added"] += int(added) if added != "-" else 0
                counts["deleted"] += int(deleted) if deleted != "-" else 0
    except (OSError, subprocess.SubprocessError):
        return {}
    return stats


def _workspace_diff_path(root: Path, rel: str) -> Path:
    path = Path(rel)
    if path.anchor or ".." in path.parts:
        raise ValueError("--file must be a relative path within the thread workspace")
    parent = root
    for part in path.parts[:-1]:
        parent /= part
        if parent.is_symlink() and not parent.resolve().is_relative_to(root):
            raise ValueError("--file must be a relative path within the thread workspace")
    return root / path


def cmd_diff(args: argparse.Namespace) -> int:
    info = resolve_thread(args.thread, codex_home=args.codex_home)
    cwd = info["cwd"]
    file = args.file
    root = Path(cwd).resolve()
    if file:
        file = os.path.normpath(file)
        file_posix = Path(file).as_posix()
        requested_path = _workspace_diff_path(root, file)
    else:
        file_posix = None

    limit = 16000 if file else 32000
    parts = []
    for extra in ([], ["--cached"]):
        parts.append(subprocess.check_output(
            ["git", "--literal-pathspecs", "-C", cwd, "diff", *extra, "--relative", "--no-ext-diff", "--no-color", "--", *([file_posix] if file_posix else [])],
            stderr=subprocess.PIPE, timeout=5, text=True, encoding="utf-8", errors="replace",
        ))
    remaining = limit - sum(map(len, parts))
    truncated = remaining < 0
    if remaining >= 0:
        untracked = subprocess.check_output(
            ["git", "--literal-pathspecs", "-C", cwd, "ls-files", "--others", "--exclude-standard", "-z", "--", *([file_posix] if file_posix else [])],
            stderr=subprocess.PIPE, timeout=5, text=True, encoding="utf-8", errors="replace",
        ).split("\0")
        for rel in filter(None, untracked):
            rel_posix = Path(rel).as_posix()
            if file_posix and rel_posix != file_posix:
                continue
            try:
                raw_target = requested_path if file else _workspace_diff_path(root, rel)
                if raw_target.is_symlink():
                    entry = f"new symlink: {rel} -> {os.readlink(raw_target)}\n"
                else:
                    target = raw_target.resolve()
                    if not target.is_relative_to(root) or not target.is_file():
                        continue
                    if remaining == 0:
                        truncated = True
                        break
                    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                    chunks = [f"new file: {rel}\n"]
                    length = len(chunks[0])
                    with target.open("rb") as fh:
                        while True:
                            data = fh.read(8192)
                            if b"\x00" in data:
                                chunks = [f"new binary file: {rel}\n"]
                                break
                            text = decoder.decode(data, final=not data)
                            chunks.append(text)
                            length += len(text)
                            if not data or length > remaining:
                                chunks.append("\n")
                                break
                    entry = "".join(chunks)
            except (OSError, ValueError, RuntimeError):
                continue
            parts.append(entry[:remaining])
            if len(entry) > remaining:
                truncated = True
                break
            remaining -= len(entry)
    diff = "".join(parts)
    emit({"thread_id": info["thread_id"], "cwd": cwd, "file": file,
          "diff": diff[:limit], "truncated": truncated or len(diff) > limit}, args.json)
    return 0


def _parse_new_lines(
    buf: str,
    state: Dict[str, Any],
) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Consume complete JSONL lines from buf; return (remaining_partial, terminal_result_or_None)."""
    while "\n" in buf:
        line, buf = buf.split("\n", 1)
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        t = obj.get("type")
        p = obj.get("payload")
        if not isinstance(p, dict):
            continue

        if t == "response_item":
            pt = p.get("type")
            if pt == "message" and p.get("role") == "assistant":
                txt = extract_assistant_text(p)
                if txt:
                    state["last_assistant_text"] = txt
            elif pt in ("custom_tool_call", "function_call"):
                state["tool_calls"] += 1
        elif t == "event_msg":
            pt = p.get("type")
            event_turn_id = p.get("turn_id")
            ignored = state.get("ignore_turn_id")
            expected = state.get("expected_turn_id")
            if pt == "task_started":
                if expected:
                    continue
                if state.get("require_task_started"):
                    if not state["saw_task_started"] and (not ignored or event_turn_id != ignored):
                        state.update(saw_task_started=True, turn_id=event_turn_id, last_assistant_text="", tool_calls=0)
                    continue
                if ignored and event_turn_id == ignored:
                    continue
                state["saw_task_started"] = True
                state["turn_id"] = event_turn_id or state["turn_id"]
                continue
            if pt in ("task_complete", "turn_aborted"):
                if ignored and event_turn_id == ignored:
                    state.update(last_assistant_text="", tool_calls=0)
                    continue
                if state.get("require_task_started") and not state["saw_task_started"]:
                    state.update(last_assistant_text="", tool_calls=0)
                    continue
                locked_turn = expected or (state["turn_id"] if state.get("require_task_started") else None)
                if locked_turn and event_turn_id and locked_turn != event_turn_id:
                    continue
            if pt == "agent_message" and isinstance(p.get("message"), str) and p["message"]:
                state["last_assistant_text"] = p["message"]
            elif pt == "task_complete":
                reply = p.get("last_agent_message") or state["last_assistant_text"] or ""
                return buf, {
                    "status": "completed",
                    "turn_id": p.get("turn_id") or state["turn_id"],
                    "duration_ms": p.get("duration_ms"),
                    "reply": reply,
                    "tool_calls": state["tool_calls"],
                }
            elif pt == "turn_aborted":
                return buf, {
                    "status": "aborted",
                    "turn_id": p.get("turn_id") or state["turn_id"],
                    "reason": p.get("reason") or "unknown",
                    "duration_ms": p.get("duration_ms"),
                    "reply": state["last_assistant_text"],
                    "tool_calls": state["tool_calls"],
                }
    return buf, None


def _open_inotify(path: str) -> int:
    libc = ctypes.CDLL(None, use_errno=True)
    libc.inotify_init1.argtypes = [ctypes.c_int]
    libc.inotify_init1.restype = ctypes.c_int
    libc.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
    libc.inotify_add_watch.restype = ctypes.c_int
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1 failed")
    if libc.inotify_add_watch(fd, os.fsencode(path), 0x2 | 0x8 | 0x400 | 0x800) < 0:
        error = ctypes.get_errno()
        os.close(fd)
        raise OSError(error, "inotify_add_watch failed", path)
    return fd


class _RolloutWatcher:
    def __init__(self, path: str, fd: int):
        self.mode = "poll"
        self.kq = None
        self.inotify_fd = None
        if sys.platform.startswith("linux"):
            try:
                self.inotify_fd = _open_inotify(path)
                self.poller = select.poll()
                self.poller.register(self.inotify_fd, select.POLLIN)
                self.mode = "inotify"
            except (OSError, AttributeError, TypeError):
                self.close()
        elif sys.platform != "win32" and hasattr(select, "kqueue"):
            self.kq = select.kqueue()
            flags = select.KQ_NOTE_WRITE | select.KQ_NOTE_EXTEND | select.KQ_NOTE_ATTRIB | select.KQ_NOTE_RENAME | select.KQ_NOTE_DELETE
            self.kq.control([select.kevent(fd, filter=select.KQ_FILTER_VNODE,
                flags=select.KQ_EV_ADD | select.KQ_EV_ENABLE | select.KQ_EV_CLEAR, fflags=flags)], 0, 0)
            self.mode = "kqueue"

    def wait(self, timeout: float) -> bool:
        if self.mode == "kqueue":
            events = self.kq.control(None, 1, timeout)
            return bool(events and events[0].fflags & (select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME))
        if self.mode == "inotify":
            if not self.poller.poll(max(1, int(timeout * 1000))):
                return False
            events = os.read(self.inotify_fd, 65536)
            offset = 0
            rotated = False
            while offset + 16 <= len(events):
                _, mask, _, name_size = struct.unpack_from("iIII", events, offset)
                rotated = rotated or bool(mask & (0x400 | 0x800))
                offset += 16 + name_size
            return rotated
        time.sleep(min(0.25, timeout))
        return False

    def close(self) -> None:
        if self.kq is not None:
            self.kq.close()
            self.kq = None
        if self.inotify_fd is not None:
            os.close(self.inotify_fd)
            self.inotify_fd = None


def watch_rollout(
    rollout_path: str,
    start_offset: int,
    timeout_sec: float = 0.0,
    *,
    require_task_started: bool = False,
    ignore_turn_id: Optional[str] = None,
    expected_turn_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Watch with kqueue/inotify, or an explicit polling fallback."""
    deadline = (time.monotonic() + timeout_sec) if timeout_sec and timeout_sec > 0 else None
    state: Dict[str, Any] = {
        "saw_task_started": bool(expected_turn_id),
        "require_task_started": bool(require_task_started and not expected_turn_id),
        "ignore_turn_id": ignore_turn_id,
        "expected_turn_id": expected_turn_id,
        "turn_id": expected_turn_id,
        "last_assistant_text": "",
        "tool_calls": 0,
    }
    raw_buf = b""
    offset = start_offset

    fd = os.open(rollout_path, os.O_RDONLY)
    watcher = None
    try:
        watcher = _RolloutWatcher(rollout_path, fd)
        os.lseek(fd, offset, os.SEEK_SET)

        def drain() -> Optional[Dict[str, Any]]:
            nonlocal raw_buf, offset
            while True:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                raw_buf += chunk
                while b"\n" in raw_buf:
                    raw_line, raw_buf = raw_buf.split(b"\n", 1)
                    offset += len(raw_line) + 1
                    _, done = _parse_new_lines(raw_line.decode("utf-8", errors="replace") + "\n", state)
                    if done is not None:
                        done["offset"] = offset
                        done["watch_mode"] = watcher.mode
                        return done
            return None

        # Register the watcher before draining so writes cannot be missed.
        done = drain()
        if done is not None:
            return done

        while True:
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return {
                        "status": "timeout",
                        "still_running": True,
                        "saw_task_started": state["saw_task_started"],
                        "require_task_started": bool(state["require_task_started"] and not state["saw_task_started"]),
                        "ignore_turn_id": ignore_turn_id,
                        "turn_id": state["turn_id"],
                        "partial_reply": state["last_assistant_text"],
                        "tool_calls": state["tool_calls"],
                        "offset": offset,
                        "watch_mode": watcher.mode,
                    }
                wait_sec = min(remaining, 30.0)
            else:
                wait_sec = 30.0

            if watcher.wait(wait_sec) and os.path.exists(rollout_path):
                watcher.close()
                os.close(fd)
                fd = os.open(rollout_path, os.O_RDONLY)
                offset = 0
                raw_buf = b""
                watcher = _RolloutWatcher(rollout_path, fd)

            done = drain()
            if done is not None:
                return done
    finally:
        if watcher is not None:
            watcher.close()
        os.close(fd)


def emit(data: Any, as_json: bool) -> None:
    if as_json:
        payload = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
        if hasattr(sys.stdout, "buffer"):
            sys.stdout.flush()
            sys.stdout.buffer.write(payload.encode("utf-8"))
            sys.stdout.buffer.flush()
        else:
            try:
                sys.stdout.write(payload)
            except UnicodeEncodeError:
                sys.stdout.write(json.dumps(data, ensure_ascii=True, indent=2) + "\n")
        return
    if isinstance(data, list):
        if not data:
            print("No Codex threads found.")
            return
        for t in data:
            title = f"  \"{t['thread_name']}\"" if t.get("thread_name") else ""
            runtime_bits = [b for b in (t.get("originator"), t.get("model"), t.get("effort")) if b]
            print(f"{t['thread_id']}  [{t['status']}]{title}  {t['cwd']}  ({' · '.join(runtime_bits)})")
            if t.get("last_reply_preview"):
                print(f"  last: {t['last_reply_preview']}")
    elif isinstance(data, dict):
        for k, v in data.items():
            if k == "reply":
                print(f"\n--- Codex Reply ---\n{v}")
            else:
                print(f"{k}: {v}")


def cmd_threads(args: argparse.Namespace) -> int:
    rows = list_threads(
        codex_home=args.codex_home,
        cwd_filter=args.cwd,
        query=args.query,
        include_all=args.all,
        limit=args.limit,
    )
    emit(rows, args.json)
    return 0


def cmd_archived(args: argparse.Namespace) -> int:
    emit(list_archived_threads(codex_home=args.codex_home, limit=args.limit), args.json)
    return 0


def _safe_unlink(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _win_cmdline_utf16_len(argv: List[str]) -> int:
    return len(subprocess.list2cmdline(argv).encode("utf-16-le")) // 2


def _make_stdin_file(input_text: str):
    if os.name == "nt" and hasattr(os, "O_TEMPORARY"):
        tmp_dir = tempfile.gettempdir()
        flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0) | os.O_TEMPORARY
        for _ in range(32):
            path = os.path.join(tmp_dir, f"codex-exec-{os.getpid()}-{os.urandom(8).hex()}.stdin")
            try:
                fd = os.open(path, flags, 0o600)
                break
            except FileExistsError:
                continue
        else:
            raise FileExistsError("Could not allocate temporary stdin file")
        fh = os.fdopen(fd, "w+b")
    else:
        fh = tempfile.TemporaryFile(mode="w+b", prefix="codex-exec-", suffix=".stdin")
    try:
        fh.write(input_text.encode("utf-8"))
        fh.flush()
        fh.seek(0)
        return fh
    except Exception:
        fh.close()
        raise


def _spawn_exec(cmd: List[str], *, cwd: Optional[str], input_text: Optional[str], stdout, stderr):
    in_f = _make_stdin_file(input_text) if input_text is not None else None
    try:
        return subprocess.Popen(
            cmd, cwd=cwd, stdin=in_f if in_f is not None else subprocess.DEVNULL,
            stdout=stdout, stderr=stderr,
            **({"creationflags": 0x200} if sys.platform == "win32" else {"start_new_session": True}),
        )
    finally:
        if in_f is not None:
            in_f.close()


def _run_exec_command(
    cmd: List[str],
    *,
    cwd: Optional[str] = None,
    timeout: float = 0.0,
    input_text: Optional[str] = None,
) -> Tuple[bool, Optional[int], str, str, Optional[int]]:
    """Run codex exec without ever killing it on timeout; positive timeout detaches cleanly."""
    if not timeout or timeout <= 0:
        proc = subprocess.run(cmd, cwd=cwd, input=input_text, capture_output=True, text=True, encoding="utf-8", errors="replace")
        return False, proc.returncode, proc.stdout, proc.stderr, None

    out_f = tempfile.NamedTemporaryFile(prefix="codex-exec-", suffix=".jsonl", delete=False)
    err_f = tempfile.NamedTemporaryFile(prefix="codex-exec-", suffix=".stderr.log", delete=False)
    out_path, err_path = out_f.name, err_f.name
    try:
        proc = _spawn_exec(cmd, cwd=cwd, input_text=input_text, stdout=out_f, stderr=err_f)
    finally:
        out_f.close()
        err_f.close()

    def _read_text(path: str) -> str:
        try:
            return Path(path).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""

    try:
        rc = proc.wait(timeout=timeout)
        stdout_text, stderr_text = _read_text(out_path), _read_text(err_path)
        _safe_unlink(out_path)
        _safe_unlink(err_path)
        return False, rc, stdout_text, stderr_text, proc.pid
    except subprocess.TimeoutExpired:
        # Never kill Codex on timeout; keep it running detached and return partial progress for check-in.
        stdout_text, stderr_text = _read_text(out_path), _read_text(err_path)
        if os.name != "nt":
            _safe_unlink(out_path)
            _safe_unlink(err_path)
        return True, None, stdout_text, stderr_text, proc.pid


def load_board_prefs() -> Dict[str, Any]:
    """Read shared agy-codex-bridge board preferences (default_model / default_effort) when available."""
    env_dir = os.environ.get("CODEX_BOARD_DATA_DIR")
    if env_dir is not None:
        candidates = [Path(env_dir).expanduser() / "prefs.json"] if env_dir.strip() else []
    else:
        home = Path.home()
        candidates = [
            home / ".gemini" / "antigravity" / "plugin_data" / "agy-codex-bridge" / "prefs.json",
            home / ".gemini" / "antigravity-cli" / "plugin_data" / "agy-codex-bridge" / "prefs.json",
            home / ".gemini" / "config" / "plugin-data" / "agy-codex-bridge" / "prefs.json",
        ]
    chosen: Optional[Path] = None
    newest_mtime = -1.0
    for path in candidates:
        try:
            st = path.stat()
        except OSError:
            continue
        if st.st_mtime > newest_mtime:
            newest_mtime = st.st_mtime
            chosen = path
    if not chosen:
        return {}
    try:
        data = json.loads(chosen.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: Dict[str, Any] = {}
    raw_model = data.get("default_model")
    if isinstance(raw_model, str):
        cleaned = raw_model.replace("\r", "").replace("\n", "").replace("\0", "").strip()[:120]
        if cleaned:
            out["default_model"] = cleaned
    raw_effort = data.get("default_effort")
    if isinstance(raw_effort, str):
        norm = raw_effort.strip().lower()
        if norm in VALID_EFFORTS:
            out["default_effort"] = norm
    return out


def _is_effort_supported(effort: str, model_slug: Optional[str], codex_home: Optional[str]) -> bool:
    if effort not in VALID_EFFORTS:
        return False
    if not model_slug:
        return True
    base = Path(codex_home).expanduser() if codex_home else Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex")).expanduser()
    cache_path = base / "models_cache.json"
    try:
        parsed = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return True
    items = parsed.get("models") if isinstance(parsed, dict) else parsed
    if not isinstance(items, list):
        return True
    for item in items:
        if not isinstance(item, dict):
            continue
        slug = item.get("slug") or item.get("id") or item.get("model")
        if not isinstance(slug, str) or slug.strip() != model_slug:
            continue
        levels = item.get("supported_reasoning_levels") or item.get("supported_efforts")
        if not isinstance(levels, list) or not levels:
            return True
        allowed = set()
        for lvl in levels:
            val = lvl if isinstance(lvl, str) else (lvl.get("effort") or lvl.get("level") if isinstance(lvl, dict) else None)
            if isinstance(val, str) and val.strip().lower() in VALID_EFFORTS:
                allowed.add(val.strip().lower())
        return not allowed or effort in allowed
    return True


def cmd_new(args: argparse.Namespace) -> int:
    """Start a brand-new persistent Codex session via `codex exec --json` and return its thread_id + reply."""
    codex_bin = find_codex_bin()
    if not codex_bin:
        print("Error: codex binary not found. Set CODEX_BIN or install Codex CLI.", file=sys.stderr)
        return 1

    if args.message_file:
        message = Path(args.message_file).read_text(encoding="utf-8")
    elif args.message:
        message = args.message
    else:
        print("Error: --message or --message-file is required.", file=sys.stderr)
        return 1

    if not args.no_prefix:
        message = f"[From Antigravity Gemini]\n{message}"

    target_cwd = os.path.abspath(args.cwd or os.getcwd())
    cmd = codex_command(codex_bin, ["exec", "--json", "--skip-git-repo-check", "-C", target_cwd, "-s", args.sandbox])
    board_prefs = load_board_prefs()
    effective_model = args.model or board_prefs.get("default_model") or None
    effective_effort = getattr(args, "effort", None)
    if not effective_effort and board_prefs.get("default_effort"):
        cand_effort = board_prefs["default_effort"]
        if _is_effort_supported(cand_effort, effective_model, getattr(args, "codex_home", None)):
            effective_effort = cand_effort
    if effective_model:
        cmd.extend(["-m", effective_model])
    if effective_effort:
        cmd.extend(["-c", f'model_reasoning_effort="{effective_effort}"'])
    if args.worktree:
        cmd.append("--worktree")
    cmd.append("-")

    timed_out, rc, stdout_text, stderr_text, pid = _run_exec_command(cmd, timeout=args.timeout, input_text=message)
    thread_id, reply = _parse_exec_jsonl_output(stdout_text)
    actual_cwd = None
    if thread_id:
        try:
            info = resolve_thread(thread_id, codex_home=args.codex_home, cwd=target_cwd, allow_global_fallback=True)
        except (FileNotFoundError, ValueError):
            pass
        else:
            if info["thread_id"] == thread_id and info["cwd"] and os.path.isdir(info["cwd"]):
                actual_cwd = info["cwd"]
    result: Dict[str, Any] = {"thread_id": thread_id, "cwd": actual_cwd or target_cwd}
    if args.worktree and (not actual_cwd or os.path.realpath(actual_cwd) == os.path.realpath(target_cwd)):
        result["verify_cwd_note"] = "Worktree cwd not yet resolved; re-verify with status --thread <id> --verify-cwd once created."
    elif args.verify_cwd:
        result["git_status"] = git_status_short(result["cwd"])
    if timed_out:
        result.update({
            "status": "timeout",
            "still_running": True,
            "pid": pid,
            "partial_reply": reply,
            "hint": "Codex is still running (NOT killed). Run status/timeline to inspect progress, or watch to continue waiting.",
        })
        emit(result, args.json)
        return 124

    result.update({
        "status": "completed" if rc == 0 else "failed",
        "returncode": rc,
        "reply": reply,
    })
    if rc != 0 and stderr_text.strip():
        result["stderr"] = stderr_text.strip()[:800]
    emit(result, args.json)
    return 0 if rc == 0 else (rc if rc is not None else 1)


def _strip_md_preview(text: str) -> str:
    clean = text.replace("\n", " ")
    for token in ("**", "__", "```", "`", "## ", "### ", "# "):
        clean = clean.replace(token, "")
    return " ".join(clean.split())[:140]


_EXT_BLOCK_RE = re.compile(
    r"\[external_agent_tool_call:\s*([^\]]+)\](.*?)\[/external_agent_tool_call\]"
    r"|\[external_agent_tool_result\](.*?)\[/external_agent_tool_result\]",
    re.DOTALL,
)
_EXT_FIELD_KEYS = ("description", "command", "file", "file_path", "path", "input")


def _extract_read_filename(tokens: List[str]) -> str:
    if not tokens:
        return ""
    cmd = os.path.basename(tokens[0])
    args = tokens[1:]
    if cmd == "cat":
        for tok in args:
            if not tok.startswith("-"):
                return os.path.basename(tok.rstrip("/")) or tok
        return ""
    if cmd in ("head", "tail"):
        skip_next = False
        for tok in args:
            if skip_next:
                skip_next = False
                continue
            if tok in ("-n", "-c", "--lines", "--bytes"):
                skip_next = True
                continue
            if not tok.startswith("-"):
                return os.path.basename(tok.rstrip("/")) or tok
        return ""
    if cmd == "sed":
        skip_next = False
        saw_expr = False
        positional: List[str] = []
        for tok in args:
            if skip_next:
                skip_next = False
                continue
            if tok in ("-e", "-f", "--expression", "--file"):
                saw_expr = True
                skip_next = True
                continue
            if not tok.startswith("-"):
                positional.append(tok)
        target = positional[0] if (saw_expr and positional) else (positional[1] if len(positional) >= 2 else "")
        return os.path.basename(target.rstrip("/")) if target else ""
    if cmd == "rg":
        if "--files" in args:
            return ""
        skip_next = False
        saw_pat = False
        positional = []
        for tok in args:
            if skip_next:
                skip_next = False
                continue
            if tok in ("-e", "--regexp", "-f", "--file"):
                saw_pat = True
                skip_next = True
                continue
            if tok in ("-g", "--glob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "-m", "--max-count", "--pre"):
                skip_next = True
                continue
            if not tok.startswith("-"):
                positional.append(tok)
        target = positional[0] if (saw_pat and positional) else (positional[1] if len(positional) >= 2 else "")
        if not target or target in (".", ".."):
            return ""
        return os.path.basename(target.rstrip("/")) or target
    return ""


def _summarize_shell_cmd(cmd: str) -> str:
    one_line = " ".join(cmd.strip().split())
    if not one_line:
        return "运行命令"
    check = re.sub(r"^cd\s+[^&;]+\s*&&\s*", "", one_line)
    if "&&" not in check and ";" not in check and ">" not in check:
        head_seg = check.split("|", 1)[0].strip()
        try:
            tokens = shlex.split(head_seg)
        except ValueError:
            tokens = head_seg.split()
        fname = _extract_read_filename(tokens)
        if fname:
            return f"查看 {fname}"
    return f"运行 {one_line[:110]}"


def _extract_patch_paths(text: str) -> List[str]:
    return [path.strip().strip("\"'") for path in re.findall(
        r"\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s*([^\r\n\\]+)", text
    )]


def _extract_patch_filename(text: str) -> str:
    paths = _extract_patch_paths(text)
    return (os.path.basename(paths[0].rstrip("/")) or paths[0]) if paths else ""


def _extract_embedded_cmd(text: str) -> str:
    for marker in ('cmd:"', "cmd:'", '"cmd": "', '"cmd":"', '"command": "', '"command":"'):
        idx = text.find(marker)
        if idx < 0:
            continue
        quote = marker[-1]
        i = idx + len(marker)
        chars: List[str] = []
        while i < len(text):
            ch = text[i]
            if ch == "\\" and i + 1 < len(text):
                nxt = text[i + 1]
                chars.append("\n" if nxt == "n" else ("\t" if nxt == "t" else nxt))
                i += 2
                continue
            if ch == quote:
                break
            chars.append(ch)
            i += 1
        return "".join(chars)
    return ""


def summarize_tool_call(name: str, raw_input: Any) -> str:
    parsed: Optional[Dict[str, Any]] = raw_input if isinstance(raw_input, dict) else None
    text = json.dumps(raw_input, ensure_ascii=False) if parsed is not None else str(raw_input or "").strip()
    if parsed is None and text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                parsed = obj
        except Exception:
            parsed = None

    lname = (name or "").strip().lower()
    if lname == "update_plan" or lname.endswith("update_plan"):
        return "更新计划进度"
    if lname == "write_stdin":
        return "读取终端输出"
    if lname == "apply_patch":
        patch_text = (parsed.get("patch") or parsed.get("input") or text) if parsed else text
        fname = _extract_patch_filename(str(patch_text))
        return f"修改 {fname}" if fname else "修改代码"
    if lname in ("exec_command", "shell_command", "shell", "bash"):
        cmd = (parsed.get("cmd") or parsed.get("command") or "") if parsed else (_extract_embedded_cmd(text) or text)
        return _summarize_shell_cmd(str(cmd)) if cmd else "运行命令"

    if "*** Update File:" in text or "*** Add File:" in text or "*** Delete File:" in text:
        fname = _extract_patch_filename(text)
        return f"修改 {fname}" if fname else "修改代码"

    embedded_cmd = _extract_embedded_cmd(text)
    if embedded_cmd:
        return _summarize_shell_cmd(embedded_cmd)
    if "write_stdin" in text:
        return "读取终端输出"
    if "update_plan" in text:
        return "更新计划进度"
    if "apply_patch" in text:
        return "修改代码"

    if not text or text == "{}":
        return name
    if parsed:
        label = parsed.get("title") or parsed.get("description")
        if isinstance(label, str) and label.strip():
            return f"{name}: {label.strip()[:100]}"
    return f"{name}: {text[:100].replace(chr(10), ' ')}"


def _parse_external_tool_call(tool_name: str, body: str) -> Tuple[str, str]:
    fields: Dict[str, List[str]] = {}
    current_key: Optional[str] = None
    for line in body.splitlines():
        matched_key = None
        if not line.startswith((" ", "\t")) and ":" in line:
            k, v = line.split(":", 1)
            if k.strip() in _EXT_FIELD_KEYS:
                matched_key = k.strip()
                current_key = matched_key
                fields.setdefault(matched_key, []).append(v.lstrip())
        if matched_key is None and current_key is not None:
            fields[current_key].append(line)

    parsed_fields = {k: "\n".join(v).strip() for k, v in fields.items()}
    lname = tool_name.lower()
    desc = parsed_fields.get("description", "").splitlines()[0].strip() if parsed_fields.get("description") else ""
    cmd = parsed_fields.get("command", "")
    fpath = parsed_fields.get("file") or parsed_fields.get("file_path") or parsed_fields.get("path") or ""
    inp = parsed_fields.get("input", "")

    if lname == "update_plan" or lname.endswith("update_plan"):
        title = "更新计划进度"
    elif tool_name in ("Read", "View") and fpath:
        title = f"查看 {os.path.basename(fpath.rstrip('/')) or fpath}"
    elif tool_name in ("Edit", "Write", "MultiEdit") and fpath:
        title = f"修改 {os.path.basename(fpath.rstrip('/')) or fpath}"
    elif desc:
        title = f"运行 {desc[:110]}"
    elif cmd:
        title = _summarize_shell_cmd(cmd)
    elif fpath:
        title = f"查看 {os.path.basename(fpath.rstrip('/')) or fpath}"
    else:
        title = tool_name

    detail = (cmd or inp or fpath or body).strip()[:600]
    return title, detail


def _extract_tool_output_text(raw_output: Any) -> str:
    if isinstance(raw_output, str):
        return raw_output.strip()
    if isinstance(raw_output, list):
        parts: List[str] = []
        for entry in raw_output:
            if isinstance(entry, dict) and isinstance(entry.get("text"), str):
                parts.append(entry["text"])
            elif entry is not None:
                parts.append(str(entry))
        return "\n".join(parts).strip()
    if isinstance(raw_output, dict):
        val = raw_output.get("output") or raw_output.get("text")
        return str(val).strip() if val is not None else json.dumps(raw_output, ensure_ascii=False).strip()
    return str(raw_output or "").strip()


def _find_preceding_tool(items: List[Dict[str, Any]], require_empty_output: bool = True) -> Optional[Dict[str, Any]]:
    for item in reversed(items):
        kind = item.get("kind")
        if kind in ("user", "turn_done", "aborted"):
            break
        if kind == "tool":
            if not require_empty_output or not item.get("output"):
                return item
    return None


def _format_tool_detail(raw_input: Any) -> str:
    if raw_input is None:
        return ""
    if isinstance(raw_input, str):
        return raw_input.strip()[:600]
    return json.dumps(raw_input, ensure_ascii=False)[:600]


def _classify_user_message(raw_text: str) -> Tuple[str, str]:
    """Return (sender, clean_text) where sender is 'gemini' | 'board' | 'user'."""
    text = raw_text.strip()
    if text.startswith("[From Antigravity Gemini]"):
        return "gemini", text[len("[From Antigravity Gemini]"):].strip()
    if text.startswith("[From Antigravity Codex Board]"):
        return "board", text[len("[From Antigravity Codex Board]"):].strip()
    return "user", text


def is_failed_tool_output(raw_output: Any, exit_code=None) -> bool:
    """Prefer execution metadata over words or JSON printed by the command."""
    if exit_code is None and isinstance(raw_output, dict):
        exit_code = raw_output.get("exit_code")
    if exit_code is not None:
        return str(exit_code) != "0"
    output = _extract_tool_output_text(raw_output)
    # Execution wrappers put status on its own line, ahead of command output.
    if re.search(r"(?im)^\s*(?:(?:Exit code[: ]+|(?:Command|Process) exited with code\s+)0\s*$|"
                 r"Script completed\b|Wall time[^\n]*\bScript completed\b)|\b0 failures\b", output):
        return False
    return bool(re.search(r"(?im)^\s*(?:(?:Exit code[: ]+|(?:Command|Process) exited with code\s+)[1-9]\d*\s*$|"
                          r"Script failed\b|Traceback\b|FAILED\b)", output))


def detect_shadow_guard(events, role_or_scope=None) -> Optional[Dict[str, Any]]:
    """Inspect the latest turn using rollout events or tool timeline entries only."""
    scope = role_or_scope if isinstance(role_or_scope, dict) else {"role": role_or_scope}
    read_only = scope.get("read_only") is True or str(
        scope.get("role") or scope.get("agent_role") or ""
    ).lower() in ("research", "review")
    allowed = scope.get("allowed_files") or []
    cwd = scope.get("cwd") or ""
    records = []
    for event in events:
        p = event.get("payload", event)
        if not isinstance(p, dict):
            continue
        if event.get("type") == "session_meta":
            cwd = cwd or p.get("cwd") or ""
            continue
        if p.get("kind") == "tool" or p.get("type") == "tool" or ("name" in p and "output" in p and "type" not in p):
            p = {**p, "type": "function_call", "input": p.get("input") or p.get("detail")}
        records.append(p)
        if p.get("type") == "message" and p.get("role") == "assistant":
            for block in _EXT_BLOCK_RE.finditer(extract_assistant_text(p)):
                records.append({"type": "function_call", "name": block.group(1).strip(), "input": block.group(2)}
                               if block.group(1) else {"type": "function_call_output", "output": block.group(3)})

    allowed_paths = {os.path.normpath(os.path.join(cwd, os.path.expanduser(path))) for path in allowed}
    violations = []
    failures = 0
    commentary_count = 0
    calls = {}
    completed_ids = set()
    last_command = ""
    last_failure = ""
    for p in records:
        pt = p.get("type")
        if pt == "task_started":
            violations = []
            failures = commentary_count = 0
            calls.clear()
            completed_ids.clear()
            last_command = last_failure = ""
            continue
        if pt == "message" and p.get("phase") == "commentary":
            commentary_count += 1
            if commentary_count > 2:
                failures = 0
        is_call = pt in ("custom_tool_call", "function_call")
        if is_call:
            name = str(p.get("name") or "")
            raw = p.get("input") or p.get("arguments") or ""
            parsed = raw if isinstance(raw, dict) else {}
            text = json.dumps(raw, ensure_ascii=False) if parsed else str(raw)
            if isinstance(raw, str) and raw.lstrip().startswith("{"):
                try:
                    value = json.loads(raw)
                    parsed = value if isinstance(value, dict) else {}
                except json.JSONDecodeError:
                    pass
            last_command = str(parsed.get("cmd") or parsed.get("command") or _extract_embedded_cmd(text) or text or name)
            calls[p.get("call_id")] = last_command
            if read_only or allowed_paths:
                paths = _extract_patch_paths(text)
                shell_command = parsed.get("cmd") or parsed.get("command") or _extract_embedded_cmd(text)
                if not shell_command and name.lower().split("__")[-1] in ("bash", "shell", "shell_command", "exec_command"):
                    external_command = re.search(r"(?m)^command:\s*(.*(?:\n[ \t]+.*)*)", text)
                    shell_command = external_command.group(1) if external_command else last_command
                if shell_command:
                    # Keep quotes so a search pattern containing '>' stays a word.
                    lexer = shlex.shlex(str(shell_command), posix=False, punctuation_chars=";&|<>\n")
                    lexer.whitespace = " \t\r"
                    lexer.whitespace_split = True
                    try:
                        tokens = list(lexer)
                    except ValueError:
                        tokens = []
                    command = ""
                    for index, token in enumerate(tokens):
                        if all(char in ";&|\n" for char in token):
                            command = ""
                        elif token in (">", ">>") and index + 1 < len(tokens):
                            target = tokens[index + 1].strip("\"'")
                            if target != os.devnull:
                                paths.append(target)
                        elif not command:
                            command = os.path.basename(token.strip("\"'"))
                        elif command == "rm" and not token.startswith("-"):
                            paths.append(token.strip("\"'"))
                if name.lower().split("__")[-1] in ("write", "edit", "multiedit", "write_file", "edit_file"):
                    target = parsed.get("file_path") or parsed.get("path") or parsed.get("file")
                    if target:
                        paths.append(str(target))
                    elif not parsed:
                        paths.extend(re.findall(r"(?m)^(?:file_path|path|file):\s*(.+)$", text))
                for path in paths:
                    path = path.strip().strip("\"'")
                    normalized = os.path.normpath(os.path.join(cwd, os.path.expanduser(path)))
                    if read_only or normalized not in allowed_paths:
                        violations.append(path)
        if pt not in ("custom_tool_call_output", "function_call_output") and not (is_call and "output" in p):
            continue
        cid = p.get("call_id")
        if cid and cid in completed_ids:
            continue
        if cid:
            completed_ids.add(cid)
        raw_output = p.get("output")
        output = _extract_tool_output_text(raw_output)
        failed = is_failed_tool_output(raw_output, p.get("exit_code"))
        failures = failures + 1 if failed else 0
        commentary_count = 0
        if failed:
            command = calls.get(cid, last_command)
            last_failure = " ".join((command + " " + output).split())[:240]
    if violations:
        files = list(dict.fromkeys(violations))
        return {"level": "danger", "kind": "scope_violation", "files": files,
                "title": "越界修改警告", "detail": "检测到修改范围外的文件：" + ", ".join(files)}
    if failures >= 3:
        return {"level": "danger", "kind": "doom_loop", "count": failures,
                "title": "疑似连续报错死循环", "detail": f"本轮最近连续 {failures} 次命令失败：{last_failure}"}
    return None


def _assistant_last_boundary_sub(txt: str, phase: str) -> Optional[int]:
    """Return the sub-index of the last non-work item emitted for an assistant message, or None."""
    if phase == "commentary" or not txt:
        return None
    if "[external_agent_tool_" not in txt:
        return 0
    sub = 0
    last_non_work: Optional[int] = None
    pos = 0
    for m in _EXT_BLOCK_RE.finditer(txt):
        if txt[pos:m.start()].strip():
            last_non_work = sub
            sub += 1
        if m.group(1) is not None:
            sub += 1
        pos = m.end()
    if txt[pos:].strip():
        last_non_work = sub
    return last_non_work


def _recover_timeline_prefix_state(fh, end_offset: int) -> Tuple[Optional[str], str]:
    """Scan backwards before a 2 MiB tail window to recover active (turn_id, boundary_tag)."""
    pos = end_offset
    carry = b""
    boundary_tag: Optional[str] = None
    turn_id: Optional[str] = None
    fallback_turn_id: Optional[str] = None
    chunk_size = 256 * 1024

    while pos > 0 and (boundary_tag is None or turn_id is None):
        read_start = max(0, pos - chunk_size)
        fh.seek(read_start)
        block = fh.read(pos - read_start) + carry
        if read_start > 0:
            nl = block.find(b"\n")
            if nl == -1:
                carry = block
                pos = read_start
                continue
            carry = block[: nl + 1]
            body = block[nl + 1 :]
            body_offset = read_start + nl + 1
        else:
            carry = b""
            body = block
            body_offset = 0

        lines_with_off = []
        off = body_offset
        for raw_line in body.splitlines(keepends=True):
            lines_with_off.append((off, raw_line))
            off += len(raw_line)

        for line_off, raw_line in reversed(lines_with_off):
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped.decode("utf-8", errors="replace"))
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            t = obj.get("type")
            p = obj.get("payload")
            if not isinstance(p, dict):
                continue
            if t == "turn_context":
                if turn_id is None and p.get("turn_id"):
                    turn_id = str(p["turn_id"])
            elif t == "event_msg":
                pt = p.get("type")
                if pt == "task_started":
                    if boundary_tag is None:
                        boundary_tag = str(line_off)
                    if turn_id is None:
                        turn_id = str(p.get("turn_id") or f"turn-{line_off}")
                elif pt in ("task_complete", "turn_aborted"):
                    if boundary_tag is None:
                        boundary_tag = str(line_off)
                    if turn_id is None and fallback_turn_id is not None:
                        turn_id = fallback_turn_id
            elif t == "response_item" and p.get("type") == "message":
                role = p.get("role")
                if role == "user":
                    content = p.get("content")
                    parts = [x.get("text", "") for x in (content or []) if isinstance(x, dict) and x.get("text")]
                    raw_txt = "\n".join(parts).strip()
                    if raw_txt and not raw_txt.startswith("<environment_context") and not raw_txt.startswith("<INSTRUCTIONS"):
                        if boundary_tag is None:
                            boundary_tag = str(line_off)
                        if turn_id is None:
                            if p.get("turn_id"):
                                turn_id = str(p["turn_id"])
                            elif fallback_turn_id is None:
                                fallback_turn_id = f"turn-{line_off}"
                elif role == "assistant":
                    phase = p.get("phase") or "final_answer"
                    bsub = _assistant_last_boundary_sub(extract_assistant_text(p), phase)
                    if bsub is not None and boundary_tag is None:
                        boundary_tag = str(line_off) if bsub == 0 else f"{line_off}-{bsub}"
            if boundary_tag is not None and turn_id is not None:
                break
        pos = read_start

    return (turn_id or fallback_turn_id), (boundary_tag or "0")


def read_thread_timeline(path: str, limit: int = 80, role_or_scope=None) -> Dict[str, Any]:
    """Read structured timeline of the latest turns from a rollout JSONL file."""
    items: List[Dict[str, Any]] = []
    tool_items_by_call_id: Dict[str, Dict[str, Any]] = {}
    status = "idle"
    current_turn_id = None
    turn_start = 0
    boundary_tag = "0"
    turn_started_at = None
    tool_count_in_turn = 0
    last_reply = ""
    last_user = ""
    meta = read_first_meta(path)
    context_usage = None
    guard_events = []

    # Read up to last 2MB so huge multi-hour rollouts stay fast (<40ms)
    max_bytes = 2048 * 1024
    start_offset = 0
    raw_chunk = b""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
                fh.readline()
                start_offset = fh.tell()
                current_turn_id, boundary_tag = _recover_timeline_prefix_state(fh, start_offset)
                fh.seek(start_offset)
            raw_chunk = fh.read()
    except Exception:
        raw_chunk = b""

    cur_line_offset = start_offset
    line_sub_idx = 0

    def start_turn(turn_id=None, anchor_offset: int = 0) -> None:
        nonlocal current_turn_id, turn_start, boundary_tag
        current_turn_id = str(turn_id) if turn_id else f"turn-{anchor_offset}"
        turn_start = len(items)
        boundary_tag = str(anchor_offset)

    def append_item(item: Dict[str, Any], native_id: Optional[str] = None) -> None:
        nonlocal line_sub_idx, boundary_tag
        if current_turn_id is None:
            start_turn(anchor_offset=cur_line_offset)
        sub = line_sub_idx
        line_sub_idx += 1
        item["event_id"] = native_id or (f"off:{cur_line_offset}" if sub == 0 else f"off:{cur_line_offset}:{sub}")
        item["turn_id"] = current_turn_id
        is_work = item["kind"] == "tool" or (item["kind"] == "assistant" and item.get("phase") == "commentary")
        if is_work:
            item["work_group_id"] = f"{current_turn_id}:wg-{boundary_tag}"
        else:
            boundary_tag = str(cur_line_offset) if sub == 0 else f"{cur_line_offset}-{sub}"
        items.append(item)

    def emit_assistant(text: str, ts_val: str, phase_val: str) -> None:
        nonlocal last_reply
        last_reply = text
        append_item({
            "kind": "assistant",
            "sender": "codex",
            "ts": ts_val,
            "title": "",
            "detail": text[:20000],
            "phase": phase_val,
        })

    offset_cursor = start_offset
    for raw_line in raw_chunk.splitlines(keepends=True):
        cur_line_offset = offset_cursor
        offset_cursor += len(raw_line)
        line_sub_idx = 0
        line = raw_line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line.decode("utf-8", errors="replace"))
        except Exception:
            continue
        if not isinstance(obj, dict):
            continue
        guard_events.append(obj)
        ts = obj.get("timestamp") or ""
        t = obj.get("type")
        p = obj.get("payload")
        if not isinstance(p, dict):
            continue
        if t == "turn_context":
            if p.get("turn_id"):
                current_turn_id = str(p["turn_id"])
        elif t == "event_msg":
            pt = p.get("type")
            if pt == "token_count":
                context_usage = parse_context_usage(p, meta)
            elif pt == "task_started":
                status = "running"
                start_turn(p.get("turn_id"), cur_line_offset)
                turn_started_at = p.get("started_at")
                tool_count_in_turn = 0
            elif pt == "task_complete":
                status = "idle"
                if current_turn_id is None:
                    start_turn(p.get("turn_id"), cur_line_offset)
                msg = p.get("last_agent_message") or ""
                if msg:
                    last_reply = msg
                    if not (items and items[-1].get("kind") == "assistant" and items[-1].get("detail") == msg[:20000]):
                        emit_assistant(msg, ts, "final_answer")
                append_item({
                    "kind": "turn_done",
                    "sender": "system",
                    "ts": ts,
                    "title": "",
                    "detail": "",
                    "duration_ms": p.get("duration_ms"),
                })
            elif pt == "turn_aborted":
                status = "aborted"
                reason = p.get("reason") or "unknown"
                if current_turn_id is None:
                    start_turn(p.get("turn_id"), cur_line_offset)
                append_item({"kind": "aborted", "sender": "system", "ts": ts, "title": f"执行中断 ({reason})", "detail": ""})
        elif t == "response_item":
            pt = p.get("type")
            if pt == "message":
                role = p.get("role")
                content = p.get("content")
                if role == "user":
                    parts = [x.get("text", "") for x in (content or []) if isinstance(x, dict) and x.get("text")]
                    raw_txt = "\n".join(parts).strip()
                    if raw_txt and not raw_txt.startswith("<environment_context") and not raw_txt.startswith("<INSTRUCTIONS"):
                        sender, clean_txt = _classify_user_message(raw_txt)
                        last_user = clean_txt
                        # The first user message after task_started belongs to the turn it opened.
                        if current_turn_id is None or len(items) != turn_start:
                            start_turn(p.get("turn_id"), cur_line_offset)
                        elif p.get("turn_id"):
                            current_turn_id = str(p["turn_id"])
                        append_item({"kind": "user", "sender": sender, "ts": ts, "title": "", "detail": clean_txt[:8000]})
                elif role == "assistant":
                    txt = extract_assistant_text(p)
                    if txt:
                        phase = p.get("phase") or "final_answer"
                        if "[external_agent_tool_" in txt:
                            pos = 0
                            for m in _EXT_BLOCK_RE.finditer(txt):
                                prose = txt[pos:m.start()].strip()
                                if prose:
                                    emit_assistant(prose, ts, phase)
                                if m.group(1) is not None:
                                    status = "running"
                                    tool_count_in_turn += 1
                                    t_title, t_detail = _parse_external_tool_call(
                                        m.group(1).strip(), (m.group(2) or "").strip()
                                    )
                                    append_item({
                                        "kind": "tool",
                                        "sender": "tool",
                                        "ts": ts,
                                        "title": t_title,
                                        "detail": t_detail,
                                        "output": "",
                                    })
                                else:
                                    cleaned_out = (m.group(3) or "").strip()[:1200]
                                    if cleaned_out:
                                        target = _find_preceding_tool(items, require_empty_output=True)
                                        if target is not None:
                                            target["output"] = cleaned_out
                                pos = m.end()
                            tail = txt[pos:].strip()
                            if tail:
                                emit_assistant(tail, ts, phase)
                        else:
                            emit_assistant(txt, ts, phase)
            elif pt in ("custom_tool_call", "function_call"):
                status = "running"
                tool_count_in_turn += 1
                raw_arg = p.get("input") or p.get("arguments")
                summary = summarize_tool_call(str(p.get("name") or "tool"), raw_arg)
                cid = p.get("call_id")
                tool_item = {
                    "kind": "tool",
                    "sender": "tool",
                    "ts": ts,
                    "title": summary,
                    "detail": _format_tool_detail(raw_arg),
                    "output": "",
                }
                append_item(tool_item, native_id=f"call:{cid}" if isinstance(cid, str) and cid else None)
                if isinstance(cid, str) and cid:
                    tool_items_by_call_id[cid] = tool_item
            elif pt in ("custom_tool_call_output", "function_call_output"):
                status = "running"
                out_txt = _extract_tool_output_text(p.get("output"))
                if out_txt:
                    cid = p.get("call_id")
                    target = tool_items_by_call_id.get(cid) if isinstance(cid, str) and cid else None
                    if target is None or target.get("output"):
                        target = _find_preceding_tool(items, require_empty_output=True)
                    if target is not None and not target.get("output"):
                        target["output"] = out_txt[:1000]

    idle_seconds = max(0, int(time.time() - os.path.getmtime(path)))
    if status == "running" and str(meta.get("originator") or "").lower() == "codex_exec" and idle_seconds >= 1800:
        status = "stale"
    return {
        "status": status,
        "context_usage": context_usage,
        "idle_seconds": idle_seconds,
        "stalled": status == "running" and idle_seconds >= 90,
        "turn_id": current_turn_id,
        "turn_started_at": turn_started_at,
        "tool_count_in_turn": tool_count_in_turn,
        "last_user": last_user[:500],
        "last_reply": last_reply[:20000],
        "timeline": items[-limit:],
        "guard_alert": detect_shadow_guard(guard_events, role_or_scope if role_or_scope is not None else meta),
    }


def cmd_timeline(args: argparse.Namespace) -> int:
    info = resolve_thread(args.thread, codex_home=args.codex_home, cwd=args.cwd)
    tl = read_thread_timeline(info["rollout_path"], limit=args.limit)
    out = {**info, **tl}
    if args.verify_cwd:
        out["git_status"] = git_status_short(info["cwd"])
        out["git_numstat"] = git_numstat(info["cwd"])
    emit(out, args.json)
    return 0


def cmd_archive(args: argparse.Namespace) -> int:
    codex_bin = find_codex_bin()
    if not codex_bin:
        print("Error: codex binary not found.", file=sys.stderr)
        return 1
    info = resolve_thread(args.thread, codex_home=args.codex_home, cwd=args.cwd, allow_global_fallback=not bool(args.cwd))
    proc = subprocess.run(codex_command(codex_bin, ["archive", info["thread_id"]]), capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = {
        "status": "archived" if proc.returncode == 0 else "archive_failed",
        "thread_id": info["thread_id"],
        "returncode": proc.returncode,
        "stdout": proc.stdout.strip(),
        "stderr": proc.stderr.strip(),
    }
    emit(out, args.json)
    return 0 if proc.returncode == 0 else proc.returncode


def cmd_unarchive(args: argparse.Namespace) -> int:
    codex_bin = find_codex_bin()
    if not codex_bin:
        print("Error: codex binary not found.", file=sys.stderr)
        return 1
    archived = list_archived_threads(codex_home=args.codex_home, limit=0)
    exact = [t for t in archived if t["thread_id"] == args.thread or t["thread_name"] == args.thread]
    matches = exact or [t for t in archived if t["thread_id"].startswith(args.thread)]
    if len(matches) > 1:
        raise ValueError(f"Ambiguous archived thread '{args.thread}' matched {len(matches)} threads")
    thread_id = matches[0]["thread_id"] if matches else args.thread
    proc = subprocess.run(codex_command(codex_bin, ["unarchive", thread_id]), capture_output=True,
                          text=True, encoding="utf-8", errors="replace",
                          env={**os.environ, "CODEX_HOME": os.path.abspath(os.path.expanduser(args.codex_home))})
    emit({
        "status": "unarchived" if proc.returncode == 0 else "unarchive_failed",
        "thread_id": thread_id,
        "returncode": proc.returncode,
        "stdout": proc.stdout.strip(),
        "stderr": proc.stderr.strip(),
    }, args.json)
    return proc.returncode


def _safe_unlink_rollout(rollout_path: Optional[str], codex_home: str) -> bool:
    """Safely delete a verified rollout-*.jsonl file strictly inside sessions/ or archived_sessions/."""
    if not rollout_path:
        return False
    p = Path(rollout_path)
    if p.is_symlink() or not p.is_file():
        return False
    if not (p.name.startswith("rollout-") and p.name.endswith(".jsonl")):
        return False
    base = Path(os.path.realpath(os.path.expanduser(codex_home)))
    real_target = Path(os.path.realpath(str(p)))
    allowed = [base / "sessions", base / "archived_sessions"]
    for root in allowed:
        try:
            real_target.relative_to(root)
        except ValueError:
            continue
        p.unlink(missing_ok=True)
        return True
    return False


def cmd_delete(args: argparse.Namespace) -> int:
    codex_home = os.path.abspath(os.path.expanduser(args.codex_home))
    info = None
    try:
        info = resolve_thread(args.thread, codex_home=codex_home, cwd=args.cwd, allow_global_fallback=not bool(args.cwd))
    except FileNotFoundError:
        archived = list_archived_threads(codex_home=codex_home, limit=0)
        exact = [t for t in archived if t["thread_id"] == args.thread or t["thread_name"] == args.thread]
        matches = exact or [t for t in archived if t["thread_id"].startswith(args.thread)]
        if len(matches) > 1:
            raise ValueError(f"Ambiguous archived thread '{args.thread}' matched {len(matches)} threads")
        if matches:
            info = matches[0]
    thread_id = info["thread_id"] if info else args.thread
    rollout_path = info.get("rollout_path") if info else None

    codex_bin = find_codex_bin()
    cli_stderr = ""
    cli_stdout = ""
    cli_rc = None
    if codex_bin:
        proc = subprocess.run(
            codex_command(codex_bin, ["delete", "--force", thread_id]),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            env={**os.environ, "CODEX_HOME": codex_home},
        )
        cli_rc = proc.returncode
        cli_stdout = proc.stdout.strip()
        cli_stderr = proc.stderr.strip()
        if proc.returncode == 0:
            # Clean up any leftover orphan file if native delete did not remove it.
            if rollout_path and os.path.exists(rollout_path):
                _safe_unlink_rollout(rollout_path, codex_home)
            emit({"status": "deleted", "method": "codex-delete", "thread_id": thread_id, "stdout": cli_stdout}, args.json)
            return 0

    if _safe_unlink_rollout(rollout_path, codex_home):
        emit({
            "status": "deleted",
            "method": "rollout-unlink",
            "thread_id": thread_id,
            "rollout_path": rollout_path,
            "cli_stderr": cli_stderr,
        }, args.json)
        return 0

    emit({
        "status": "delete_failed",
        "thread_id": thread_id,
        "returncode": cli_rc if cli_rc is not None else 1,
        "stdout": cli_stdout,
        "stderr": cli_stderr or f"Session '{thread_id}' not found",
    }, args.json)
    return cli_rc if cli_rc else 1


def cmd_status(args: argparse.Namespace) -> int:
    info = resolve_thread(args.thread, codex_home=args.codex_home, cwd=args.cwd)
    if args.verify_cwd:
        info["git_status"] = git_status_short(info["cwd"])
    emit(info, args.json)
    return 0


def cmd_watch(args: argparse.Namespace) -> int:
    info = resolve_thread(args.thread, codex_home=args.codex_home, cwd=args.cwd)
    offset = args.offset if args.offset is not None else os.path.getsize(info["rollout_path"])
    result = watch_rollout(
        info["rollout_path"],
        start_offset=offset,
        timeout_sec=args.timeout,
        require_task_started=bool(getattr(args, "require_task_started", False)),
        ignore_turn_id=getattr(args, "ignore_turn_id", None),
        expected_turn_id=getattr(args, "turn_id", None),
    )
    refreshed = inspect_rollout(info["rollout_path"]) or info
    resolved_cwd = refreshed["cwd"]
    result["thread_id"] = info["thread_id"]
    result["cwd"] = resolved_cwd
    if args.verify_cwd:
        result["git_status"] = git_status_short(resolved_cwd)
    emit(result, args.json)
    if result["status"] == "completed":
        return 0
    return 124 if result["status"] == "timeout" else 2


def _parse_exec_jsonl_output(stdout: str) -> Tuple[Optional[str], str]:
    thread_id = None
    reply_parts: List[str] = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if ev.get("type") == "thread.started" and ev.get("thread_id"):
            thread_id = ev["thread_id"]
        elif ev.get("type") == "item.completed":
            item = ev.get("item")
            if isinstance(item, dict) and item.get("type") in ("agent_message", "message") and item.get("text"):
                reply_parts.append(item["text"])
    return thread_id, "\n".join(reply_parts).strip()


def _should_use_exec_resume(info: Dict[str, Any]) -> bool:
    """Headless codex_exec threads exit after each turn and have no desktop window consuming queue_1.sqlite."""
    originator = str(info.get("originator") or "").lower()
    return originator == "codex_exec" and info.get("status") != "running"


def _queue_resume_warned(stdout: str, stderr: str) -> bool:
    combined = f"{stdout}\n{stderr}".lower()
    if "warning" in combined and ("resume" in combined or "daemon" in combined or "not running" in combined):
        return True
    if "failed to resume" in combined or "no active session" in combined:
        return True
    return False


def _run_exec_resume(
    codex_bin: str,
    info: Dict[str, Any],
    message: str,
    args: argparse.Namespace,
    start_offset: int,
) -> int:
    if args.cd:
        effective_cwd = os.path.abspath(os.path.expanduser(args.cd))
        if not os.path.isdir(effective_cwd):
            raise ValueError(f"--cd directory does not exist: {effective_cwd}")
    else:
        effective_cwd = info.get("cwd") or ""
        if not effective_cwd or not os.path.isdir(effective_cwd):
            raise ValueError(f"Thread working directory does not exist: {effective_cwd or '(empty)'}; pass --cd <dir> to override.")
    run_cwd = effective_cwd
    sandbox = getattr(args, "sandbox", None) or info.get("sandbox_mode") or "workspace-write"
    cmd_args = [
        "exec",
        "resume",
        "-c",
        f'sandbox_mode="{sandbox}"',
        "--json",
        "--skip-git-repo-check",
    ]
    if getattr(args, "model", None):
        cmd_args.extend(["-m", args.model])
    if getattr(args, "effort", None):
        cmd_args.extend(["-c", f'model_reasoning_effort="{args.effort}"'])
    cmd_args.extend([info["thread_id"], "-"])
    cmd = codex_command(codex_bin, cmd_args)

    if args.no_wait:
        _spawn_exec(cmd, cwd=run_cwd, input_text=message, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        out = {
            "status": "resuming",
            "mode": "exec_resume_detached",
            "thread_id": info["thread_id"],
            "cwd": run_cwd,
            "offset": start_offset,
            "require_task_started": True,
            "ignore_turn_id": info.get("last_turn_id"),
        }
        if args.verify_cwd:
            out["git_status"] = git_status_short(run_cwd)
        emit(out, args.json)
        return 0

    timed_out, rc, stdout_text, stderr_text, pid = _run_exec_command(cmd, cwd=run_cwd, timeout=args.timeout, input_text=message)
    resumed_tid, reply = _parse_exec_jsonl_output(stdout_text)
    if timed_out:
        result: Dict[str, Any] = {
            "status": "timeout",
            "still_running": True,
            "mode": "exec_resume",
            "pid": pid,
            "thread_id": resumed_tid or info["thread_id"],
            "cwd": run_cwd,
            "offset": start_offset,
            "require_task_started": True,
            "ignore_turn_id": info.get("last_turn_id"),
            "partial_reply": reply,
            "hint": "Codex is still running (NOT killed). Run status/timeline to inspect progress, or watch to continue waiting.",
        }
        if args.verify_cwd:
            result["git_status"] = git_status_short(run_cwd)
        emit(result, args.json)
        return 124

    result = {
        "status": "completed" if rc == 0 else "failed",
        "mode": "exec_resume",
        "thread_id": resumed_tid or info["thread_id"],
        "cwd": run_cwd,
        "returncode": rc,
        "reply": reply,
    }
    if rc != 0 and stderr_text.strip():
        result["stderr"] = stderr_text.strip()[:800]
    if args.verify_cwd:
        result["git_status"] = git_status_short(run_cwd)
    emit(result, args.json)
    return 0 if rc == 0 else (rc if rc is not None else 1)


def cmd_send(args: argparse.Namespace) -> int:
    codex_bin = find_codex_bin()
    if not codex_bin:
        print("Error: codex binary not found. Set CODEX_BIN or install Codex CLI >= 0.166.0.", file=sys.stderr)
        return 1

    if args.message_file:
        message = Path(args.message_file).read_text(encoding="utf-8")
    elif args.message:
        message = args.message
    else:
        print("Error: --message or --message-file is required.", file=sys.stderr)
        return 1

    if not args.no_prefix:
        message = f"[From Antigravity Gemini]\n{message}"

    info = resolve_thread(args.thread, codex_home=args.codex_home, cwd=args.cwd, allow_global_fallback=False)
    effective_cwd = os.path.abspath(os.path.expanduser(args.cd)) if args.cd else (info.get("cwd") or "")
    use_exec_resume = _should_use_exec_resume(info)
    if not use_exec_resume and getattr(args, "sandbox", None) == "read-only":
        emit({
            "status": "sandbox_not_enforced",
            "thread_id": info["thread_id"],
            "cwd": effective_cwd,
            "sandbox": "read-only",
            "originator_kind": info.get("originator_kind"),
            "error": "codex queue cannot enforce --sandbox read-only on an active or Desktop session; "
                     "start a fresh `new --sandbox read-only` or wait for the headless read-only thread to become idle.",
        }, args.json)
        return 2
    if args.cd and not os.path.isdir(effective_cwd):
        raise ValueError(f"--cd directory does not exist: {effective_cwd}")
    if not args.cd and (not effective_cwd or not os.path.isdir(effective_cwd)):
        raise ValueError(f"Thread working directory does not exist: {effective_cwd or '(empty)'}; pass --cd <dir> to override.")
    rollout_path = info["rollout_path"]
    # Anchor EOF before enqueueing so fast replies are never missed
    start_offset = os.path.getsize(rollout_path)

    # Headless codex_exec threads have no open desktop window to drain codex queue; resume directly via exec resume
    if use_exec_resume:
        return _run_exec_resume(codex_bin, info, message, args, start_offset)

    cmd = codex_command(codex_bin, ["queue", "--thread", info["thread_id"], "--message", message])
    if args.resume:
        cmd.append("--resume")
    if args.cd:
        cmd.extend(["-C", effective_cwd])

    cmd_utf16_len = _win_cmdline_utf16_len(cmd)
    if sys.platform == "win32" and cmd_utf16_len > WINDOWS_CMDLINE_UTF16_LIMIT:
        emit({
            "status": "message_too_long",
            "thread_id": info["thread_id"],
            "cwd": effective_cwd,
            "length": cmd_utf16_len,
            "limit": WINDOWS_CMDLINE_UTF16_LIMIT,
            "error": "Windows codex queue command line limit exceeded; shorten the message or use headless codex exec/resume (which streams prompts via stdin).",
        }, args.json)
        return 2

    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    except OSError as exc:
        if exc.errno == errno.E2BIG or getattr(exc, "winerror", None) == 206:
            emit({
                "status": "message_too_long",
                "thread_id": info["thread_id"],
                "cwd": effective_cwd,
                "length": cmd_utf16_len,
                "limit": WINDOWS_CMDLINE_UTF16_LIMIT,
                "error": "Windows codex queue command line limit exceeded; shorten the message or use headless codex exec/resume (which streams prompts via stdin).",
            }, args.json)
            return 2
        raise
    if proc.returncode != 0:
        err = {
            "status": "queue_failed",
            "thread_id": info["thread_id"],
            "cwd": effective_cwd,
            "returncode": proc.returncode,
            "stdout": proc.stdout.strip(),
            "stderr": proc.stderr.strip(),
        }
        emit(err, args.json)
        return proc.returncode

    # If --resume warned that no active desktop session resumed the thread, fall back to exec resume instead of stalling
    if args.resume and _queue_resume_warned(proc.stdout, proc.stderr):
        return _run_exec_resume(codex_bin, info, message, args, start_offset)

    if args.no_wait:
        out = {
            "status": "queued",
            "mode": "queue",
            "thread_id": info["thread_id"],
            "cwd": effective_cwd,
            "offset": start_offset,
            "require_task_started": True,
            "ignore_turn_id": info.get("last_turn_id"),
            "queue_output": proc.stdout.strip(),
        }
        if getattr(args, "model", None) or getattr(args, "effort", None):
            out["model_note"] = "Codex Desktop queue uses the thread's active model/effort; switch inside Codex Desktop."
        if args.verify_cwd:
            out["git_status"] = git_status_short(effective_cwd)
        emit(out, args.json)
        return 0

    result = watch_rollout(rollout_path, start_offset=start_offset, timeout_sec=args.timeout,
                           require_task_started=True, ignore_turn_id=info.get("last_turn_id"))
    result["mode"] = "queue"
    result["thread_id"] = info["thread_id"]
    result["cwd"] = effective_cwd
    result["queue_output"] = proc.stdout.strip()
    if getattr(args, "model", None) or getattr(args, "effort", None):
        result["model_note"] = "Codex Desktop queue uses the thread's active model/effort; switch inside Codex Desktop."
    if args.verify_cwd:
        result["git_status"] = git_status_short(effective_cwd)
    emit(result, args.json)
    if result["status"] == "completed":
        return 0
    return 124 if result["status"] == "timeout" else 2


def _arena_git(repo: str, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(["git", "-C", repo, *args], capture_output=True,
                          text=True, encoding="utf-8", errors="replace")
    if check and proc.returncode:
        raise ValueError(f"git {' '.join(args)}: {(proc.stderr or proc.stdout).strip()}")
    return proc


def _arena_worktrees(repo: str) -> Dict[str, str]:
    worktrees = {}
    for record in _arena_git(repo, "worktree", "list", "--porcelain", "-z").stdout.split("\0\0"):
        fields = dict(field.split(" ", 1) for field in record.split("\0") if " " in field)
        if "worktree" in fields:
            worktrees[os.path.realpath(fields["worktree"])] = fields.get("branch", "").removeprefix("refs/heads/")
    return worktrees


def _arena_validate(repo: str, codex_home: str, worktrees: List[str], branches: List[str]) -> Dict[str, str]:
    root = os.path.realpath(os.path.join(os.path.expanduser(codex_home), "worktrees", "arenas"))
    registered = _arena_worktrees(repo)
    for path in worktrees:
        path = os.path.realpath(os.path.expanduser(path))
        if path == root or not path.startswith(root + os.sep) or path == os.path.realpath(repo):
            raise ValueError(f"Arena worktree must be inside {root}: {path}")
        if path in registered and not registered[path].startswith("codex-arena/"):
            raise ValueError(f"Arena worktree branch must start with codex-arena/: {registered[path]}")
    for branch in branches:
        if not branch.startswith("codex-arena/"):
            raise ValueError(f"Arena branch must start with codex-arena/: {branch}")
    return registered


def _arena_cleanup(repo: str, worktrees: List[str], branches: List[str]) -> Tuple[List[str], List[str], List[str]]:
    registered = _arena_worktrees(repo)
    removed_worktrees = []
    errors = []
    for worktree in dict.fromkeys(os.path.realpath(os.path.expanduser(path)) for path in worktrees):
        if worktree in registered:
            try:
                _arena_git(repo, "worktree", "remove", "--force", "--", worktree)
                removed_worktrees.append(worktree)
            except (ValueError, OSError) as exc:
                errors.append(str(exc))
    removed_branches = []
    for branch in dict.fromkeys(branches):
        try:
            if _arena_git(repo, "show-ref", "--verify", "--quiet", f"refs/heads/{branch}", check=False).returncode == 0:
                _arena_git(repo, "branch", "-D", "--", branch)
                removed_branches.append(branch)
        except (ValueError, OSError) as exc:
            errors.append(str(exc))
    return removed_worktrees, removed_branches, errors


def cmd_arena_prep(args: argparse.Namespace) -> int:
    if "/" in args.arena_id or "\\" in args.arena_id:
        raise ValueError("arena-id must be a directory name without path separators")
    repo = os.path.normpath(_arena_git(os.path.abspath(os.path.expanduser(args.cwd)), "rev-parse", "--show-toplevel").stdout.strip())
    head = _arena_git(repo, "rev-parse", "--verify", "HEAD", check=False)
    if head.returncode:
        raise ValueError("arena-prep requires a Git repository with at least one HEAD commit")
    base_sha = head.stdout.strip()
    base_branch = _arena_git(repo, "symbolic-ref", "--quiet", "--short", "HEAD", check=False).stdout.strip() or base_sha
    root = os.path.abspath(os.path.join(os.path.expanduser(args.codex_home), "worktrees", "arenas"))
    safe_id = re.sub(r"[^A-Za-z0-9._-]+", "-", args.arena_id).strip(".-")
    if not safe_id:
        safe_id = "arena-" + hashlib.sha256(args.arena_id.encode("utf-8")).hexdigest()[:12]
    branches = [f"codex-arena/{safe_id}-{side}" for side in ("a", "b")]
    worktrees = [os.path.join(root, f"{safe_id}-{side}") for side in ("a", "b")]
    _arena_validate(repo, args.codex_home, worktrees, branches)
    for branch, worktree in zip(branches, worktrees):
        _arena_git(repo, "check-ref-format", "--branch", branch)
        if os.path.lexists(worktree) or _arena_git(repo, "show-ref", "--verify", "--quiet", f"refs/heads/{branch}", check=False).returncode == 0:
            raise ValueError(f"Arena already exists: {branch} or {worktree}")
    try:
        for branch, worktree in zip(branches, worktrees):
            _arena_git(repo, "worktree", "add", "-b", branch, worktree, base_sha)
    except (ValueError, OSError) as exc:
        _, _, errors = _arena_cleanup(repo, worktrees, branches)
        if errors:
            raise ValueError(f"{exc}; rollback errors: {'; '.join(errors)}") from exc
        raise
    emit({"status": "prepared", "arena_id": args.arena_id, "repo": repo,
          "base_branch": base_branch, "base_sha": base_sha,
          "worktree_a": worktrees[0], "branch_a": branches[0],
          "worktree_b": worktrees[1], "branch_b": branches[1]}, args.json)
    return 0


def cmd_arena_merge(args: argparse.Namespace) -> int:
    repo = os.path.normpath(_arena_git(os.path.abspath(os.path.expanduser(args.repo)), "rev-parse", "--show-toplevel").stdout.strip())
    current_sha = _arena_git(repo, "rev-parse", "HEAD").stdout.strip()
    current_branch = _arena_git(repo, "symbolic-ref", "--quiet", "--short", "HEAD", check=False).stdout.strip() or current_sha
    if args.expected_branch and current_branch != args.expected_branch:
        raise ValueError(f"arena-merge refused: expected branch {args.expected_branch}, found {current_branch}")
    if args.expected_sha and current_sha != args.expected_sha:
        raise ValueError(f"arena-merge refused: expected SHA {args.expected_sha}, found {current_sha}")
    if _arena_git(repo, "status", "--porcelain").stdout:
        raise ValueError("arena-merge refused: main repository has uncommitted changes; commit or stash them first")
    winner = os.path.realpath(os.path.expanduser(args.worktree))
    worktrees = [winner] + ([args.cleanup_worktree] if args.cleanup_worktree else [])
    branches = [args.branch] + ([args.cleanup_branch] if args.cleanup_branch else [])
    registered = _arena_validate(repo, args.codex_home, worktrees, branches)
    if winner == os.path.realpath(repo) or registered.get(winner) != args.branch:
        raise ValueError("Winner must be a separate worktree of this repository checked out on --branch")
    if _arena_git(winner, "status", "--porcelain").stdout:
        _arena_git(winner, "add", "-A")
        _arena_git(winner, "commit", "-m", "chore(arena): snapshot winner changes")
    merge = _arena_git(repo, "merge", "--no-ff", args.branch, "-m", f"Merge codex arena winner ({args.branch})", check=False)
    if merge.returncode:
        conflicts = _arena_git(repo, "diff", "--name-only", "--diff-filter=U", "-z").stdout.rstrip("\0").split("\0")
        if conflicts != [""]:
            _arena_git(repo, "merge", "--abort")
            emit({"status": "conflict", "conflicts": conflicts}, args.json)
            return 2
        raise ValueError((merge.stderr or merge.stdout).strip())
    result = {"status": "merged", "merged_branch": args.branch}
    errors = []
    try:
        _, _, errors = _arena_cleanup(repo, worktrees, branches)
        if errors:
            registered = _arena_worktrees(repo)
            paths = dict.fromkeys(os.path.realpath(os.path.expanduser(path)) for path in worktrees)
            result["remaining_worktrees"] = [path for path in paths if path in registered]
            result["remaining_branches"] = [
                branch for branch in dict.fromkeys(branches)
                if _arena_git(repo, "show-ref", "--verify", "--quiet", f"refs/heads/{branch}", check=False).returncode == 0
            ]
    except (ValueError, OSError) as exc:
        errors.append(str(exc))
    result["cleaned"] = not errors
    if errors:
        result["cleanup_errors"] = errors
    emit(result, args.json)
    return 0


def cmd_arena_discard(args: argparse.Namespace) -> int:
    repo = os.path.normpath(_arena_git(os.path.abspath(os.path.expanduser(args.repo)), "rev-parse", "--show-toplevel").stdout.strip())
    _arena_validate(repo, args.codex_home, args.worktree, args.branch)
    worktrees, branches, errors = _arena_cleanup(repo, args.worktree, args.branch)
    if errors:
        raise ValueError("; ".join(errors))
    emit({"status": "discarded", "removed_worktrees": worktrees, "removed_branches": branches}, args.json)
    return 0


def cmd_doctor(args: argparse.Namespace) -> int:
    codex_bin = find_codex_bin()
    version = "未检测到 Codex 版本"
    version_ok = False
    if codex_bin:
        try:
            proc = subprocess.run(codex_command(codex_bin, ["--version"]), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=5)
            version = (proc.stdout or proc.stderr).strip()
            match = re.search(r"\b(\d+)\.(\d+)\.(\d+)\b", version)
            version_ok = proc.returncode == 0 and bool(match) and tuple(map(int, match.groups())) >= (0, 166, 0)
        except (OSError, subprocess.SubprocessError) as exc:
            version = str(exc)
    home = Path(args.codex_home).expanduser()
    checks = [
        {"name": "codex_binary", "ok": bool(codex_bin), "detail": codex_bin or "未找到 Codex 可执行文件", "fix_hint": "安装 Codex CLI，或将 CODEX_BIN 指向可执行文件。"},
        {"name": "codex_version", "ok": version_ok, "detail": version, "fix_hint": "将 Codex CLI 升级到 0.166.0 或更高版本。"},
        {"name": "codex_home", "ok": home.is_dir(), "detail": str(home), "fix_hint": "检查 CODEX_HOME 是否指向正确的 Codex 配置目录。"},
        {"name": "sessions", "ok": (home / "sessions").is_dir(), "detail": str(home / "sessions"), "fix_hint": "使用 Codex 启动一次会话，或修正 CODEX_HOME。"},
        {"name": "auth", "ok": (home / "auth.json").is_file(), "detail": str(home / "auth.json"), "fix_hint": "运行 codex login 完成登录。"},
        {"name": "python3", "ok": sys.version_info >= (3, 9), "detail": f"{sys.executable} · Python {sys.version.split()[0]}", "fix_hint": "安装 Python 3.9 或更高版本，并确保 python3 在 PATH 中。"},
    ]
    if sys.platform.startswith("linux"):
        try:
            fd = _open_inotify(os.getcwd())
            os.close(fd)
            available, detail = True, "linux · inotify 实时监听可用"
        except (OSError, AttributeError, TypeError) as exc:
            available, detail = False, f"linux · inotify 不可用，使用 poll fallback：{exc}"
        checks.append({"name": "inotify", "ok": available, "detail": detail,
                       "fix_hint": "检查 libc 的 inotify 支持及进程文件监听额度。"})
    elif sys.platform == "win32":
        checks.append({"name": "watch", "ok": True, "detail": "win32 · Windows 使用 poll fallback（0.25 秒轮询模式）",
                       "fix_hint": "Windows 无需额外依赖，使用轮询监听会话。"})
    else:
        available = hasattr(select, "kqueue")
        checks.append({"name": "kqueue", "ok": available, "detail": f"{sys.platform} · kqueue {'可用' if available else '不可用，使用 poll fallback'}",
                       "fix_hint": "使用带 kqueue 支持的 macOS/BSD Python。"})
    emit({"ok": all(check["ok"] for check in checks), "checks": checks}, args.json)
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Antigravity <-> Codex zero-polling bridge")
    p.add_argument("--codex-home", default=DEFAULT_CODEX_HOME, help="Codex home directory (default: ~/.codex)")
    sub = p.add_subparsers(dest="command", required=True)

    doctor = sub.add_parser("doctor", help="Check the local agy-codex-bridge environment")
    doctor.add_argument("--json", action="store_true")
    doctor.set_defaults(func=cmd_doctor)

    prep = sub.add_parser("arena-prep", help="Create two isolated arena branches and worktrees")
    prep.add_argument("--cwd", required=True)
    prep.add_argument("--arena-id", required=True)
    prep.add_argument("--json", action="store_true")
    prep.set_defaults(func=cmd_arena_prep)

    merge = sub.add_parser("arena-merge", help="Snapshot and merge the arena winner, then clean up")
    merge.add_argument("--repo", required=True)
    merge.add_argument("--worktree", required=True)
    merge.add_argument("--branch", required=True)
    merge.add_argument("--expected-branch", help="Required current branch, or HEAD SHA when detached")
    merge.add_argument("--expected-sha", help="Required current HEAD SHA")
    merge.add_argument("--cleanup-worktree")
    merge.add_argument("--cleanup-branch")
    merge.add_argument("--json", action="store_true")
    merge.set_defaults(func=cmd_arena_merge)

    discard = sub.add_parser("arena-discard", help="Remove arena worktrees and branches")
    discard.add_argument("--repo", required=True)
    discard.add_argument("--worktree", action="append", default=[])
    discard.add_argument("--branch", action="append", default=[])
    discard.add_argument("--json", action="store_true")
    discard.set_defaults(func=cmd_arena_discard)

    pt = sub.add_parser("threads", help="List recent Codex threads from rollout JSONL")
    pt.add_argument("--cwd", help="Filter threads by working directory")
    pt.add_argument("--query", "-q", help="Fuzzy search by session name, cwd, thread_id, or last reply")
    pt.add_argument("--limit", type=int, default=10, help="Maximum threads; 0 lists all matches")
    pt.add_argument("--all", action="store_true", help="Include review/subagent threads")
    pt.add_argument("--json", action="store_true")
    pt.set_defaults(func=cmd_threads)

    archived = sub.add_parser("archived", help="List archived Codex threads")
    archived.add_argument("--limit", type=int, default=30, help="Maximum threads; 0 lists all")
    archived.add_argument("--json", action="store_true")
    archived.set_defaults(func=cmd_archived)

    unarchive = sub.add_parser("unarchive", help="Restore a session via native codex unarchive")
    unarchive.add_argument("--thread", required=True, help="Thread UUID, unique archived prefix, or title")
    unarchive.add_argument("--json", action="store_true")
    unarchive.set_defaults(func=cmd_unarchive)

    pdel = sub.add_parser("delete", help="Permanently delete a Codex session (native codex delete --force with orphan rollout fallback)")
    pdel.add_argument("--thread", required=True, help="Thread UUID, unique prefix, or title")
    pdel.add_argument("--cwd", help="Optional workspace hint")
    pdel.add_argument("--json", action="store_true")
    pdel.set_defaults(func=cmd_delete)

    pn = sub.add_parser("new", help="Start a new persistent Codex session headlessly via codex exec")
    pn.add_argument("--cwd", help="Working directory for the new Codex session (default: current dir)")
    pn.add_argument("--message", "-m", help="Initial task instruction")
    pn.add_argument("--message-file", help="Read initial instruction from file")
    pn.add_argument("--sandbox", default="workspace-write", choices=["read-only", "workspace-write", "danger-full-access"])
    pn.add_argument("--model", help="Optional model override")
    pn.add_argument("--effort", type=str.lower, choices=VALID_EFFORTS, help="Optional reasoning effort override")
    pn.add_argument("--worktree", action="store_true", help="Run in an isolated Git worktree")
    pn.add_argument("--no-prefix", action="store_true")
    pn.add_argument("--timeout", type=float, default=0.0, help="Optional check-in timeout in seconds (0 = wait without killing Codex; positive = detach without killing)")
    pn.add_argument("--verify-cwd", action="store_true")
    pn.add_argument("--json", action="store_true")
    pn.set_defaults(func=cmd_new)

    ps = sub.add_parser("status", help="Show latest status of a Codex thread")
    ps.add_argument("--thread", default="latest", help="Thread UUID, unique prefix, or 'latest'")
    ps.add_argument("--cwd", help="Workspace hint when using --thread latest")
    ps.add_argument("--verify-cwd", action="store_true", help="Include git status --short of thread cwd")
    ps.add_argument("--json", action="store_true")
    ps.set_defaults(func=cmd_status)

    ptl = sub.add_parser("timeline", help="Show chronological timeline of a Codex thread")
    ptl.add_argument("--thread", default="latest")
    ptl.add_argument("--cwd", help="Workspace hint when using --thread latest")
    ptl.add_argument("--limit", type=int, default=40)
    ptl.add_argument("--verify-cwd", action="store_true")
    ptl.add_argument("--json", action="store_true")
    ptl.set_defaults(func=cmd_timeline)

    pd = sub.add_parser("diff", help="Show staged and unstaged changes in a thread workspace")
    pd.add_argument("--thread", required=True)
    pd.add_argument("--file", help="Optional workspace-relative file path")
    pd.add_argument("--json", action="store_true")
    pd.set_defaults(func=cmd_diff)

    pw = sub.add_parser("watch", help="Watch a Codex thread via kqueue until turn completes")
    pw.add_argument("--thread", default="latest")
    pw.add_argument("--cwd", help="Workspace hint when using --thread latest")
    pw.add_argument("--offset", type=int, help="Byte offset to resume watching from")
    pw.add_argument("--require-task-started", action="store_true",
                    help="Wait for a fresh task_started before accepting completion or abort")
    pw.add_argument("--ignore-turn-id", help="Ignore events belonging to this prior turn_id")
    pw.add_argument("--turn-id", help="Only accept completion/abort for this already-started turn_id")
    pw.add_argument("--timeout", type=float, default=0.0, help="Optional watch timeout in seconds (0 = unlimited)")
    pw.add_argument("--verify-cwd", action="store_true")
    pw.add_argument("--json", action="store_true")
    pw.set_defaults(func=cmd_watch)

    px = sub.add_parser("send", help="Queue a message to a Codex thread and watch until completion")
    px.add_argument("--thread", default="latest")
    px.add_argument("--cwd", help="Restrict thread selection to this workspace")
    px.add_argument("--message", "-m", help="Instruction text to send")
    px.add_argument("--message-file", help="Read instruction text from file")
    px.add_argument("--resume", action="store_true", help="Pass --resume to codex queue")
    px.add_argument("--sandbox", choices=["read-only", "workspace-write", "danger-full-access"])
    px.add_argument("--model", help="Optional model override (applied on headless exec resume)")
    px.add_argument("--effort", type=str.lower, choices=VALID_EFFORTS,
                    help="Optional reasoning effort override (applied on headless exec resume)")
    px.add_argument("--cd", help="Optional -C working root override for codex queue")
    px.add_argument("--no-prefix", action="store_true", help="Do not prepend [From Antigravity Gemini]")
    px.add_argument("--no-wait", action="store_true", help="Return immediately after queueing")
    px.add_argument("--timeout", type=float, default=0.0, help="Optional check-in timeout in seconds (0 = wait without killing Codex; positive = detach without killing)")
    px.add_argument("--verify-cwd", action="store_true")
    px.add_argument("--json", action="store_true")
    px.set_defaults(func=cmd_send)

    pa = sub.add_parser("archive", help="Archive a saved Codex session via native codex archive")
    pa.add_argument("--thread", required=True, help="Thread UUID, unique prefix, or title")
    pa.add_argument("--cwd", help="Workspace hint")
    pa.add_argument("--json", action="store_true")
    pa.set_defaults(func=cmd_archive)

    return p


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = build_parser()
    args = parser.parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
