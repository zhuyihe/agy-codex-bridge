import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { findCodexBin, resolveCodexCommand } from "../paths.mjs";

const DEFAULT_IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 3;

export class AppServerClient extends EventEmitter {
  constructor({
    codexHome,
    clientName = "agy-codex-bridge",
    clientVersion = "1.0.0",
    idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS,
    spawnImpl = spawn,
    logger = null,
    env = process.env,
    platform = process.platform,
  } = {}) {
    super();
    this.codexHome = codexHome;
    this.clientName = clientName;
    this.clientVersion = clientVersion;
    this.idleShutdownMs = idleShutdownMs;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.env = env;
    this.platform = platform;

    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connectingPromise = null;
    this.initialized = false;
    this.lineBuf = "";
    this.consecutiveFailures = 0;
    this.degraded = false;
    this.degradedReason = "";
    this.idleTimer = null;
    this.activeTurns = 0;
    this.lastServerInfo = null;
  }

  status() {
    return {
      running: Boolean(this.child && this.initialized),
      degraded: this.degraded,
      degraded_reason: this.degradedReason || undefined,
      consecutive_failures: this.consecutiveFailures,
      active_turns: this.activeTurns,
      detail: this.degraded
        ? `已熔断降级至 CLI 模式：${this.degradedReason}`
        : this.child && this.initialized
          ? `已连接（${this.lastServerInfo?.userAgent || "codex app-server"}）`
          : "按需懒启动（就绪）",
    };
  }

  resetCircuitBreaker() {
    this.consecutiveFailures = 0;
    this.degraded = false;
    this.degradedReason = "";
  }

  markTurnActive(delta) {
    this.activeTurns = Math.max(0, this.activeTurns + delta);
    this._scheduleIdleCheck();
  }

  _scheduleIdleCheck() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.child || this.activeTurns > 0 || !this.idleShutdownMs || this.idleShutdownMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns === 0 && this.pending.size === 0) {
        this.logger?.info("AppServerClient idle shutdown");
        this.stop();
      }
    }, this.idleShutdownMs);
    this.idleTimer.unref?.();
  }

  async ensureConnected() {
    if (this.degraded) {
      throw new Error(`AppServerClient degraded: ${this.degradedReason}`);
    }
    if (this.child && this.initialized) {
      this._scheduleIdleCheck();
      return;
    }
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = this._connect().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async _connect() {
    const codexBin = findCodexBin(this.env, this.platform);
    const { command, args } = resolveCodexCommand(codexBin, ["app-server", "--listen", "stdio://"], this.platform);
    const childEnv = { ...this.env };
    if (this.codexHome) childEnv.CODEX_HOME = this.codexHome;

    const child = this.spawnImpl(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: childEnv,
    });
    this.child = child;
    this.initialized = false;
    this.lineBuf = "";

    child.stdin?.on?.("error", (err) => {
      this.logger?.warn("AppServer stdin error", err);
    });
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => this._onStdout(chunk));
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      const text = String(chunk || "").trim();
      if (text) this.logger?.warn("AppServer stderr", text.slice(0, 500));
    });

    const onTermination = (reason) => {
      if (this.child !== child) return;
      this.child = null;
      this.initialized = false;
      if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
      for (const [, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error(`codex app-server exited: ${reason}`));
      }
      this.pending.clear();
      this.emit("disconnected", reason);
    };

    child.on("error", (err) => {
      this._recordFailure(err.message);
      onTermination(err.message);
    });
    child.on("close", (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      if (code !== 0 && signal !== "SIGTERM" && signal !== "SIGINT") {
        this._recordFailure(reason);
      }
      onTermination(reason);
    });

    try {
      const initResult = await this._sendRawRequest("initialize", {
        clientInfo: { name: this.clientName, title: "Codex Tasks", version: this.clientVersion },
        capabilities: null,
      }, 10000);
      this.lastServerInfo = initResult;
      this._sendRaw({ method: "initialized", params: {} });
      this.initialized = true;
      this.consecutiveFailures = 0;
      this._scheduleIdleCheck();
      this.emit("connected", initResult);
    } catch (err) {
      this._recordFailure(err.message);
      this.stop();
      throw err;
    }
  }

  _recordFailure(reason) {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.degraded = true;
      this.degradedReason = reason || "repeated failures";
      this.logger?.error("AppServerClient circuit breaker opened", this.degradedReason);
    }
  }

  _sendRaw(payload) {
    if (!this.child?.stdin?.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _sendRawRequest(method, params, timeoutMs = 20000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._sendRaw({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs = 20000) {
    await this.ensureConnected();
    this._scheduleIdleCheck();
    try {
      return await this._sendRawRequest(method, params, timeoutMs);
    } catch (err) {
      if (err?.code === -32601) {
        this.logger?.warn(`app-server method not found: ${method}`);
      }
      throw err;
    }
  }

  respond(id, result) {
    this._sendRaw({ id, result });
  }

  respondError(id, code, message) {
    this._sendRaw({ id, error: { code, message } });
  }

  _onStdout(chunk) {
    this.lineBuf += chunk;
    while (this.lineBuf.includes("\n")) {
      const idx = this.lineBuf.indexOf("\n");
      const line = this.lineBuf.slice(0, idx).trim();
      this.lineBuf = this.lineBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const req = this.pending.get(msg.id);
        if (!req) continue;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || `RPC error ${msg.error.code}`);
          err.code = msg.error.code;
          err.data = msg.error.data;
          req.reject(err);
        } else {
          req.resolve(msg.result);
        }
      } else if (msg.id !== undefined && msg.method) {
        this.emit("serverRequest", msg);
      } else if (msg.method) {
        this.emit("notification", msg);
      }
    }
  }

  stop() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const child = this.child;
    this.child = null;
    this.initialized = false;
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error("codex app-server stopped"));
    }
    this.pending.clear();
    if (child) {
      try { child.stdin?.end?.(); } catch {}
      try { child.kill("SIGTERM"); } catch {}
    }
  }
}
