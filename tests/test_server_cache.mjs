// Run with: node tests/test_server_cache.mjs. Uses the server's Zod dependency and cleans its fixtures.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { applyUpdate, checkForUpdate, readPluginManifest } from "../mcp-app/updater.mjs";
import { runNativeDoctor } from "../core/doctor.mjs";
import { AppServerEngine } from "../core/engines/app-server-engine.mjs";
import { chooseExecutionEngine } from "../core/engines/router.mjs";
import { readWorkspaceDiff } from "../core/git.mjs";
import { expandHome, normalizeDisplayPath, normalizePathForCompare, resolveCodexCommand } from "../core/paths.mjs";
import { atomicWriteFileSync, createRollingLogger, sanitizeMetaForCache } from "../core/store.mjs";
import { readThreadTimelineNative } from "../core/timeline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { z } = createRequire(new URL("../mcp-app/package.json", import.meta.url))("zod");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cache-check-"));
const home = path.join(temp, "home");
const sessions = path.join(home, "sessions", "2026", "11", "29");
const cwd = path.join(temp, "repo");
const python = process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
const pyEnv = { ...process.env, PYTHONIOENCODING: "utf-8" };
const realExec = promisify(execFile);
const handlers = new Map();
const toolConfigs = new Map();
const fds = new Map();
const pythonCalls = [];
const spawned = [];
const notifications = [];
const codexCalls = [];
const arenaCalls = [];
const cleanupTimers = [];
let timelineParses = 0;
let arenaFixture;
let arenaMergeConflict = false;
let arenaMergeCleanupPartial = false;
let unarchiveError = false;
let queueOutput = "queued";
let statsHook;
let rolloutReads = 0, rolloutBytes = 0, indexReads = 0, gitReads = 0;
let writeSummaryCache;
let now = Date.now();
const codexSubArgs = (args) => (args[0] && String(args[0]).endsWith("codex.js") ? args.slice(1) : args);

function writeFixtureCommit(dir, message, parent = []) {
  const tree = execFileSync("git", ["-C", dir, "write-tree"], { encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit-tree", tree, ...parent, "-m", message], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", dir, "update-ref", "HEAD", commit]);
}

