#!/usr/bin/env python3
"""Unit tests for codex_ctl.py: kqueue watching, partial JSONL lines, thread discovery."""

import json
import io
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "skills" / "codex-bridge" / "scripts"
sys.path.insert(0, str(SCRIPT_DIR))
import codex_ctl  # noqa: E402


def write_jsonl(path: Path, records: list) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


class TestCodexBridge(unittest.TestCase):
    def test_parse_token_stats_normalizes_nonnegative_counts(self):
        cases = [
            ({"input_tokens": "120", "cached_input_tokens": 80, "output_tokens": 12.8, "total_tokens": 132},
             {"input_tokens": 120, "cached_input_tokens": 80, "output_tokens": 12, "total_tokens": 132}),
            ({"input_tokens": -1, "cached_input_tokens": True, "output_tokens": "bad", "total_tokens": None},
             dict.fromkeys(("input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"), 0)),
            ({"input_tokens": float("inf"), "cached_input_tokens": "Infinity", "output_tokens": float("nan")},
             dict.fromkeys(("input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"), 0)),
            ({}, dict.fromkeys(("input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"), 0)),
        ]
        for usage, expected in cases:
            with self.subTest(usage=usage):
                self.assertEqual(codex_ctl.parse_token_stats({"info": {"total_token_usage": usage}}), expected)
        for payload in ({}, {"info": None}, {"info": []}, {"info": {}}, {"info": {"total_token_usage": []}}):
            with self.subTest(payload=payload):
                self.assertIsNone(codex_ctl.parse_token_stats(payload))

    def test_summary_token_stats_latest_cumulative_record_and_active_step(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-summary.jsonl"
            records = [
                {"type": "session_meta", "payload": {"id": "summary"}},
                {"type": "event_msg", "payload": {"type": "task_started", "started_at": 100}},
                {"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 50}}}},
                {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": '{"cmd":"cat README.md"}'}},
            ]
            write_jsonl(rollout, records)
            summary = codex_ctl.summarize_rollout(str(rollout))
            self.assertEqual(summary["active_step"], "查看 README.md")
            self.assertEqual(summary["turn_started_at"], 100)
            self.assertEqual(summary["token_stats"]["input_tokens"], 50)
            latest = {"input_tokens": 200, "cached_input_tokens": 150, "output_tokens": 30, "total_tokens": 230}
            records += [
                {"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": latest}}},
                {"type": "event_msg", "payload": {"type": "token_count", "info": None}},
                {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "apply_patch", "input": "*** Begin Patch\n*** Update File: app.py\n*** End Patch"}},
            ]
            write_jsonl(rollout, records)
            summary = codex_ctl.summarize_rollout(str(rollout))
            self.assertEqual(summary["token_stats"], latest)
            self.assertEqual(summary["active_step"], "修改 app.py")
            for terminal in ("task_complete", "turn_aborted"):
                with self.subTest(terminal=terminal):
                    write_jsonl(rollout, records + [{"type": "event_msg", "payload": {"type": terminal}}])
                    self.assertIsNone(codex_ctl.summarize_rollout(str(rollout))["active_step"])
            write_jsonl(rollout, records + [{"type": "event_msg", "payload": {"type": "task_started", "started_at": 200}}])
            summary = codex_ctl.summarize_rollout(str(rollout))
            self.assertEqual(summary["turn_started_at"], 200)
            self.assertIsNone(summary["active_step"])
            write_jsonl(rollout, records[:1])
            summary = codex_ctl.summarize_rollout(str(rollout))
            for field in ("token_stats", "turn_started_at", "active_step"):
                self.assertIsNone(summary[field])

    def test_list_archived_threads_nested_newest_unique_and_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(codex_ctl.list_archived_threads(tmp), [])
            archived = Path(tmp) / "archived_sessions"
            nested = archived / "2026" / "11"
            nested.mkdir(parents=True)
            for path, tid, mtime in ((archived / "rollout-old.jsonl", "first", 100),
                                     (nested / "rollout-new.jsonl", "first", 300),
                                     (nested / "rollout-other.jsonl", "second", 200)):
                write_jsonl(path, [{"type": "session_meta", "payload": {"id": tid, "cwd": tmp}}])
                os.utime(path, (mtime, mtime))
            write_jsonl(archived / "rollout-invalid.jsonl", [{"type": "event_msg", "payload": {}}])
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            write_jsonl(sessions / "rollout-active.jsonl", [{"type": "session_meta", "payload": {"id": "active"}}])
            write_jsonl(Path(tmp) / "session_index.jsonl", [{"id": "first", "thread_name": "归档任务"}])
            rows = codex_ctl.list_archived_threads(tmp)
            self.assertEqual([t["thread_id"] for t in rows], ["first", "second"])
            self.assertTrue(all(t["archived"] for t in rows))
            self.assertEqual(rows[0]["rollout_path"], str(nested / "rollout-new.jsonl"))
            self.assertEqual(rows[0]["thread_name"], "归档任务")
            self.assertEqual(len(codex_ctl.list_archived_threads(tmp, limit=1)), 1)
            self.assertEqual(len(codex_ctl.list_archived_threads(tmp, limit=0)), 2)
            args = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "archived", "--json"])
            self.assertEqual(args.limit, 30)
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(args.func(args), 0)
            self.assertEqual(json.loads(out.getvalue()), rows)

    def test_unarchive_resolves_archived_or_passes_direct_id_and_reports_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            archived = Path(tmp) / "archived_sessions"
            archived.mkdir()
            write_jsonl(archived / "rollout-saved.jsonl", [{"type": "session_meta", "payload": {"id": "saved-thread"}}])
            for reference, expected_id in (("saved", "saved-thread"), ("saved-thread", "saved-thread"), ("direct-id", "direct-id")):
                for returncode in (0, 7):
                    with self.subTest(reference=reference, returncode=returncode):
                        args = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "unarchive", "--thread", reference, "--json"])
                        proc = mock.Mock(returncode=returncode, stdout=" restored\n", stderr=" detail\n")
                        out = io.StringIO()
                        with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                             mock.patch.object(codex_ctl.subprocess, "run", return_value=proc) as run, redirect_stdout(out):
                            self.assertEqual(args.func(args), returncode)
                        self.assertEqual(run.call_args.args[0], ["/fake/codex", "unarchive", expected_id])
                        self.assertEqual(run.call_args.kwargs["env"]["CODEX_HOME"], tmp)
                        self.assertEqual(json.loads(out.getvalue()), {
                            "status": "unarchived" if returncode == 0 else "unarchive_failed",
                            "thread_id": expected_id, "returncode": returncode, "stdout": "restored", "stderr": "detail",
                        })

    def test_resolve_archived_thread_and_read_timeline(self):
        with tempfile.TemporaryDirectory() as tmp:
            archived = Path(tmp) / "archived_sessions" / "2026" / "11"
            archived.mkdir(parents=True)
            rollout = archived / "rollout-saved-thread.jsonl"
            write_jsonl(rollout, [
                {"type": "session_meta", "payload": {"id": "saved-thread", "cwd": tmp}},
                {"type": "event_msg", "payload": {"type": "task_complete"}},
            ])
            write_jsonl(Path(tmp) / "session_index.jsonl", [{"id": "saved-thread", "thread_name": "归档任务"}])
            for reference in ("saved-thread", "saved", "归档任务"):
                with self.subTest(reference=reference):
                    info = codex_ctl.resolve_thread(reference, codex_home=tmp)
                    self.assertTrue(info["archived"])
                    self.assertEqual(info["rollout_path"], str(rollout))
                    args = codex_ctl.build_parser().parse_args([
                        "--codex-home", tmp, "timeline", "--thread", reference, "--json"])
                    out = io.StringIO()
                    with redirect_stdout(out):
                        self.assertEqual(args.func(args), 0)
                    self.assertEqual(json.loads(out.getvalue())["thread_id"], "saved-thread")
                    self.assertTrue(json.loads(out.getvalue())["archived"])
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            active = sessions / "rollout-saved-thread.jsonl"
            write_jsonl(active, [{"type": "session_meta", "payload": {"id": "saved-thread"}}])
            self.assertEqual(codex_ctl.resolve_thread("saved-thread", tmp)["rollout_path"], str(active))

    def test_resolve_archived_thread_rejects_ambiguous_prefix(self):
        with tempfile.TemporaryDirectory() as tmp:
            archived = Path(tmp) / "archived_sessions"
            archived.mkdir()
            for tid in ("saved-one", "saved-two"):
                write_jsonl(archived / f"rollout-{tid}.jsonl", [{"type": "session_meta", "payload": {"id": tid}}])
            with self.assertRaisesRegex(ValueError, "Ambiguous archived thread"):
                codex_ctl.resolve_thread("saved", tmp)

    def test_unarchive_ambiguous_prefix_does_not_run_codex(self):
        with tempfile.TemporaryDirectory() as tmp:
            archived = Path(tmp) / "archived_sessions"
            archived.mkdir()
            for tid in ("saved-one", "saved-two"):
                write_jsonl(archived / f"rollout-{tid}.jsonl", [{"type": "session_meta", "payload": {"id": tid}}])
            args = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "unarchive", "--thread", "saved", "--json"])
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run") as run:
                with self.assertRaisesRegex(ValueError, "Ambiguous archived thread"):
                    args.func(args)
                run.assert_not_called()

    def test_new_passes_optional_model_as_one_argument(self):
        with tempfile.TemporaryDirectory() as tmp:
            for model in (None, "gpt-5.3-codex", "custom/local-model"):
                argv = ["new", "--cwd", tmp, "--message", "实现模型透传", "--json"]
                if model:
                    argv += ["--model", model]
                args = codex_ctl.build_parser().parse_args(argv)
                proc = mock.Mock(returncode=0, stdout='{"type":"thread.started","thread_id":"new-thread"}\n', stderr="")
                with self.subTest(model=model), mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                     mock.patch.object(codex_ctl.subprocess, "run", return_value=proc) as run, redirect_stdout(io.StringIO()):
                    self.assertEqual(args.func(args), 0)
                    command = run.call_args.args[0]
                    self.assertEqual(command[:2], ["/fake/codex", "exec"])
                    if model:
                        self.assertEqual(command[command.index("-m") + 1], model)
                    else:
                        self.assertNotIn("-m", command)

    def test_ghost_running_only_downgrades_idle_headless_sessions(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-ghost.jsonl"
            for originator in ("codex_exec", "CODEX_EXEC", "Codex Desktop", ""):
                for event in ("task_started", "task_complete", "turn_aborted"):
                    write_jsonl(rollout, [
                        {"type": "session_meta", "payload": {"id": "ghost", "originator": originator}},
                        {"type": "event_msg", "payload": {"type": event}},
                    ])
                    os.utime(rollout, (1000, 1000))
                    for age in (89, 90, 1799, 1800, 3600):
                        with self.subTest(originator=originator, event=event, age=age):
                            expected = {"task_started": "running", "task_complete": "idle", "turn_aborted": "aborted"}[event]
                            if expected == "running" and originator.lower() == "codex_exec" and age >= 1800:
                                expected = "stale"
                            with mock.patch.object(codex_ctl.time, "time", return_value=1000 + age):
                                for reader in (codex_ctl.summarize_rollout, codex_ctl.read_thread_timeline):
                                    result = reader(str(rollout))
                                    self.assertEqual(result["status"], expected)
                                    self.assertEqual(result["stalled"], expected == "running" and age >= 90)

    def test_activity_hint_uses_tool_calls_instead_of_prompt_words(self):
        cases = [
            ([], "none"),
            ([("apply_patch", "*** Begin Patch\n*** Update File: app.py\n*** End Patch")], "write"),
            ([("Write", {"file": "app.py", "content": "new"})], "write"),
            ([("exec_command", {"cmd": "sed -i '' 's/old/new/' app.py"})], "write"),
            ([("exec_command", {"cmd": "printf new > app.py"})], "write"),
            ([("exec", 'await tools.apply_patch("*** Begin Patch\\n*** Update File: a.ts")')], "write"),
            ([("exec_command", {"cmd": cmd}) for cmd in ("pytest -q", "npx vitest run", "python3 -m unittest", "python3 run_all.py")], "test"),
            ([("exec_command", {"cmd": "rg unittest tests/ 2>/dev/null"}), ("exec_command", {"cmd": "git diff"})], "readonly"),
            ([("read_file", {"file": "pytest.ini"})], "readonly"),
            ([("update_plan", {}), ("exec_command", {"cmd": "cat README.md"})], "readonly"),
            ([("exec_command", {"cmd": "pytest"}), ("apply_patch", "*** Begin Patch\n*** End Patch")], "write"),
            ([("exec_command", {"cmd": "npm run build"})], "none"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-activity.jsonl"
            for calls, expected in cases:
                with self.subTest(calls=calls):
                    write_jsonl(rollout, [
                        {"type": "session_meta", "payload": {"id": "activity"}},
                        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [
                            {"type": "input_text", "text": "请写代码，禁止 review，不要执行 pytest。"}]}},
                        *[{"type": "response_item", "payload": {"type": "function_call", "name": name, "arguments": raw}} for name, raw in calls],
                    ])
                    self.assertEqual(codex_ctl.summarize_rollout(str(rollout))["activity_hint"], expected)

    def test_title_strips_role_and_workspace_preambles(self):
        cases = [
            ("你是后端修复工程师。请修复队列错误透传", "修复队列错误透传"),
            ("[From Antigravity Gemini]\n你是数据库专家。\n请优化查询性能", "优化查询性能"),
            ("请你承担代码审查工作。请检查登录回归", "检查登录回归"),
            ("继续在当前仓库 /workspace/demo 实施【阶段 1：解析层升级】", "【阶段 1：解析层升级】"),
            ("修复角色推断，不要误判为 review", "修复角色推断，不要误判为 review"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-title.jsonl"
            for prompt, expected in cases:
                with self.subTest(prompt=prompt):
                    write_jsonl(rollout, [
                        {"type": "session_meta", "payload": {"id": "title"}},
                        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": prompt}]}},
                    ])
                    self.assertEqual(codex_ctl.summarize_rollout(str(rollout))["thread_name"], expected)

    def test_doctor_reports_versions_paths_and_fix_hints(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "sessions").mkdir()
            (home / "auth.json").write_text("{}", encoding="utf-8")
            args = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "doctor", "--json"])
            for version, expected in (("codex-cli 0.166.0", True), ("codex-cli 1.0.0", True), ("codex-cli 0.165.9", False), ("unknown", False)):
                with self.subTest(version=version), \
                     mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                     mock.patch.object(codex_ctl.subprocess, "run", return_value=mock.Mock(returncode=0, stdout=version, stderr="")):
                    out = io.StringIO()
                    with redirect_stdout(out):
                        self.assertEqual(args.func(args), 0)
                    data = json.loads(out.getvalue())
                    checks = {check["name"]: check for check in data["checks"]}
                    self.assertEqual(checks["codex_version"]["ok"], expected)
                    for name in ("codex_binary", "codex_home", "sessions", "auth", "python3"):
                        self.assertTrue(checks[name]["ok"])
                    self.assertEqual(data["ok"], all(check["ok"] for check in data["checks"]))
                    for check in data["checks"]:
                        self.assertTrue(check["detail"])
                        self.assertTrue(check["fix_hint"])
            (home / "auth.json").unlink()
            (home / "sessions").rmdir()
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value=None), \
                 mock.patch.object(codex_ctl.sys, "platform", "linux"):
                out = io.StringIO()
                with redirect_stdout(out):
                    args.func(args)
                data = json.loads(out.getvalue())
                checks = {check["name"]: check for check in data["checks"]}
                self.assertFalse(data["ok"])
                for name in ("codex_binary", "codex_version", "sessions", "auth"):
                    self.assertFalse(checks[name]["ok"])

    def test_doctor_watcher_platform_branches(self):
        for platform, backend, available in (("darwin", "kqueue", True), ("linux", "inotify", True), ("win32", "watch", True), ("linux", "inotify", False)):
            with self.subTest(platform=platform, available=available), tempfile.TemporaryDirectory() as tmp:
                args = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "doctor", "--json"])
                with mock.patch.object(codex_ctl.sys, "platform", platform), \
                     mock.patch.object(codex_ctl, "find_codex_bin", return_value=None), \
                     mock.patch.object(codex_ctl.select, "kqueue", create=True), \
                     mock.patch.object(codex_ctl, "_open_inotify", side_effect=None if available else OSError("unavailable"), return_value=123), \
                     mock.patch.object(codex_ctl.os, "close") as close:
                    out = io.StringIO()
                    with redirect_stdout(out):
                        args.func(args)
                    checks = {check["name"]: check for check in json.loads(out.getvalue())["checks"]}
                    self.assertEqual(checks[backend]["ok"], available)
                    if platform == "win32" or not available:
                        self.assertIn("poll", checks[backend]["detail"])
                    if platform == "linux" and available:
                        close.assert_called_once_with(123)

    def test_inotify_registration_and_event_backend(self):
        import struct
        libc = mock.Mock()
        libc.inotify_init1.return_value = 123
        libc.inotify_add_watch.return_value = 1
        with mock.patch.object(codex_ctl.ctypes, "CDLL", return_value=libc), \
             mock.patch.object(codex_ctl.os, "O_NONBLOCK", 0x800, create=True), \
             mock.patch.object(codex_ctl.os, "O_CLOEXEC", 0x80000, create=True):
            self.assertEqual(codex_ctl._open_inotify("rollout.jsonl"), 123)
            self.assertEqual(libc.inotify_add_watch.call_args.args[2], 0x2 | 0x8 | 0x400 | 0x800)
        poller = mock.Mock()
        poller.poll.return_value = [(123, 1)]
        with mock.patch.object(codex_ctl.sys, "platform", "linux"), \
             mock.patch.object(codex_ctl, "_open_inotify", return_value=123), \
             mock.patch.object(codex_ctl.select, "poll", create=True, return_value=poller), \
             mock.patch.object(codex_ctl.select, "POLLIN", 1, create=True), \
             mock.patch.object(codex_ctl.os, "read", side_effect=[struct.pack("iIII", 1, 0x2, 0, 0), struct.pack("iIII", 1, 0x400, 0, 0)]), \
             mock.patch.object(codex_ctl.os, "close") as close:
            watcher = codex_ctl._RolloutWatcher("rollout.jsonl", 10)
            self.assertEqual(watcher.mode, "inotify")
            self.assertFalse(watcher.wait(1.5))
            self.assertTrue(watcher.wait(1.5))
            poller.poll.assert_called_with(1500)
            watcher.close()
            close.assert_called_once_with(123)

    def test_poll_fallback_timeout_and_watch_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-poll.jsonl"
            rollout.write_text("", encoding="utf-8")
            with mock.patch.object(codex_ctl.sys, "platform", "win32"):
                result = codex_ctl.watch_rollout(str(rollout), 0, timeout_sec=0.01)
            self.assertEqual(result["status"], "timeout")
            self.assertEqual(result["watch_mode"], "poll")

    def test_watch_backend_wakes_and_closes(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-wake.jsonl"
            rollout.write_text("", encoding="utf-8")
            watcher = mock.Mock(mode="inotify")
            def wake(_timeout):
                with rollout.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "done"}}) + "\n")
                return False
            watcher.wait.side_effect = wake
            with mock.patch.object(codex_ctl, "_RolloutWatcher", return_value=watcher):
                result = codex_ctl.watch_rollout(str(rollout), 0, timeout_sec=1)
            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["watch_mode"], "inotify")
            self.assertEqual(result["reply"], "done")
            watcher.close.assert_called_once()

    def test_windows_npm_shim_preserves_untrusted_message_as_argument(self):
        message = 'do work & echo unsafe | more %PATH% "quoted"'
        with tempfile.TemporaryDirectory() as tmp:
            launcher = Path(tmp) / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
            launcher.parent.mkdir(parents=True)
            launcher.write_text("", encoding="utf-8")
            with mock.patch.object(codex_ctl.sys, "platform", "win32"), \
                 mock.patch.object(codex_ctl.shutil, "which", return_value="node.exe"):
                command = codex_ctl.codex_command(str(Path(tmp) / "codex.cmd"), ["exec", message])
            self.assertEqual(command, ["node.exe", str(launcher), "exec", message])

    def test_windows_detached_resume_uses_process_group_flags(self):
        args = codex_ctl.build_parser().parse_args(["send", "--message", "continue", "--no-wait"])
        with mock.patch.object(codex_ctl.sys, "platform", "win32"), \
             mock.patch.object(codex_ctl.subprocess, "Popen") as popen, \
             redirect_stdout(io.StringIO()):
            self.assertEqual(codex_ctl._run_exec_resume("codex.exe", {"thread_id": "thread", "cwd": os.getcwd()}, "continue", args, 0), 0)
        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x200)
        self.assertNotIn("start_new_session", popen.call_args.kwargs)

    def test_default_timeouts_are_unlimited_and_positive_timeout_detaches_without_killing(self):
        parser = codex_ctl.build_parser()
        self.assertEqual(parser.parse_args(["new", "-m", "hi"]).timeout, 0.0)
        self.assertEqual(parser.parse_args(["send", "-m", "hi"]).timeout, 0.0)
        self.assertEqual(parser.parse_args(["watch"]).timeout, 0.0)

        script = (
            'import json, sys, time; '
            'print(json.dumps({"type": "thread.started", "thread_id": "t-keepalive"}), flush=True); '
            'time.sleep(5)'
        )
        timed_out, rc, stdout_text, _stderr, pid = codex_ctl._run_exec_command(
            [sys.executable, "-c", script], timeout=0.3
        )
        try:
            self.assertTrue(timed_out)
            self.assertIsNone(rc)
            self.assertIsNotNone(pid)
            tid, _ = codex_ctl._parse_exec_jsonl_output(stdout_text)
            self.assertEqual(tid, "t-keepalive")
            # Child must still be alive (not killed on timeout)
            os.kill(pid, 0)
        finally:
            if pid:
                try:
                    os.kill(pid, 9)
                except OSError:
                    pass

    def test_context_usage_latest_event_and_window_fallback(self):
        cases = [
            ({"last_token_usage": {"input_tokens": 12345}, "model_context_window": 100000}, 50000,
             {"used_tokens": 12345, "context_window": 100000, "percent": 12.3}),
            ({"last_token_usage": {"input_tokens": 1000}}, 3000,
             {"used_tokens": 1000, "context_window": 3000, "percent": 33.3}),
            ({"last_token_usage": {"input_tokens": 0}, "model_context_window": 1000}, 3000, None),
            ({"last_token_usage": {"input_tokens": 10}, "model_context_window": 0}, 3000, None),
            ({"last_token_usage": {"input_tokens": 10}}, None, None),
            (None, 3000, None),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-context.jsonl"
            for info, fallback, expected in cases:
                with self.subTest(info=info, fallback=fallback):
                    write_jsonl(rollout, [
                        {"type": "session_meta", "payload": {"id": "context", "context_window": fallback}},
                        {"type": "event_msg", "payload": {"type": "token_count", "info": {
                            "last_token_usage": {"input_tokens": 99}, "model_context_window": 100}}},
                        {"type": "event_msg", "payload": {"type": "token_count", "info": info}},
                    ])
                    for reader in (codex_ctl.summarize_rollout, codex_ctl.read_thread_timeline):
                        self.assertEqual(reader(str(rollout))["context_usage"], expected)
            write_jsonl(rollout, [{"type": "session_meta", "payload": {"id": "context"}}])
            for reader in (codex_ctl.summarize_rollout, codex_ctl.read_thread_timeline):
                self.assertIsNone(reader(str(rollout))["context_usage"])

    def test_stalled_threshold_and_terminal_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-stalled.jsonl"
            for event, status in (("task_started", "running"), ("task_complete", "idle"), ("turn_aborted", "aborted")):
                write_jsonl(rollout, [
                    {"type": "session_meta", "payload": {"id": "stalled"}},
                    {"type": "event_msg", "payload": {"type": event}},
                ])
                for age in (-10, 89, 90, 120):
                    with self.subTest(status=status, age=age):
                        os.utime(rollout, (1000, 1000))
                        with mock.patch.object(codex_ctl.time, "time", return_value=1000 + age):
                            for reader in (codex_ctl.summarize_rollout, codex_ctl.read_thread_timeline):
                                result = reader(str(rollout))
                                self.assertEqual(result["status"], status)
                                self.assertEqual(result["idle_seconds"], max(0, age))
                                self.assertEqual(result["stalled"], status == "running" and age >= 90)

    def test_list_threads_zero_limit_includes_all_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            for i in range(65):
                write_jsonl(sessions / f"rollout-{i}.jsonl", [
                    {"type": "session_meta", "payload": {"id": str(i), "cwd": tmp}},
                ])
            self.assertEqual(len(codex_ctl.list_threads(codex_home=tmp, limit=0)), 65)

    def test_kqueue_watch_partial_line_and_completion(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-2026-11-27T12-00-00-tid-1.jsonl"
            write_jsonl(
                rollout,
                [{"type": "session_meta", "payload": {"id": "tid-1", "cwd": tmp, "thread_source": "user"}}],
            )
            start_offset = os.path.getsize(rollout)

            def writer():
                time.sleep(0.15)
                with open(rollout, "ab") as fh:
                    # Write task_started
                    fh.write((json.dumps({"type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-1"}}) + "\n").encode())
                    fh.flush()
                    # Write a partial JSON line (split in half) to verify line buffering
                    complete_line = json.dumps({
                        "type": "event_msg",
                        "payload": {
                            "type": "task_complete",
                            "turn_id": "turn-1",
                            "last_agent_message": "All unit tests passed.",
                            "duration_ms": 1234,
                        },
                    }) + "\n"
                    mid = len(complete_line) // 2
                    fh.write(complete_line[:mid].encode())
                    fh.flush()
                    time.sleep(0.1)
                    fh.write(complete_line[mid:].encode())
                    fh.flush()

            t = threading.Thread(target=writer, daemon=True)
            t.start()
            res = codex_ctl.watch_rollout(str(rollout), start_offset=start_offset, timeout_sec=5.0)
            t.join(timeout=2.0)

            self.assertEqual(res["status"], "completed")
            self.assertEqual(res["turn_id"], "turn-1")
            self.assertEqual(res["reply"], "All unit tests passed.")
            self.assertEqual(res["duration_ms"], 1234)
            self.assertGreater(res["offset"], start_offset)

    def test_kqueue_watch_turn_aborted(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-2026-11-27T12-00-00-tid-2.jsonl"
            write_jsonl(
                rollout,
                [{"type": "session_meta", "payload": {"id": "tid-2", "cwd": tmp, "thread_source": "user"}}],
            )
            start_offset = os.path.getsize(rollout)

            def writer():
                time.sleep(0.1)
                with open(rollout, "ab") as fh:
                    fh.write((json.dumps({
                        "type": "event_msg",
                        "payload": {"type": "turn_aborted", "turn_id": "turn-2", "reason": "interrupted"},
                    }) + "\n").encode())
                    fh.flush()

            t = threading.Thread(target=writer, daemon=True)
            t.start()
            res = codex_ctl.watch_rollout(str(rollout), start_offset=start_offset, timeout_sec=5.0)
            t.join(timeout=2.0)

            self.assertEqual(res["status"], "aborted")
            self.assertEqual(res["reason"], "interrupted")

    def test_list_threads_filters_review_and_matches_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions" / "2026" / "11" / "27"
            sessions.mkdir(parents=True)
            proj = Path(tmp) / "myproj"
            proj.mkdir()

            write_jsonl(
                sessions / "rollout-2026-11-27T12-00-00-main-1.jsonl",
                [
                    {"type": "session_meta", "payload": {"id": "main-1", "cwd": str(proj), "originator": "Codex Desktop", "thread_source": "user"}},
                    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1", "last_agent_message": "Done"}},
                ],
            )
            write_jsonl(
                sessions / "rollout-2026-11-27T12-00-01-rev-1.jsonl",
                [
                    {"type": "session_meta", "payload": {"id": "rev-1", "cwd": str(proj), "originator": "codex-auto-review", "thread_source": "subagent"}},
                ],
            )

            write_jsonl(
                Path(tmp) / "session_index.jsonl",
                [{"id": "main-1", "thread_name": "欠费解锁排查会话", "updated_at": "2026-11-27T12:00:00Z"}],
            )
            threads = codex_ctl.list_threads(codex_home=tmp, cwd_filter=str(proj), include_all=False)
            self.assertEqual(len(threads), 1)
            self.assertEqual(threads[0]["thread_id"], "main-1")
            self.assertEqual(threads[0]["thread_name"], "欠费解锁排查会话")
            self.assertEqual(threads[0]["last_reply_preview"], "Done")

            # Fuzzy resolve by session title keyword
            resolved = codex_ctl.resolve_thread("欠费解锁", codex_home=tmp)
            self.assertEqual(resolved["thread_id"], "main-1")

    def test_timeline_external_agent_tools_fold_into_tool_items(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-ext.jsonl"
            long_cmd = "echo " + ("x" * 700)
            long_out = "ok\n" + ("y" * 1300)
            write_jsonl(
                rollout,
                [
                    {"type": "session_meta", "payload": {"id": "ext-1", "cwd": tmp}},
                    {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "t1"}},
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "[external_agent_tool_result]\norphan output\n[/external_agent_tool_result]"}],
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": (
                                        "Checking repo first.\n"
                                        "[external_agent_tool_call: Bash]\n"
                                        "description: Run quick status check\n"
                                        f"command: {long_cmd}\n"
                                        "[/external_agent_tool_call]\n"
                                        "[external_agent_tool_result]\n"
                                        f"{long_out}\n"
                                        "[/external_agent_tool_result]\n"
                                        "[external_agent_tool_call: mcp__ccd_turn__update_plan]\n"
                                        "input: {\"items\":[{\"content\":\"Step 1\",\"status\":\"in_progress\"}]}\n"
                                        "[/external_agent_tool_call]\n"
                                        "All checked."
                                    ),
                                }
                            ],
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "[external_agent_tool_result]\nPlan shown.\n[/external_agent_tool_result]"}],
                        },
                    },
                    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1", "last_agent_message": None, "duration_ms": 4200}},
                ],
            )
            tl = codex_ctl.read_thread_timeline(str(rollout))
            self.assertEqual(tl["status"], "idle")
            self.assertEqual(tl["tool_count_in_turn"], 2)
            events = tl["timeline"]
            # No "开始新一轮执行" lifecycle noise, no standalone external_agent_tool_result assistant prose
            self.assertFalse(any(ev.get("kind") == "lifecycle" for ev in events))
            for ev in events:
                if ev.get("kind") == "assistant":
                    self.assertNotIn("[external_agent_tool_result]", ev.get("detail", ""))
                    self.assertNotIn("orphan output", ev.get("detail", ""))

            self.assertEqual([ev["kind"] for ev in events], ["assistant", "tool", "tool", "assistant", "turn_done"])
            self.assertEqual(events[0]["detail"], "Checking repo first.")
            self.assertEqual(events[0]["phase"], "final_answer")

            bash_ev = events[1]
            self.assertEqual(bash_ev["sender"], "tool")
            self.assertEqual(bash_ev["title"], "运行 Run quick status check")
            self.assertEqual(len(bash_ev["detail"]), 600)
            self.assertEqual(len(bash_ev["output"]), 1200)
            self.assertTrue(bash_ev["output"].startswith("ok\ny"))

            plan_ev = events[2]
            self.assertEqual(plan_ev["title"], "更新计划进度")
            self.assertEqual(plan_ev["output"], "Plan shown.")

            self.assertEqual(events[3]["detail"], "All checked.")
            self.assertEqual(events[4]["sender"], "system")
            self.assertEqual(events[4]["duration_ms"], 4200)

    def test_timeline_phase_native_tools_and_turn_done(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-native.jsonl"
            long_out = "line\n" * 300
            write_jsonl(
                rollout,
                [
                    {"type": "session_meta", "payload": {"id": "nat-1", "cwd": tmp}},
                    {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-1", "started_at": 1700000000}},
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "phase": "commentary",
                            "content": [{"type": "output_text", "text": "Inspecting parser file."}],
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "function_call",
                            "call_id": "c1",
                            "name": "exec_command",
                            "arguments": json.dumps({"cmd": "sed -n '1,80p' skills/codex-bridge/scripts/codex_ctl.py"}),
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "function_call_output",
                            "call_id": "c1",
                            "output": long_out,
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "custom_tool_call",
                            "call_id": "c2",
                            "name": "apply_patch",
                            "input": "*** Begin Patch\n*** Update File: skills/codex-bridge/scripts/codex_ctl.py\n*** End Patch",
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "custom_tool_call_output",
                            "call_id": "c2",
                            "output": [{"type": "input_text", "text": "Patched successfully."}],
                        },
                    },
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "phase": "final_answer",
                            "content": [{"type": "output_text", "text": "Updated parser."}],
                        },
                    },
                    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "turn-1", "last_agent_message": "Updated parser.", "duration_ms": 2500}},
                    {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-2", "started_at": 1700000010}},
                    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "turn-2", "last_agent_message": "Turn 2 answer.", "duration_ms": 900}},
                ],
            )
            tl = codex_ctl.read_thread_timeline(str(rollout))
            events = tl["timeline"]
            self.assertEqual([ev["kind"] for ev in events], ["assistant", "tool", "tool", "assistant", "turn_done", "assistant", "turn_done"])
            self.assertEqual(events[0]["phase"], "commentary")
            self.assertEqual(events[1]["title"], "查看 codex_ctl.py")
            self.assertEqual(len(events[1]["output"]), 1000)
            self.assertEqual(events[2]["title"], "修改 codex_ctl.py")
            self.assertEqual(events[2]["output"], "Patched successfully.")
            self.assertEqual(events[3]["phase"], "final_answer")
            self.assertEqual(events[3]["detail"], "Updated parser.")
            self.assertEqual(events[4]["duration_ms"], 2500)
            self.assertEqual(events[5]["phase"], "final_answer")
            self.assertEqual(events[5]["detail"], "Turn 2 answer.")
            self.assertEqual(events[6]["duration_ms"], 900)

    def test_summarize_tool_call_labels(self):
        self.assertEqual(codex_ctl.summarize_tool_call("exec_command", {"cmd": "cat README.md"}), "查看 README.md")
        self.assertEqual(codex_ctl.summarize_tool_call("exec_command", {"cmd": "head -n 20 a/b.ts"}), "查看 b.ts")
        self.assertEqual(codex_ctl.summarize_tool_call("exec_command", {"cmd": "tail -n 10 a/c.log"}), "查看 c.log")
        self.assertEqual(codex_ctl.summarize_tool_call("exec_command", {"cmd": "rg -n foo src/main.py"}), "查看 main.py")
        self.assertEqual(codex_ctl.summarize_tool_call("exec_command", {"cmd": "pytest -q"}), "运行 pytest -q")
        self.assertEqual(codex_ctl.summarize_tool_call("update_plan", {"items": []}), "更新计划进度")
        self.assertEqual(codex_ctl.summarize_tool_call("write_stdin", {"session_id": 1}), "读取终端输出")
        self.assertEqual(
            codex_ctl.summarize_tool_call("exec", 'const r = await tools.exec_command({cmd:"sed -n \'1,20p\' pkg/app.py"});'),
            "查看 app.py",
        )
        self.assertEqual(
            codex_ctl.summarize_tool_call("exec", 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: mcp-app/server.mjs\\n@@"));'),
            "修改 server.mjs",
        )


    def test_send_routes_headless_codex_exec_to_exec_resume(self):
        from unittest import mock

        self.assertTrue(codex_ctl._should_use_exec_resume({"originator": "codex_exec", "status": "idle"}))
        self.assertFalse(codex_ctl._should_use_exec_resume({"originator": "Codex Desktop", "status": "idle"}))
        self.assertTrue(codex_ctl._queue_resume_warned("", "Warning: failed to resume thread on local daemon"))

        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions" / "2026" / "11" / "27"
            sessions.mkdir(parents=True)
            rollout = sessions / "rollout-2026-11-27T14-00-00-exec-tid.jsonl"
            write_jsonl(
                rollout,
                [
                    {"type": "session_meta", "payload": {"id": "exec-tid", "cwd": tmp, "originator": "codex_exec", "thread_source": "user"}},
                    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1", "last_agent_message": "Round 1"}},
                ],
            )
            fake_stdout = json.dumps({"type": "thread.started", "thread_id": "exec-tid"}) + "\n" + json.dumps(
                {"type": "item.completed", "item": {"type": "agent_message", "text": "Round 2 resumed"}}
            ) + "\n"
            fake_proc = mock.Mock(returncode=0, stdout=fake_stdout, stderr="")

            parser = codex_ctl.build_parser()
            args = parser.parse_args(["--codex-home", tmp, "send", "--thread", "exec-tid", "--message", "继续第2轮", "--resume", "--json"])

            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run", return_value=fake_proc) as m_run:
                rc = codex_ctl.cmd_send(args)

            self.assertEqual(rc, 0)
            called_cmd = m_run.call_args[0][0]
            self.assertEqual(
                called_cmd[:8],
                ["/fake/codex", "exec", "resume", "-c", 'sandbox_mode="workspace-write"', "--json", "--skip-git-repo-check", "exec-tid"],
            )


    def test_first_user_prompt_title_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions" / "2026" / "11" / "29"
            sessions.mkdir(parents=True)
            rollout = sessions / "rollout-2026-11-29T18-00-00-notitle-1.jsonl"
            write_jsonl(
                rollout,
                [
                    {"type": "session_meta", "payload": {"id": "notitle-1", "cwd": tmp, "originator": "codex_exec", "thread_source": "user"}},
                    {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "[From Antigravity Gemini]\n完成 VS-4 渲染性能优化并跑门禁"}]}},
                    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1", "last_agent_message": "Done"}},
                ],
            )
            threads = codex_ctl.list_threads(codex_home=tmp, limit=5)
            self.assertEqual(len(threads), 1)
            self.assertEqual(threads[0]["thread_name"], "完成 VS-4 渲染性能优化并跑门禁")


