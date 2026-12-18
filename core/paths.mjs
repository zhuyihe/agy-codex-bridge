import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WINDOWS_CMDLINE_UTF16_LIMIT = 30000;

export function expandHome(rawPath) {
  if (typeof rawPath !== "string") return "";
  if (rawPath === "~") return os.homedir();
  if (/^~[\\/]/.test(rawPath)) return path.join(os.homedir(), rawPath.slice(2));
  return rawPath;
}

export function getCodexHome(override) {
  return path.resolve(expandHome(override || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")));
}

export function normalizeDisplayPath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  const resolved = path.resolve(expandHome(rawPath));
  if (process.platform === "win32" && /^[a-z]:[\\/]/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  return resolved;
}

export function normalizePathForCompare(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  const expanded = expandHome(rawPath);
  let resolved;
  try {
    resolved = fs.existsSync(expanded) ? fs.realpathSync(expanded) : path.resolve(expanded);
  } catch {
    resolved = path.resolve(expanded);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function toPosixRel(relPath) {
  return String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

export function quoteWinArg(arg) {
  const str = String(arg);
  if (!str || /[\s"]/u.test(str)) {
    return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  }
  return str;
}

export function winCmdlineUtf16Len(argv) {
  return argv.map(quoteWinArg).join(" ").length;
}

export function findCodexBin(env = process.env, platform = process.platform) {
  const candidates = [
    env.CODEX_BIN,
    ...(env.PATH || "").split(path.delimiter).flatMap((dir) =>
      (platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"]).map((name) => path.join(dir, name)),
    ),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    path.join(os.homedir(), ".npm-global", "bin", "codex"),
    path.join(os.homedir(), ".local", "bin", "codex"),
    ...(env.APPDATA ? [path.join(env.APPDATA, "npm", "codex.cmd")] : []),
    ...(env.LOCALAPPDATA
      ? [
          path.join(env.LOCALAPPDATA, "npm", "codex.cmd"),
          path.join(env.LOCALAPPDATA, "Programs", "codex", "codex.exe"),
        ]
      : []),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return "codex";
}

export function resolveCodexCommand(codexBin, args, platform = process.platform) {
  const nextArgs = [...args];
  let command = codexBin;
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(codexBin)) {
    const launcher = path.join(path.dirname(codexBin), "node_modules", "@openai", "codex", "bin", "codex.js");
    if (!fs.existsSync(launcher)) {
      throw new Error("Cannot resolve the npm Codex launcher; reinstall @openai/codex or set CODEX_BIN to codex.exe");
    }
    command = process.execPath;
    nextArgs.unshift(launcher);
  }
  return { command, args: nextArgs };
}

export function locatePluginRoot(startDir) {
  let dir = startDir;
  while (!fs.existsSync(path.join(dir, "plugin.json"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Cannot locate plugin.json above the entry point");
    dir = parent;
  }
  return dir;
}