try {
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(cwd);
  execFileSync("git", ["-C", cwd, "init", "-q"]);
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "initial\n");
  execFileSync("git", ["-C", cwd, "add", "."]);
  writeFixtureCommit(cwd, "initial");
  const file = path.join(sessions, "rollout-active.jsonl");
  const index = path.join(home, "session_index.jsonl");
  const records = [
    { type: "session_meta", payload: { id: "active", cwd, originator: "codex_exec", cli_version: "0.166.0", context_window: 3000 } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "你是后端工程师。请实现增量缓存" }] } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1", started_at: now / 1000 - 12 } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 }, total_token_usage: { input_tokens: 1200, cached_input_tokens: 900, output_tokens: 200, total_tokens: 1400 } } } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: x.py\n*** End Patch" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "### **完成**缓存" }] } },
  ];
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n{bad json\nnull\n42\n");
  fs.writeFileSync(index, JSON.stringify({ id: "active", thread_name: "缓存任务" }) + "\n");
  for (let i = 0; i < 174; i++) {
    const idleFile = path.join(sessions, `rollout-idle-${i}.jsonl`);
    fs.writeFileSync(idleFile, JSON.stringify({ type: "session_meta", payload: { id: `idle-${i}`, cwd } }) + "\n");
    if (i === 0) {
      fs.appendFileSync(idleFile, JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 800, cached_input_tokens: 125, output_tokens: 50, total_tokens: 850 } } } }) + "\n");
      const yesterday = new Date(now);
      yesterday.setHours(0, 0, 0, 0);
      yesterday.setTime(yesterday.getTime() - 1000);
      fs.utimesSync(idleFile, yesterday, yesterday);
    }
  }
  const activeMtime = Math.max(now, Date.now()) + 2000;
  fs.utimesSync(file, new Date(activeMtime), new Date(activeMtime));
  const instrumentedFs = {
    ...fs,
    openSync(file, ...args) { const fd = fs.openSync(file, ...args); fds.set(fd, String(file)); return fd; },
    closeSync(fd) { fds.delete(fd); return fs.closeSync(fd); },
    readSync(fd, ...args) {
      const count = fs.readSync(fd, ...args);
      if (fds.get(fd)?.includes("rollout-")) { rolloutReads++; rolloutBytes += count; }
      return count;
    },
    readFileSync(file, ...args) { if (String(file).endsWith("session_index.jsonl")) indexReads++; return fs.readFileSync(file, ...args); },
  };
  let pauseIndex = true;
  const indexCallbacks = [];
  const context = vm.createContext({
    fs: instrumentedFs, os, path, fileURLToPath, pathToFileURL, Buffer,
    performance: { now: () => pauseIndex ? rolloutReads : performance.now() },
    Date: class extends Date { static now() { return now; } },
    process: { ...process, argv: [process.execPath, "server", `--data_dir=${temp}/data`], env: { ...process.env, CODEX_HOME: home } },
    z,
    execFile(binary, args, options, callback) { notifications.push({ binary, args, options }); callback(new Error("notifications unavailable")); },
    spawn(binary, args, options) {
      const child = new EventEmitter();
      const stdinChunks = [];
      const stdin = new PassThrough();
      stdin.on("data", (chunk) => stdinChunks.push(Buffer.from(chunk)));
      Object.assign(child, { stdin, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
      child.kill = (signal) => {
        child.lastSignal = signal;
        if (signal === "SIGTERM") queueMicrotask(() => child.emit("close", null, signal));
        return true;
      };
      spawned.push({
        binary,
        args,
        options,
        child,
        get stdinText() { return Buffer.concat(stdinChunks).toString("utf8"); },
      });
      return child;
    },
    promisify: () => async (binary, args, options) => {
      if (binary === "git") gitReads++;
      if (args.includes("queue")) {
        codexCalls.push({ binary, args, options });
        return { stdout: queueOutput, stderr: "" };
      }
      if (binary === "git" && args.includes("--numstat") && statsHook) {
        const hook = statsHook;
        statsHook = undefined;
        await hook();
      }
      if (args.includes("unarchive") || args.includes("archive") || args.includes("delete")) {
        codexCalls.push({ binary, args, options });
        if (args.includes("unarchive") && unarchiveError) throw new Error("unarchive failed");
        if (args.includes("delete")) {
          const tid = args.at(-1);
          const targetFile = path.join(sessions, `rollout-${tid}.jsonl`);
          if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
        }
        return { stdout: "", stderr: "" };
      }
      const ctlIdx = args.findIndex((arg) => typeof arg === "string" && arg.endsWith("codex_ctl.py"));
      if (ctlIdx >= 0) {
        pythonCalls.push(args[ctlIdx + 1]);
        if (args[ctlIdx + 1] === "delete") {
          const tid = args[args.indexOf("--thread") + 1];
          const targetFile = path.join(sessions, `rollout-${tid}.jsonl`);
          if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
          return { stdout: JSON.stringify({ status: "deleted", method: "codex-delete", thread_id: tid }) };
        }
        if (args[ctlIdx + 1]?.startsWith("arena-")) {
          arenaCalls.push(Array.from(args.slice(ctlIdx + 1)));
          if (args[ctlIdx + 1] === "arena-prep") return { stdout: JSON.stringify(arenaFixture) };
          if (args[ctlIdx + 1] === "arena-merge" && arenaMergeConflict) {
            throw Object.assign(new Error("merge conflict"), { code: 2, stdout: JSON.stringify({ status: "conflict", conflicts: ["tracked.txt"] }) });
          }
          if (args[ctlIdx + 1] === "arena-merge" && arenaMergeCleanupPartial) {
            return { stdout: JSON.stringify({ status: "merged", merged_branch: "arena-b", cleaned: false, cleanup_errors: ["worktree busy"], remaining_worktrees: [arenaFixture.worktree_a], remaining_branches: [arenaFixture.branch_a] }) };
          }
          return { stdout: JSON.stringify({ status: args[ctlIdx + 1] === "arena-merge" ? "merged" : "discarded", cleaned: true }) };
        }
      }
      return realExec(binary, args, { ...options, env: { ...process.env, CODEX_HOME: home } });
    },
    McpServer: class {
      registerResource() {}
      registerTool(name, config, handler) {
        const input = z.object(config.inputSchema);
        handlers.set(name, async (args = {}) => handler(input.parse(args)));
        toolConfigs.set(name, config);
      }
    },
    StdioServerTransport: class {},
    applyUpdate,
    checkForUpdate,
    readPluginManifest,
    expandHome,
    normalizeDisplayPath,
    normalizePathForCompare,
    resolveCodexCommand,
    atomicWriteFileSync,
    createRollingLogger,
    sanitizeMetaForCache,
    readWorkspaceDiff,
    runNativeDoctor,
    AppServerEngine,
    chooseExecutionEngine: () => "cli",
    readThreadTimelineNative: (...a) => { timelineParses++; return readThreadTimelineNative(...a); },
    arenaPrep: async ({ cwd: c, arenaId }) => {
      arenaCalls.push(["arena-prep", "--cwd", c, "--arena-id", arenaId, "--json"]);
      return arenaFixture;
    },
    arenaMerge: async ({ repo: r, worktree: w, branch: b, expectedBranch, cleanupWorktree, cleanupBranch }) => {
      arenaCalls.push(["arena-merge", "--repo", r, "--worktree", w, "--branch", b, "--expected-branch", expectedBranch, "--cleanup-worktree", cleanupWorktree, "--cleanup-branch", cleanupBranch, "--json"]);
      if (arenaMergeConflict) return { status: "conflict", conflicts: ["tracked.txt"] };
      if (arenaMergeCleanupPartial) return { status: "merged", merged_branch: "arena-b", cleaned: false, cleanup_errors: ["worktree busy"], remaining_worktrees: [arenaFixture.worktree_a], remaining_branches: [arenaFixture.branch_a] };
      return { status: "merged", merged_branch: b, cleaned: true };
    },
    arenaDiscard: async ({ repo: r, worktrees, branches }) => {
      arenaCalls.push(["arena-discard", "--repo", r, ...worktrees.flatMap((wt) => ["--worktree", wt]), ...branches.flatMap((br) => ["--branch", br]), "--json"]);
      return { status: "discarded", cleaned: true };
    },
    setImmediate(callback) {
      if (pauseIndex) indexCallbacks.push(callback);
      else setImmediate(callback);
    },
    setTimeout(callback, ms) {
      if (ms === 300) { writeSummaryCache = callback; return { unref() {} }; }
      if (ms === 60000) { cleanupTimers.push(callback); return { unref() {} }; }
      return setTimeout(callback, ms);
    },
    clearTimeout,
  });
  const sourcePath = path.join(root, "mcp-app", "server.mjs");
  const source = fs.readFileSync(sourcePath, "utf8").replace(/^import .*;\r?\n/gm, "")
    .replace("fileURLToPath(import.meta.url)", JSON.stringify(sourcePath)).replace("await server.connect(transport);", "");
  vm.runInContext(source, context, { filename: sourcePath });
  assert.equal(vm.runInContext("summaryCacheLoaded", context), false, "startup must not read rollout-summary-cache.json synchronously before MCP connect");
  const list = () => handlers.get("app_list_tasks")({ limit: 150 });
  const openBoard = handlers.get("open_codex_board");
  const start = performance.now();
  const coldOpen = await openBoard({ cwd, focus_thread: "active" });
  const boot = coldOpen.structuredContent;
  assert.equal(coldOpen.content[0].text, "Codex Tasks board opening (indexing local sessions in background)...");
  assert.equal(boot.boot_loading, true);
  assert.equal(boot.metrics, null);
  assert.equal(boot.tasks.length, 0);
  assert.equal(boot.projects.length, 0);
  assert.equal(boot.default_cwd, cwd);
  assert.equal(boot.focus_thread, "active");
  assert.ok(boot.model_catalog);
  assert.equal(boot.prefs.locale_override, "auto");
  assert.equal((await openBoard()).structuredContent.boot_loading, true);
  assert.equal(indexCallbacks.length, 1, "parallel opens schedule only one prewarm");
  assert.equal(rolloutReads, 0, "the board responds before any rollout is read");
  assert.ok(!pythonCalls.includes("doctor"));

  // Even a cold one-row query must index metrics for every rollout, beyond the UI cap.
  let gitStarted, releaseGit;
  const gitStart = new Promise((resolve) => { gitStarted = resolve; });
  const gitGate = new Promise((resolve) => { releaseGit = resolve; });
  statsHook = () => { gitStarted(); return gitGate; };
  const filteredRequest = handlers.get("app_list_tasks")({ query: "缓存任务", limit: 1 });
  const emptyRequest = handlers.get("app_list_tasks")({ query: "does-not-match-any-task" });
  const focusRequest = handlers.get("app_get_timeline")({ thread_id: boot.focus_thread });
  assert.equal(rolloutReads, 0, "the focused timeline joins prewarm rather than scanning synchronously");
  assert.ok(!pythonCalls.includes("timeline"));
  indexCallbacks.shift()();
  await Promise.resolve();
  assert.equal(vm.runInContext("threadSummaryCache.size", context), 4, "cold indexing yields when the first 4 ms slice is exhausted");
  assert.equal(indexCallbacks.length, 1, "a list request joins the initial scan");
  pauseIndex = false;
  setImmediate(indexCallbacks.shift());
  await gitStart;
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(timelineParses > 0, "native Node timeline parsing runs without spawning Python");
  assert.equal(pythonCalls.length, 0, "timeline must never spawn Python");
  releaseGit();
  const [filteredResult, emptyResult, focusResult] = await Promise.all([filteredRequest, emptyRequest, focusRequest]);
  const coldFiltered = filteredResult.structuredContent;
  assert.equal(focusResult.structuredContent.thread_id, "active");
  assert.equal(emptyResult.structuredContent.tasks.length, 0);
  assert.ok(!pythonCalls.includes("doctor"), "an empty list during startup does not launch doctor");
  assert.equal(coldFiltered.tasks.length, 1);
  assert.equal(coldFiltered.metrics.total_threads, 175);
  assert.equal(coldFiltered.metrics.total_input_tokens, 2000);
  const first = (await list()).structuredContent;
  const coldMs = performance.now() - start;
  assert.equal(first.total_count, 150);
  assert.deepEqual(JSON.parse(JSON.stringify(first.metrics)), {
    total_threads: 175, today_active_threads: 174, total_input_tokens: 2000, total_cached_tokens: 1025, cache_hit_rate: 51.3,
  });
  const coldReads = rolloutReads;
  const warmStart = performance.now();
  await list();
  const warmMs = performance.now() - warmStart;
  assert.equal(rolloutReads, coldReads, "cache hit must not read rollout content");
  assert.equal(indexReads, 1, "unchanged session index must reuse its Map");
  assert.ok(!pythonCalls.includes("threads"), "list must not start Python");
  assert.deepEqual((await handlers.get("app_list_tasks")({ query: "缓存任务", limit: 1 })).structuredContent.metrics, first.metrics, "global metrics ignore display filters");
  const warmOpen = (await openBoard()).structuredContent;
  assert.equal(warmOpen.boot_loading, undefined);
  assert.equal(warmOpen.tasks.length, first.tasks.length);
  assert.deepEqual(warmOpen.metrics, first.metrics);
  const emptyOpen = (await openBoard({ cwd: path.join(temp, "other-workspace") })).structuredContent;
  assert.equal(emptyOpen.tasks.length, 0);
  assert.ok(!pythonCalls.includes("doctor"), "opening a warm but empty board skips doctor");
  assert.equal(rolloutReads, coldReads, "metrics must not add rollout reads");
  await handlers.get("app_get_timeline")({ thread_id: "idle-0" });
  assert.deepEqual((await list()).structuredContent.metrics, coldFiltered.metrics, "point queries cannot gradually increase global metrics");

  const trackedFile = path.join(temp, "data", "tasks.json");
  for (let i = 0; i < 51; i++) vm.runInContext(`upsertTrackedTask({thread_id:"tracked-${i}",status:"idle"})`, context);
  let trackedRows = JSON.parse(fs.readFileSync(trackedFile, "utf8"));
  assert.equal(trackedRows.length, 50);
  assert.equal(trackedRows[0].thread_id, "tracked-50", "the 51st launch must survive the retention cap");
  assert.ok(!trackedRows.some((task) => task.thread_id === "tracked-0"));
  vm.runInContext('upsertTrackedTask({thread_id:"tracked-1",status:"running"});upsertTrackedTask({thread_id:"tracked-51",status:"idle"})', context);
  trackedRows = JSON.parse(fs.readFileSync(trackedFile, "utf8"));
  assert.ok(trackedRows.some((task) => task.thread_id === "tracked-1"), "updating an older active task makes it recent");
  fs.writeFileSync(trackedFile, "[]");

  const code = `import sys,json; sys.path.insert(0,sys.argv[1]); import codex_ctl; codex_ctl.time.time=lambda: float(sys.argv[3]); print(json.dumps(codex_ctl.summarize_rollout(sys.argv[2], {'active':'缓存任务'}),ensure_ascii=False))`;
  const expected = JSON.parse(execFileSync(python, ["-c", code, path.join(root, "skills", "agy-codex-bridge", "scripts"), file, String(now / 1000)], { encoding: "utf8", env: pyEnv }));
  const actual = first.tasks.find((t) => t.thread_id === "active");
  assert.equal(actual.turn_started_at, records[2].payload.started_at);
  assert.equal(actual.active_step, "修改 x.py");
  assert.deepEqual(JSON.parse(JSON.stringify(actual.token_stats)), records[3].payload.info.total_token_usage);
  const idle = first.tasks.find((t) => t.thread_id === "idle-173");
  assert.equal(idle.turn_started_at, null);
  assert.equal(idle.active_step, "");
  assert.equal(idle.token_stats, null);
  for (const [key, value] of Object.entries(expected)) {
    if (["turn_started_at", "active_step", "token_stats"].includes(key)) continue; // New fields follow the board contract asserted above.
    assert.deepEqual(JSON.parse(JSON.stringify(actual[key])), value, `Python summary parity: ${key}`);
  }
  const ratios = [[1225, 10000], [105, 10000], [15, 10000], [225, 10000], [78000, 475000]];
  const rounded = JSON.parse(execFileSync(python, ["-c", "import json,sys; print(json.dumps([round(a*100/b,1) for a,b in json.loads(sys.argv[1])]))", JSON.stringify(ratios)], { encoding: "utf8", env: pyEnv }));
  for (let i = 0; i < ratios.length; i++) {
    const [used, window] = ratios[i];
    assert.equal(vm.runInContext(`contextUsage({info:{last_token_usage:{input_tokens:${used}},model_context_window:${window}}},{}).percent`, context), rounded[i]);
  }

  const summarize = (events) => {
    return JSON.parse(JSON.stringify(vm.runInContext(`(() => {
      const events = ${JSON.stringify(events)};
      const meta = events[0].payload;
      const guard = newShadowGuard(meta);
      for (const event of events) updateShadowGuard(guard, event);
      return { ...summarizeRolloutContent(meta, firstUserTitle(events), events, "fixture", {size:1,mtimeMs:${now}}),
        guard_alert: shadowGuardAlert(guard) };
    })()`, context)));
  };
  const stepEvents = [...records,
    { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "cat README.md" }) } },
  ];
  assert.equal(summarize(stepEvents).active_step, "查看 cat README.md", "latest tool replaces earlier patch step");
  stepEvents.push({ type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "node tests/check.mjs" }) } });
  assert.equal(summarize(stepEvents).active_step, "运行 node tests/check.mjs");
  stepEvents.push({ type: "event_msg", payload: { type: "task_complete" } });
  assert.equal(summarize(stepEvents).active_step, "");
  stepEvents.push({ type: "event_msg", payload: { type: "task_started", started_at: 1234 } });
  assert.equal(summarize(stepEvents).turn_started_at, 1234);
  assert.equal(summarize(stepEvents).active_step, "", "new turn cannot inherit an old step");
  stepEvents.push(records[4], { type: "event_msg", payload: { type: "turn_aborted" } });
  assert.equal(summarize(stepEvents).active_step, "");
  stepEvents.push({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 2500, cached_input_tokens: 0, output_tokens: 300, total_tokens: 2800 } } } });
  assert.deepEqual(summarize(stepEvents).token_stats, stepEvents.at(-1).payload.info.total_token_usage, "latest cumulative usage wins");

  const toolOutput = (output, extra = {}) => ({ type: "response_item", payload: { type: "function_call_output", output, ...extra } });
  const failures = [toolOutput("Process exited with code 1"), toolOutput("Script failed"), toolOutput("Traceback: boom\nFAILED")];
  const guardEvents = [records[0], records[2], ...failures];
  assert.equal(summarize(guardEvents).guard_alert.kind, "doom_loop");
  assert.equal(summarize(guardEvents).guard_alert.count, 3);
  assert.equal(summarize([...guardEvents, failures[0]]).guard_alert.count, 4);
  assert.equal(summarize([...guardEvents, toolOutput("exit code: 0")]).guard_alert, null, "success resets failure streak");
  assert.equal(summarize([...guardEvents, records[2], failures[0]]).guard_alert, null, "a new task clears previous failures");
  for (const output of ['{"exit_code":1}', 'Exit code: 0\nexample: {"exit_code":1}\nFAILED', "Wall time: 1s\nScript completed\nFAILED", "0 failures\nFAILED"]) {
    assert.equal(summarize([records[0], records[2], ...Array(3).fill(toolOutput(output))]).guard_alert, null, output);
  }
  for (const output of ["Exit code: 12", "Command exited with code 2"]) {
    assert.equal(summarize([records[0], records[2], ...Array(3).fill(toolOutput(output))]).guard_alert.count, 3);
  }
  for (const output of ["exit status: -1", { exit_code: 2, output: "boom" }, [{ text: "FAILED" }]]) {
    assert.equal(summarize([records[0], records[2], ...Array(3).fill(toolOutput(output))]).guard_alert.count, 3);
  }
  assert.equal(summarize([records[0], ...Array(3).fill(toolOutput("boom", { exit_code: 1 }))]).guard_alert.count, 3);
  const scopeMeta = (scope) => ({ type: "session_meta", payload: { ...records[0].payload, ...scope } });
  for (const role of ["research", "review"]) {
    assert.equal(summarize([scopeMeta({ role }), records[2], records[4]]).guard_alert.kind, "scope_violation");
  }
  const scoped = scopeMeta({ allowed_files: ["x.py", "src/ok.mjs"] });
  assert.equal(summarize([scoped, records[2], records[4]]).guard_alert, null);
  const writeCall = (name, args) => ({ type: "response_item", payload: { type: "function_call", name, arguments: JSON.stringify(args) } });
  for (const call of [
    writeCall("write_file", { path: "src/no.mjs", content: "x" }),
    writeCall("exec_command", { cmd: "echo hi > src/no.mjs" }),
    writeCall("exec_command", { cmd: "python -c \"from pathlib import Path; Path('src/no.mjs').write_text('x')\"" }),
    writeCall("exec_command", { cmd: "node -e \"fs.writeFileSync('src/no.mjs', 'x')\"" }),
    writeCall("exec_command", { cmd: "rm -f src/no.mjs" }),
    writeCall("exec_command", { cmd: "rm -f src/no.mjs 2>&1" }),
    writeCall("exec_command", { cmd: "node check.mjs 2>src/no.mjs" }),
    writeCall("exec_command", { cmd: 'echo "literal > ignored.py" > "src/no.mjs"' }),
  ]) {
    assert.deepEqual(summarize([scoped, records[2], call]).guard_alert.files, ["src/no.mjs"]);
  }
  const patchScope = summarize([scoped, records[2], { type: "response_item", payload: {
    type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: x.py\n*** Move to: moved.py\n*** Delete File: deleted.py\n*** End Patch",
  } }]);
  assert.deepEqual(patchScope.guard_alert.files, ["moved.py", "deleted.py"]);
  assert.equal(summarize([scoped, records[2], writeCall("write_file", { path: path.join(cwd, "x.py") })]).guard_alert, null, "absolute allowed paths normalize against cwd");
  assert.equal(summarize([scoped, records[2], writeCall("write_file", { path: "x.py", content: "fs.writeFileSync('outside.py', 'x')" })]).guard_alert, null, "written content is not an executed command");
  assert.equal(summarize([scoped, records[2], writeCall("exec_command", { cmd: "rg apply_patch README.md" })]).guard_alert, null, "mentions of write tools are not writes");
  for (const cmd of [
    `rg "writeFileSync('outside.py')" src`,
    `grep 'echo hi > outside.py' README.md`,
    `git grep "Path('outside.py').write_text('x')"`,
    `sed -n '/echo hi > outside.py/p' README.md`,
    `rg '*** Update File: outside.py' README.md`,
    `echo 'quoted > outside.py'`,
    `echo ok 2>&1`,
  ]) assert.equal(summarize([scoped, records[2], writeCall("exec_command", { cmd })]).guard_alert, null, cmd);
  assert.deepEqual(summarize([scoped, records[2], writeCall("exec_command", { cmd: `rg 'writeFileSync()' src; echo x > outside.py` })]).guard_alert.files, ["outside.py"]);
  const external = (text) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
  assert.deepEqual(summarize([scoped, records[2], external("[external_agent_tool_call: Bash]\ndescription: edit\ncommand: echo x > outside.py\n[/external_agent_tool_call]")]).guard_alert.files, ["outside.py"]);
  assert.deepEqual(summarize([scoped, records[2], external("[external_agent_tool_call: Write]\nfile_path: outside.py\ninput: content\n[/external_agent_tool_call]")]).guard_alert.files, ["outside.py"]);
  assert.equal(summarize([records[0], records[2], external("[external_agent_tool_result]Exit code: 2[/external_agent_tool_result]".repeat(3))]).guard_alert.count, 3);
  assert.equal(summarize([records[0], records[2], external('[external_agent_tool_result]{"exit_code":1}[/external_agent_tool_result]'.repeat(3))]).guard_alert, null);
  assert.equal(summarize([scoped, records[2], writeCall("functions.exec", "items.map(item => item.name)")]).guard_alert, null, "JavaScript arrows are not shell redirections");
  assert.equal(summarize([scoped, records[4], records[2]]).guard_alert, null, "new turn clears scope violations");
  const guardParity = JSON.parse(execFileSync(python, ["-c",
    "import sys,json; sys.path.insert(0,sys.argv[1]); import codex_ctl; print(json.dumps([codex_ctl.detect_shadow_guard(events,scope) for events,scope in json.loads(sys.argv[2])],ensure_ascii=False))",
    path.join(root, "skills", "agy-codex-bridge", "scripts"), JSON.stringify([[guardEvents, {}], [[records[0], records[2], records[4]], { role: "review", cwd }]]),
  ], { encoding: "utf8", env: pyEnv }));
  assert.deepEqual(summarize(guardEvents).guard_alert, guardParity[0], "Doom Loop matches Python guard");
  assert.deepEqual(summarize([scopeMeta({ role: "review" }), records[2], records[4]]).guard_alert, guardParity[1], "patch scope matches Python guard");

  now += 100000;
  assert.equal((await list()).structuredContent.tasks.find((t) => t.thread_id === "active").stalled, true);
  now += 1800000;
  const stale = (await list()).structuredContent.tasks.find((t) => t.thread_id === "active");
  assert.equal(stale.status, "stale"); assert.equal(stale.stalled, false);
  assert.equal(rolloutReads, coldReads, "clock changes must not reread files");
  now = Date.now();
  fs.appendFileSync(index, JSON.stringify({ id: "active", thread_name: "更新标题" }) + "\n");
  assert.equal((await list()).structuredContent.tasks.find((t) => t.thread_id === "active").thread_name, "更新标题");
  assert.equal(rolloutReads, coldReads);
  const before = fs.statSync(file);
  fs.appendFileSync(file, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } }) + "\n");
  fs.utimesSync(file, before.atime, before.mtime); // Size alone must invalidate.
  assert.equal((await list()).structuredContent.tasks.find((t) => t.thread_id === "active").status, "idle");
  assert.ok(rolloutReads > coldReads);
  let reads = rolloutReads;
  fs.utimesSync(file, new Date(), new Date(Date.now() + 2000)); // mtime alone must invalidate.
  await list(); assert.ok(rolloutReads > reads);

  const timeline = () => handlers.get("app_get_timeline")({ thread_id: "active", limit: 40 });
  await timeline();
  const parsed = timelineParses;
  reads = rolloutReads;
  fs.appendFileSync(path.join(cwd, "tracked.txt"), "added\n");
  const newFile = path.join(cwd, "untracked.txt");
  fs.writeFileSync(newFile, "untracked\n");
  const gitBefore = gitReads;
  assert.ok(!(await timeline()).structuredContent.changed_files.some((task) => task.rel === "untracked.txt"));
  assert.equal(gitReads, gitBefore, "rapid timeline requests reuse the same Git results");
  now += 2501;
  const changed = (await timeline()).structuredContent;
  assert.equal(timelineParses, parsed, "timeline cache must avoid reparsing");
  assert.equal(rolloutReads, reads);
  const trackedChange = changed.changed_files.find((f) => f.rel === "tracked.txt");
  assert.deepEqual([trackedChange.added, trackedChange.deleted], [1, 0], "Git data stays fresh on a timeline cache hit");
  const untrackedChange = changed.changed_files.find((f) => f.rel === "untracked.txt");
  assert.deepEqual([untrackedChange.added, untrackedChange.deleted], [null, null]);
  fs.unlinkSync(newFile);
  await handlers.get("app_get_timeline")({ thread_id: "active", limit: 20 });
  await timeline();
  assert.equal(timelineParses, parsed + 1, "different limits retain independent cached timelines");
  fs.appendFileSync(file, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } }) + "\n");
  assert.equal((await timeline()).structuredContent.status, "running");
  assert.equal(timelineParses, parsed + 2);
  now = Math.floor(fs.statSync(file).mtimeMs / 1000) * 1000;
  vm.runInContext('upsertTrackedTask({thread_id:"active",status:"failed",error:"resume crashed",role:"review",model:"test-model",label:"失败任务",allowed_files:["x.py"]})', context);
  for (const task of [(await handlers.get("app_list_tasks")({ query: "active" })).structuredContent.tasks[0], (await timeline()).structuredContent]) {
    assert.equal(task.status, "failed", "tracked failure at the rollout timestamp takes precedence");
    assert.equal(task.error, "resume crashed");
    assert.equal(task.role, "review");
    assert.equal(task.role_label, "审查");
    assert.equal(task.model, "test-model");
    assert.equal(task.label, "失败任务");
    assert.deepEqual(Array.from(task.allowed_files), ["x.py"]);
    assert.equal(task.stoppable, false);
    assert.equal(task.archived, false);
  }
  vm.runInContext('upsertTrackedTask({thread_id:"active",status:"aborted"})', context);
  assert.equal((await timeline()).structuredContent.status, "aborted");
  assert.equal((await handlers.get("app_list_tasks")({ query: "active" })).structuredContent.tasks[0].status, "aborted");
  fs.utimesSync(file, new Date(now + 2000), new Date(now + 2000));
  assert.equal((await timeline()).structuredContent.status, "running", "a newer rollout supersedes an old tracked terminal state");
  assert.equal((await handlers.get("app_list_tasks")({ query: "active" })).structuredContent.tasks[0].status, "running");
  fs.writeFileSync(trackedFile, "[]");
  now = Date.now();
  const largeFile = path.join(sessions, "rollout-large.jsonl");
  fs.writeFileSync(largeFile, [
    { type: "session_meta", payload: { id: "large", cwd, originator: "codex_exec" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "继续在当前仓库 /repo 实施【缓存优化】" }] } },
    { type: "response_item", payload: { type: "function_call_output", output: "x".repeat(70000) } },
    { type: "event_msg", payload: { type: "task_complete", last_agent_message: "large done" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const largeExpected = JSON.parse(execFileSync(python, ["-c", code, path.join(root, "skills", "agy-codex-bridge", "scripts"), largeFile, String(now / 1000)], { encoding: "utf8", env: pyEnv }));
  const large = (await list()).structuredContent.tasks.find((t) => t.thread_id === "large");
  for (const [key, value] of Object.entries(largeExpected)) {
    if (["turn_started_at", "active_step", "token_stats"].includes(key)) continue;
    assert.deepEqual(JSON.parse(JSON.stringify(large[key])), value, `64KB tail parity: ${key}`);
  }

  const archiveDir = path.join(home, "archived_sessions", "2026", "11");
  fs.mkdirSync(archiveDir, { recursive: true });
  for (let i = 0; i < 33; i++) {
    const archivedFile = path.join(archiveDir, `rollout-archived-${i}.jsonl`);
    fs.writeFileSync(archivedFile, [
      { type: "session_meta", payload: { id: `archived-${i}`, cwd } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 999999, cached_input_tokens: 999999 } } } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    fs.utimesSync(archivedFile, new Date(now - i * 1000), new Date(now - i * 1000));
  }
  vm.runInContext('upsertTrackedTask({thread_id:"archived-0",role:"review",label:"已归档审阅",model:"archive-model",allowed_files:["archived.txt"]})', context);
  for (const name of ["app_list_archived", "app_unarchive_task"]) assert.deepEqual(Array.from(toolConfigs.get(name)._meta.ui.visibility), ["app"]);
  const listArchived = (args) => handlers.get("app_list_archived")(args);
  const metricsBeforeArchive = (await list()).structuredContent.metrics;
  const archives = (await listArchived()).structuredContent;
  assert.equal(archives.total_count, 33);
  assert.equal(archives.tasks.length, 30);
  assert.equal(archives.tasks[0].thread_id, "archived-0");
  assert.equal(archives.tasks[0].label, "已归档审阅");
  assert.equal(archives.tasks[0].role, "review");
  for (const task of archives.tasks) assert.equal(task.archived, true);
  reads = rolloutReads;
  assert.equal((await listArchived({ limit: 2 })).structuredContent.tasks.length, 2);
  assert.deepEqual((await list()).structuredContent.metrics, metricsBeforeArchive, "archived tokens must not affect active metrics");
  await listArchived();
  assert.equal(rolloutReads, reads, "alternating active/archived lists must preserve both caches");
  const archivedDetail = (await handlers.get("app_get_timeline")({ thread_id: "archived-0" })).structuredContent;
  assert.equal(archivedDetail.archived, true);
  assert.equal(archivedDetail.role, "review");
  assert.equal(archivedDetail.role_label, "审查");
  assert.equal(archivedDetail.model, "archive-model");
  assert.equal(archivedDetail.label, "已归档审阅");
  assert.equal(archivedDetail.stoppable, false);
  assert.deepEqual(Array.from(archivedDetail.allowed_files), ["archived.txt"]);
  assert.ok(archivedDetail.timeline.length > 0, "archived rollout must use the real timeline parser");
  assert.deepEqual((await list()).structuredContent.metrics, metricsBeforeArchive);
  const archivedFile = path.join(archiveDir, "rollout-archived-0.jsonl");
  fs.appendFileSync(archivedFile, JSON.stringify({ type: "event_msg", payload: { type: "task_started", started_at: 5678 } }) + "\n");
  const changedArchive = (await listArchived()).structuredContent.tasks.find((t) => t.thread_id === "archived-0");
  assert.equal(changedArchive.turn_started_at, 5678);
  assert.equal(rolloutReads, reads + 1, "only the newly appended archive bytes are read");
  fs.unlinkSync(path.join(archiveDir, "rollout-archived-32.jsonl"));
  assert.equal((await listArchived()).structuredContent.total_count, 32);
  assert.equal(vm.runInContext('Array.from(threadSummaryCache.values()).some((e) => e.summary?.thread_id === "archived-32")', context), false);
  const restore = handlers.get("app_unarchive_task");
  unarchiveError = true;
  await assert.rejects(restore({ thread_id: "archived-0" }), /unarchive failed/);
  assert.equal(vm.runInContext(`threadSummaryCache.has(${JSON.stringify(archivedFile)})`, context), true, "failed restore retains cache");
  unarchiveError = false;
  const restored = (await restore({ thread_id: "archived-0" })).structuredContent;
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), { status: "unarchived", thread_id: "archived-0" });
  assert.deepEqual(Array.from(codexCalls.at(-1).args), ["unarchive", "archived-0"]);
  assert.equal(codexCalls.at(-1).options.windowsHide, true);
  assert.equal(vm.runInContext(`threadSummaryCache.has(${JSON.stringify(archivedFile)})`, context), false);
  const restoredFile = path.join(sessions, "rollout-restored.jsonl");
  fs.renameSync(archivedFile, restoredFile); // Simulate the native CLI moving the rollout.
  assert.equal((await listArchived()).structuredContent.total_count, 31);
  assert.ok((await list()).structuredContent.tasks.some((t) => t.thread_id === "archived-0"));
  fs.unlinkSync(restoredFile);

  const winBin = path.join(temp, "npm", "codex.cmd");
  const winLauncher = path.join(temp, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  fs.mkdirSync(path.dirname(winLauncher), { recursive: true });
  fs.writeFileSync(winBin, "", { mode: 0o755 });
  fs.writeFileSync(winLauncher, "");
  context.process.platform = "win32";
  context.process.env.CODEX_BIN = winBin;
  await restore({ thread_id: "archived-1" });
  assert.equal(codexCalls.at(-1).binary, process.execPath);
  assert.deepEqual(Array.from(codexCalls.at(-1).args), [winLauncher, "unarchive", "archived-1"]);
  context.process.platform = process.platform;
  delete context.process.env.CODEX_BIN;

  assert.equal((await handlers.get("app_get_prefs")()).structuredContent.notifications_enabled, true);
  assert.equal((await handlers.get("app_get_prefs")()).structuredContent.locale_override, "auto");
  await handlers.get("app_set_prefs")({ notifications_enabled: false });
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp, "data", "prefs.json"), "utf8")).notifications_enabled, false);
  assert.equal(vm.runInContext("loadPrefs().notifications_enabled", context), false, "prefs survive a fresh disk read");
  assert.equal(vm.runInContext("loadPrefs().locale_override", context), "auto", "legacy notification-only updates keep locale default");
  for (const locale of ["zh-CN", "en", "auto"]) {
    const saved = (await handlers.get("app_set_prefs")({ locale_override: locale })).structuredContent;
    assert.equal(saved.locale_override, locale);
    assert.equal(saved.notifications_enabled, false, "language-only updates preserve notifications");
    assert.equal(vm.runInContext("loadPrefs().locale_override", context), locale);
    assert.equal((await handlers.get("app_get_prefs")()).structuredContent.locale_override, locale);
  }
  await handlers.get("app_set_prefs")({ locale_override: "en" });
  await handlers.get("app_notify")({ title: "done", body: "task", event_key: "muted" });
  assert.equal(notifications.length, 0);
  await handlers.get("app_set_prefs")({ notifications_enabled: true });
  assert.equal(vm.runInContext("loadPrefs().locale_override", context), "en", "notification-only update preserves chosen language");
  const prefsFile = path.join(temp, "data", "prefs.json");
  fs.writeFileSync(prefsFile, JSON.stringify({ notifications_enabled: false }));
  assert.equal(vm.runInContext("loadPrefs().locale_override", context), "auto", "old prefs files receive locale default");
  fs.writeFileSync(prefsFile, JSON.stringify({ locale_override: "invalid" }));
  assert.equal(vm.runInContext("loadPrefs().locale_override", context), "auto");
  assert.equal(vm.runInContext("loadPrefs().notifications_enabled", context), true);
  await handlers.get("app_set_prefs")({ notifications_enabled: true });
  context.process.platform = "darwin";
  const notice = { title: 'title " & unsafe', body: 'body \\"; display dialog "no"', event_key: "same-event" };
  await handlers.get("app_notify")(notice);
  await handlers.get("app_notify")(notice);
  assert.equal(notifications.length, 1, "two panels must not notify the same event twice");
  assert.equal(notifications[0].args.at(-2), notice.title);
  assert.equal(notifications[0].args.at(-1), notice.body);
  assert.ok(!notifications[0].args[1].includes(notice.body), "AppleScript source must not contain user text");
  assert.equal(notifications[0].options.timeout, 3000);
  context.process.platform = process.platform;

  const handoffRecords = [records[0]];
  for (const i of [1, 2, 3]) {
    handoffRecords.push(
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: i === 1 ? "obsolete task" : `recent task ${i}` }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "internal commentary" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `conclusion ${i}` }] } },
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: `conclusion ${i}` } },
    );
  }
  fs.writeFileSync(file, handoffRecords.map((r) => JSON.stringify(r)).join("\n") + "\n");
  vm.runInContext('upsertTrackedTask({thread_id:"active",role:"review",label:"审阅缓存",model:"old-model",sandbox:"workspace-write",allowed_files:["tracked.txt"]})', context);
  const handoff = (await handlers.get("app_handoff_task")({ thread_id: "active", extra_instruction: "只审查，不提交", model: "custom-model" })).structuredContent;
  assert.equal(handoff.handoff_from, "active"); assert.equal(handoff.role, "review"); assert.equal(handoff.cwd, cwd);
  assert.equal(handoff.status, "spawning");
  const launch = spawned.at(-1);
  assert.equal(codexSubArgs(launch.args)[0], "exec"); assert.ok(!launch.args.includes("resume"));
  assert.equal(launch.args[launch.args.indexOf("-s") + 1], "workspace-write", "unchanged roles inherit the explicit sandbox");
  assert.equal(launch.args[launch.args.indexOf("-m") + 1], "custom-model");
  assert.equal(launch.args.at(-1), "-");
  const prompt = launch.stdinText;
  for (const text of ["前序会话背景与目标", "已完成结论", "当前改动文件", "用户补充要求", "recent task 2", "recent task 3", "conclusion 2", "conclusion 3", "tracked.txt", "只审查，不提交", "P0/P1"]) assert.ok(prompt.includes(text), text);
  for (const text of ["obsolete task", "conclusion 1", "internal commentary"]) assert.ok(!prompt.includes(text), text);
  const tasksFile = path.join(temp, "data", "tasks.json");
  assert.equal(JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((t) => t.local_id === handoff.local_id).handoff_from, "active");
  const handoffMeta = JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((t) => t.local_id === handoff.local_id);
  assert.equal(handoffMeta.sandbox, "workspace-write");
  assert.deepEqual(handoffMeta.allowed_files, ["tracked.txt"]);
  launch.child.stdout.write('{"type":"thread.started","thread_id":"new-handoff"}\n');
  launch.child.emit("close", 0, null);
  assert.equal(JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((t) => t.thread_id === "new-handoff").handoff_from, "active");
  await handlers.get("app_handoff_task")({ thread_id: "active", role: "research" });
  assert.equal(spawned.at(-1).args[spawned.at(-1).args.indexOf("-s") + 1], "read-only", "switching roles selects the new role default");
  spawned.at(-1).child.emit("close", 0, null);

  now = Math.max(now, Math.ceil(fs.statSync(file).mtimeMs) + 1000);
  const guidance = handlers.get("app_send_guidance");
  const resumed = (await guidance({ thread_id: "active", message: "继续审阅" })).structuredContent;
  const resumeWorker = spawned.at(-1);
  assert.equal(resumed.mode, "exec_resume");
  assert.deepEqual(Array.from(codexSubArgs(resumeWorker.args).slice(0, 4)), ["exec", "resume", "-c", 'sandbox_mode="workspace-write"']);
  assert.equal(resumeWorker.args.at(-1), "-");
  assert.ok(resumeWorker.stdinText.includes("- tracked.txt"));
  assert.ok(resumeWorker.stdinText.includes("P0/P1"));
  resumeWorker.child.stderr.write("resuming review\n");
  const resumedDetail = (await timeline()).structuredContent;
  assert.equal(resumedDetail.stoppable, true, "resumed processes are registered before emitting thread.started");
  assert.equal(resumedDetail.status, "running");
  assert.deepEqual(Array.from(resumedDetail.live_tail), ["resuming review"]);
  await handlers.get("app_stop_task")({ thread_id: "active" });
  assert.equal(resumeWorker.child.lastSignal, "SIGINT");
  assert.equal((await timeline()).structuredContent.status, "aborted");
  resumeWorker.child.emit("close", null, "SIGINT");
  assert.equal((await timeline()).structuredContent.stoppable, false);
  vm.runInContext('upsertTrackedTask({thread_id:"active",role:"research",sandbox:undefined,status:"idle"})', context);
  await guidance({ thread_id: "active", message: "继续调研" });
  assert.equal(codexSubArgs(spawned.at(-1).args)[3], 'sandbox_mode="read-only"', "read-only roles default correctly on resume");
  spawned.at(-1).child.emit("close", 1, null);
  assert.equal((await timeline()).structuredContent.status, "failed");
  assert.match((await timeline()).structuredContent.error, /code 1/);
  // Latest observed rollout sandbox_policy must override stale meta.sandbox on both guidance resume and handoff.
  const roFile = path.join(sessions, "rollout-ro-override.jsonl");
  fs.writeFileSync(roFile, [
    { type: "session_meta", payload: { id: "ro-override", cwd, originator: "codex_exec" } },
    { type: "turn_context", payload: { model: "observed-model", effort: "high", sandbox_policy: { type: "read-only" } } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "ro-t1", last_agent_message: "ok" } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  vm.runInContext('upsertTrackedTask({thread_id:"ro-override",role:"dev",sandbox:"workspace-write",status:"idle"})', context);
  await guidance({ thread_id: "ro-override", message: "继续只读复核" });
  assert.equal(codexSubArgs(spawned.at(-1).args)[3], 'sandbox_mode="read-only"', "observed read-only rollout overrides stale meta.sandbox on guidance");
  spawned.at(-1).child.emit("close", 0, null);
  await handlers.get("app_handoff_task")({ thread_id: "ro-override" });
  assert.equal(spawned.at(-1).args[spawned.at(-1).args.indexOf("-s") + 1], "read-only", "observed read-only rollout overrides stale meta.sandbox on handoff");
  spawned.at(-1).child.emit("close", 0, null);
  vm.runInContext('upsertTrackedTask({thread_id:"active",status:"idle"})', context);

  const queueFile = path.join(sessions, "rollout-queue.jsonl");
  const queueMeta = { type: "session_meta", payload: { id: "queue-thread", cwd, originator: "desktop" } };
  fs.writeFileSync(queueFile, [
    queueMeta,
    { type: "turn_context", payload: { model: "observed-model" } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  vm.runInContext('upsertTrackedTask({thread_id:"queue-thread",role:"review",allowed_files:["safe.txt"],model:"old-model",effort:"low"})', context);
  const readQueueTask = () => JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.thread_id === "queue-thread");
  const beforeQueue = spawned.length;
  const plainQueue = (await guidance({ thread_id: "queue-thread", message: "继续" })).structuredContent;
  assert.equal(plainQueue.mode, "queue");
  assert.equal(plainQueue.model_note_code, undefined);
  assert.equal(plainQueue.override_applied, undefined);
  const queued = (await guidance({ thread_id: "queue-thread", message: "继续", model: "ignored-model", effort: "high" })).structuredContent;
  assert.equal(queued.mode, "queue");
  assert.equal(queued.override_applied, false);
  assert.ok(queued.model_note);
  assert.equal(queued.model_note_code, "queued_override_not_applied");
  assert.deepEqual([readQueueTask().model, readQueueTask().effort], ["old-model", "low"]);
  assert.equal(spawned.length, beforeQueue);
  assert.ok(codexCalls.at(-1).args.includes("--resume"));
  queueOutput = "Warning: no active session to resume";
  const resumedQueue = (await guidance({ thread_id: "queue-thread", message: "继续" })).structuredContent;
  assert.equal(resumedQueue.mode, "exec_resume");
  assert.equal(resumedQueue.override_applied, undefined);
  assert.equal(resumedQueue.model_note_code, undefined);
  assert.equal(codexSubArgs(spawned.at(-1).args)[3], 'sandbox_mode="read-only"');
  assert.equal(spawned.at(-1).args.at(-1), "-");
  assert.ok(spawned.at(-1).stdinText.includes("- safe.txt"));
  assert.ok(!spawned.at(-1).args.includes("-m"));
  assert.ok(!spawned.at(-1).args.some((arg) => arg.startsWith("model_reasoning_effort=")));
  assert.deepEqual([readQueueTask().model, readQueueTask().effort], ["observed-model", null]);
  assert.equal(vm.runInContext('activeChildren.has("queue-thread")', context), true);
  spawned.at(-1).child.emit("close", 0, null);
  const override = (await guidance({ thread_id: "queue-thread", message: "继续", model: "resume-model", effort: "max" })).structuredContent;
  assert.equal(override.override_applied, true);
  assert.equal(spawned.at(-1).args[spawned.at(-1).args.indexOf("-m") + 1], "resume-model");
  assert.ok(spawned.at(-1).args.includes('model_reasoning_effort="max"'));
  assert.deepEqual([readQueueTask().model, readQueueTask().effort], ["resume-model", "max"]);
  spawned.at(-1).child.emit("close", 0, null);

  fs.writeFileSync(queueFile, JSON.stringify(queueMeta) + "\n");
  vm.runInContext('upsertTrackedTask({thread_id:"queue-thread",model:null,effort:" HIGH "})', context);
  await handlers.get("app_handoff_task")({ thread_id: "queue-thread" });
  assert.ok(spawned.at(-1).args.includes('model_reasoning_effort="high"'), "valid historical effort is normalized before handoff");
  spawned.at(-1).child.emit("close", 0, null);
  const switchedHandoff = (await handlers.get("app_handoff_task")({ thread_id: "queue-thread", model: "new-model" })).structuredContent;
  assert.equal(spawned.at(-1).args[spawned.at(-1).args.indexOf("-m") + 1], "new-model");
  assert.ok(!spawned.at(-1).args.some((arg) => arg.startsWith("model_reasoning_effort=")));
  const switchedTask = JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.local_id === switchedHandoff.local_id);
  assert.equal(switchedTask.effort, undefined, "model-only handoff clears effort even when the previous model is unknown");
  spawned.at(-1).child.emit("close", 0, null);
  assert.equal((await guidance({ thread_id: "queue-thread", message: "继续", model: "new-model" })).structuredContent.mode, "exec_resume");
  assert.equal(spawned.at(-1).args[spawned.at(-1).args.indexOf("-m") + 1], "new-model");
  assert.ok(!spawned.at(-1).args.some((arg) => arg.startsWith("model_reasoning_effort=")));
  assert.deepEqual([readQueueTask().model, readQueueTask().effort], ["new-model", null]);
  spawned.at(-1).child.emit("close", 0, null);
  queueOutput = "queued";
  fs.unlinkSync(queueFile);
  for (const [role, instruction] of [["dev", "实施"], ["research", "只读调研"], ["review", "P0/P1"], ["test", "验证测试"], ["ops", "可回滚"]]) {
    now++;
    await handlers.get("app_spawn_task")({ cwd, message: "work", role, model: "free-model" });
    const task = spawned.at(-1);
    assert.equal(task.args.at(-1), "-");
    assert.ok(task.stdinText.includes(instruction));
    assert.equal(task.args[task.args.indexOf("-m") + 1], "free-model");
    task.child.emit("close", 0, null);
  }

  const guardFile = path.join(sessions, "rollout-guard-cache.jsonl");
  const guardId = "guard-cache";
  const guardFixture = [
    { type: "session_meta", payload: { id: guardId, cwd, originator: "codex_exec" } }, records[1], records[2],
    { type: "turn_context", payload: { model: "old-model", effort: "low" } },
    writeCall("write_file", { path: "old.py" }), ...failures,
    { type: "response_item", payload: { type: "reasoning", summary: "x".repeat(4000000) } },
    records[2], { type: "turn_context", payload: { model: "current-model", effort: "high" } }, records[4],
    ...failures.slice(0, 2),
    { type: "response_item", payload: { type: "reasoning", summary: "x".repeat(300000) } },
  ];
  fs.writeFileSync(guardFile, guardFixture.map((event) => JSON.stringify(event)).join("\n") + "\n");
  vm.runInContext('upsertTrackedTask({thread_id:"guard-cache",role:"dev",allowed_files:["other.py"]})', context);
  const guardList = async () => (await handlers.get("app_list_tasks")({ query: guardId })).structuredContent.tasks.find((task) => task.thread_id === guardId);
  let bytesBefore = rolloutBytes;
  const firstGuard = await guardList();
  assert.deepEqual([firstGuard.model, firstGuard.effort, firstGuard.guard_alert.kind], ["current-model", "high", "scope_violation"]);
  assert.deepEqual(Array.from(firstGuard.guard_alert.files), ["x.py"], "cold scope replay excludes previous turns");
  assert.ok(rolloutBytes - bytesBefore < 1000000, "cold replay skips the large previous turn");
  reads = rolloutReads;
  vm.runInContext('upsertTrackedTask({thread_id:"guard-cache",allowed_files:["x.py"]})', context);
  assert.equal((await guardList()).guard_alert, null);
  assert.equal(rolloutReads, reads, "warm Guard must reuse cached state");
  const thirdFailure = JSON.stringify(failures[2]);
  bytesBefore = rolloutBytes;
  fs.appendFileSync(guardFile, thirdFailure.slice(0, 40));
  assert.equal((await guardList()).guard_alert, null, "an unfinished JSONL event waits for its remaining bytes");
  fs.appendFileSync(guardFile, thirdFailure.slice(40) + "\n");
  assert.equal((await guardList()).guard_alert.count, 3, "failure count survives a turn larger than the 64KB tail");
  assert.equal(rolloutBytes - bytesBefore, Buffer.byteLength(thirdFailure + "\n"), "both appends read only new bytes");
  vm.runInContext(`threadSummaryCache.delete(${JSON.stringify(guardFile)})`, context);
  assert.equal((await guardList()).guard_alert.count, 3, "cold rewind finds the same doom loop");
  assert.equal((await handlers.get("app_get_timeline")({ thread_id: guardId })).structuredContent.guard_alert.count, 3);
  fs.appendFileSync(guardFile, JSON.stringify(toolOutput("exit code: 0")) + "\n");
  assert.equal((await guardList()).guard_alert, null);
  reads = rolloutReads;
  vm.runInContext('upsertTrackedTask({thread_id:"guard-cache",allowed_files:["other.py"]})', context);
  assert.deepEqual(Array.from((await guardList()).guard_alert.files), ["x.py"], "task scope is applied even when its patch precedes the cached tail");
  assert.equal(rolloutReads, reads, "changing task scope must not reread rollout content");
  assert.equal((await handlers.get("app_get_timeline")({ thread_id: guardId })).structuredContent.guard_alert.kind, "scope_violation");
  fs.appendFileSync(guardFile, JSON.stringify(records[2]) + "\n");
  assert.equal((await guardList()).guard_alert, null);
  fs.unlinkSync(guardFile);

  const liveTask = (await handlers.get("app_spawn_task")({ cwd, message: "只允许修改以下文件：\n- `x.py`\n- src/ok.mjs\n\n完成工作", role: "dev" })).structuredContent;
  const liveWorker = spawned.at(-1);
  const trackedLive = JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.local_id === liveTask.local_id);
  assert.deepEqual(trackedLive.allowed_files, ["x.py", "src/ok.mjs"]);
  liveWorker.child.stderr.write("starting ");
  liveWorker.child.stderr.write("worker\n");
  const emitEvent = (worker, event) => worker.child.stdout.write(JSON.stringify(event) + "\n");
  emitEvent(liveWorker, { type: "item.started", item: { type: "command_execution", command: "node check.mjs" } });
  assert.deepEqual(Array.from((await handlers.get("app_get_timeline")({ thread_id: liveTask.local_id })).structuredContent.live_tail), ["starting worker", "$ node check.mjs"]);
  liveWorker.child.stdout.write('{"type":"thread.started","thread_');
  liveWorker.child.stdout.write('id":"live-thread"}\n');
  const boundPending = (await list()).structuredContent.tasks.find((task) => task.thread_id === "live-thread");
  assert.equal(boundPending.local_id, liveTask.local_id, "the placeholder preserves the launch ID before a rollout exists");
  assert.equal(vm.runInContext(`liveLogBuffers.has(${JSON.stringify(liveTask.local_id)})`, context), false);
  let liveTimeline = (await handlers.get("app_get_timeline")({ thread_id: "live-thread" })).structuredContent;
  assert.deepEqual(Array.from(liveTimeline.live_tail), ["starting worker", "$ node check.mjs"], "logs migrate when the thread binds");
  for (let i = 0; i < 40; i++) liveWorker.child.stderr.write(`line-${i}\n`);
  assert.equal(vm.runInContext('liveLogBuffers.get("live-thread").length', context), 30);
  liveTimeline = (await handlers.get("app_get_timeline")({ thread_id: "live-thread" })).structuredContent;
  assert.equal(liveTimeline.live_tail.length, 20);
  assert.equal(liveTimeline.live_tail[0], "line-20");
  emitEvent(liveWorker, { type: "item.completed", item: { type: "command_execution", command: "node check.mjs", aggregated_output: Array.from({ length: 10 }, (_, i) => `output-${i}`).join("\n") } });
  emitEvent(liveWorker, { type: "item.completed", item: { type: "file_change", changes: [{ kind: "update", path: "x.py" }] } });
  emitEvent(liveWorker, { type: "item.completed", item: { type: "agent_message", text: "**完成**验证" } });
  const tail = Array.from((await handlers.get("app_get_timeline")({ thread_id: "live-thread" })).structuredContent.live_tail);
  assert.deepEqual(tail.slice(-9), ["$ node check.mjs", ...Array.from({ length: 6 }, (_, i) => `output-${i + 4}`), "update x.py", "完成验证"]);
  liveWorker.child.stderr.write("final stderr");
  liveWorker.child.emit("close", 0, null);
  assert.equal((await handlers.get("app_get_timeline")({ thread_id: "live-thread" })).structuredContent.live_tail.length, 0, "finished tasks hide retained log buffers");
  assert.equal(vm.runInContext('liveLogBuffers.get("live-thread").at(-1)', context), "final stderr");
  cleanupTimers.at(-1)();
  assert.equal(vm.runInContext('liveLogBuffers.has("live-thread")', context), false, "close schedules buffer cleanup after 60 seconds");
  const explicitScope = (await handlers.get("app_spawn_task")({ cwd, message: "只允许修改 `ignored.py`", allowed_files: ["explicit.py"] })).structuredContent;
  assert.deepEqual(JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.local_id === explicitScope.local_id).allowed_files, ["explicit.py"]);
  assert.equal(spawned.at(-1).args.at(-1), "-");
  assert.ok(spawned.at(-1).stdinText.includes("- explicit.py"));
  spawned.at(-1).child.emit("close", 0, null);
  for (const [message, expectedFiles] of [
    ["只允许修改 src/a.ts", ["src/a.ts"]],
    ["只允许修改以下文件：src/a.ts, tests/a.test.ts", ["src/a.ts", "tests/a.test.ts"]],
    ["allowed_files: src/a.ts\ntests/a.test.ts\n\n完成", ["src/a.ts", "tests/a.test.ts"]],
    ["只允许修改 `src/a.ts`, tests/a.test.ts", ["src/a.ts", "tests/a.test.ts"]],
  ]) {
    const task = (await handlers.get("app_spawn_task")({ cwd, message })).structuredContent;
    assert.deepEqual(JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((row) => row.local_id === task.local_id).allowed_files, expectedFiles, message);
    spawned.at(-1).child.emit("close", 0, null);
  }

  const beforeInvalidEffort = fs.readFileSync(tasksFile, "utf8");
  const launchesBeforeInvalidEffort = spawned.length;
  for (const [name, args, field] of [
    ["app_spawn_task", { cwd, message: "invalid" }, "effort"],
    ["app_send_guidance", { thread_id: "active", message: "invalid" }, "effort"],
    ["app_handoff_task", { thread_id: "active" }, "effort"],
    ["app_arena_spawn", { cwd, prompt: "invalid" }, "effort_a"],
    ["app_arena_spawn", { cwd, prompt: "invalid" }, "effort_b"],
  ]) {
    await assert.rejects(handlers.get(name)({ ...args, [field]: "extreme" }), (error) => error.issues?.[0]?.path[0] === field);
  }
  await assert.rejects(vm.runInContext(`spawnCodexWorker({ cwd: ${JSON.stringify(cwd)}, message: "invalid", effort: "extreme" })`, context), /Invalid effort/);
  assert.equal(arenaCalls.length, 0, "invalid effort is rejected before arena-prep can create worktrees");
  assert.equal(spawned.length, launchesBeforeInvalidEffort);
  assert.equal(fs.readFileSync(tasksFile, "utf8"), beforeInvalidEffort);

  const arenaA = path.join(temp, "arena-a"), arenaB = path.join(temp, "arena-b");
  execFileSync("git", ["-C", cwd, "worktree", "add", "-qb", "arena-a", arenaA]);
  execFileSync("git", ["-C", cwd, "worktree", "add", "-qb", "arena-b", arenaB]);
  arenaFixture = { repo: cwd, base_branch: execFileSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8" }).trim(),
    base_sha: execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    worktree_a: arenaA, branch_a: "arena-a", worktree_b: arenaB, branch_b: "arena-b" };
  for (const name of ["app_arena_spawn", "app_list_arenas", "app_arena_resolve"]) assert.deepEqual(Array.from(toolConfigs.get(name)._meta.ui.visibility), ["app"]);
  const arena = (await handlers.get("app_arena_spawn")({ cwd, prompt: "完成缓存", title: "缓存擂台", role_a: "dev", role_b: "test", model_a: "model-a", model_b: "model-b", note_a: "关注性能", note_b: "关注测试" })).structuredContent;
  assert.match(arena.arena_id, /^arena-[a-z0-9]+$/);
  assert.equal(arena.status, "running");
  assert.deepEqual(arenaCalls[0], ["arena-prep", "--cwd", cwd, "--arena-id", arena.arena_id, "--json"]);
  const [workerA, workerB] = spawned.slice(-2);
  assert.notEqual(arena.candidates[0].local_id, arena.candidates[1].local_id, "concurrent launches need distinct local IDs");
  for (const [side, worker, worktree, model, note] of [["A", workerA, arenaA, "model-a", "关注性能"], ["B", workerB, arenaB, "model-b", "关注测试"]]) {
    assert.equal(worker.options.cwd, worktree);
    assert.equal(worker.args[worker.args.indexOf("-m") + 1], model);
    assert.equal(worker.args.at(-1), "-");
    assert.ok(worker.stdinText.includes(`${side} 路`));
    assert.ok(worker.stdinText.includes(note));
    const task = JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.arena_id === arena.arena_id && task.arena_side === side);
    assert.ok(task);
    emitEvent(worker, { type: "thread.started", thread_id: `arena-${side}` });
  }
  const arenaFile = path.join(sessions, "rollout-arena-a.jsonl");
  fs.writeFileSync(arenaFile, [
    { type: "session_meta", payload: { id: "arena-A", cwd: arenaA, originator: "codex_exec" } },
    { type: "event_msg", payload: { type: "task_started", started_at: 9876 } }, ...failures,
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "A 路进展" }] } },
    writeCall("exec_command", { cmd: "node verify.mjs" }),
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  fs.appendFileSync(path.join(arenaA, "tracked.txt"), "a-added\n");
  execFileSync("git", ["-C", arenaA, "add", "."]);
  writeFixtureCommit(arenaA, "candidate A", ["-p", "HEAD"]);
  fs.writeFileSync(path.join(arenaA, "new.txt"), "one\ntwo\n");
  fs.symlinkSync(path.join(temp, "missing-target"), path.join(arenaA, "broken-link"));
  fs.symlinkSync(cwd, path.join(arenaA, "directory-link"), "dir");
  fs.writeFileSync(path.join(arenaB, "tracked.txt"), "");
  const listArenas = async () => (await handlers.get("app_list_arenas")()).structuredContent.arenas;
  const arenasFile = path.join(temp, "data", "arenas.json");
  let updatedArena = (await listArenas())[0];
  let candidateA = updatedArena.candidates[0];
  assert.equal(candidateA.thread_id, "arena-A");
  assert.equal(candidateA.status, "running");
  assert.equal(candidateA.turn_started_at, 9876);
  assert.equal(candidateA.active_step, "运行 node verify.mjs");
  assert.equal(candidateA.guard_alert.kind, "doom_loop");
  assert.equal(candidateA.last_reply_preview, "A 路进展");
  assert.equal(typeof candidateA.idle_seconds, "number");
  assert.deepEqual([candidateA.changed_count, candidateA.added, candidateA.deleted], [2, 3, 0], "arena totals include committed changes and untracked files");
  assert.deepEqual([updatedArena.candidates[1].changed_count, updatedArena.candidates[1].added, updatedArena.candidates[1].deleted], [1, 0, 1]);
  reads = rolloutReads;
  await listArenas();
  assert.equal(rolloutReads, reads, "arena refresh reuses rollout summaries");
  assert.equal(candidateA.stats_error, undefined, "untracked broken and directory symlinks are skipped");
  fs.renameSync(arenaB, `${arenaB}-away`);
  const isolatedStats = (await listArenas())[0];
  assert.ok(isolatedStats.candidates[1].stats_error, "a failed lane records its Git error");
  assert.equal(isolatedStats.candidates[0].added, 3, "one failed lane does not hide the other lane's stats");
  fs.renameSync(`${arenaB}-away`, arenaB);
  const resolveArena = handlers.get("app_arena_resolve");
  const ctlBeforeReject = arenaCalls.length;
  for (const action of ["adopt_a", "adopt_b", "discard"]) await assert.rejects(resolveArena({ arena_id: arena.arena_id, action }), /先停止/);
  assert.equal(arenaCalls.length, ctlBeforeReject, "live candidates block Git mutations");
  now = Math.max(now + 2000, Math.ceil(fs.statSync(arenaFile).mtimeMs) + 1000);
  workerA.child.emit("close", 0, null);
  assert.equal((await listArenas())[0].status, "running", "one live lane keeps arena running");
  workerB.child.emit("close", 1, null);
  updatedArena = (await listArenas())[0];
  assert.equal(updatedArena.status, "ready");
  assert.deepEqual(Array.from(updatedArena.candidates, (candidate) => candidate.status), ["idle", "failed"]);
  assert.equal(JSON.parse(fs.readFileSync(arenasFile, "utf8"))[0].status, "ready", "ready status persists atomically");
  arenaMergeConflict = true;
  const conflict = (await resolveArena({ arena_id: arena.arena_id, action: "adopt_a" })).structuredContent;
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(Array.from(conflict.conflicts), ["tracked.txt"]);
  assert.equal(JSON.parse(fs.readFileSync(arenasFile, "utf8"))[0].status, "ready", "merge conflicts preserve arena candidates");
  arenaMergeConflict = false;
  let resumeStats, enteredStats;
  const statsEntered = new Promise((resolve) => { enteredStats = resolve; });
  statsHook = async () => { enteredStats(); await new Promise((resolve) => { resumeStats = resolve; }); };
  const overlappingPoll = listArenas();
  await statsEntered;
  const adopted = (await resolveArena({ arena_id: arena.arena_id, action: "adopt_b" })).structuredContent;
  assert.equal(adopted.status, "merged");
  assert.equal(adopted.winner_side, "B");
  assert.deepEqual(arenaCalls.at(-1), ["arena-merge", "--repo", cwd, "--worktree", arenaB, "--branch", "arena-b", "--expected-branch", arena.base_branch, "--cleanup-worktree", arenaA, "--cleanup-branch", "arena-a", "--json"]);
  const resolvedSnapshot = fs.readFileSync(arenasFile, "utf8");
  resumeStats();
  assert.equal((await overlappingPoll)[0].status, "merged", "a poll finishing after resolve must return the latest terminal arena");
  assert.equal(fs.readFileSync(arenasFile, "utf8"), resolvedSnapshot, "polling never overwrites the resolved arena with its stale snapshot");
  // Removing the paths ensures resolved arenas never try to refresh their Git stats.
  execFileSync("git", ["-C", cwd, "worktree", "remove", "--force", arenaA]);
  execFileSync("git", ["-C", cwd, "worktree", "remove", "--force", arenaB]);
  assert.equal((await listArenas())[0].candidates[0].added, 3);
  await assert.rejects(resolveArena({ arena_id: arena.arena_id, action: "discard" }), /already merged/);
  const discardFixture = JSON.parse(fs.readFileSync(arenasFile, "utf8"));
  discardFixture.push({ ...discardFixture[0], arena_id: "arena-discard", status: "ready", winner_side: undefined });
  fs.writeFileSync(arenasFile, JSON.stringify(discardFixture));
  assert.equal((await resolveArena({ arena_id: "arena-discard", action: "discard" })).structuredContent.status, "discarded");
  assert.deepEqual(arenaCalls.at(-1), ["arena-discard", "--repo", cwd, "--worktree", arenaA, "--worktree", arenaB, "--branch", "arena-a", "--branch", "arena-b", "--json"]);
  assert.equal((await listArenas())[1].status, "discarded");
  const partialFixture = JSON.parse(fs.readFileSync(arenasFile, "utf8"));
  partialFixture.push({ ...partialFixture[0], arena_id: "arena-partial-clean", status: "ready", winner_side: undefined, cleaned: undefined, cleanup_errors: undefined, remaining_worktrees: undefined, remaining_branches: undefined });
  fs.writeFileSync(arenasFile, JSON.stringify(partialFixture));
  arenaMergeCleanupPartial = true;
  const partialMerged = (await resolveArena({ arena_id: "arena-partial-clean", action: "adopt_b" })).structuredContent;
  arenaMergeCleanupPartial = false;
  assert.equal(partialMerged.status, "merged");
  assert.equal(partialMerged.cleaned, false);
  assert.deepEqual(Array.from(partialMerged.cleanup_errors), ["worktree busy"]);
  assert.deepEqual(Array.from(partialMerged.remaining_worktrees), [arenaA]);
  assert.deepEqual(Array.from(partialMerged.remaining_branches), ["arena-a"]);
  const persistedPartial = (await listArenas()).find((entry) => entry.arena_id === "arena-partial-clean");
  assert.equal(persistedPartial.cleaned, false, "cleanup failure state must persist in arenas.json");
  assert.deepEqual(Array.from(persistedPartial.remaining_branches), ["arena-a"]);
  // A candidate archived after its worker exits still contributes its actual terminal state.
  const archivedArenaFile = path.join(archiveDir, "rollout-arena-archived.jsonl");
  fs.writeFileSync(archivedArenaFile, [
    { type: "session_meta", payload: { id: "arena-archived", cwd } },
    { type: "event_msg", payload: { type: "turn_aborted" } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  const archiveArena = { ...adopted, arena_id: "arena-archived-status", status: "running", candidates: [
    { side: "A", thread_id: "arena-archived", worktree_path: cwd, status: "unknown" },
    { side: "B", thread_id: "arena-failed-no-rollout", worktree_path: cwd, status: "unknown" },
  ] };
  vm.runInContext('upsertTrackedTask({thread_id:"arena-failed-no-rollout",status:"failed",error:"launch failed"})', context);
  fs.writeFileSync(arenasFile, JSON.stringify([...JSON.parse(fs.readFileSync(arenasFile, "utf8")), archiveArena]));
  const archivedArena = (await listArenas()).find((entry) => entry.arena_id === archiveArena.arena_id);
  assert.deepEqual(Array.from(archivedArena.candidates, (candidate) => candidate.status), ["aborted", "failed"]);
  assert.equal(archivedArena.candidates[0].archived, true);
  assert.equal(archivedArena.candidates[1].error, "launch failed");
  assert.equal(archivedArena.status, "ready");

  const initA = path.join(temp, "init-a");
  fs.mkdirSync(initA);
  arenaFixture = { ...arenaFixture, worktree_a: initA, worktree_b: path.join(temp, "init-missing") };
  now++;
  const workersBeforeFailure = spawned.length;
  await assert.rejects(handlers.get("app_arena_spawn")({ cwd, prompt: "init failure" }), /Directory does not exist/);
  assert.equal(spawned.length, workersBeforeFailure + 1);
  assert.equal(spawned.at(-1).child.lastSignal, "SIGTERM", "the first lane is stopped before cleanup after a second-lane failure");
  assert.equal(arenaCalls.at(-1)[0], "arena-discard");
  assert.ok(arenaCalls.at(-1).includes(initA));
  assert.ok(arenaCalls.at(-1).includes(arenaFixture.worktree_b));
  assert.ok(!JSON.parse(fs.readFileSync(arenasFile, "utf8")).some((entry) => entry.prompt === "init failure"));
  assert.ok(!fs.readdirSync(path.join(temp, "data")).some((file) => file.endsWith(".tmp")), "atomic saves leave no temporary files");
  fs.unlinkSync(arenaFile);

  fs.unlinkSync(file);
  assert.ok(!(await list()).structuredContent.tasks.some((t) => t.thread_id === "active"));
  assert.equal(vm.runInContext(`threadTimelineCache.has(${JSON.stringify(file)})`, context), false);
  fs.appendFileSync(path.join(sessions, "rollout-idle-0.jsonl"), JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 } } } }) + "\n");
  const noTokens = (await list()).structuredContent.metrics;
  assert.equal(noTokens.total_input_tokens, 0);
  assert.equal(noTokens.cache_hit_rate, null);

  const configFile = path.join(home, "config.toml");
  const readCatalog = async () => (await list()).structuredContent.model_catalog;
  fs.writeFileSync(configFile, "model = 'gpt-6.2-sol' # top level\n[profiles.review]\nmodel = \"profile-model\"\nmodel_reasoning_effort = \"ultra\"\n");
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({
    models: [
      null, { slug: { toString: null } }, { slug: 123 },
      { slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "low" }, { effort: { toString: null } }, { effort: 3 }, { effort: "high" }, { effort: "xhigh" }] },
      { slug: "later-model", supported_efforts: [null, "max"] },
    ],
  }));
  let catalog = await readCatalog();
  assert.equal(catalog.default_model, "gpt-6.2-sol");
  assert.equal(catalog.default_effort, "", "do not take a missing top-level default from a profile");
  assert.deepEqual(Array.from(catalog.models, ({ slug }) => slug), ["gpt-6.2-sol", "later-model"]);
  assert.deepEqual(Array.from(catalog.models[0].efforts), ["low", "high", "xhigh"]);
  assert.deepEqual(Array.from(catalog.models[1].efforts), ["max"]);
  const stamp = new Date(Math.floor(Date.now() / 1000) * 1000);
  fs.utimesSync(configFile, stamp, stamp);
  await readCatalog();
  fs.writeFileSync(`${configFile}.new`, fs.readFileSync(configFile, "utf8").replace("gpt-6.2-sol", "gpt-6.2-alt"));
  fs.utimesSync(`${configFile}.new`, stamp, stamp);
  fs.renameSync(`${configFile}.new`, configFile);
  assert.equal((await readCatalog()).default_model, "gpt-6.2-alt", "preserved mtime and size must not mask an atomic replacement");
  fs.writeFileSync(configFile, "model = \"gpt-6.2-sol\"\nmodel_reasoning_effort = 'high'\n[profiles.review]\nmodel_reasoning_effort = \"ultra\"\n");
  assert.equal((await readCatalog()).default_effort, "high");

  const modelRollout = path.join(sessions, "rollout-model-check.jsonl");
  const modelContext = (payload) => ({ type: "turn_context", payload });
  const padding = (size) => ({ type: "event_msg", payload: { type: "padding", text: "x".repeat(size) } });
  fs.writeFileSync(modelRollout, [
    { type: "session_meta", payload: { id: "model-check", cwd, originator: "Codex Desktop" } },
    modelContext({ model: "initial-model", effort: "medium" }),
    padding(300000),
    modelContext({ model: "gpt-6.2-sol", effort: "xhigh" }),
    padding(80000),
    { type: "event_msg", payload: { type: "task_complete" } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  vm.runInContext('upsertTrackedTask({thread_id:"model-check",model:"stale-model",effort:"low"})', context);
  const assertModel = async (model, effort) => {
    const { tasks } = (await handlers.get("app_list_tasks")({ query: "model-check" })).structuredContent;
    const modelList = tasks.find((task) => task.thread_id === "model-check");
    const modelDetail = (await handlers.get("app_get_timeline")({ thread_id: "model-check" })).structuredContent;
    const pythonSummary = JSON.parse(execFileSync(python, ["-c", code, path.join(root, "skills", "agy-codex-bridge", "scripts"), modelRollout, String(now / 1000)], { encoding: "utf8", env: pyEnv }));
    for (const task of [modelList, modelDetail, pythonSummary]) {
      assert.deepEqual([task.model, task.effort, task.originator_kind], [model, effort, "desktop"]);
    }
  };
  await assertModel("gpt-6.2-sol", "xhigh");
  const nullHandoff = await handlers.get("app_handoff_task")({ thread_id: "model-check", model: null, effort: null });
  assert.ok(nullHandoff.structuredContent.local_id);
  let inheritedArgs = spawned.at(-1).args;
  assert.equal(inheritedArgs[inheritedArgs.indexOf("-m") + 1], "gpt-6.2-sol");
  assert.ok(inheritedArgs.includes('model_reasoning_effort="xhigh"'));
  spawned.at(-1).child.emit("close", 0, null);

  fs.appendFileSync(modelRollout, [modelContext({ model: "next-model" }), padding(80000)].map((e) => JSON.stringify(e)).join("\n") + "\n");
  await assertModel("next-model", null);
  fs.appendFileSync(modelRollout, [
    modelContext({ model: "previous-model", effort: "high" }),
    modelContext({ model: "latest-model", effort: null }),
    modelContext({ effort: "ultra" }),
  ].map((e) => JSON.stringify(e)).join("\n"));
  await assertModel("latest-model", null);
  await handlers.get("app_handoff_task")({ thread_id: "model-check", model: null, effort: null });
  inheritedArgs = spawned.at(-1).args;
  assert.equal(inheritedArgs[inheritedArgs.indexOf("-m") + 1], "latest-model");
  assert.ok(!inheritedArgs.some((arg) => arg.startsWith("model_reasoning_effort=")), "a cleared effort must not inherit stale metadata");
  spawned.at(-1).child.emit("close", 0, null);
  const cliDetail = (await handlers.get("app_get_timeline")({ thread_id: "idle-0" })).structuredContent;
  assert.equal(cliDetail.originator_kind, "cli");
  const cliTasks = (await handlers.get("app_list_tasks")({ query: "idle-0" })).structuredContent.tasks;
  assert.equal(cliTasks.find((task) => task.thread_id === "idle-0").originator_kind, "cli");
  assert.equal(actual.originator_kind, "headless");
  await handlers.get("app_spawn_task")({ cwd, message: "effort test", model: "gpt-6.2-sol", effort: "xhigh" });
  assert.ok(spawned.at(-1).args.includes('-c') && spawned.at(-1).args.includes('model_reasoning_effort="xhigh"'));
  spawned.at(-1).child.emit("close", 0, null);

  fs.writeFileSync(configFile, String.raw`
# [commented_table]
"notes.key" = """
Escaped delimiters: \""" and \"\"\", and a backslash: \\
[fake]
model = "fake-inside-multiline"
model_reasoning_effort = "ultra"
"""
'other notes' = '''
[also_fake]
model = "fake-inside-literal"
'''
root_array = [
  [1, 2],
  "[array_string]",
]
"mo\u0064el" = """
real-top-\
    model""" # [trailing_comment]
'model_reasoning_effort' = '''
HIGH'''
[[profiles.review]]
model = "profile-model"
model_reasoning_effort = "ultra"
`);
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({
    models: [{ slug: "real-top-model", supported_reasoning_levels: [{ effort: "low" }, { effort: "bogus_level" }, { effort: "high" }] }],
  }));
  const catCheck = (await list()).structuredContent.model_catalog;
  assert.equal(catCheck.default_model, "real-top-model");
  assert.equal(catCheck.default_effort, "high");
  assert.deepEqual(Array.from(catCheck.models[0].efforts), ["low", "high"]);

  // Replace rollout with a larger new-inode file containing a different turn_context
  const replacementPath = path.join(sessions, "rollout-model-check.tmp");
  fs.writeFileSync(replacementPath, [
    { type: "session_meta", payload: { id: "model-check", cwd, originator: "Codex Desktop" } },
    { type: "turn_context", payload: { model: "replaced-inode-model", effort: "ultra" } },
    { type: "event_msg", payload: { type: "task_complete", last_agent_message: "x".repeat(2048) } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  fs.renameSync(replacementPath, modelRollout);
  const replacedTask = (await list()).structuredContent.tasks.find((t) => t.thread_id === "model-check");
  assert.equal(replacedTask.model, "replaced-inode-model");
  assert.equal(replacedTask.effort, "ultra");

  // Handoff overriding ONLY model must not carry old "ultra" effort onto the new model
  await handlers.get("app_handoff_task")({ thread_id: "model-check", model: "brand-new-model" });
  const switchedArgs = spawned.at(-1).args;
  assert.equal(switchedArgs[switchedArgs.indexOf("-m") + 1], "brand-new-model");
  assert.ok(!switchedArgs.some((arg) => arg.startsWith("model_reasoning_effort=")), "model-only handoff must not inherit old effort");
  spawned.at(-1).child.emit("close", 0, null);

  fs.appendFileSync(modelRollout, JSON.stringify(modelContext({ model: "legacy-model", effort: "minimal" })) + "\n");
  const legacyHandoff = (await handlers.get("app_handoff_task")({ thread_id: "model-check" })).structuredContent;
  const legacyWorker = spawned.at(-1);
  assert.equal(legacyWorker.args[legacyWorker.args.indexOf("-m") + 1], "legacy-model");
  assert.ok(!legacyWorker.args.some((arg) => arg.startsWith("model_reasoning_effort=")));
  const legacyTask = JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.local_id === legacyHandoff.local_id);
  assert.equal(legacyTask.effort, undefined, "unsupported historical effort does not block handoff or reach the new task");
  legacyWorker.child.emit("close", 0, null);
  queueOutput = "Warning: no active session to resume";
  assert.equal((await guidance({ thread_id: "model-check", message: "继续" })).structuredContent.mode, "exec_resume");
  assert.ok(!spawned.at(-1).args.some((arg) => arg.startsWith("model_reasoning_effort=")));
  const resumedLegacy = JSON.parse(fs.readFileSync(tasksFile, "utf8")).find((task) => task.thread_id === "model-check");
  assert.deepEqual([resumedLegacy.model, resumedLegacy.effort], ["legacy-model", null]);
  spawned.at(-1).child.emit("close", 0, null);
  queueOutput = "queued";
  fs.unlinkSync(modelRollout);

  const diskFixtures = ["size", "mtime", "inode"].map((key) => path.join(sessions, `rollout-disk-${key}.jsonl`));
  const diskStamp = new Date(Math.floor(Date.now() / 1000) * 1000);
  for (const [i, fixture] of diskFixtures.entries()) {
    fs.writeFileSync(fixture, JSON.stringify({ type: "session_meta", payload: { id: `disk-${i}`, cwd } }) + "\n");
    fs.utimesSync(fixture, diskStamp, diskStamp);
  }
  await list();
  writeSummaryCache();
  const diskFile = path.join(temp, "data", "rollout-summary-cache.json");
  const disk = JSON.parse(fs.readFileSync(diskFile, "utf8"));
  assert.equal(disk.version, 1);
  for (const fixture of diskFixtures) {
    const stat = fs.statSync(fixture);
    const entry = disk.entries[fixture];
    assert.deepEqual([entry.ino, entry.mtimeMs, entry.size], [stat.ino, stat.mtimeMs, stat.size]);
    assert.deepEqual(entry.guard.files, []);
  }
  const restartedTools = new Map();
  const restarted = vm.createContext({
    ...context,
    McpServer: class {
      registerResource() {}
      registerTool(name, config, handler) { restartedTools.set(name, handler); }
    },
  });
  vm.runInContext(source, restarted, { filename: sourcePath });
  reads = rolloutReads;
  const fromDisk = (await restartedTools.get("open_codex_board")()).structuredContent;
  assert.equal(fromDisk.boot_loading, undefined, "a fresh process with cache data opens the full board");
  assert.equal(rolloutReads, reads, "persistent cache bypasses every rollout body read");
  assert.ok(fromDisk.tasks.some((task) => task.thread_id === "disk-0"));

  fs.appendFileSync(diskFixtures[0], JSON.stringify({ type: "turn_context", payload: { model: "new-size" } }) + "\n");
  fs.utimesSync(diskFixtures[0], diskStamp, diskStamp);
  fs.utimesSync(diskFixtures[1], diskStamp, new Date(diskStamp.getTime() + 2000));
  const replacement = diskFixtures[2] + ".new";
  fs.writeFileSync(replacement, fs.readFileSync(diskFixtures[2], "utf8").replace("disk-2", "disk-3"));
  fs.utimesSync(replacement, diskStamp, diskStamp);
  fs.renameSync(replacement, diskFixtures[2]);
  const refreshedDisk = (await restartedTools.get("app_list_tasks")({ query: "disk-" })).structuredContent.tasks;
  assert.equal(rolloutReads, reads + 3, "size, mtime and inode each invalidate the corresponding disk entry");
  assert.equal(refreshedDisk.find((task) => task.thread_id === "disk-0").model, "new-size");
  assert.ok(refreshedDisk.some((task) => task.thread_id === "disk-3"));

  // Windows Python probing skips broken Store stubs / old Python (<3.9) via side-effect-free probe,
  // never replays failed business commands, honors PYTHON_BIN, and blocks oversized Windows UTF-16 queue argv.
  const winProbes = [];
  const winHandlers = new Map();
  const winEnv = { ...process.env, CODEX_HOME: home };
  delete winEnv.PYTHON_BIN;
  let winBizRuns = 0;
  const winCtx = vm.createContext({
    ...context,
    process: { ...process, platform: "win32", argv: [process.execPath, "server", `--data_dir=${temp}/win-data`], env: winEnv },
    promisify: () => async (binary, args) => {
      winProbes.push([binary, ...args]);
      if (args.includes("-c") && args.some((a) => a.includes("sys.version_info"))) {
        if (binary === "python") throw Object.assign(new Error("old or store stub"), { code: 2 });
        if (binary === "py" && args[0] === "-3") return { stdout: "", stderr: "" };
      }
      if (args.some((a) => typeof a === "string" && a.endsWith("codex_ctl.py"))) {
        winBizRuns += 1;
        throw Object.assign(new Error("arena-prep failed"), { code: 1, stderr: "branch exists" });
      }
      throw new Error(`unexpected command: ${binary} ${args.join(" ")}`);
    },
    McpServer: class {
      registerResource() {}
      registerTool(name, config, handler) { winHandlers.set(name, handler); }
    },
  });
  vm.runInContext(source, winCtx, { filename: sourcePath });
  // Business failure executes exactly once on the probed interpreter and is never replayed on fallbacks.
  await assert.rejects(vm.runInContext('runCtl(["arena-prep", "--cwd", ".", "--arena-id", "dup", "--json"])', winCtx), /arena-prep failed/);
  assert.equal(winBizRuns, 1, "failed business commands must never be replayed on fallback interpreters");
  assert.equal(winProbes[0][0], "python");
  assert.deepEqual(winProbes[1].slice(0, 2), ["py", "-3"]);
  assert.deepEqual(winProbes[2].slice(0, 2), ["py", "-3"]);
  winEnv.PYTHON_BIN = "C:\\Python312\\python.exe";
  assert.deepEqual(JSON.parse(JSON.stringify(await vm.runInContext("resolvePythonCommand()", winCtx))), { cmd: "C:\\Python312\\python.exe", prefixArgs: [] });
  const winDesktopFile = path.join(sessions, "rollout-win-desktop.jsonl");
  fs.writeFileSync(winDesktopFile, JSON.stringify({ type: "session_meta", payload: { id: "win-desktop", cwd, originator: "Codex Desktop" } }) + "\n");
  const probesBeforeLongQueue = winProbes.length;
  // Both surrogate-pair emojis and quote-heavy escaping trigger UTF-16 full-argv rejection before codex queue.
  for (const oversized of ["🚀".repeat(17000), '"'.repeat(16000)]) {
    await assert.rejects(
      winHandlers.get("app_send_guidance")({ thread_id: "win-desktop", message: oversized }),
      /message_too_long/,
    );
  }
  assert.equal(winProbes.length, probesBeforeLongQueue, "oversized Windows queue message fails before invoking codex queue");
  // OS-level E2BIG / ENAMETOOLONG from codex queue also map cleanly to message_too_long; exhausted Python probes throw without running business commands.
  for (const errCode of ["E2BIG", "ENAMETOOLONG"]) {
    let bizRan = 0;
    const errHandlers = new Map();
    const errCtx = vm.createContext({
      ...context,
      process: { ...process, platform: "win32", argv: [process.execPath, "server", `--data_dir=${temp}/win-err`], env: { ...winEnv, PYTHON_BIN: "" } },
      promisify: () => async (binary, args) => {
        if (args.includes("queue")) throw Object.assign(new Error(errCode), { code: errCode });
        if (args.some((a) => typeof a === "string" && a.endsWith("codex_ctl.py"))) bizRan += 1;
        throw Object.assign(new Error("missing python"), { code: "ENOENT" });
      },
      McpServer: class {
        registerResource() {}
        registerTool(name, config, handler) { errHandlers.set(name, handler); }
      },
    });
    vm.runInContext(source, errCtx, { filename: sourcePath });
    await assert.rejects(errHandlers.get("app_send_guidance")({ thread_id: "win-desktop", message: "short" }), /message_too_long/);
    await assert.rejects(vm.runInContext('runCtl(["status", "--json"])', errCtx), /Python 3\.9\+ not found/);
    assert.equal(bizRan, 0, "exhausted Python probes must fail before executing any business command");
  }
  fs.unlinkSync(winDesktopFile);

  // Settings persistence + default model/effort inheritance across new tasks (and non-clobbering on resume).
  const initialPrefs = (await handlers.get("app_get_prefs")()).structuredContent;
  assert.equal(initialPrefs.theme_override, "auto");
  assert.equal(initialPrefs.default_model, "");
  assert.equal(initialPrefs.default_effort, "");
  assert.equal(initialPrefs.default_sandbox, "workspace-write");
  assert.equal(initialPrefs.default_worktree, false);

  const savedPrefs = (await handlers.get("app_set_prefs")({
    default_model: "gpt-5.4",
    default_effort: "xhigh",
    theme_override: "dark",
    default_sandbox: "read-only",
    default_worktree: true,
  })).structuredContent;
  assert.equal(savedPrefs.default_model, "gpt-5.4");
  assert.equal(savedPrefs.default_effort, "xhigh");
  assert.equal(savedPrefs.theme_override, "dark");
  assert.equal(savedPrefs.default_sandbox, "read-only");
  assert.equal(savedPrefs.default_worktree, true);

  const beforeDefaultSpawn = spawned.length;
  await handlers.get("app_spawn_task")({ cwd, message: "inherit default model and effort" });
  const inheritedSpawn = spawned[beforeDefaultSpawn];
  assert.ok(inheritedSpawn.args.includes("-m") && inheritedSpawn.args[inheritedSpawn.args.indexOf("-m") + 1] === "gpt-5.4");
  assert.ok(inheritedSpawn.args.includes('model_reasoning_effort="xhigh"'));

  const beforeExplicitSpawn = spawned.length;
  await handlers.get("app_spawn_task")({ cwd, message: "explicit overrides prefs", model: "gpt-5.3-codex", effort: "low" });
  const explicitSpawn = spawned[beforeExplicitSpawn];
  assert.equal(explicitSpawn.args[explicitSpawn.args.indexOf("-m") + 1], "gpt-5.3-codex");
  assert.ok(explicitSpawn.args.includes('model_reasoning_effort="low"'));

  // Resuming an existing idle headless thread must NOT inject prefs.default_model / prefs.default_effort when user didn't pass overrides.
  const idleHeadlessFile = path.join(sessions, "rollout-idle-headless.jsonl");
  fs.writeFileSync(idleHeadlessFile, JSON.stringify({ type: "session_meta", payload: { id: "idle-headless", cwd, originator: "codex_exec" } }) + "\n");
  const beforeResumeSpawn = spawned.length;
  await handlers.get("app_send_guidance")({ thread_id: "idle-headless", message: "follow up without override" });
  const resumedSpawn = spawned[beforeResumeSpawn];
  assert.ok(resumedSpawn && resumedSpawn.args.includes("resume"), "expected exec resume spawn");
  assert.ok(!resumedSpawn.args.includes("-m"), "resume must not inject prefs.default_model");
  assert.ok(!resumedSpawn.args.some((a) => String(a).startsWith("model_reasoning_effort=")), "resume must not inject prefs.default_effort");
  fs.unlinkSync(idleHeadlessFile);

  // Switching default_model to a model that does not support xhigh auto-clears default_effort.
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({
    models: [
      { slug: "gpt-5.4", supported_reasoning_levels: ["low", "medium", "high", "xhigh"] },
      { slug: "gpt-mini-only-low", supported_reasoning_levels: ["low", "medium"] },
    ],
  }));
  const narrowedPrefs = (await handlers.get("app_set_prefs")({ default_model: "gpt-mini-only-low" })).structuredContent;
  assert.equal(narrowedPrefs.default_model, "gpt-mini-only-low");
  assert.equal(narrowedPrefs.default_effort, "", "incompatible default_effort must auto-clear on model change");
  await handlers.get("app_set_prefs")({ default_model: "", default_effort: "", theme_override: "auto", default_sandbox: "workspace-write", default_worktree: false });

  // Deleting a stuck ghost spawn entry removes it from tasks.json without invoking codex_ctl.py.
  const ghostId = "spawn-ghost-999";
  vm.runInContext(`upsertTrackedTask({ local_id: ${JSON.stringify(ghostId)}, label: "fione", cwd: ${JSON.stringify(cwd)}, status: "spawning", role: "dev" })`, context);
  const pyBeforeGhostDel = pythonCalls.length;
  const ghostDelRes = (await handlers.get("app_delete_task")({ thread_id: ghostId })).structuredContent;
  assert.equal(ghostDelRes.deleted, true);
  assert.equal(ghostDelRes.method, "tracked-only");
  assert.equal(pythonCalls.length, pyBeforeGhostDel, "ghost spawn deletion should not require Python delete");
  assert.equal(vm.runInContext(`loadTrackedTasks().some((t) => t.local_id === ${JSON.stringify(ghostId)})`, context), false);

  // Deleting a broken empty rollout removes file, cache entry, and tracked record.
  const brokenId = "broken-empty-1";
  const brokenFile = path.join(sessions, `rollout-${brokenId}.jsonl`);
  fs.writeFileSync(brokenFile, JSON.stringify({ type: "session_meta", payload: { id: brokenId, cwd, originator: "codex_exec" } }) + "\n");
  await list();
  assert.equal(vm.runInContext(`threadSummaryCache.has(${JSON.stringify(brokenFile)})`, context), true);
  const brokenDelRes = (await handlers.get("app_delete_task")({ thread_id: brokenId })).structuredContent;
  assert.equal(brokenDelRes.deleted, true);
  assert.equal(fs.existsSync(brokenFile), false);
  assert.equal(vm.runInContext(`threadSummaryCache.has(${JSON.stringify(brokenFile)})`, context), false);

  console.log(`Checks passed: cold ${coldMs.toFixed(2)} ms, warm ${warmMs.toFixed(2)} ms, 175 files; model/effort parity, catalog, Zod validation, queue/resume overrides, handoff, settings inheritance, session deletion and existing server regressions verified.`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