class TestWorkspaceChanges(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.repo = self.home / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        (self.repo / "tracked.txt").write_text("one\ntwo\n", encoding="utf-8")
        (self.repo / "binary.bin").write_bytes(b"\0old")
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial")
        sessions = self.home / "sessions"
        sessions.mkdir()
        write_jsonl(sessions / "rollout-diff-thread.jsonl", [
            {"type": "session_meta", "payload": {"id": "diff-thread", "cwd": str(self.repo)}},
        ])

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], stderr=subprocess.PIPE)

    def diff(self, file=None):
        argv = ["--codex-home", str(self.home), "diff", "--thread", "diff-thread", "--json"]
        if file is not None:
            argv += ["--file", file]
        args = codex_ctl.build_parser().parse_args(argv)
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(args.func(args), 0)
        return json.loads(out.getvalue())

    def test_numstat_and_diff_include_staged_and_unstaged_changes(self):
        tracked = self.repo / "tracked.txt"
        tracked.write_text("one\ntwo\nstaged\n", encoding="utf-8")
        self.git("add", "tracked.txt")
        tracked.write_text("two\nstaged\nworking\n", encoding="utf-8")
        (self.repo / "binary.bin").write_bytes(b"\0new")
        stats = codex_ctl.git_numstat(str(self.repo))
        self.assertEqual(stats["tracked.txt"], {"added": 2, "deleted": 1})
        self.assertEqual(stats["binary.bin"], {"added": 0, "deleted": 0})
        result = self.diff("tracked.txt")
        self.assertEqual(result["thread_id"], "diff-thread")
        self.assertEqual(result["cwd"], str(self.repo))
        self.assertEqual(result["file"], "tracked.txt")
        self.assertFalse(result["truncated"])
        for line in ("+staged", "+working", "-one"):
            self.assertIn(line, result["diff"])
        args = codex_ctl.build_parser().parse_args([
            "--codex-home", str(self.home), "timeline", "--thread", "diff-thread", "--verify-cwd", "--json",
        ])
        out = io.StringIO()
        with redirect_stdout(out):
            args.func(args)
        self.assertEqual(json.loads(out.getvalue())["git_numstat"], stats)

    def test_numstat_renamed_unicode_file(self):
        name = "新文件 name.txt"
        self.git("mv", "tracked.txt", name)
        with (self.repo / name).open("a", encoding="utf-8") as fh:
            fh.write("added\n")
        self.assertEqual(codex_ctl.git_numstat(str(self.repo))[name], {"added": 1, "deleted": 0})
        self.assertIn("+added", self.diff(name)["diff"])

    def test_diff_truncation_single_file_and_total(self):
        (self.repo / "tracked.txt").write_text("x" * 40000, encoding="utf-8")
        result = self.diff("tracked.txt")
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["diff"]), 16000)
        result = self.diff()
        self.assertIsNone(result["file"])
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["diff"]), 32000)

    def test_untracked_file_and_clean_diff(self):
        self.assertEqual(self.diff()["diff"], "")
        name = "未跟踪 file.txt"
        (self.repo / name).write_text("new contents\n", encoding="utf-8")
        result = self.diff(name)
        self.assertIn("new file", result["diff"])
        self.assertIn("new contents", result["diff"])
        self.assertFalse(result["truncated"])
        (self.repo / name).write_text("新" * 20000, encoding="utf-8")
        result = self.diff(name)
        self.assertEqual(len(result["diff"]), 16000)
        self.assertTrue(result["truncated"])

    def test_diff_rejects_paths_outside_workspace(self):
        outside = self.home / "outside.txt"
        outside.write_text("outside", encoding="utf-8")
        (self.repo / "link").symlink_to(outside)
        for file in (str(outside), "../outside.txt", "link"):
            with self.subTest(file=file), self.assertRaisesRegex(ValueError, "relative path within"):
                self.diff(file)

    def test_numstat_non_repository(self):
        self.assertEqual(codex_ctl.git_numstat(str(self.home)), {})


    def test_parse_context_usage_handles_dict_window(self):
        self.assertEqual(
            codex_ctl.parse_context_usage(
                {"info": {"last_token_usage": {"input_tokens": 50000}}},
                {"context_window": {"max_tokens": 200000}},
            ),
            {"used_tokens": 50000, "context_window": 200000, "percent": 25.0},
        )
        self.assertIsNone(
            codex_ctl.parse_context_usage(
                {"info": {"last_token_usage": {"input_tokens": {"bad": 1}}}},
                {"context_window": {"unknown": "x"}},
            )
        )


