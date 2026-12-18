import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { findCodexBin, getCodexHome, resolveCodexCommand } from "./paths.mjs";

const execFileAsync = promisify(execFile);

function parseSemverTuple(raw) {
  const m = String(raw || "").match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function gteSemver(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

export async function runNativeDoctor({
  codexHome = getCodexHome(),
  execImpl = execFileAsync,
  env = process.env,
  platform = process.platform,
  appServerStatus = null,
} = {}) {
  const codexBin = findCodexBin(env, platform);
  const hasCodex = Boolean(codexBin && (codexBin !== "codex" || true));
  let version = "未检测到 Codex 版本";
  let versionOk = false;
  let versionTuple = null;
  let binaryFound = false;

  if (hasCodex) {
    try {
      const { command, args } = resolveCodexCommand(codexBin, ["--version"], platform);
      const { stdout, stderr } = await execImpl(command, args, { timeout: 5000, windowsHide: true });
      version = (String(stdout || "") || String(stderr || "")).trim();
      binaryFound = true;
      versionTuple = parseSemverTuple(version);
      versionOk = gteSemver(versionTuple, [0, 166, 0]);
    } catch (err) {
      version = err?.message || String(err);
    }
  }

  const sessionsDir = path.join(codexHome, "sessions");
  const authPath = path.join(codexHome, "auth.json");
  const nodeMajor = Number((process.versions.node || "0").split(".")[0]);

  const checks = [
    {
      name: "codex_binary",
      ok: binaryFound,
      detail: binaryFound ? codexBin : "未找到 Codex 可执行文件",
      fix_hint: "安装 Codex CLI，或将 CODEX_BIN 指向可执行文件。",
    },
    {
      name: "codex_version",
      ok: versionOk,
      detail: version,
      fix_hint: "将 Codex CLI 升级到 0.166.0 或更高版本（推荐 >= 0.177.0 以启用 App-Server v2）。",
    },
    {
      name: "codex_home",
      ok: fs.existsSync(codexHome) && fs.statSync(codexHome).isDirectory(),
      detail: codexHome,
      fix_hint: "检查 CODEX_HOME 是否指向正确的 Codex 配置目录。",
    },
    {
      name: "sessions",
      ok: fs.existsSync(sessionsDir) && fs.statSync(sessionsDir).isDirectory(),
      detail: sessionsDir,
      fix_hint: "使用 Codex 启动一次会话，或修正 CODEX_HOME。",
    },
    {
      name: "auth",
      ok: fs.existsSync(authPath) && fs.statSync(authPath).isFile(),
      detail: authPath,
      fix_hint: "运行 codex login 完成登录。",
    },
    {
      name: "node_runtime",
      ok: nodeMajor >= 20,
      detail: `${process.execPath} · Node v${process.versions.node}（纯 Node 内核，零 Python 依赖）`,
      fix_hint: "使用 Node.js 20 或更高版本。",
    },
    {
      name: "watch",
      ok: true,
      detail: `${platform} · Node 原生 fs.watch（事件驱动监听）`,
      fix_hint: "无需额外依赖。",
    },
  ];

  if (appServerStatus) {
    checks.push({
      name: "app_server_engine",
      ok: !appServerStatus.degraded,
      detail: appServerStatus.detail,
      fix_hint: "升级 Codex CLI 至 >= 0.177.0 可启用流式输出、优雅中断与交互式审批；异常时会自动降级至 CLI 模式。",
    });
  }

  // Optional enrichment from native `codex doctor --json` (Codex >= 0.177.0)
  let codexDoctor = null;
  if (binaryFound && gteSemver(versionTuple, [0, 177, 0])) {
    try {
      const { command, args } = resolveCodexCommand(codexBin, ["doctor", "--json"], platform);
      const { stdout } = await execImpl(command, args, {
        timeout: 12000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...env, CODEX_HOME: codexHome },
      });
      const parsed = JSON.parse(String(stdout || "{}"));
      if (parsed && typeof parsed === "object" && parsed.checks) {
        const desktop = parsed.checks["desktop.app.version"];
        const disk = parsed.checks["system.disk"];
        const updates = parsed.checks["updates.status"];
        const warnings = Object.values(parsed.checks)
          .filter((c) => c && c.status === "warning" && c.id !== "terminal.env")
          .map((c) => `${c.id}: ${c.summary}`);
        codexDoctor = {
          overall_status: parsed.overallStatus || "unknown",
          desktop_running: desktop?.details?.running === "true",
          desktop_version: desktop?.details?.version || null,
          disk_summary: disk?.summary || null,
          latest_codex_version: updates?.details?.["latest version"] || null,
          warnings,
        };
        if (desktop) {
          checks.push({
            name: "codex_desktop",
            ok: true,
            detail: desktop.details?.running === "true"
              ? `运行中 · v${desktop.details.version || "unknown"}`
              : `已安装（未运行）· v${desktop.details?.version || "unknown"}`,
            fix_hint: "启动 Codex Desktop 可获得 Desktop-First 复用体验。",
          });
        }
      }
    } catch {}
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    ...(codexDoctor ? { codex_doctor: codexDoctor } : {}),
  };
}
