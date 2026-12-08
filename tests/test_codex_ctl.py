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
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "skills" / "agy-codex-bridge" / "scripts"
sys.path.insert(0, str(SCRIPT_DIR))
import codex_ctl  # noqa: E402

LONG_PROMPT = ('长提示词 🚀 "双引号" & PowerShell \\path\n' * 1600)


def write_jsonl(path: Path, records: list) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def snapshot_fixture(repo: Path, message: str, parent: bool = True) -> None:
    """Populate temporary Git histories without invoking git commit."""
    git = ["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.com"]
    tree = subprocess.check_output([*git, "write-tree"], text=True).strip()
    parents = ["-p", "HEAD"] if parent else []
    sha = subprocess.check_output([*git, "commit-tree", tree, *parents, "-m", message], text=True).strip()
    subprocess.check_call([*git, "update-ref", "HEAD", sha])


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

    def test_new_passes_optional_model_and_normalized_effort_as_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            for model in (None, "gpt-5.3-codex", "custom/local-model"):
                argv = ["new", "--cwd", tmp, "--message", "实现模型透传", "--json"]
                if model:
                    argv += ["--model", model, "--effort", "XHigh"]
                args = codex_ctl.build_parser().parse_args(argv)
                proc = mock.Mock(returncode=0, stdout='{"type":"thread.started","thread_id":"new-thread"}\n', stderr="")
                with self.subTest(model=model), mock.patch.dict(os.environ, {"CODEX_BOARD_DATA_DIR": ""}), \
                     mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                     mock.patch.object(codex_ctl.subprocess, "run", return_value=proc) as run, redirect_stdout(io.StringIO()):
                    self.assertEqual(args.func(args), 0)
                    command = run.call_args.args[0]
                    self.assertEqual(command[:2], ["/fake/codex", "exec"])
                    self.assertEqual(command[-1], "-")
                    self.assertEqual(run.call_args.kwargs["input"], "[From Antigravity Gemini]\n实现模型透传")
                    if model:
                        offset = command.index("-m")
                        self.assertEqual(command[offset:offset + 4], ["-m", model, "-c", 'model_reasoning_effort="xhigh"'])
                    else:
                        self.assertNotIn("-m", command)
                        self.assertNotIn("-c", command)

    def test_new_inherits_board_prefs_default_model_and_effort(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "board-data"
            data_dir.mkdir()
            (data_dir / "prefs.json").write_text(json.dumps({
                "default_model": "gpt-5.4",
                "default_effort": "xhigh",
            }), encoding="utf-8")
            codex_home = Path(tmp) / "codex"
            codex_home.mkdir()
            (codex_home / "models_cache.json").write_text(json.dumps({
                "models": [
                    {"slug": "gpt-5.4", "supported_reasoning_levels": ["low", "medium", "high", "xhigh"]},
                    {"slug": "gpt-mini", "supported_reasoning_levels": ["low", "medium"]},
                ]
            }), encoding="utf-8")
            proc = mock.Mock(returncode=0, stdout='{"type":"thread.started","thread_id":"pref-thread"}\n', stderr="")
            with mock.patch.dict(os.environ, {"CODEX_BOARD_DATA_DIR": str(data_dir)}), \
                 mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run", return_value=proc) as run, redirect_stdout(io.StringIO()):
                # 1. Inherits both default_model and default_effort when omitted
                args = codex_ctl.build_parser().parse_args(["--codex-home", str(codex_home), "new", "--cwd", tmp, "--message", "use defaults", "--json"])
                self.assertEqual(args.func(args), 0)
                cmd = run.call_args.args[0]
                self.assertEqual(cmd[cmd.index("-m"):cmd.index("-m") + 4], ["-m", "gpt-5.4", "-c", 'model_reasoning_effort="xhigh"'])

                # 2. Explicit model with unsupported default_effort drops the incompatible default_effort
                args2 = codex_ctl.build_parser().parse_args(["--codex-home", str(codex_home), "new", "--cwd", tmp, "--model", "gpt-mini", "--message", "override model", "--json"])
                self.assertEqual(args2.func(args2), 0)
                cmd2 = run.call_args.args[0]
                self.assertEqual(cmd2[cmd2.index("-m"):cmd2.index("-m") + 2], ["-m", "gpt-mini"])
                self.assertNotIn("-c", cmd2)

                # 3. Explicit model & effort override prefs
                args3 = codex_ctl.build_parser().parse_args(["--codex-home", str(codex_home), "new", "--cwd", tmp, "--model", "gpt-mini", "--effort", "medium", "--message", "override both", "--json"])
                self.assertEqual(args3.func(args3), 0)
                cmd3 = run.call_args.args[0]
                self.assertEqual(cmd3[cmd3.index("-m"):cmd3.index("-m") + 4], ["-m", "gpt-mini", "-c", 'model_reasoning_effort="medium"'])

    def test_new_streams_full_long_prompt_in_default_and_timeout_modes(self):
        with tempfile.TemporaryDirectory() as tmp:
            message_file = Path(tmp) / "prompt.txt"
            message_file.write_bytes(LONG_PROMPT.encode("utf-8"))
            self.assertGreater(len(LONG_PROMPT), 32767)
            for timeout in (0, 2):
                with self.subTest(timeout=timeout):
                    args = codex_ctl.build_parser().parse_args([
                        "--codex-home", tmp, "new", "--cwd", tmp, "--message-file", str(message_file),
                        "--timeout", str(timeout), "--json",
                    ])
                    outcome = (True, None, "", "", 123) if timeout else (False, 0, "", "", None)
                    with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl, "_run_exec_command", return_value=outcome) as run, redirect_stdout(io.StringIO()):
                        self.assertEqual(args.func(args), 124 if timeout else 0)
                    argv = run.call_args.args[0]
                    self.assertEqual(argv[-1], "-")
                    self.assertNotIn(LONG_PROMPT, argv)
                    self.assertEqual(run.call_args.kwargs, {
                        "timeout": timeout,
                        "input_text": "[From Antigravity Gemini]\n" + LONG_PROMPT,
                    })

    def test_new_worktree_verifies_resolved_cwd_on_completion_and_timeout(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo, worktree, sessions = (root / name for name in ("repo", "worktree", "sessions"))
            for directory in (repo, worktree, sessions):
                directory.mkdir()
            rollout = sessions / "rollout-worktree-thread.jsonl"
            thread_started = '{"type":"thread.started","thread_id":"worktree-thread"}\n'
            args = codex_ctl.build_parser().parse_args([
                "--codex-home", tmp, "new", "--cwd", str(repo), "--worktree", "--verify-cwd", "-m", "hi", "--json",
            ])
            for timed_out in (False, True):
                for source in ("context", "meta", "parent", "unavailable", "no_rollout", "no_thread"):
                    with self.subTest(timed_out=timed_out, source=source):
                        meta_cwd = worktree if source == "meta" else repo
                        if source == "no_rollout":
                            rollout.unlink(missing_ok=True)
                        else:
                            records = [{"type": "session_meta", "payload": {"id": "worktree-thread", "cwd": str(meta_cwd)}}]
                            if source in ("context", "unavailable"):
                                records.append({"type": "turn_context", "payload": {"cwd": str(worktree)}})
                                context_cwd = worktree if source == "context" else root / "not-created"
                                records.append({"type": "turn_context", "payload": {"cwd": str(context_cwd)}})
                            write_jsonl(rollout, records)
                        result = (timed_out, None if timed_out else 0, "" if source == "no_thread" else thread_started, "", 123)
                        out = io.StringIO()
                        with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                             mock.patch.object(codex_ctl, "_run_exec_command", return_value=result), \
                             mock.patch.object(codex_ctl, "git_status_short", return_value=["?? worktree.txt"]) as status, \
                             redirect_stdout(out):
                            self.assertEqual(args.func(args), 124 if timed_out else 0)
                        data = json.loads(out.getvalue())
                        if source in ("context", "meta"):
                            status.assert_called_once_with(str(worktree))
                            self.assertEqual(data["cwd"], str(worktree))
                            self.assertEqual(data["git_status"], ["?? worktree.txt"])
                            self.assertNotIn("verify_cwd_note", data)
                        else:
                            status.assert_not_called()
                            self.assertEqual(data["cwd"], str(repo))
                            self.assertNotIn("git_status", data)
                            self.assertEqual(data["verify_cwd_note"], "Worktree cwd not yet resolved; re-verify with status --thread <id> --verify-cwd once created.")

    def test_new_and_send_reject_invalid_effort_before_dispatch(self):
        for command in ("new", "send"):
            for effort in ("extreme", '"high"', "'high'", 'high"'):
                with self.subTest(command=command, effort=effort):
                    err = io.StringIO()
                    with mock.patch.object(sys, "argv", ["codex_ctl.py", command, "-m", "hi", "--effort", effort]), \
                         mock.patch.object(codex_ctl, "find_codex_bin") as find_codex, redirect_stderr(err):
                        with self.assertRaises(SystemExit) as raised:
                            codex_ctl.main()
                    self.assertEqual(raised.exception.code, 2)
                    self.assertIn("argument --effort: invalid choice", err.getvalue())
                    find_codex.assert_not_called()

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
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, "tempdir", tmp), \
             mock.patch.object(codex_ctl.sys, "platform", "win32"), \
             mock.patch.object(codex_ctl.subprocess, "Popen") as popen, \
             redirect_stdout(io.StringIO()):
            self.assertEqual(codex_ctl._run_exec_resume("codex.exe", {"thread_id": "thread", "cwd": os.getcwd()}, "continue", args, 0), 0)
        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x200)
        self.assertNotIn("start_new_session", popen.call_args.kwargs)

    def test_exec_without_timeout_pipes_input_without_temporary_files(self):
        proc = subprocess.CompletedProcess(["codex", "exec", "-"], 0, "done", "")
        with mock.patch.object(codex_ctl.subprocess, "run", return_value=proc) as run, \
             mock.patch.object(tempfile, "NamedTemporaryFile") as make_temp:
            self.assertEqual(codex_ctl._run_exec_command(proc.args, input_text=LONG_PROMPT), (False, 0, "done", "", None))
        run.assert_called_once_with(proc.args, cwd=None, input=LONG_PROMPT, capture_output=True,
                                    text=True, encoding="utf-8", errors="replace")
        make_temp.assert_not_called()

    def test_exec_timeout_stdin_is_utf8_and_follows_platform_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, "tempdir", tmp):
            for timed_out in (False, True):
                with self.subTest(timed_out=timed_out):
                    cmd = ["codex", "exec", "-"]
                    out_err_paths = []

                    def wait(*, timeout):
                        self.assertEqual(timeout, 2)
                        if timed_out:
                            raise subprocess.TimeoutExpired(cmd, timeout)
                        return 0

                    def spawn(argv, *, stdin, stdout, stderr, **kwargs):
                        self.assertEqual(argv, cmd)
                        self.assertEqual(stdin.read(), LONG_PROMPT.encode("utf-8"))
                        out_err_paths.extend(Path(handle.name) for handle in (stdout, stderr))
                        stdout.write(b"progress")
                        stdout.flush()
                        return mock.Mock(pid=123, wait=wait)

                    with mock.patch.object(codex_ctl.subprocess, "Popen", side_effect=spawn) as popen:
                        self.assertEqual(codex_ctl._run_exec_command(cmd, timeout=2, input_text=LONG_PROMPT),
                                         (timed_out, None if timed_out else 0, "progress", "", 123))
                    self.assertTrue(popen.call_args.kwargs["stdin"].closed)
                    self.assertEqual([file.exists() for file in out_err_paths], [os.name == "nt" and timed_out] * 2)
                    self.assertEqual([p.name for p in Path(tmp).glob("*.stdin")], [])
                    for file in out_err_paths:
                        file.unlink(missing_ok=True)
            # Verify Windows delete-on-close path: real subprocess on Windows, flag verification on POSIX.
            if os.name == "nt":
                fh = codex_ctl._make_stdin_file("hello-win-中文")
                child = subprocess.Popen(
                    [sys.executable, "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())"],
                    stdin=fh, stdout=subprocess.PIPE,
                )
                fh.close()
                out_bytes, _ = child.communicate(timeout=10)
                self.assertEqual(child.returncode, 0)
                self.assertEqual(out_bytes, "hello-win-中文".encode("utf-8"))
                self.assertEqual([p.name for p in Path(tmp).glob("*.stdin")], [])
            else:
                opened_flags = []
                created_paths = []
                real_open = os.open
                fake_temp_flag = 0x40000000

                def fake_win_open(path, flags, mode=0o777):
                    opened_flags.append(flags)
                    created_paths.append(path)
                    return real_open(path, flags & ~fake_temp_flag, mode)

                with mock.patch.object(codex_ctl.os, "name", "nt"), \
                     mock.patch.object(codex_ctl.os, "O_TEMPORARY", fake_temp_flag, create=True), \
                     mock.patch.object(codex_ctl.os, "open", side_effect=fake_win_open):
                    fh = codex_ctl._make_stdin_file("hello-win")
                    try:
                        self.assertEqual(fh.read(), b"hello-win")
                    finally:
                        fh.close()
                for p in created_paths:
                    Path(p).unlink(missing_ok=True)
                self.assertEqual(len(opened_flags), 1)
                self.assertTrue(opened_flags[0] & fake_temp_flag)

    def test_emit_json_writes_utf8_even_on_cp1252_stdout(self):
        raw = io.BytesIO()
        wrapped = io.TextIOWrapper(raw, encoding="cp1252", errors="strict")
        with mock.patch.object(sys, "stdout", wrapped):
            codex_ctl.emit({"arena_id": "中文", "status": "prepared"}, True)
        self.assertEqual(json.loads(raw.getvalue().decode("utf-8")), {"arena_id": "中文", "status": "prepared"})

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
        real_popen = subprocess.Popen
        spawned = []

        def track_popen(*args, **kwargs):
            proc = real_popen(*args, **kwargs)
            spawned.append(proc)
            return proc

        with mock.patch.object(codex_ctl.subprocess, "Popen", side_effect=track_popen):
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
            self.assertEqual(len(spawned), 1)
            self.assertIsNone(spawned[0].poll())
        finally:
            for proc in spawned:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except OSError:
                    pass

    def test_turn_context_model_effort_and_desktop_first_latest(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            ws = str(Path(tmp) / "repo")
            Path(ws).mkdir()
            desktop_rollout = sessions / "rollout-desktop.jsonl"
            write_jsonl(desktop_rollout, [
                {"type": "session_meta", "payload": {"id": "desktop-1", "cwd": ws, "originator": "Codex Desktop"}},
                {"type": "turn_context", "payload": {"model": "gpt-6.2-sol", "effort": "xhigh"}},
                {"type": "event_msg", "payload": {"type": "task_complete"}},
            ])
            headless_rollout = sessions / "rollout-headless.jsonl"
            write_jsonl(headless_rollout, [
                {"type": "session_meta", "payload": {"id": "headless-1", "cwd": ws, "originator": "codex_exec"}},
                {"type": "turn_context", "payload": {"model": "gpt-6.2-astra", "effort": "medium"}},
                {"type": "event_msg", "payload": {"type": "task_complete"}},
            ])
            # Make headless newer than desktop to verify Desktop-First preference for --thread latest
            now = time.time()
            os.utime(desktop_rollout, (now - 10, now - 10))
            os.utime(headless_rollout, (now, now))

            d_info = codex_ctl.summarize_rollout(str(desktop_rollout))
            self.assertEqual(d_info["model"], "gpt-6.2-sol")
            self.assertEqual(d_info["effort"], "xhigh")
            self.assertEqual(d_info["originator_kind"], "desktop")

            h_info = codex_ctl.summarize_rollout(str(headless_rollout))
            self.assertEqual(h_info["model"], "gpt-6.2-astra")
            self.assertEqual(h_info["effort"], "medium")
            self.assertEqual(h_info["originator_kind"], "headless")

            latest = codex_ctl.resolve_thread("latest", codex_home=tmp, cwd=ws)
            self.assertEqual(latest["thread_id"], "desktop-1")

    def test_latest_model_and_effort_stay_together_in_tail_and_older_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-long.jsonl"
            filler = {"type": "event_msg", "payload": {"text": "字" * 46000}}
            earlier = [
                {"type": "session_meta", "payload": {"id": "long"}},
                {"type": "turn_context", "payload": {"model": "old-model", "effort": "low"}},
                filler,
                {"type": "turn_context", "payload": {"model": "middle-model", "effort": "medium"}},
            ]
            for effort_fields in ({"effort": "high"}, {"effort": None}, {}):
                for after in ([], [filler, filler]):
                    with self.subTest(effort_fields=effort_fields, older_blocks=bool(after)):
                        write_jsonl(rollout, earlier + [
                            {"type": "turn_context", "payload": {"model": "latest-model", **effort_fields}},
                            {"type": "turn_context", "payload": {"effort": "ultra"}},
                            *after,
                        ])
                        if after:
                            self.assertFalse(any(event["type"] == "turn_context"
                                                 for event in codex_ctl.read_tail_events(str(rollout))))
                        info = codex_ctl.summarize_rollout(str(rollout))
                        self.assertEqual((info["model"], info["effort"]), ("latest-model", effort_fields.get("effort")))

    def test_latest_searches_past_ten_headless_sessions_in_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            ws = str(Path(tmp) / "repo")
            other = sessions / "rollout-other-desktop.jsonl"
            write_jsonl(other, [{"type": "session_meta", "payload": {
                "id": "other-desktop", "cwd": tmp, "originator": "Codex Desktop",
            }}])
            os.utime(other, (1001, 1001))
            for index, (tid, originator) in enumerate([
                *((f"headless-{i}", "codex_exec") for i in range(10)),
                ("desktop", "Codex Desktop"), ("older-desktop", "CODEX-DESKTOP"),
                ("tui", "codex_tui"), ("unknown", None),
            ]):
                path = sessions / f"rollout-{tid}.jsonl"
                meta = {"id": tid, "cwd": ws}
                if originator is not None:
                    meta["originator"] = originator
                write_jsonl(path, [{"type": "session_meta", "payload": meta}])
                os.utime(path, (1000 - index, 1000 - index))
            self.assertEqual(codex_ctl.resolve_thread("latest", tmp, ws)["thread_id"], "desktop")

            (sessions / "rollout-desktop.jsonl").unlink()
            (sessions / "rollout-older-desktop.jsonl").unlink()
            for tid in ("tui", "unknown"):
                self.assertEqual(codex_ctl.resolve_thread(tid, tmp)["originator_kind"], "cli")
            self.assertEqual(codex_ctl.resolve_thread("latest", tmp, ws)["thread_id"], "headless-0")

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

    def test_watch_requires_new_turn_and_ignores_old_receipts(self):
        def event(kind, turn_id=None, **fields):
            return {"type": "event_msg", "payload": {"type": kind, "turn_id": turn_id, **fields}}

        tool_call = {"type": "response_item", "payload": {"type": "function_call", "name": "old-tool"}}
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-watch.jsonl"
            for terminal, expected in (("task_complete", "completed"), ("turn_aborted", "aborted")):
                with self.subTest(terminal=terminal):
                    write_jsonl(rollout, [
                        event("task_started", "old"), event("agent_message", message="old text"), tool_call,
                        event(terminal, "old", last_agent_message="old terminal"),
                    ])
                    timeout = codex_ctl.watch_rollout(str(rollout), 0, timeout_sec=0.01,
                                                      require_task_started=True, ignore_turn_id="old")
                    self.assertEqual(timeout["status"], "timeout")
                    self.assertFalse(timeout["saw_task_started"])
                    self.assertEqual((timeout["partial_reply"], timeout["tool_calls"]), ("", 0))
                    with rollout.open("a", encoding="utf-8") as fh:
                        for item in [
                            event("agent_message", message="late old text"), tool_call,
                            event("task_started", "new"), event("task_complete", "old"), event("turn_aborted", "old"),
                            event(terminal, "new"),
                        ]:
                            fh.write(json.dumps(item) + "\n")
                    result = codex_ctl.watch_rollout(str(rollout), 0, timeout_sec=1,
                                                     require_task_started=True, ignore_turn_id="old")
                    self.assertEqual((result["status"], result["turn_id"]), (expected, "new"))
                    self.assertEqual((result["reply"], result["tool_calls"]), ("", 0))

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

    def test_timeline_keeps_event_and_work_group_ids_when_window_moves(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-sliding.jsonl"
            user = {"type": "response_item", "payload": {
                "type": "message", "role": "user", "content": [{"type": "input_text", "text": "Check files"}],
            }}
            commentary = {"type": "response_item", "payload": {
                "type": "message", "role": "assistant", "phase": "commentary",
                "content": [{"type": "output_text", "text": "Checking."}],
            }}
            final_answer = {"type": "response_item", "payload": {
                "type": "message", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Done."}],
            }}
            steps = [
                {"type": "response_item", "payload": {
                    "type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": f"echo step-{i}"}),
                }}
                for i in range(85)
            ]
            write_jsonl(rollout, [
                {"type": "session_meta", "payload": {"id": "sliding", "cwd": tmp}},
                {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "native-turn"}},
                user, commentary, *steps[:78],
            ])
            before = codex_ctl.read_thread_timeline(str(rollout), limit=80)["timeline"]
            self.assertEqual(before[0]["turn_id"], "native-turn")
            with rollout.open("a", encoding="utf-8") as fh:
                for step in steps[78:]:
                    fh.write(json.dumps(step) + "\n")
            after = codex_ctl.read_thread_timeline(str(rollout), limit=80)["timeline"]
            self.assertEqual(len(after), 80)
            self.assertTrue(all(event["kind"] == "tool" for event in after))
            self.assertEqual(after[:73], before[-73:], "overlapping events retain their IDs and work-group membership")
            first_group_id = before[-1]["work_group_id"]
            self.assertTrue(first_group_id.startswith("native-turn:wg-"))
            self.assertEqual({event["work_group_id"] for event in after}, {first_group_id})
            self.assertEqual(len({event["event_id"] for event in after}), 80)

            with rollout.open("a", encoding="utf-8") as fh:
                for event in [final_answer, commentary, user, commentary, {"type": "event_msg", "payload": {"type": "turn_aborted"}}]:
                    fh.write(json.dumps(event) + "\n")
            final, second_group, next_user, next_group, aborted = codex_ctl.read_thread_timeline(str(rollout), limit=5)["timeline"]
            self.assertNotIn("work_group_id", final)
            self.assertTrue(second_group["work_group_id"].startswith("native-turn:wg-"))
            self.assertNotEqual(second_group["work_group_id"], first_group_id)
            self.assertNotEqual(next_user["turn_id"], "native-turn")
            self.assertTrue(next_group["work_group_id"].startswith(f"{next_user['turn_id']}:wg-"))
            self.assertNotIn("work_group_id", aborted)
            self.assertEqual(aborted["turn_id"], next_user["turn_id"])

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
                            "arguments": json.dumps({"cmd": "sed -n '1,80p' skills/agy-codex-bridge/scripts/codex_ctl.py"}),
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
                            "input": "*** Begin Patch\n*** Update File: skills/agy-codex-bridge/scripts/codex_ctl.py\n*** End Patch",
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
            args = parser.parse_args(["--codex-home", tmp, "send", "--thread", "exec-tid", "--cwd", tmp,
                                      "--message", "继续第2轮", "--resume", "--model", "custom/local-model",
                                      "--effort", "ULTRA", "--json"])

            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run", return_value=fake_proc) as m_run, redirect_stdout(io.StringIO()):
                rc = codex_ctl.cmd_send(args)

            self.assertEqual(rc, 0)
            called_cmd = m_run.call_args[0][0]
            self.assertEqual(
                called_cmd,
                ["/fake/codex", "exec", "resume", "-c", 'sandbox_mode="workspace-write"', "--json",
                 "--skip-git-repo-check", "-m", "custom/local-model", "-c", 'model_reasoning_effort="ultra"',
                 "exec-tid", "-"],
            )
            self.assertEqual(m_run.call_args.kwargs["input"], "[From Antigravity Gemini]\n继续第2轮")

    def test_inspect_rollout_normalizes_latest_sandbox_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-policy.jsonl"
            for policy, expected in (
                ({"type": "read_only"}, "read-only"),
                ({"type": "workspace-write"}, "workspace-write"),
                ({"type": "danger_full_access"}, "danger-full-access"),
                ({"type": "unexpected"}, None),
                ({"type": []}, None),
                (None, None),
            ):
                with self.subTest(policy=policy):
                    latest = {"model": "latest-model", "effort": "high"}
                    if policy is not None:
                        latest["sandbox_policy"] = policy
                    write_jsonl(rollout, [
                        {"type": "session_meta", "payload": {"id": "policy"}},
                        {"type": "turn_context", "payload": {"model": "earlier", "sandbox_policy": {"type": "danger-full-access"}}},
                        {"type": "turn_context", "payload": latest},
                    ])
                    info = codex_ctl.inspect_rollout(str(rollout))
                    self.assertEqual((info["model"], info["effort"], info["sandbox_mode"]), ("latest-model", "high", expected))

    def test_headless_send_preserves_read_only_and_verifies_cd_in_all_modes(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, "tempdir", tmp):
            sessions, worktree = Path(tmp) / "sessions", Path(tmp) / "worktree"
            sessions.mkdir()
            worktree.mkdir()
            rollout = sessions / "rollout-read-only.jsonl"
            for mode, rc in (("completed", 0), ("timeout", 124), ("detached", 0)):
                for explicit in (False, True):
                    with self.subTest(mode=mode, explicit=explicit):
                        write_jsonl(rollout, [
                            {"type": "session_meta", "payload": {"id": "read-only", "cwd": tmp, "originator": "codex_exec"}},
                            {"type": "turn_context", "payload": {"model": "test", "sandbox_policy": {
                                "type": "workspace-write" if explicit else "read_only",
                            }}},
                            {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "previous"}},
                        ])
                        flags = ["--sandbox", "read-only"] if explicit else []
                        if mode == "detached":
                            flags.append("--no-wait")
                        if mode == "timeout":
                            flags.extend(["--timeout", "2"])
                        args = codex_ctl.build_parser().parse_args([
                            "--codex-home", tmp, "send", "--thread", "read-only", "--cd", str(worktree / ".." / "worktree"),
                            "--verify-cwd", "-m", LONG_PROMPT, "--json", *flags,
                        ])
                        timed_out = mode == "timeout"
                        expected_prompt = "[From Antigravity Gemini]\n" + LONG_PROMPT

                        def spawn(argv, *, stdin, **kwargs):
                            self.assertEqual(stdin.read(), expected_prompt.encode("utf-8"))
                            return mock.Mock()

                        out = io.StringIO()
                        with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                             mock.patch.object(codex_ctl, "_run_exec_command", return_value=(timed_out, None if timed_out else 0, "", "", 123)) as run, \
                             mock.patch.object(codex_ctl.subprocess, "Popen", side_effect=spawn) as popen, \
                             mock.patch.object(codex_ctl, "git_status_short", return_value=["?? worktree.txt"]) as status, \
                             redirect_stdout(out):
                            self.assertEqual(args.func(args), rc)
                        launch = popen if mode == "detached" else run
                        self.assertIn('sandbox_mode="read-only"', launch.call_args.args[0])
                        self.assertEqual(launch.call_args.kwargs["cwd"], str(worktree))
                        self.assertEqual(launch.call_args.args[0][-2:], ["read-only", "-"])
                        self.assertNotIn(LONG_PROMPT, launch.call_args.args[0])
                        if mode == "detached":
                            run.assert_not_called()
                            stdin = popen.call_args.kwargs["stdin"]
                            self.assertTrue(stdin.closed)
                        else:
                            popen.assert_not_called()
                            self.assertEqual(run.call_args.kwargs["input_text"], expected_prompt)
                            self.assertEqual(run.call_args.kwargs["timeout"], 2 if timed_out else 0)
                        status.assert_called_once_with(str(worktree))
                        data = json.loads(out.getvalue())
                        self.assertEqual(data["status"], "resuming" if mode == "detached" else mode)
                        self.assertEqual((data["cwd"], data["git_status"]), (str(worktree), ["?? worktree.txt"]))

    def test_read_only_send_refuses_desktop_and_running_headless_queue(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            for originator, event, kind in (
                ("Codex Desktop", "task_complete", "desktop"),
                ("codex_exec", "task_started", "headless"),
            ):
                with self.subTest(originator=originator):
                    write_jsonl(sessions / "rollout-locked.jsonl", [
                        {"type": "session_meta", "payload": {"id": "locked", "cwd": tmp, "originator": originator}},
                        {"type": "event_msg", "payload": {"type": event, "turn_id": "current"}},
                    ])
                    args = codex_ctl.build_parser().parse_args([
                        "--codex-home", tmp, "send", "--thread", "locked", "-m", "check", "--resume",
                        "--sandbox", "read-only", "--cd", os.path.join(tmp, "dir", "..", "override"), "--json",
                    ])
                    out = io.StringIO()
                    with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl.subprocess, "run") as run, \
                         mock.patch.object(codex_ctl.subprocess, "Popen") as popen, redirect_stdout(out):
                        self.assertEqual(args.func(args), 2)
                    run.assert_not_called()
                    popen.assert_not_called()
                    self.assertEqual(json.loads(out.getvalue()), {
                        "status": "sandbox_not_enforced", "thread_id": "locked", "cwd": os.path.join(tmp, "override"),
                        "sandbox": "read-only", "originator_kind": kind,
                        "error": "codex queue cannot enforce --sandbox read-only on an active or Desktop session; "
                                 "start a fresh `new --sandbox read-only` or wait for the headless read-only thread to become idle.",
                    })

    def test_windows_queue_limits_the_message_after_prefixing(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            write_jsonl(sessions / "rollout-queue-thread.jsonl", [
                {"type": "session_meta", "payload": {"id": "queue-thread", "cwd": tmp, "originator": "Codex Desktop"}},
            ])
            cases = [
                ("fits-bmp", "文" * 24000, True, False),
                ("emoji-surrogates-exceed-utf16", "🚀" * 17000, True, True),
                ("quote-escaping-exceeds-utf16", '"' * 16000, True, True),
            ]
            for label, message, no_prefix, should_reject in cases:
                with self.subTest(label=label):
                    args = codex_ctl.build_parser().parse_args([
                        "--codex-home", tmp, "send", "--thread", "queue-thread", "-m", message, "--no-wait", "--json",
                        *(["--no-prefix"] if no_prefix else []),
                    ])
                    out = io.StringIO()
                    queued = subprocess.CompletedProcess([], 0, "queued", "")
                    with mock.patch.object(codex_ctl.sys, "platform", "win32"), \
                         mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl.subprocess, "run", return_value=queued) as run, redirect_stdout(out):
                        self.assertEqual(args.func(args), 2 if should_reject else 0)
                    data = json.loads(out.getvalue())
                    if should_reject:
                        run.assert_not_called()
                        self.assertEqual(data["status"], "message_too_long")
                        self.assertEqual(data["limit"], codex_ctl.WINDOWS_CMDLINE_UTF16_LIMIT)
                        self.assertGreater(data["length"], codex_ctl.WINDOWS_CMDLINE_UTF16_LIMIT)
                    else:
                        self.assertEqual(run.call_args.args[0], ["/fake/codex", "queue", "--thread", "queue-thread", "--message", message])
                        self.assertEqual(data["status"], "queued")
            # OS-level E2BIG / WinError 206 also maps cleanly to message_too_long
            args = codex_ctl.build_parser().parse_args([
                "--codex-home", tmp, "send", "--thread", "queue-thread", "-m", "short", "--no-wait", "--json",
            ])
            out = io.StringIO()
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run", side_effect=OSError(codex_ctl.errno.E2BIG, "too long")), redirect_stdout(out):
                self.assertEqual(args.func(args), 2)
            self.assertEqual(json.loads(out.getvalue())["status"], "message_too_long")

    def test_queue_send_verifies_cd_and_watches_from_pre_enqueue_offset(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions, worktree = Path(tmp) / "sessions", Path(tmp) / "worktree"
            sessions.mkdir()
            worktree.mkdir()
            rollout = sessions / "rollout-desktop-thread.jsonl"
            for no_wait in (False, True):
                with self.subTest(no_wait=no_wait):
                    write_jsonl(rollout, [
                        {"type": "session_meta", "payload": {"id": "desktop-thread", "cwd": tmp, "originator": "Codex Desktop"}},
                        {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "old"}},
                    ])
                    offset = rollout.stat().st_size

                    def queue(*args, **kwargs):
                        with rollout.open("a", encoding="utf-8") as fh:
                            for kind, turn_id, reply in (("task_complete", "old", "old reply"), ("task_started", "new", None),
                                                         ("task_complete", "new", "new reply")):
                                fh.write(json.dumps({"type": "event_msg", "payload": {
                                    "type": kind, "turn_id": turn_id, "last_agent_message": reply,
                                }}) + "\n")
                        return subprocess.CompletedProcess(args, 0, "queued", "")

                    args = codex_ctl.build_parser().parse_args([
                        "--codex-home", tmp, "send", "--thread", "desktop-thread", "--cd", str(worktree / ".." / "worktree"),
                        "--verify-cwd", "-m", "check", "--timeout", "1", "--json", *(["--no-wait"] if no_wait else []),
                    ])
                    out = io.StringIO()
                    with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl.subprocess, "run", side_effect=queue) as run, \
                         mock.patch.object(codex_ctl, "watch_rollout", wraps=codex_ctl.watch_rollout) as watch, \
                         mock.patch.object(codex_ctl, "git_status_short", return_value=[]) as status, redirect_stdout(out):
                        self.assertEqual(args.func(args), 0)
                    self.assertEqual(run.call_args.args[0][-2:], ["-C", str(worktree)])
                    status.assert_called_once_with(str(worktree))
                    data = json.loads(out.getvalue())
                    self.assertEqual((data["cwd"], data["git_status"]), (str(worktree), []))
                    if no_wait:
                        watch.assert_not_called()
                        self.assertEqual(data["status"], "queued")
                    else:
                        watch.assert_called_once_with(str(rollout), start_offset=offset, timeout_sec=1,
                                                      require_task_started=True, ignore_turn_id="old")
                        self.assertEqual((data["status"], data["turn_id"], data["reply"]), ("completed", "new", "new reply"))

    def test_status_watch_timeline_verify_latest_turn_context_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            parent = Path(tmp) / "parent-repo"
            worktree = Path(tmp) / "wt-lane"
            parent.mkdir()
            worktree.mkdir()
            rollout = sessions / "rollout-wt-thread.jsonl"
            write_jsonl(rollout, [
                {"type": "session_meta", "payload": {"id": "wt-thread", "cwd": str(parent), "originator": "codex_exec"}},
                {"type": "turn_context", "payload": {"model": "test", "cwd": str(worktree)}},
                {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1", "last_agent_message": "done"}},
            ])
            for subcmd, extra in (
                ("status", ["--verify-cwd"]),
                ("timeline", ["--verify-cwd"]),
                ("watch", ["--offset", "0", "--verify-cwd"]),
            ):
                with self.subTest(subcmd=subcmd):
                    args = codex_ctl.build_parser().parse_args([
                        "--codex-home", tmp, subcmd, "--thread", "wt-thread", "--json", *extra,
                    ])
                    out = io.StringIO()
                    with mock.patch.object(codex_ctl, "git_status_short", return_value=["?? wt.txt"]) as gs, \
                         mock.patch.object(codex_ctl, "git_numstat", return_value={}), redirect_stdout(out):
                        self.assertEqual(args.func(args), 0)
                    gs.assert_called_once_with(str(worktree))
                    data = json.loads(out.getvalue())
                    self.assertEqual((data["cwd"], data["git_status"]), (str(worktree), ["?? wt.txt"]))

    def test_send_rejects_nonexistent_explicit_cd_before_launch(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            missing = Path(tmp) / "does-not-exist"
            for originator in ("codex_exec", "Codex Desktop"):
                with self.subTest(originator=originator):
                    write_jsonl(sessions / "rollout-cd-check.jsonl", [
                        {"type": "session_meta", "payload": {"id": "cd-check", "cwd": tmp, "originator": originator}},
                        {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1"}},
                    ])
                    argv = ["codex_ctl.py", "--codex-home", tmp, "send", "--thread", "cd-check",
                            "--cd", str(missing), "-m", "hi", "--json"]
                    err = io.StringIO()
                    with mock.patch.object(sys, "argv", argv), redirect_stderr(err), \
                         mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl.subprocess, "run") as run, \
                         mock.patch.object(codex_ctl.subprocess, "Popen") as popen:
                        self.assertEqual(codex_ctl.main(), 1)
                    self.assertIn("--cd directory does not exist", err.getvalue())
                    run.assert_not_called()
                    popen.assert_not_called()

    def test_watch_timeout_resume_preserves_turn_constraints(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            rollout = sessions / "rollout-resume-watch.jsonl"
            write_jsonl(rollout, [
                {"type": "session_meta", "payload": {"id": "resume-watch", "cwd": tmp, "originator": "Codex Desktop"}},
                {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "old"}},
            ])
            start_off = rollout.stat().st_size
            # First watch times out before new task_started arrives
            timed_out = codex_ctl.watch_rollout(str(rollout), start_off, timeout_sec=0.05,
                                                require_task_started=True, ignore_turn_id="old")
            self.assertEqual(timed_out["status"], "timeout")
            self.assertTrue(timed_out["require_task_started"])
            self.assertEqual(timed_out["ignore_turn_id"], "old")
            self.assertIsNone(timed_out["turn_id"])
            # Old turn completes, then new turn starts and completes
            with rollout.open("a", encoding="utf-8") as fh:
                for kind, tid, msg in (
                    ("task_complete", "old", "stale old reply"),
                    ("task_started", "new-turn", None),
                    ("task_complete", "new-turn", "fresh new reply"),
                ):
                    fh.write(json.dumps({"type": "event_msg", "payload": {
                        "type": kind, "turn_id": tid, "last_agent_message": msg,
                    }}) + "\n")
            args = codex_ctl.build_parser().parse_args([
                "--codex-home", tmp, "watch", "--thread", "resume-watch",
                "--offset", str(timed_out["offset"]),
                "--require-task-started", "--ignore-turn-id", timed_out["ignore_turn_id"],
                "--timeout", "1", "--json",
            ])
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(args.func(args), 0)
            resumed = json.loads(out.getvalue())
            self.assertEqual((resumed["status"], resumed["turn_id"], resumed["reply"]),
                             ("completed", "new-turn", "fresh new reply"))
            # Also verify --turn-id locks onto an already-started turn after mid-turn timeout
            mid_rollout = sessions / "rollout-mid-turn.jsonl"
            write_jsonl(mid_rollout, [
                {"type": "session_meta", "payload": {"id": "mid-turn", "cwd": tmp, "originator": "Codex Desktop"}},
                {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "new-turn"}},
            ])
            mid_off = mid_rollout.stat().st_size
            with mid_rollout.open("a", encoding="utf-8") as fh:
                for kind, tid, msg in (
                    ("task_complete", "old", "stale old reply"),
                    ("task_complete", "unrelated", "wrong turn"),
                    ("task_complete", "new-turn", "locked turn reply"),
                ):
                    fh.write(json.dumps({"type": "event_msg", "payload": {
                        "type": kind, "turn_id": tid, "last_agent_message": msg,
                    }}) + "\n")
            args2 = codex_ctl.build_parser().parse_args([
                "--codex-home", tmp, "watch", "--thread", "mid-turn",
                "--offset", str(mid_off), "--turn-id", "new-turn", "--ignore-turn-id", "old",
                "--timeout", "1", "--json",
            ])
            out2 = io.StringIO()
            with redirect_stdout(out2):
                self.assertEqual(args2.func(args2), 0)
            resumed2 = json.loads(out2.getvalue())
            self.assertEqual((resumed2["status"], resumed2["turn_id"], resumed2["reply"]),
                             ("completed", "new-turn", "locked turn reply"))

    def test_send_cwd_filter_matches_effective_turn_context_and_rejects_deleted_implicit_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            parent = Path(tmp) / "parent-repo"
            worktree = Path(tmp) / "wt-lane"
            deleted = Path(tmp) / "deleted-wt"
            parent.mkdir()
            worktree.mkdir()
            write_jsonl(sessions / "rollout-wt-scope.jsonl", [
                {"type": "session_meta", "payload": {"id": "wt-scope", "cwd": str(parent), "originator": "codex_exec"}},
                {"type": "turn_context", "payload": {"model": "test", "cwd": str(worktree)}},
                {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1"}},
            ])
            # Filtering by parent must reject wt-scope; filtering by actual worktree must match both explicit id and latest
            err = io.StringIO()
            with mock.patch.object(sys, "argv", ["codex_ctl.py", "--codex-home", tmp, "send", "--cwd", str(parent),
                                                 "--thread", "wt-scope", "-m", "hi", "--no-wait"]), redirect_stderr(err), \
                 mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "Popen") as popen:
                self.assertEqual(codex_ctl.main(), 1)
            self.assertIn("No matching Codex session", err.getvalue())
            popen.assert_not_called()
            for thread_ref in ("wt-scope", "latest"):
                with self.subTest(thread_ref=thread_ref):
                    out = io.StringIO()
                    with mock.patch.object(sys, "argv", ["codex_ctl.py", "--codex-home", tmp, "send", "--cwd", str(worktree),
                                                         "--thread", thread_ref, "-m", "hi", "--no-wait", "--json"]), \
                         mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl.subprocess, "Popen") as popen, redirect_stdout(out):
                        self.assertEqual(codex_ctl.main(), 0)
                    self.assertEqual(popen.call_args.kwargs["cwd"], str(worktree))
                    self.assertEqual(json.loads(out.getvalue())["cwd"], str(worktree))
            # Deleted implicit thread cwd must fail closed instead of falling back to os.getcwd()
            write_jsonl(sessions / "rollout-deleted-wt.jsonl", [
                {"type": "session_meta", "payload": {"id": "deleted-wt", "cwd": str(parent), "originator": "codex_exec"}},
                {"type": "turn_context", "payload": {"model": "test", "cwd": str(deleted)}},
                {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1"}},
            ])
            err2 = io.StringIO()
            with mock.patch.object(sys, "argv", ["codex_ctl.py", "--codex-home", tmp, "send",
                                                 "--thread", "deleted-wt", "-m", "hi", "--no-wait"]), redirect_stderr(err2), \
                 mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "Popen") as popen:
                self.assertEqual(codex_ctl.main(), 1)
            self.assertIn("Thread working directory does not exist", err2.getvalue())
            popen.assert_not_called()

    def test_watch_timeout_aligns_offset_before_partial_jsonl_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-partial.jsonl"
            write_jsonl(rollout, [
                {"type": "session_meta", "payload": {"id": "partial", "cwd": tmp}},
                {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "old"}},
            ])
            start_off = rollout.stat().st_size
            started_line = json.dumps({"type": "event_msg", "payload": {"type": "task_started", "turn_id": "new-1"}}) + "\n"
            half = len(started_line) // 2
            with rollout.open("ab") as fh:
                fh.write(started_line[:half].encode("utf-8"))
            timed_out = codex_ctl.watch_rollout(str(rollout), start_off, timeout_sec=0.05,
                                                require_task_started=True, ignore_turn_id="old")
            self.assertEqual(timed_out["status"], "timeout")
            self.assertEqual(timed_out["offset"], start_off)
            self.assertTrue(timed_out["require_task_started"])
            with rollout.open("ab") as fh:
                fh.write(started_line[half:].encode("utf-8"))
                fh.write((json.dumps({"type": "event_msg", "payload": {
                    "type": "task_complete", "turn_id": "new-1", "last_agent_message": "recovered",
                }}) + "\n").encode("utf-8"))
            done = codex_ctl.watch_rollout(str(rollout), timed_out["offset"], timeout_sec=1,
                                           require_task_started=timed_out["require_task_started"],
                                           ignore_turn_id=timed_out["ignore_turn_id"])
            self.assertEqual((done["status"], done["turn_id"], done["reply"]), ("completed", "new-1", "recovered"))

    def test_send_explicit_cwd_refuses_to_dispatch_to_another_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            target = Path(tmp) / "intended-repo"
            target.mkdir()
            write_jsonl(sessions / "rollout-other-project.jsonl", [
                {"type": "session_meta", "payload": {"id": "other-project", "cwd": tmp, "originator": "Codex Desktop"}},
            ])
            self.assertEqual(codex_ctl.resolve_thread("latest", tmp, str(target))["thread_id"], "other-project")
            for thread in ("latest", "other-project"):
                with self.subTest(thread=thread):
                    argv = ["codex_ctl.py", "--codex-home", tmp, "send", "--cwd", str(target),
                            "--thread", thread, "-m", "hi", "--no-wait"]
                    err = io.StringIO()
                    with mock.patch.object(sys, "argv", argv), redirect_stderr(err), \
                         mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                         mock.patch.object(codex_ctl.subprocess, "run") as run, \
                         mock.patch.object(codex_ctl.subprocess, "Popen") as popen:
                        self.assertEqual(codex_ctl.main(), 1)
                    self.assertIn("No matching Codex session", err.getvalue())
                    self.assertIn(os.path.realpath(target), err.getvalue())
                    run.assert_not_called()
                    popen.assert_not_called()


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
        snapshot_fixture(self.repo, "initial", parent=False)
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

    def test_full_diff_includes_untracked_text_and_binary_summary(self):
        (self.repo / "tracked.txt").write_text("changed\n", encoding="utf-8")
        (self.repo / "new text.txt").write_bytes(b"new contents \xff")
        (self.repo / "new.bin").write_bytes(b"\x00hidden body")
        outside = self.home / "outside.txt"
        outside.write_text("outside contents", encoding="utf-8")
        (self.repo / "outside-link").symlink_to(outside)
        result = self.diff()
        self.assertFalse(result["truncated"])
        self.assertIn("+changed", result["diff"])
        self.assertIn("new file: new text.txt\nnew contents \ufffd\n", result["diff"])
        self.assertIn("new binary file: new.bin\n", result["diff"])
        self.assertNotIn("hidden body", result["diff"])
        expected_link = os.readlink(self.repo / "outside-link")
        self.assertIn(f"new symlink: outside-link -> {expected_link}\n", result["diff"])
        self.assertNotIn("outside contents", result["diff"])

    def test_untracked_symlink_to_ignored_file_only_shows_link(self):
        (self.repo / ".gitignore").write_text("ignored.txt\n", encoding="utf-8")
        (self.repo / "ignored.txt").write_text("private target contents", encoding="utf-8")
        (self.repo / "visible-link").symlink_to("ignored.txt")
        for file in (None, "visible-link"):
            with self.subTest(file=file):
                result = self.diff(file)
                self.assertIn("new symlink: visible-link -> ignored.txt\n", result["diff"])
                self.assertNotIn("private target contents", result["diff"])
                self.assertFalse(result["truncated"])

    def test_untracked_diff_budget_counts_characters(self):
        text = "汉" * 15000
        (self.repo / "中文.txt").write_text(text, encoding="utf-8")
        for file in (None, "中文.txt"):
            with self.subTest(file=file):
                result = self.diff(file)
                self.assertFalse(result["truncated"])
                self.assertEqual(result["diff"], f"new file: 中文.txt\n{text}\n")

    def test_full_diff_stops_at_untracked_budget(self):
        (self.repo / "a.txt").write_text("a" * 40000, encoding="utf-8")
        (self.repo / "z.txt").write_text("omitted", encoding="utf-8")
        result = self.diff()
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["diff"]), 32000)
        self.assertTrue(result["diff"].startswith("new file: a.txt\n"))
        self.assertNotIn("z.txt", result["diff"])

    def test_diff_rejects_paths_outside_workspace(self):
        outside = self.home / "outside.txt"
        outside.write_text("outside", encoding="utf-8")
        (self.repo / "external-dir").symlink_to(self.home, target_is_directory=True)
        for file in (str(outside), "../outside.txt", "external-dir/outside.txt"):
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
        snapshot_fixture(self.repo, "initial", parent=False)
        arena_git = codex_ctl._arena_git

        def fixture_git(repo, *args, **kwargs):
            if args[:2] == ("commit", "-m"):
                snapshot_fixture(Path(repo), args[2])
                return subprocess.CompletedProcess(args, 0, "", "")
            return arena_git(repo, *args, **kwargs)

        patch = mock.patch.object(codex_ctl, "_arena_git", side_effect=fixture_git)
        patch.start()
        self.addCleanup(patch.stop)

    def git(self, *args, cwd=None):
        return subprocess.check_output(["git", "-C", str(cwd or self.repo), *args],
                                       stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace").strip()

    def cli(self, *args, expected=0):
        argv = [str(SCRIPT_DIR / "codex_ctl.py"), "--codex-home", str(self.home), *args]
        if args[0] == "arena-merge":
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.object(sys, "argv", argv), redirect_stdout(out), redirect_stderr(err):
                rc = codex_ctl.main()
            proc = subprocess.CompletedProcess(argv, rc, out.getvalue(), err.getvalue())
        else:
            proc = subprocess.run([sys.executable, *argv], capture_output=True, text=True, encoding="utf-8", errors="replace")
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
        self.assertEqual(os.path.realpath(arena["repo"]), os.path.realpath(self.repo))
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
        snapshot_fixture(self.repo, "main change")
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
        snapshot_fixture(winner, "winner already committed")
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
                self.assertEqual(result["remaining_worktrees"], [arena["worktree_b"]] if failing_step == "worktree" else [])
                self.assertEqual(result["remaining_branches"], [arena["branch_b"]])
                self.assertEqual((self.repo / filename).read_text(), "merged")
                self.assertFalse(Path(arena["worktree_a"]).exists())
                self.cli(*self.discard_args(arena))


@unittest.skipUnless(shutil.which("node"), "Node.js is required for installer regressions")
class TestInstallerPaths(unittest.TestCase):
    def run_installer(self, source, config, *flags):
        return subprocess.run(["node", str(source / "install.mjs"), *flags], capture_output=True, text=True,
                              encoding="utf-8", errors="replace",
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
            target = config / "plugins" / "agy-codex-bridge"
            alias = root / "alias"
            alias.symlink_to(config, target_is_directory=True)
            for nested in (False, True):
                with self.subTest(nested=nested):
                    source = target / "nested" if nested else target
                    self.make_source(source)
                    (target / ".agy-codex-bridge-install.json").write_text('{"installer":"agy-codex-bridge"}', encoding="utf-8")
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
            target = config / "plugins" / "agy-codex-bridge"
            target.parent.mkdir(parents=True)
            for referent in (source, root / "missing"):
                with self.subTest(referent=referent):
                    target.symlink_to(referent, target_is_directory=True)
                    proc = self.run_installer(source, config, "--uninstall")
                    self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                    self.assertFalse(os.path.lexists(target))
                    self.assertTrue((source / "install.mjs").is_file())


class TestGlobalLatestAndArchiveScope(unittest.TestCase):
    def test_global_latest_finds_11th_desktop_and_archive_rejects_unmatched_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / "sessions"
            sessions.mkdir()
            ws = str(Path(tmp) / "ws")
            missing_ws = str(Path(tmp) / "empty-ws")
            Path(ws).mkdir()
            Path(missing_ws).mkdir()
            now = time.time()
            desktop = sessions / "rollout-desktop-11.jsonl"
            write_jsonl(desktop, [
                {"type": "session_meta", "payload": {"id": "desktop-11", "cwd": ws, "originator": "Codex Desktop"}},
                {"type": "event_msg", "payload": {"type": "task_complete"}},
            ])
            os.utime(desktop, (now - 100, now - 100))
            for i in range(12):
                p = sessions / f"rollout-headless-{i}.jsonl"
                write_jsonl(p, [
                    {"type": "session_meta", "payload": {"id": f"headless-{i}", "cwd": ws, "originator": "codex_exec"}},
                    {"type": "event_msg", "payload": {"type": "task_complete"}},
                ])
                os.utime(p, (now - i, now - i))

            # Global latest (no cwd) must still find the 11th+ Desktop thread
            self.assertEqual(codex_ctl.resolve_thread("latest", codex_home=tmp)["thread_id"], "desktop-11")

            # archive with explicit unmatched --cwd must fail instead of falling back globally
            args = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "archive", "--thread", "latest", "--cwd", missing_ws])
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="codex"):
                with self.assertRaises(FileNotFoundError):
                    codex_ctl.cmd_archive(args)

    def test_timeline_ids_remain_stable_across_2mb_tail_boundary(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-big.jsonl"
            records = [
                {"type": "session_meta", "payload": {"id": "big-1", "cwd": tmp, "originator": "codex_exec"}},
                {"timestamp": "2026-12-04T00:00:01Z", "type": "event_msg", "payload": {"type": "task_started", "turn_id": "native-turn"}},
                {"timestamp": "2026-12-04T00:00:02Z", "type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "run big work"}]}},
            ]
            # Write ~1.95 MiB of tool steps inside the same turn
            pad = "x" * 1600
            for i in range(1150):
                records.append({
                    "timestamp": f"2026-12-04T00:01:{i % 60:02d}Z",
                    "type": "response_item",
                    "payload": {"type": "function_call", "name": "exec_command", "call_id": f"cid-{i}", "arguments": json.dumps({"cmd": f"step-{i} {pad}"})},
                })
            write_jsonl(rollout, records)
            self.assertLess(rollout.stat().st_size, 2048 * 1024)
            before = codex_ctl.read_thread_timeline(str(rollout), limit=40)["timeline"]
            target_before = next(ev for ev in before if ev["event_id"] == "call:cid-1140")

            # Append enough steps to cross the 2 MiB byte window boundary so task_started & user fall before start_offset
            with rollout.open("a", encoding="utf-8") as fh:
                for i in range(1150, 1260):
                    fh.write(json.dumps({
                        "timestamp": f"2026-12-04T00:02:{i % 60:02d}Z",
                        "type": "response_item",
                        "payload": {"type": "function_call", "name": "exec_command", "call_id": f"cid-{i}", "arguments": json.dumps({"cmd": f"step-{i} {pad}"})},
                    }) + "\n")
            self.assertGreater(rollout.stat().st_size, 2048 * 1024)
            after = codex_ctl.read_thread_timeline(str(rollout), limit=130)["timeline"]
            target_after = next(ev for ev in after if ev["event_id"] == "call:cid-1140")
            self.assertEqual(target_after["turn_id"], "native-turn")
            self.assertEqual(target_after["work_group_id"], target_before["work_group_id"])
            self.assertEqual(target_after["event_id"], target_before["event_id"])

    def test_timeline_external_tool_boundary_stable_across_2mb(self):
        with tempfile.TemporaryDirectory() as tmp:
            rollout = Path(tmp) / "rollout-ext-big.jsonl"
            combo_text = (
                "First prose.\n"
                "[external_agent_tool_call: read_file]a.py[/external_agent_tool_call]\n"
                "Second prose.\n"
                "[external_agent_tool_call: read_file]b.py[/external_agent_tool_call]"
            )
            records = [
                {"type": "session_meta", "payload": {"id": "ext-big", "cwd": tmp, "originator": "codex_exec"}},
                {"timestamp": "2026-12-04T00:00:01Z", "type": "event_msg", "payload": {"type": "task_started", "turn_id": "native-turn"}},
                {"timestamp": "2026-12-04T00:00:02Z", "type": "response_item", "payload": {"type": "message", "role": "assistant", "phase": "final_answer", "content": [{"type": "output_text", "text": combo_text}]}},
            ]
            pad = "y" * 1600
            for i in range(1150):
                records.append({
                    "timestamp": f"2026-12-04T00:01:{i % 60:02d}Z",
                    "type": "response_item",
                    "payload": {"type": "function_call", "name": "exec_command", "call_id": f"ext-{i}", "arguments": json.dumps({"cmd": f"step-{i} {pad}"})},
                })
            write_jsonl(rollout, records)
            self.assertLess(rollout.stat().st_size, 2048 * 1024)
            before = codex_ctl.read_thread_timeline(str(rollout), limit=40)["timeline"]
            target_before = next(ev for ev in before if ev["event_id"] == "call:ext-1140")
            self.assertTrue(target_before["work_group_id"].startswith("native-turn:wg-"))
            self.assertTrue(target_before["work_group_id"].endswith("-2"))

            with rollout.open("a", encoding="utf-8") as fh:
                for i in range(1150, 1260):
                    fh.write(json.dumps({
                        "timestamp": f"2026-12-04T00:02:{i % 60:02d}Z",
                        "type": "response_item",
                        "payload": {"type": "function_call", "name": "exec_command", "call_id": f"ext-{i}", "arguments": json.dumps({"cmd": f"step-{i} {pad}"})},
                    }) + "\n")
            self.assertGreater(rollout.stat().st_size, 2048 * 1024)
            after = codex_ctl.read_thread_timeline(str(rollout), limit=130)["timeline"]
            target_after = next(ev for ev in after if ev["event_id"] == "call:ext-1140")
            self.assertEqual(target_after["work_group_id"], target_before["work_group_id"])
            self.assertEqual(target_after["event_id"], target_before["event_id"])

    def test_delete_uses_native_codex_delete_and_falls_back_for_orphan_rollouts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sessions = root / "sessions"
            archived = root / "archived_sessions"
            sessions.mkdir()
            archived.mkdir()
            r1 = sessions / "rollout-2026-12-08T10-00-00-del-native.jsonl"
            write_jsonl(r1, [{"type": "session_meta", "payload": {"id": "del-native", "cwd": tmp, "originator": "codex_exec"}}])
            r2 = sessions / "rollout-2026-12-08T10-00-01-del-orphan.jsonl"
            write_jsonl(r2, [{"type": "session_meta", "payload": {"id": "del-orphan", "cwd": tmp, "originator": "codex_exec"}}])
            r3 = archived / "rollout-2026-12-08T10-00-02-del-arch.jsonl"
            write_jsonl(r3, [{"type": "session_meta", "payload": {"id": "del-arch", "cwd": tmp, "originator": "codex_exec"}}])

            # 1. Native codex delete --force succeeds
            ok_proc = mock.Mock(returncode=0, stdout="Deleted session del-native\n", stderr="")
            args1 = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "delete", "--thread", "del-native", "--json"])
            buf1 = io.StringIO()
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run", return_value=ok_proc) as run_mock, redirect_stdout(buf1):
                self.assertEqual(args1.func(args1), 0)
            self.assertEqual(run_mock.call_args.args[0], ["/fake/codex", "delete", "--force", "del-native"])
            self.assertEqual(json.loads(buf1.getvalue())["method"], "codex-delete")
            self.assertFalse(r1.exists())

            # 2. Orphan/broken rollout where native codex delete fails falls back to safe rollout unlink
            fail_proc = mock.Mock(returncode=1, stdout="", stderr="session not found")
            args2 = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "delete", "--thread", "del-orphan", "--json"])
            buf2 = io.StringIO()
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value="/fake/codex"), \
                 mock.patch.object(codex_ctl.subprocess, "run", return_value=fail_proc), redirect_stdout(buf2):
                self.assertEqual(args2.func(args2), 0)
            self.assertEqual(json.loads(buf2.getvalue())["method"], "rollout-unlink")
            self.assertFalse(r2.exists())

            # 3. Archived session also deletable
            args3 = codex_ctl.build_parser().parse_args(["--codex-home", tmp, "delete", "--thread", "del-arch", "--json"])
            buf3 = io.StringIO()
            with mock.patch.object(codex_ctl, "find_codex_bin", return_value=None), redirect_stdout(buf3):
                self.assertEqual(args3.func(args3), 0)
            self.assertFalse(r3.exists())

            # 4. Security: refuses to unlink files outside sessions/archived_sessions or symlinks
            outside = root / "rollout-outside.jsonl"
            outside.write_text("keep\n", encoding="utf-8")
            self.assertFalse(codex_ctl._safe_unlink_rollout(str(outside), tmp))
            self.assertTrue(outside.exists())
            if os.name != "nt":
                link = sessions / "rollout-link.jsonl"
                link.symlink_to(outside)
                self.assertFalse(codex_ctl._safe_unlink_rollout(str(link), tmp))
                self.assertTrue(outside.exists())


if __name__ == "__main__":
    unittest.main()
