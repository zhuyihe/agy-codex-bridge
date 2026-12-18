// Comprehensive tests for core/ modules, AppServerEngine dual-engine protocol, Windows path/diff fixes, and bin/codex-ctl.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { arenaDiscard, arenaMerge, arenaPrep } from "../core/arena.mjs";
import { AppServerClient } from "../core/engines/app-server-client.mjs";
import { AppServerEngine } from "../core/engines/app-server-engine.mjs";
import { chooseExecutionEngine, hasExternalWriterLock } from "../core/engines/router.mjs";
import { readWorkspaceDiff } from "../core/git.mjs";
import { expandHome, normalizeDisplayPath, normalizePathForCompare, toPosixRel } from "../core/paths.mjs";
import { atomicWriteFileSync, sanitizeMetaForCache } from "../core/store.mjs";
import { readThreadTimelineNative } from "../core/timeline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-core-test-"));

function writeCommit(repo, msg) {
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", msg], { stdio: "ignore" });
}

try {
  // 1. Paths: Windows ~ expansion, POSIX rel, and case-insensitive comparison
  assert.equal(expandHome("~/foo"), path.join(os.homedir(), "foo"));
  assert.equal(expandHome("~\\bar"), path.join(os.homedir(), "bar"));
  assert.equal(toPosixRel("src\\nested\\file.ts"), "src/nested/file.ts");
  if (process.platform === "win32") {
    const lower = temp[0].toLowerCase() + temp.slice(1);
    const upper = temp[0].toUpperCase() + temp.slice(1);
    assert.equal(normalizePathForCompare(lower), normalizePathForCompare(upper), "Windows drive letter case must compare equal");
    assert.equal(normalizeDisplayPath(lower)[0], temp[0].toUpperCase(), "display path normalizes drive letter to uppercase");
  }

  // 2. Store: atomicWriteFileSync + sanitizeMetaForCache strips 28KB base_instructions bloat
  const atomicPath = path.join(temp, "atomic", "state.json");
  atomicWriteFileSync(atomicPath, JSON.stringify({ ok: true }));
  assert.deepEqual(JSON.parse(fs.readFileSync(atomicPath, "utf8")), { ok: true });
  const rawMeta = {
    id: "tid-1",
    cwd: temp,
    originator: "Codex Desktop",
    base_instructions: "X".repeat(30000),
    runtime_workspace_roots: ["/a", "/b"],
    context_window: 258400,
  };
  const cleanMeta = sanitizeMetaForCache(rawMeta);
  assert.equal(cleanMeta.id, "tid-1");
  assert.equal(cleanMeta.base_instructions, undefined, "base_instructions must be stripped from cache");
  assert.ok(JSON.stringify(cleanMeta).length < 500, "sanitized meta stays tiny");

  // 3. Git diff: untracked file inside nested subdirectory (Windows POSIX path fix!)
  const repo = path.join(temp, "repo");
  fs.mkdirSync(path.join(repo, "src", "sub"), { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q"]);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  writeCommit(repo, "init");
  fs.writeFileSync(path.join(repo, "src", "sub", "new_file.ts"), "export const x = 1;\n");
  const singleDiff = await readWorkspaceDiff(repo, "src/sub/new_file.ts");
  assert.ok(singleDiff.diff.includes("new file: src/sub/new_file.ts"), "single untracked nested file diff must not be empty");
  assert.ok(singleDiff.diff.includes("export const x = 1;"));
  await assert.rejects(readWorkspaceDiff(repo, "../outside.txt"), /relative path within the thread workspace/);

  // 4. Pure-Node Arena: prep -> edit -> merge -> cleanup, plus discard
  const fakeCodexHome = path.join(temp, "codex-home");
  fs.mkdirSync(fakeCodexHome, { recursive: true });
  const prep = await arenaPrep({ cwd: repo, arenaId: "test-arena-1", codexHome: fakeCodexHome });
  assert.equal(prep.status, "prepared");
  assert.ok(fs.existsSync(prep.worktree_a) && fs.existsSync(prep.worktree_b));
  fs.writeFileSync(path.join(prep.worktree_a, "winner.txt"), "lane A wins\n");
  // Clean untracked file in main repo before merge
  fs.rmSync(path.join(repo, "src", "sub", "new_file.ts"));
  const merged = await arenaMerge({
    repo: prep.repo,
    worktree: prep.worktree_a,
    branch: prep.branch_a,
    expectedBranch: prep.base_branch,
    expectedSha: prep.base_sha,
    cleanupWorktree: prep.worktree_b,
    cleanupBranch: prep.branch_b,
    codexHome: fakeCodexHome,
  });
  assert.equal(merged.status, "merged");
  assert.equal(merged.cleaned, true);
  assert.equal(fs.readFileSync(path.join(repo, "winner.txt"), "utf8").trim(), "lane A wins");
  assert.equal(fs.existsSync(prep.worktree_a), false);
  assert.equal(fs.existsSync(prep.worktree_b), false);

  const prep2 = await arenaPrep({ cwd: repo, arenaId: "中文擂台", codexHome: fakeCodexHome });
  const discarded = await arenaDiscard({
    repo: prep2.repo,
    worktrees: [prep2.worktree_a, prep2.worktree_b],
    branches: [prep2.branch_a, prep2.branch_b],
    codexHome: fakeCodexHome,
  });
  assert.equal(discarded.status, "discarded");
  assert.equal(discarded.removed_worktrees.length, 2);

  // 5. Pure-Node Timeline: compaction divider + tool pairing + Shadow Guard
  const rolloutFile = path.join(temp, "rollout-tl.jsonl");
  const tlEvents = [
    { type: "session_meta", payload: { id: "tl-1", cwd: repo, originator: "codex_exec", context_window: 10000 } },
    { type: "event_msg", timestamp: "2026-12-15T01:00:00Z", payload: { type: "task_started", turn_id: "t1", started_at: 1000 } },
    { type: "response_item", timestamp: "2026-12-15T01:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "[From Antigravity Gemini]\nCheck code" }] } },
    { type: "response_item", timestamp: "2026-12-15T01:00:02Z", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "cat README.md" }) } },
    { type: "response_item", timestamp: "2026-12-15T01:00:03Z", payload: { type: "function_call_output", call_id: "c1", output: "hello" } },
    { type: "compacted", timestamp: "2026-12-15T01:00:04Z", payload: {} },
    { type: "event_msg", timestamp: "2026-12-15T01:00:05Z", payload: { type: "task_complete", turn_id: "t1", last_agent_message: "All good", duration_ms: 4200 } },
  ];
  fs.writeFileSync(rolloutFile, tlEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const tl = readThreadTimelineNative(rolloutFile, { limit: 40 });
  assert.equal(tl.status, "idle");
  assert.equal(tl.last_reply, "All good");
  assert.ok(tl.timeline.some((e) => e.kind === "compacted"), "compacted event must emit timeline divider");
  const toolEv = tl.timeline.find((e) => e.kind === "tool");
  assert.equal(toolEv.title, "查看 README.md");
  assert.equal(toolEv.output, "hello");

  // 6. AppServerClient + AppServerEngine + EngineRouter (mock JSONL stdio server)
  const receivedRequests = [];
  const approvalReplies = [];
  let mockChild = null;
  const mockSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit("close", 0, "SIGTERM")); return true; };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method) {
          receivedRequests.push(msg);
          if (msg.method === "initialize") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "mock-codex/0.177.4" } }) + "\n");
          } else if (msg.method === "thread/start") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "srv-thread-1", cwd: repo } } }) + "\n");
          } else if (msg.method === "turn/start") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "srv-turn-1" } } }) + "\n");
            child.stdout.write(JSON.stringify({ method: "turn/started", params: { threadId: "srv-thread-1", turn: { id: "srv-turn-1" } } }) + "\n");
            child.stdout.write(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "srv-thread-1", delta: "Streaming " } }) + "\n");
            child.stdout.write(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "srv-thread-1", delta: "reply!" } }) + "\n");
            child.stdout.write(JSON.stringify({ id: 9001, method: "item/commandExecution/requestApproval", params: { threadId: "srv-thread-1", turnId: "srv-turn-1", command: "npm test" } }) + "\n");
          } else if (msg.method === "turn/steer") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { turnId: "srv-turn-1" } }) + "\n");
          } else if (msg.method === "turn/interrupt") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\n");
            child.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "srv-thread-1", turn: { id: "srv-turn-1", status: "interrupted" } } }) + "\n");
          } else if (msg.method === "thread/fork") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "srv-fork-2", cwd: repo } } }) + "\n");
          } else if (msg.method === "review/start") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "rev-turn-1" }, reviewThreadId: msg.params.threadId } }) + "\n");
          } else if (msg.method === "thread/resume" || msg.method === "thread/compact/start") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\n");
          } else if (msg.method === "account/rateLimits/read") {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 18 } } } }) + "\n");
          }
        } else if (msg.id !== undefined) {
          approvalReplies.push(msg);
        }
      }
    });
    mockChild = child;
    return child;
  };

  const client = new AppServerClient({ codexHome: fakeCodexHome, spawnImpl: mockSpawn, idleShutdownMs: 0 });
  const engine = new AppServerEngine({ client });

  // Router decisions
  assert.equal(chooseExecutionEngine({ appServerEngine: engine, enginePref: "auto", worktree: false, isDesktopThread: false }), "app-server");
  assert.equal(chooseExecutionEngine({ appServerEngine: engine, enginePref: "auto", worktree: true, isDesktopThread: false }), "cli", "worktree routes to cli");
  assert.equal(chooseExecutionEngine({ appServerEngine: engine, enginePref: "auto", worktree: false, isDesktopThread: true }), "cli", "desktop routes to cli");
  fs.mkdirSync(path.join(fakeCodexHome, "thread-writer-locks"), { recursive: true });
  fs.writeFileSync(path.join(fakeCodexHome, "thread-writer-locks", "ext-locked.lock"), "pid");
  assert.equal(hasExternalWriterLock(fakeCodexHome, "ext-locked"), true);
  assert.equal(chooseExecutionEngine({ appServerEngine: engine, enginePref: "auto", threadId: "ext-locked", codexHome: fakeCodexHome }), "cli", "externally locked thread routes to cli");

  const started = await engine.startWorker({
    cwd: repo,
    message: "Fix bug",
    developerInstructions: "Only touch src/app.ts",
    sandbox: "workspace-write",
    model: "gpt-6.3-astra",
    effort: "persistent",
  });
  assert.equal(started.thread_id, "srv-thread-1");
  await new Promise((r) => setTimeout(r, 30));

  const live = engine.getLiveSnapshot("srv-thread-1", 0);
  assert.equal(live.streaming_text, "Streaming reply!");
  assert.equal(live.approvals.length, 1);
  assert.equal(live.approvals[0].detail, "npm test");

  // Resolve interactive approval
  engine.respondApproval("9001", { decision: "accept" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(approvalReplies.length, 1);
  assert.deepEqual(approvalReplies[0], { id: 9001, result: { decision: "accept" } });

  // Mid-turn steer + graceful interrupt
  const steered = await engine.steerTurn({ threadId: "srv-thread-1", message: "Also add tests" });
  assert.equal(steered.mode, "steer");
  const interrupted = await engine.interruptTurn({ threadId: "srv-thread-1" });
  assert.equal(interrupted.graceful, true);

  // Fork, review, compact, rateLimits
  const forked = await engine.forkThread({ threadId: "srv-thread-1", lastTurnId: "srv-turn-1" });
  assert.equal(forked.thread_id, "srv-fork-2");
  const rev = await engine.startReview({ cwd: repo });
  assert.equal(rev.engine, "app-server");
  const cmp = await engine.compactThread({ threadId: "srv-thread-1" });
  assert.equal(cmp.status, "compacting");
  const limits = await engine.readRateLimits();
  assert.equal(limits.ordinaryUsageAllowed, true);
  engine.stop();

  // Circuit breaker test: 3 consecutive failures open circuit breaker & router falls back to CLI
  const failingClient = new AppServerClient({
    codexHome: fakeCodexHome,
    spawnImpl: () => {
      const c = new EventEmitter();
      c.stdin = new PassThrough();
      c.stdout = new PassThrough();
      c.stderr = new PassThrough();
      c.kill = () => true;
      queueMicrotask(() => c.emit("error", new Error("spawn ENOENT")));
      return c;
    },
  });
  const failingEngine = new AppServerEngine({ client: failingClient });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(failingClient.ensureConnected());
  }
  assert.equal(failingEngine.status().degraded, true, "circuit breaker must open after 3 consecutive failures");
  assert.equal(chooseExecutionEngine({ appServerEngine: failingEngine, enginePref: "auto" }), "cli", "degraded app-server must fall back to cli");

  // 7. Pure-Node CLI smoke test (`bin/codex-ctl.mjs`)
  const cliOut = execFileSync(process.execPath, [path.join(root, "bin", "codex-ctl.mjs"), "doctor", "--json"], {
    encoding: "utf8",
    env: { ...process.env, CODEX_HOME: fakeCodexHome },
  });
  const cliDoc = JSON.parse(cliOut);
  assert.ok(Array.isArray(cliDoc.checks));
  assert.ok(cliDoc.checks.some((c) => c.name === "node_runtime" && c.ok));

  console.log("Core, Arena, Timeline, Windows paths/diff, AppServerEngine dual-engine, circuit breaker & Node CLI tests OK");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