class TestShadowGuard(unittest.TestCase):
    def tool_events(self, outputs):
        events = [{"type": "event_msg", "payload": {"type": "task_started"}}]
        for index, output in enumerate(outputs):
            events.extend([
                {"type": "response_item", "payload": {"type": "function_call", "call_id": str(index),
                 "name": "exec_command", "arguments": json.dumps({"cmd": f"command-{index}"})}},
                {"type": "response_item", "payload": {"type": "function_call_output", "call_id": str(index), "output": output}},
            ])
        return events

    def test_three_failures_and_commentary_trigger_doom_loop(self):
        events = self.tool_events([{"exit_code": 1}, "Process exited with code 2", "Script failed: broken command"])
        events.insert(3, {"type": "response_item", "payload": {"type": "message", "role": "assistant",
                      "phase": "commentary", "content": [{"type": "output_text", "text": "Retrying."}]}})
        alert = codex_ctl.detect_shadow_guard(events)
        self.assertEqual(alert["kind"], "doom_loop")
        self.assertEqual(alert["level"], "danger")
        self.assertEqual(alert["title"], "疑似连续报错死循环")
        self.assertEqual(alert["count"], 3)
        self.assertIn("本轮最近连续 3 次命令失败", alert["detail"])
        self.assertIn("command-2", alert["detail"])
        self.assertIn("Script failed", alert["detail"])

    def test_failure_output_formats_and_full_count(self):
        for output in ("exit code 1", "Exit code: 17", "Command exited with code 2",
                       "Traceback (most recent call last):", "FAILED test_case",
                       [{"type": "text", "text": "Script failed"}],
                       {"exit_code": 2, "output": "build failed"}):
            with self.subTest(output=output):
                alert = codex_ctl.detect_shadow_guard(self.tool_events([output] * 4))
                self.assertEqual(alert["count"], 4)

    def test_printed_failure_examples_do_not_override_success_metadata(self):
        for output in (
            '{"exit_code":1}', 'exit_code: -1', 'assert result == {"exit_code": 1}',
            'Exit code: 0\nOutput:\n{"exit_code":1}\nFAILED test_fixture',
            'Wall time: 0.1 seconds\nScript completed\n{"exit_code":1}\nScript failed fixture',
            'Wall time: 0.1 seconds Script completed\nFAILED fixture',
            'Tests: 0 failures\nFAILED fixture',
            'print("Exit code: 1")', 'const error = "Script failed";',
            {"exit_code": 0, "output": 'Exit code: 1\nScript failed'},
        ):
            with self.subTest(output=output):
                self.assertFalse(codex_ctl.is_failed_tool_output(output))
                self.assertIsNone(codex_ctl.detect_shadow_guard(self.tool_events([output] * 3)))
        self.assertTrue(codex_ctl.is_failed_tool_output({"exit_code": 1, "output": "0 failures"}))
        self.assertTrue(codex_ctl.is_failed_tool_output("Exit code: 0", exit_code=2))

    def test_shell_write_and_delete_targets_respect_quotes_and_scope(self):
        scope = {"allowed_files": ["allowed.py"], "cwd": "/workspace/repo"}
        for cmd, expected in (
            ("echo hi > outside.py", ["outside.py"]),
            ('printf hi >> "outside file.py"', ["outside file.py"]),
            ("rm -f -- outside.py other.py", ["outside.py", "other.py"]),
            ("cat allowed.py && rm outside.py", ["outside.py"]),
            ("rg 'hi > outside.py' README.md\nrm outside.py", ["outside.py"]),
            ("rm allowed.py; printf hi > outside.py", ["outside.py"]),
            ("rg 'echo hi > outside.py' README.md", []),
            ('grep "hi >> outside.py" README.md', []),
            ("git grep 'echo hi > outside.py'", []),
            ("sed -n '/echo hi > outside.py/p' README.md", []),
            ("echo '>' allowed.py", []),
            ("echo hi > allowed.py", []),
            ("rm allowed.py", []),
            ("rg hi README.md > outside.py", ["outside.py"]),
        ):
            with self.subTest(cmd=cmd):
                events = [{"type": "function_call", "name": "exec_command", "arguments": {"cmd": cmd}}]
                alert = codex_ctl.detect_shadow_guard(events, scope)
                self.assertEqual(alert["files"] if alert else [], expected)
        for cmd in ("rm allowed.py", "echo hi >> allowed.py"):
            events = [{"type": "function_call", "name": "exec_command", "arguments": {"cmd": cmd}}]
            self.assertEqual(codex_ctl.detect_shadow_guard(events, "review")["files"], ["allowed.py"])

    def test_success_resets_failures_including_successful_exit_code(self):
        for success in ("ok", {"exit_code": 0, "output": "FAILED is a test fixture"}, "Process exited with code 0"):
            with self.subTest(success=success):
                events = self.tool_events(["exit code 1"] * 3 + [success] + ["exit code 1"] * 2)
                self.assertIsNone(codex_ctl.detect_shadow_guard(events))
        self.assertIsNone(codex_ctl.detect_shadow_guard([]))
        self.assertIsNone(codex_ctl.detect_shadow_guard(self.tool_events(["exit code 1"] * 2)))

    def test_turn_boundary_and_excess_commentary_reset_failures(self):
        events = self.tool_events(["FAILED"] * 3)
        events += self.tool_events(["FAILED"] * 2)
        self.assertIsNone(codex_ctl.detect_shadow_guard(events))
        events = self.tool_events(["FAILED"] * 2)
        events += [{"type": "message", "role": "assistant", "phase": "commentary"}] * 3
        events += [{"type": "function_call_output", "output": "FAILED"}]
        self.assertIsNone(codex_ctl.detect_shadow_guard(events))

    def test_inline_outputs_and_duplicate_call_ids_count_once(self):
        events = [{"type": "custom_tool_call", "name": "exec_command", "call_id": str(i),
                   "input": "pytest", "output": {"exit_code": 1}} for i in range(3)]
        events += [{"type": "custom_tool_call_output", "call_id": "2", "output": "FAILED"}]
        self.assertEqual(codex_ctl.detect_shadow_guard(events)["count"], 3)
        timeline = [{"kind": "tool", "title": "pytest", "output": "FAILED"} for _ in range(3)]
        self.assertEqual(codex_ctl.detect_shadow_guard(timeline)["count"], 3)

    def test_scope_detects_all_patch_paths_and_move_destination(self):
        events = [{"type": "custom_tool_call", "name": "apply_patch", "input": (
            "*** Begin Patch\n*** Update File: src/allowed.py\n*** Move to: other/moved.py\n"
            "*** Add File: other/new.py\n*** Delete File: other/old.py\n*** End Patch"
        )}]
        alert = codex_ctl.detect_shadow_guard(events, {"allowed_files": ["src/allowed.py"]})
        self.assertEqual(alert["kind"], "scope_violation")
        self.assertEqual(alert["files"], ["other/moved.py", "other/new.py", "other/old.py"])
        self.assertEqual(alert["title"], "越界修改警告")
        self.assertIn("other/new.py", alert["detail"])

    def test_read_only_and_write_edit_paths(self):
        for name in ("Write", "Edit", "MultiEdit"):
            for role in ("research", "review", {"read_only": True}):
                with self.subTest(name=name, role=role):
                    events = [{"type": "function_call", "name": name,
                               "arguments": json.dumps({"file_path": "src/a.py", "content": "new"})}]
                    self.assertEqual(codex_ctl.detect_shadow_guard(events, role)["files"], ["src/a.py"])
        read = [{"type": "function_call", "name": "Read", "arguments": '{"file_path":"src/a.py"}'}]
        self.assertIsNone(codex_ctl.detect_shadow_guard(read, "review"))

    def test_allowed_paths_normalize_against_cwd_and_reject_sibling(self):
        scope = {"allowed_files": ["src/a.py"], "cwd": "/workspace/repo"}
        event = {"type": "function_call", "name": "Write", "arguments": {"path": "/workspace/repo/src/./a.py"}}
        self.assertIsNone(codex_ctl.detect_shadow_guard([event], scope))
        event["arguments"]["path"] = "src/../../outside.py"
        self.assertEqual(codex_ctl.detect_shadow_guard([event], scope)["kind"], "scope_violation")
        self.assertIsNone(codex_ctl.detect_shadow_guard([event], {"allowed_files": []}))

    def test_scope_priority_and_turn_reset(self):
        edit = {"type": "function_call", "name": "Edit", "arguments": {"path": "outside.py"}}
        events = self.tool_events(["FAILED"] * 3) + [edit, edit]
        alert = codex_ctl.detect_shadow_guard(events, "review")
        self.assertEqual(alert["kind"], "scope_violation")
        self.assertEqual(alert["files"], ["outside.py"])
        events += [{"type": "task_started"}]
        self.assertIsNone(codex_ctl.detect_shadow_guard(events, "review"))

    def test_external_tool_blocks(self):
        text = ("[external_agent_tool_call: Bash]\ncommand: pytest\n[/external_agent_tool_call]\n"
                "[external_agent_tool_result]\nexit code 1\n[/external_agent_tool_result]\n") * 3
        event = {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}
        self.assertEqual(codex_ctl.detect_shadow_guard([event])["count"], 3)
        event["content"][0]["text"] += "[external_agent_tool_call: Write]\nfile_path: other.py\n[/external_agent_tool_call]"
        self.assertEqual(codex_ctl.detect_shadow_guard([event], "review")["files"], ["other.py"])
        event["content"][0]["text"] = "[external_agent_tool_call: Bash]\ncommand: rm outside.py\n[/external_agent_tool_call]"
        self.assertEqual(codex_ctl.detect_shadow_guard([event], "review")["files"], ["outside.py"])

    def test_timeline_and_summary_include_guard_alert(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "rollout.jsonl"
            meta = {"type": "session_meta", "payload": {"id": "guard", "cwd": tmp, "role": "review"}}
            events = [meta] + self.tool_events(["FAILED"] * 3)
            write_jsonl(path, events)
            self.assertEqual(codex_ctl.summarize_rollout(str(path))["guard_alert"]["kind"], "doom_loop")
            self.assertEqual(codex_ctl.read_thread_timeline(str(path), limit=1)["guard_alert"]["count"], 3)
            events += [{"type": "response_item", "payload": {"type": "function_call", "name": "Write",
                        "arguments": {"file_path": "outside.py"}}}]
            write_jsonl(path, events)
            self.assertEqual(codex_ctl.read_thread_timeline(str(path))["guard_alert"]["kind"], "scope_violation")
            self.assertEqual(codex_ctl.read_thread_timeline(str(path), role_or_scope={"allowed_files": ["outside.py"]})["guard_alert"]["kind"], "doom_loop")
            write_jsonl(path, [meta] + self.tool_events(["ok"]))
            self.assertIsNone(codex_ctl.summarize_rollout(str(path))["guard_alert"])
            self.assertIsNone(codex_ctl.read_thread_timeline(str(path))["guard_alert"])


class TestArenaCommands(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.home = self.root / "codex-home"
        env_patch = mock.patch.dict(os.environ, {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Arena Test")
        self.git("config", "user.email", "arena@example.com")
        self.git("config", "commit.gpgsign", "false")
        (self.repo / "base.txt").write_text("base\n", encoding="utf-8")
        (self.repo / "remove.txt").write_text("remove\n", encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-qm", "initial")

    def git(self, *args, cwd=None):
        return subprocess.check_output(["git", "-C", str(cwd or self.repo), *args], stderr=subprocess.PIPE, text=True).strip()

    def cli(self, *args, expected=0):
        proc = subprocess.run([sys.executable, str(SCRIPT_DIR / "codex_ctl.py"), "--codex-home", str(self.home), *args],
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, expected, proc.stdout + proc.stderr)
        return proc

    def prepare(self, arena_id="match"):
        return json.loads(self.cli("arena-prep", "--cwd", str(self.repo), "--arena-id", arena_id, "--json").stdout)

    def merge_args(self, arena):
        return ["arena-merge", "--repo", str(self.repo), "--worktree", arena["worktree_a"], "--branch", arena["branch_a"],
                "--cleanup-worktree", arena["worktree_b"], "--cleanup-branch", arena["branch_b"], "--json"]

    def discard_args(self, arena):
        return ["arena-discard", "--repo", str(self.repo), "--worktree", arena["worktree_a"], "--worktree", arena["worktree_b"],
                "--branch", arena["branch_a"], "--branch", arena["branch_b"], "--json"]

    def test_prepare_merge_snapshots_winner_and_cleans_both_worktrees(self):
        base_sha = self.git("rev-parse", "HEAD")
        arena = self.prepare()
        self.assertEqual(arena["status"], "prepared")
        self.assertEqual(arena["repo"], str(self.repo))
        self.assertEqual(arena["base_branch"], "main")
        self.assertEqual(arena["base_sha"], base_sha)
        self.assertEqual(arena["arena_id"], "match")
        for side in ("a", "b"):
            worktree = Path(arena[f"worktree_{side}"])
            self.assertEqual(worktree, self.home / "worktrees" / "arenas" / f"match-{side}")
            self.assertEqual(arena[f"branch_{side}"], f"codex-arena/match-{side}")
            self.assertEqual(self.git("rev-parse", "HEAD", cwd=worktree), base_sha)
            (worktree / f"{side}.txt").write_text(side, encoding="utf-8")
        winner = Path(arena["worktree_a"])
        (winner / "base.txt").write_text("winner\n", encoding="utf-8")
        (winner / "remove.txt").unlink()
        result = json.loads(self.cli(*self.merge_args(arena), "--expected-branch", "main", "--expected-sha", base_sha).stdout)
        self.assertEqual(result, {"status": "merged", "merged_branch": arena["branch_a"], "cleaned": True})
        self.assertEqual((self.repo / "a.txt").read_text(), "a")
        self.assertEqual((self.repo / "base.txt").read_text(), "winner\n")
        self.assertFalse((self.repo / "b.txt").exists())
        self.assertFalse((self.repo / "remove.txt").exists())
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(len(self.git("rev-list", "--parents", "-n", "1", "HEAD").split()), 3)
        self.assertEqual(self.git("log", "-1", "--format=%s", "HEAD^2"), "chore(arena): snapshot winner changes")
        for side in ("a", "b"):
            self.assertFalse(Path(arena[f"worktree_{side}"]).exists())
            self.assertNotIn(arena[f"branch_{side}"], self.git("branch", "--list"))
        self.assertEqual(len(codex_ctl._arena_worktrees(str(self.repo))), 1)

    def test_conflict_aborts_merge_and_keeps_worktrees_for_discard(self):
        arena = self.prepare("conflict")
        (Path(arena["worktree_a"]) / "base.txt").write_text("winner\n", encoding="utf-8")
        (Path(arena["worktree_b"]) / "loser.txt").write_text("loser\n", encoding="utf-8")
        (self.repo / "base.txt").write_text("main\n", encoding="utf-8")
        self.git("add", "base.txt")
        self.git("commit", "-qm", "main change")
        main_sha = self.git("rev-parse", "HEAD")
        result = json.loads(self.cli(*self.merge_args(arena), expected=2).stdout)
        self.assertEqual(result, {"status": "conflict", "conflicts": ["base.txt"]})
        self.assertEqual(self.git("rev-parse", "HEAD"), main_sha)
        self.assertEqual((self.repo / "base.txt").read_text(), "main\n")
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertFalse((self.repo / self.git("rev-parse", "--git-path", "MERGE_HEAD")).exists())
        for side in ("a", "b"):
            self.assertTrue(Path(arena[f"worktree_{side}"]).is_dir())
            self.assertIn(arena[f"branch_{side}"], self.git("branch", "--list"))
        self.assertEqual(self.git("status", "--porcelain", cwd=arena["worktree_a"]), "")
        result = json.loads(self.cli(*self.discard_args(arena)).stdout)
        self.assertEqual(result["status"], "discarded")
        self.assertEqual(result["removed_worktrees"], [arena["worktree_a"], arena["worktree_b"]])
        self.assertEqual(result["removed_branches"], [arena["branch_a"], arena["branch_b"]])
        for side in ("a", "b"):
            self.assertFalse(Path(arena[f"worktree_{side}"]).exists())
        repeated = json.loads(self.cli(*self.discard_args(arena)).stdout)
        self.assertEqual(repeated, {"status": "discarded", "removed_worktrees": [], "removed_branches": []})

    def test_dirty_main_refuses_before_snapshot_or_cleanup(self):
        arena = self.prepare("dirty")
        winner = Path(arena["worktree_a"])
        (winner / "winner.txt").write_text("pending\n", encoding="utf-8")
        initial_sha = self.git("rev-parse", "HEAD")
        for state in ("untracked", "modified", "staged"):
            with self.subTest(state=state):
                if state == "untracked":
                    (self.repo / "user.txt").write_text("user work\n", encoding="utf-8")
                else:
                    (self.repo / "base.txt").write_text("user changes\n", encoding="utf-8")
                    if state == "staged":
                        self.git("add", "base.txt")
                before = self.git("status", "--porcelain")
                proc = self.cli(*self.merge_args(arena), expected=1)
                self.assertIn("uncommitted changes", proc.stderr)
                self.assertEqual(self.git("status", "--porcelain"), before)
                self.assertEqual(self.git("rev-parse", "HEAD", cwd=winner), initial_sha)
                self.assertEqual(self.git("status", "--porcelain", cwd=winner), "?? winner.txt")
                self.assertTrue(Path(arena["worktree_b"]).is_dir())
                if state == "untracked":
                    (self.repo / "user.txt").unlink()
        self.cli(*self.discard_args(arena))

    def test_detached_head_and_existing_arena_rejection(self):
        sha = self.git("rev-parse", "HEAD")
        self.git("checkout", "--detach", "-q", sha)
        arena = self.prepare("detached")
        self.assertEqual(arena["base_branch"], sha)
        self.assertEqual(arena["base_sha"], sha)
        self.assertIn("already exists", self.cli("arena-prep", "--cwd", str(self.repo), "--arena-id", "detached", expected=1).stderr)
        self.assertEqual(len(codex_ctl._arena_worktrees(str(self.repo))), 3)
        self.cli(*self.discard_args(arena))

    def test_merge_already_committed_winner_and_unicode_arena_id(self):
        arena = self.prepare("中文擂台")
        winner = Path(arena["worktree_a"])
        (winner / "committed.txt").write_text("winner commit\n", encoding="utf-8")
        self.git("add", "-A", cwd=winner)
        self.git("commit", "-qm", "winner already committed", cwd=winner)
        winner_sha = self.git("rev-parse", "HEAD", cwd=winner)
        result = json.loads(self.cli(*self.merge_args(arena)).stdout)
        self.assertEqual(result["status"], "merged")
        self.assertEqual(self.git("rev-parse", "HEAD^2"), winner_sha)
        self.assertEqual((self.repo / "committed.txt").read_text(), "winner commit\n")
        self.assertFalse(winner.exists())
        self.assertFalse(Path(arena["worktree_b"]).exists())

    def test_prep_rejects_non_repository_unborn_head_and_path_escape(self):
        proc = self.cli("arena-prep", "--cwd", str(self.root), "--arena-id", "bad", expected=1)
        self.assertIn("not a git repository", proc.stderr.lower())
        empty = self.root / "empty"
        empty.mkdir()
        self.git("init", "-q", cwd=empty)
        proc = self.cli("arena-prep", "--cwd", str(empty), "--arena-id", "empty", expected=1)
        self.assertIn("at least one HEAD commit", proc.stderr)
        proc = self.cli("arena-prep", "--cwd", str(self.repo), "--arena-id", "../../escape", expected=1)
        self.assertIn("arena-id", proc.stderr)
        self.assertFalse(self.home.exists())

    def test_discard_rejects_outside_paths_and_ignores_missing_arena_paths(self):
        unrelated = self.root / "unrelated"
        unrelated.mkdir()
        (unrelated / "keep.txt").write_text("keep", encoding="utf-8")
        proc = self.cli("arena-discard", "--repo", str(self.repo), "--worktree", str(unrelated), expected=1)
        self.assertIn("must be inside", proc.stderr)
        result = json.loads(self.cli("arena-discard", "--repo", str(self.repo),
                                     "--worktree", str(self.home / "worktrees" / "arenas" / "missing"),
                                     "--branch", "codex-arena/missing", "--json").stdout)
        self.assertEqual(result, {"status": "discarded", "removed_worktrees": [], "removed_branches": []})
        self.assertEqual((unrelated / "keep.txt").read_text(), "keep")

    def test_merge_rejects_worktree_branch_mismatch(self):
        arena = self.prepare("mismatch")
        args = self.merge_args(arena)
        args[args.index("--branch") + 1] = arena["branch_b"]
        self.assertIn("checked out on --branch", self.cli(*args, expected=1).stderr)
        self.assertEqual(self.git("rev-parse", "HEAD"), arena["base_sha"])
        self.cli(*self.discard_args(arena))

    def test_expected_branch_and_sha_refuse_before_snapshot(self):
        arena = self.prepare("expected")
        winner = Path(arena["worktree_a"])
        (winner / "pending.txt").write_text("pending", encoding="utf-8")
        self.git("checkout", "-qb", "other")
        for flag, expected in (("--expected-branch", "main"), ("--expected-sha", "0" * 40)):
            with self.subTest(flag=flag):
                proc = self.cli(*self.merge_args(arena), flag, expected, expected=1)
                self.assertIn("arena-merge refused: expected", proc.stderr)
                self.assertEqual(self.git("rev-parse", "HEAD"), arena["base_sha"])
                self.assertEqual(self.git("rev-parse", "HEAD", cwd=winner), arena["base_sha"])
                self.assertEqual(self.git("status", "--porcelain", cwd=winner), "?? pending.txt")
                self.assertTrue(Path(arena["worktree_b"]).exists())
        self.cli(*self.discard_args(arena))

    def test_expected_detached_sha_can_merge(self):
        self.git("checkout", "--detach", "-q")
        arena = self.prepare("expected-detached")
        proc = self.cli(*self.merge_args(arena), "--expected-branch", "main", expected=1)
        self.assertIn("expected branch main", proc.stderr)
        (Path(arena["worktree_a"]) / "winner.txt").write_text("winner", encoding="utf-8")
        result = json.loads(self.cli(*self.merge_args(arena), "--expected-branch", arena["base_sha"],
                                     "--expected-sha", arena["base_sha"]).stdout)
        self.assertEqual(result["status"], "merged")

    def test_ordinary_branches_and_worktrees_are_never_removed(self):
        arena = self.prepare("ownership")
        feature = self.home / "worktrees" / "arenas" / "ordinary"
        self.git("worktree", "add", "-b", "feature", str(feature))
        (feature / "pending.txt").write_text("user work", encoding="utf-8")
        for command in (
            ["arena-merge", "--repo", str(self.repo), "--worktree", str(feature), "--branch", "feature"],
            ["arena-discard", "--repo", str(self.repo), "--worktree", str(feature)],
            ["arena-discard", "--repo", str(self.repo), "--branch", "feature"],
            self.merge_args(arena) + ["--cleanup-worktree", str(feature)],
            self.merge_args(arena) + ["--cleanup-branch", "feature"],
        ):
            with self.subTest(command=command):
                self.assertIn("codex-arena/", self.cli(*command, expected=1).stderr)
                self.assertEqual((feature / "pending.txt").read_text(), "user work")
                self.assertEqual(self.git("rev-parse", "HEAD"), arena["base_sha"])
                self.assertTrue(Path(arena["worktree_a"]).exists())
                self.assertTrue(Path(arena["worktree_b"]).exists())
        self.cli(*self.discard_args(arena))

    def test_arena_prefix_does_not_authorize_outside_worktrees_or_symlink_escape(self):
        outside = self.root / "outside"
        self.git("worktree", "add", "-b", "codex-arena/outside", str(outside))
        arena_root = self.home / "worktrees" / "arenas"
        arena_root.mkdir(parents=True)
        alias = arena_root / "alias"
        alias.symlink_to(outside, target_is_directory=True)
        for worktree in (outside, alias, arena_root):
            for command in (
                ["arena-merge", "--repo", str(self.repo), "--worktree", str(worktree), "--branch", "codex-arena/outside"],
                ["arena-discard", "--repo", str(self.repo), "--worktree", str(worktree), "--branch", "codex-arena/outside"],
            ):
                with self.subTest(worktree=worktree, command=command[0]):
                    self.assertIn("must be inside", self.cli(*command, expected=1).stderr)
                    self.assertTrue(outside.exists())
                    self.assertIn("codex-arena/outside", self.git("branch", "--list"))

    def test_prep_rejects_existing_symlink_escape_before_creating_either_side(self):
        arena_root = self.home / "worktrees" / "arenas"
        arena_root.mkdir(parents=True)
        (arena_root / "escape-b").symlink_to(self.root, target_is_directory=True)
        proc = self.cli("arena-prep", "--cwd", str(self.repo), "--arena-id", "escape", expected=1)
        self.assertIn("must be inside", proc.stderr)
        self.assertEqual(len(codex_ctl._arena_worktrees(str(self.repo))), 1)
        self.assertEqual(self.git("branch", "--list", "codex-arena/*"), "")

    def test_arena_ids_are_ascii_and_empty_or_chinese_ids_use_hash(self):
        for raw_id in ("", "中文", "hello 中文 ! world"):
            with self.subTest(raw_id=raw_id):
                arena = self.prepare(raw_id)
                self.assertEqual(arena["arena_id"], raw_id)
                for side in ("a", "b"):
                    branch_id = arena[f"branch_{side}"].removeprefix("codex-arena/")
                    self.assertRegex(branch_id, r"^[A-Za-z0-9._-]+$")
                    self.assertEqual(Path(arena[f"worktree_{side}"]).name, branch_id)
                    if raw_id in ("", "中文"):
                        self.assertRegex(branch_id, r"^arena-[0-9a-f]+-[ab]$")
                self.cli(*self.discard_args(arena))

    def test_second_prep_failure_rolls_back_first_worktree_and_all_new_branches(self):
        args = codex_ctl.build_parser().parse_args([
            "--codex-home", str(self.home), "arena-prep", "--cwd", str(self.repo), "--arena-id", "rollback", "--json"])
        git = codex_ctl._arena_git

        def fail_second(repo, *command, **kwargs):
            if command[:3] == ("worktree", "add", "-b") and command[3].endswith("-b"):
                git(repo, "branch", command[3], command[-1])
                raise ValueError("second worktree creation failed")
            return git(repo, *command, **kwargs)

        with mock.patch.object(codex_ctl, "_arena_git", side_effect=fail_second):
            with self.assertRaisesRegex(ValueError, "second worktree creation failed"):
                args.func(args)
        self.assertEqual(len(codex_ctl._arena_worktrees(str(self.repo))), 1)
        self.assertEqual(self.git("branch", "--list", "codex-arena/*"), "")
        self.assertFalse((self.home / "worktrees" / "arenas" / "rollback-a").exists())
        self.assertFalse((self.home / "worktrees" / "arenas" / "rollback-b").exists())

    def test_merge_cleanup_failure_keeps_merged_status_and_exit_zero(self):
        for failing_step in ("worktree", "branch"):
            with self.subTest(failing_step=failing_step):
                arena = self.prepare(f"cleanup-{failing_step}")
                filename = f"winner-{failing_step}.txt"
                (Path(arena["worktree_a"]) / filename).write_text("merged", encoding="utf-8")
                args = codex_ctl.build_parser().parse_args(["--codex-home", str(self.home), *self.merge_args(arena)])
                git = codex_ctl._arena_git

                def fail_cleanup(repo, *command, **kwargs):
                    if ((failing_step == "worktree" and command[:2] == ("worktree", "remove") and command[-1] == arena["worktree_b"])
                            or (failing_step == "branch" and command[:2] == ("branch", "-D") and command[-1] == arena["branch_b"])):
                        raise ValueError("simulated cleanup failure")
                    return git(repo, *command, **kwargs)

                out = io.StringIO()
                with mock.patch.object(codex_ctl, "_arena_git", side_effect=fail_cleanup), redirect_stdout(out):
                    self.assertEqual(args.func(args), 0)
                result = json.loads(out.getvalue())
                self.assertEqual(result["status"], "merged")
                self.assertFalse(result["cleaned"])
                self.assertIn("simulated cleanup failure", result["cleanup_errors"])
                self.assertEqual((self.repo / filename).read_text(), "merged")
                self.assertFalse(Path(arena["worktree_a"]).exists())
                self.cli(*self.discard_args(arena))


@unittest.skipUnless(shutil.which("node"), "Node.js is required for installer regressions")
class TestInstallerPaths(unittest.TestCase):
    def run_installer(self, source, config, *flags):
        return subprocess.run(["node", str(source / "install.mjs"), *flags], capture_output=True, text=True,
                              env={**os.environ, "GEMINI_CONFIG_DIR": str(config)})

    def make_source(self, source):
        source.mkdir(parents=True)
        installer = Path(__file__).resolve().parents[1] / "install.mjs"
        shutil.copyfile(installer, source / "install.mjs")
        (source / "plugin.json").write_text("{}", encoding="utf-8")

    def test_parent_symlink_alias_cannot_remove_source_or_ancestor(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = root / "config"
            target = config / "plugins" / "codex-bridge"
            alias = root / "alias"
            alias.symlink_to(config, target_is_directory=True)
            for nested in (False, True):
                with self.subTest(nested=nested):
                    source = target / "nested" if nested else target
                    self.make_source(source)
                    (target / ".codex-bridge-install.json").write_text('{"installer":"codex-bridge"}', encoding="utf-8")
                    proc = self.run_installer(source, alias, "--uninstall")
                    self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                    self.assertIn("Target contains source repository", proc.stderr)
                    self.assertTrue((source / "install.mjs").is_file())

    def test_uninstall_only_unlinks_destination_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "source"
            self.make_source(source)
            config = root / "config"
            target = config / "plugins" / "codex-bridge"
            target.parent.mkdir(parents=True)
            for referent in (source, root / "missing"):
                with self.subTest(referent=referent):
                    target.symlink_to(referent, target_is_directory=True)
                    proc = self.run_installer(source, config, "--uninstall")
                    self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                    self.assertFalse(os.path.lexists(target))
                    self.assertTrue((source / "install.mjs").is_file())


if __name__ == "__main__":
    unittest.main()
