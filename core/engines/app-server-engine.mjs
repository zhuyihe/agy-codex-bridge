import { EventEmitter } from "node:events";
import { AppServerClient } from "./app-server-client.mjs";

const RATE_LIMIT_TTL_MS = 60 * 1000;

export class AppServerEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.client = options.client || new AppServerClient(options);
    this.logger = options.logger || null;
    this.managedThreads = new Map(); // threadId -> { threadId, turnId, status, cwd, startedAt, rev, deltaText, liveLines, plan, diff, tokenUsage }
    this.pendingApprovals = new Map(); // requestIdKey -> { id, method, threadId, turnId, params, createdAt }
    this.rateLimitsCache = { fetchedAt: 0, data: null };

    this.client.on("notification", (msg) => this._handleNotification(msg));
    this.client.on("serverRequest", (msg) => this._handleServerRequest(msg));
    this.client.on("disconnected", () => {
      for (const [, state] of this.managedThreads) {
        if (state.status === "running") {
          state.status = "idle";
          state.rev++;
        }
      }
      this.pendingApprovals.clear();
    });
  }

  status() {
    return this.client.status();
  }

  isManagedRunning(threadId) {
    const s = this.managedThreads.get(threadId);
    return Boolean(s && s.status === "running");
  }

  getManagedState(threadId) {
    return this.managedThreads.get(threadId) || null;
  }

  getLiveSnapshot(threadId, sinceRev = 0) {
    const s = this.managedThreads.get(threadId);
    const approvals = this.getPendingApprovals(threadId);
    if (!s) return { thread_id: threadId, managed: false, rev: 0, unchanged: sinceRev === 0, approvals };
    if (sinceRev > 0 && s.rev <= sinceRev && approvals.length === 0) {
      return { thread_id: threadId, managed: true, rev: s.rev, unchanged: true, status: s.status, approvals: [] };
    }
    return {
      thread_id: threadId,
      managed: true,
      rev: s.rev,
      unchanged: false,
      status: s.status,
      turn_id: s.turnId,
      streaming_text: s.deltaText,
      live_tail: s.liveLines.slice(-25),
      plan: s.plan,
      live_diff: s.diff,
      token_usage: s.tokenUsage,
      approvals,
    };
  }

  getPendingApprovals(threadId = null) {
    const out = [];
    for (const item of this.pendingApprovals.values()) {
      if (!threadId || item.threadId === threadId) {
        out.push({
          request_id: item.key,
          method: item.method,
          thread_id: item.threadId,
          turn_id: item.turnId,
          title: item.title,
          detail: item.detail,
          params: item.params,
          created_at: item.createdAt,
        });
      }
    }
    return out;
  }

  _ensureThreadState(threadId, patch = {}) {
    let state = this.managedThreads.get(threadId);
    if (!state) {
      state = {
        threadId,
        turnId: null,
        status: "idle",
        cwd: "",
        startedAt: null,
        rev: 1,
        deltaText: "",
        liveLines: [],
        plan: null,
        diff: null,
        tokenUsage: null,
      };
      this.managedThreads.set(threadId, state);
    }
    Object.assign(state, patch);
    return state;
  }

  _pushLiveLine(state, text) {
    const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return;
    state.liveLines.push(...lines);
    if (state.liveLines.length > 40) state.liveLines = state.liveLines.slice(-40);
  }

  _handleNotification(msg) {
    const method = msg.method;
    const p = msg.params || {};
    if (method === "account/rateLimits/updated") {
      this.rateLimitsCache = { fetchedAt: Date.now(), data: p };
      return;
    }
    const threadId = p.threadId || p.thread?.id;
    if (!threadId) return;
    const state = this._ensureThreadState(threadId);

    if (method === "turn/started") {
      state.status = "running";
      state.turnId = p.turn?.id || p.turnId || state.turnId;
      state.startedAt = Math.floor(Date.now() / 1000);
      state.deltaText = "";
      state.rev++;
      this.client.markTurnActive(1);
      this.emit("turnStarted", { threadId, turnId: state.turnId });
    } else if (method === "turn/completed") {
      const wasRunning = state.status === "running";
      state.status = p.turn?.status === "interrupted" ? "aborted" : p.turn?.status === "failed" ? "failed" : "idle";
      state.rev++;
      if (wasRunning) this.client.markTurnActive(-1);
      this.emit("turnCompleted", { threadId, turnId: state.turnId, status: state.status, turn: p.turn });
    } else if (method === "item/agentMessage/delta") {
      if (typeof p.delta === "string") {
        state.deltaText += p.delta;
        state.rev++;
      }
    } else if (method === "item/commandExecution/outputDelta") {
      if (typeof p.delta === "string") {
        this._pushLiveLine(state, p.delta);
        state.rev++;
      }
    } else if (method === "item/started" || method === "item/completed") {
      const item = p.item;
      if (item?.type === "commandExecution" && item.command) {
        this._pushLiveLine(state, `$ ${item.command}`);
      } else if (item?.type === "fileChange" && Array.isArray(item.changes)) {
        for (const ch of item.changes) this._pushLiveLine(state, `${ch.kind || "update"} ${ch.path}`);
      }
      state.rev++;
    } else if (method === "turn/plan/updated") {
      state.plan = p.plan || p;
      state.rev++;
    } else if (method === "turn/diff/updated") {
      state.diff = p.diff || null;
      state.rev++;
    } else if (method === "thread/tokenUsage/updated") {
      state.tokenUsage = p.tokenUsage || p;
      state.rev++;
    } else if (method === "thread/compacted") {
      this._pushLiveLine(state, "[上下文已压缩]");
      state.rev++;
    }
  }

  _handleServerRequest(msg) {
    const key = String(msg.id);
    const p = msg.params || {};
    const threadId = p.threadId || null;
    const turnId = p.turnId || null;
    let title = "Codex 请求确认";
    let detail = "";
    if (msg.method === "item/commandExecution/requestApproval" || msg.method === "execCommandApproval") {
      title = "请求执行命令审批";
      detail = p.command || (Array.isArray(p.parsedCmd) ? p.parsedCmd.join(" ") : JSON.stringify(p).slice(0, 300));
    } else if (msg.method === "item/fileChange/requestApproval" || msg.method === "applyPatchApproval") {
      title = "请求文件修改审批";
      detail = p.reason || p.grantRoot || JSON.stringify(p).slice(0, 300);
    } else if (msg.method === "item/tool/requestUserInput") {
      title = "Codex 请求输入";
      detail = Array.isArray(p.questions) ? p.questions.map((q) => q.question || q.header).join(" / ") : JSON.stringify(p).slice(0, 300);
    } else if (msg.method === "item/permissions/requestApproval") {
      title = "请求额外权限";
      detail = p.reason || JSON.stringify(p).slice(0, 300);
    } else {
      // Unknown server request: reject cleanly instead of hanging Codex forever
      this.client.respondError(msg.id, -32601, `Unsupported server request: ${msg.method}`);
      return;
    }

    const entry = {
      id: msg.id,
      key,
      method: msg.method,
      threadId,
      turnId,
      title,
      detail,
      params: p,
      createdAt: Date.now(),
    };
    this.pendingApprovals.set(key, entry);
    if (threadId) {
      const state = this._ensureThreadState(threadId);
      state.rev++;
    }
    this.emit("approvalRequested", entry);
  }

  respondApproval(requestId, { decision = "accept", answers = null } = {}) {
    const key = String(requestId);
    const entry = this.pendingApprovals.get(key);
    if (!entry) throw new Error(`Approval request '${requestId}' not found or already resolved`);
    this.pendingApprovals.delete(key);

    if (entry.method === "item/tool/requestUserInput") {
      this.client.respond(entry.id, { answers: answers || {} });
    } else if (entry.method === "item/permissions/requestApproval") {
      this.client.respond(entry.id, {
        permissions: decision === "accept" ? (entry.params?.permissions || {}) : {},
        scope: decision === "acceptForSession" ? "session" : "turn",
      });
    } else {
      const mapped = decision === "acceptForSession" ? "acceptForSession" : decision === "decline" ? "decline" : decision === "cancel" ? "cancel" : "accept";
      this.client.respond(entry.id, { decision: mapped });
    }
    if (entry.threadId) {
      const state = this.managedThreads.get(entry.threadId);
      if (state) state.rev++;
    }
    return { resolved: true, request_id: key, decision };
  }

  _sandboxToPolicy(sandbox) {
    if (sandbox === "read-only") return { type: "readOnly" };
    if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
    return { type: "workspaceWrite" };
  }

  async startWorker({
    cwd,
    message,
    developerInstructions,
    sandbox = "workspace-write",
    model,
    effort,
    approvalPolicy = "on-request",
    approvalsReviewer = null,
    outputSchema = null,
  }) {
    const startRes = await this.client.request("thread/start", {
      cwd,
      sandbox,
      ...(model ? { model } : {}),
      approvalPolicy,
      ...(approvalsReviewer ? { approvalsReviewer } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
      ephemeral: false,
    });
    const threadId = startRes?.thread?.id || startRes?.threadId;
    if (!threadId) throw new Error("app-server thread/start did not return a thread id");
    const state = this._ensureThreadState(threadId, { cwd, status: "running", startedAt: Math.floor(Date.now() / 1000) });

    const turnRes = await this.client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: message }],
      cwd,
      sandboxPolicy: this._sandboxToPolicy(sandbox),
      approvalPolicy,
      ...(approvalsReviewer ? { approvalsReviewer } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(outputSchema ? { outputSchema } : {}),
    });
    state.turnId = turnRes?.turn?.id || state.turnId;
    state.rev++;
    return { thread_id: threadId, turn_id: state.turnId, engine: "app-server" };
  }

  async resumeAndStartTurn({
    threadId,
    cwd,
    message,
    sandbox = "workspace-write",
    model,
    effort,
    approvalPolicy = "on-request",
    approvalsReviewer = null,
  }) {
    await this.client.request("thread/resume", {
      threadId,
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      sandbox,
      approvalPolicy,
      ...(approvalsReviewer ? { approvalsReviewer } : {}),
    });
    const state = this._ensureThreadState(threadId, { cwd: cwd || "", status: "running", startedAt: Math.floor(Date.now() / 1000) });
    const turnRes = await this.client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: message }],
      ...(cwd ? { cwd } : {}),
      sandboxPolicy: this._sandboxToPolicy(sandbox),
      approvalPolicy,
      ...(approvalsReviewer ? { approvalsReviewer } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
    state.turnId = turnRes?.turn?.id || state.turnId;
    state.rev++;
    return { thread_id: threadId, turn_id: state.turnId, engine: "app-server" };
  }

  async steerTurn({ threadId, message, expectedTurnId }) {
    const state = this.managedThreads.get(threadId);
    const turnId = expectedTurnId || state?.turnId;
    if (!turnId) throw new Error(`No active turnId known for thread ${threadId}`);
    const res = await this.client.request("turn/steer", {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: "text", text: message }],
    });
    return { thread_id: threadId, turn_id: res?.turnId || turnId, mode: "steer", engine: "app-server" };
  }

  async interruptTurn({ threadId, turnId }) {
    const state = this.managedThreads.get(threadId);
    const targetTurn = turnId || state?.turnId;
    if (!targetTurn) throw new Error(`No active turnId to interrupt for thread ${threadId}`);
    await this.client.request("turn/interrupt", { threadId, turnId: targetTurn });
    if (state) {
      state.status = "aborted";
      state.rev++;
    }
    return { stopped: true, graceful: true, thread_id: threadId, turn_id: targetTurn, engine: "app-server" };
  }

  async forkThread({ threadId, lastTurnId = null, cwd, model, sandbox, message = null, effort = null }) {
    const res = await this.client.request("thread/fork", {
      threadId,
      ...(lastTurnId ? { lastTurnId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(sandbox ? { sandbox } : {}),
      excludeTurns: true,
    });
    const newId = res?.thread?.id || res?.threadId;
    if (!newId) throw new Error("app-server thread/fork did not return a new thread id");
    const state = this._ensureThreadState(newId, { cwd: cwd || res?.thread?.cwd || "", status: "idle" });
    if (message && message.trim()) {
      const turnRes = await this.client.request("turn/start", {
        threadId: newId,
        input: [{ type: "text", text: message.trim() }],
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(sandbox ? { sandboxPolicy: this._sandboxToPolicy(sandbox) } : {}),
      });
      state.status = "running";
      state.turnId = turnRes?.turn?.id || null;
      state.rev++;
    }
    return { thread_id: newId, forked_from: threadId, last_turn_id: lastTurnId, turn_id: state.turnId, engine: "app-server" };
  }

  async startReview({ threadId = null, cwd, target = { type: "uncommittedChanges" }, model = null }) {
    let tid = threadId;
    if (!tid) {
      const startRes = await this.client.request("thread/start", {
        cwd,
        sandbox: "read-only",
        ...(model ? { model } : {}),
        ephemeral: false,
      });
      tid = startRes?.thread?.id || startRes?.threadId;
    }
    if (!tid) throw new Error("Unable to initialize review thread");
    const res = await this.client.request("review/start", {
      threadId: tid,
      target,
      delivery: "inline",
    });
    const state = this._ensureThreadState(tid, { cwd: cwd || "", status: "running", startedAt: Math.floor(Date.now() / 1000) });
    state.turnId = res?.turn?.id || null;
    state.rev++;
    return { thread_id: tid, turn_id: state.turnId, review_thread_id: res?.reviewThreadId || tid, engine: "app-server" };
  }

  async compactThread({ threadId }) {
    await this.client.request("thread/resume", { threadId });
    await this.client.request("thread/compact/start", { threadId });
    return { status: "compacting", thread_id: threadId, engine: "app-server" };
  }

  async readRateLimits({ force = false } = {}) {
    if (!force && this.rateLimitsCache.data && Date.now() - this.rateLimitsCache.fetchedAt < RATE_LIMIT_TTL_MS) {
      return this.rateLimitsCache.data;
    }
    const data = await this.client.request("account/rateLimits/read", {}, 10000);
    this.rateLimitsCache = { fetchedAt: Date.now(), data };
    return data;
  }

  stop() {
    this.client.stop();
  }
}
