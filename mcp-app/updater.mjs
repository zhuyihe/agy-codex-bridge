import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_REPO = { owner: "zhuyihe", repo: "agy-codex-bridge" };
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 30000;
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const ALLOWED_ARCHIVE_HOSTS = new Set([
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const REQUIRED_RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  path.join("mcp-app", "dist", "server.mjs"),
  path.join("mcp-app", "dist", "board.html"),
  path.join("skills", "agy-codex-bridge", "scripts", "codex_ctl.py"),
];
const COPY_SKIP_NAMES = new Set([".git", "__pycache__", ".DS_Store", "node_modules"]);
const INSTALL_MARKER = ".agy-codex-bridge-install.json";

export function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const prerelease = m[4] ? m[4].split(".") : [];
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${m[4] ? `-${m[4]}` : ""}`,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) > Number(y) ? 1 : -1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function readPluginManifest(pluginRoot) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
    return {
      name: typeof raw.name === "string" ? raw.name : "agy-codex-bridge",
      version: parseSemver(raw.version)?.normalized || "0.0.0",
      repository: typeof raw.repository === "string" ? raw.repository : (typeof raw.homepage === "string" ? raw.homepage : ""),
    };
  } catch {
    return { name: "agy-codex-bridge", version: "0.0.0", repository: "" };
  }
}

export function parseGitHubRepo(url) {
  if (typeof url === "string") {
    const m = url.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
    if (m) return { owner: m[1], repo: m[2] };
  }
  return { ...DEFAULT_REPO };
}

function isWithinDir(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function detectInstallMode(pluginRoot, options = {}) {
  const realRoot = fs.existsSync(pluginRoot) ? fs.realpathSync(pluginRoot) : path.resolve(pluginRoot);
  if (fs.existsSync(path.join(realRoot, ".git"))) {
    return { mode: "git", repoDir: realRoot, syncTarget: null, canAutoUpdate: true };
  }
  const markerPath = path.join(realRoot, INSTALL_MARKER);
  if (fs.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      if (marker?.installer === "agy-codex-bridge" && typeof marker.source === "string" && fs.existsSync(path.join(marker.source, ".git"))) {
        return { mode: "git-copy", repoDir: fs.realpathSync(marker.source), syncTarget: realRoot, canAutoUpdate: true };
      }
    } catch {}
  }
  const configDir = path.resolve(options.configDir || process.env.GEMINI_CONFIG_DIR || path.join(os.homedir(), ".gemini", "config"));
  const pluginsDirRaw = path.join(configDir, "plugins");
  const pluginsDir = fs.existsSync(pluginsDirRaw) ? fs.realpathSync(pluginsDirRaw) : pluginsDirRaw;
  if (isWithinDir(pluginsDir, realRoot)) {
    try {
      fs.accessSync(realRoot, fs.constants.W_OK);
      return { mode: "standalone", repoDir: null, syncTarget: realRoot, canAutoUpdate: true };
    } catch {}
  }
  return { mode: "readonly", repoDir: null, syncTarget: null, canAutoUpdate: false };
}

function readUpdateCache(cacheFile) {
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const data = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function writeUpdateCache(cacheFile, data) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, cacheFile);
  } catch {}
}

async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function trimReleaseNotes(body) {
  if (typeof body !== "string") return "";
  const cleaned = body.replace(/\r\n/g, "\n").trim();
  return cleaned.length > 800 ? `${cleaned.slice(0, 797)}...` : cleaned;
}

function safeGitHubUrl(raw, fallback) {
  if (typeof raw === "string" && /^https:\/\/github\.com\//i.test(raw.trim())) return raw.trim();
  return fallback;
}

async function fetchRemoteReleaseInfo({ owner, repo, currentVersion, fetchImpl }) {
  const fallbackUrl = `https://github.com/${owner}/${repo}/releases`;
  const headers = {
    "User-Agent": `agy-codex-bridge/${currentVersion}`,
    Accept: "application/vnd.github+json",
  };
  let releaseErr = "";
  try {
    const res = await fetchWithTimeout(fetchImpl, `https://api.github.com/repos/${owner}/${repo}/releases/latest`, { headers });
    if (res.ok) {
      const data = await res.json();
      const parsed = parseSemver(data?.tag_name || data?.name);
      if (parsed) {
        return {
          latest_version: parsed.normalized,
          tag_name: typeof data.tag_name === "string" && /^v?[0-9A-Za-z._-]+$/.test(data.tag_name) ? data.tag_name : `v${parsed.normalized}`,
          release_url: safeGitHubUrl(data.html_url, fallbackUrl),
          release_notes: trimReleaseNotes(data.body),
          published_at: typeof data.published_at === "string" ? data.published_at : "",
          source: "github-release",
        };
      }
      releaseErr = "Release tag is not a valid semver";
    } else {
      releaseErr = `GitHub Releases HTTP ${res.status}`;
    }
  } catch (err) {
    releaseErr = err?.message || String(err);
  }

  // Fallback to raw plugin.json on main (avoids GitHub 60/hr unauthenticated API rate limit)
  try {
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/main/plugin.json`;
    const res = await fetchWithTimeout(fetchImpl, rawUrl, { headers: { "User-Agent": headers["User-Agent"] } });
    if (res.ok) {
      const data = await res.json();
      const parsed = parseSemver(data?.version);
      if (parsed) {
        return {
          latest_version: parsed.normalized,
          tag_name: `v${parsed.normalized}`,
          release_url: fallbackUrl,
          release_notes: "",
          published_at: "",
          source: "github-main",
        };
      }
    }
    throw new Error(`raw plugin.json HTTP ${res.status}`);
  } catch (err) {
    throw new Error(releaseErr || err?.message || String(err));
  }
}

export async function checkForUpdate({
  pluginRoot,
  dataDir,
  runningVersion,
  force = false,
  ttlMs = DEFAULT_TTL_MS,
  fetchImpl = globalThis.fetch,
  nowFn = Date.now,
  configDir,
}) {
  const manifest = readPluginManifest(pluginRoot);
  const currentVersion = manifest.version;
  const effectiveRunning = parseSemver(runningVersion)?.normalized || currentVersion;
  const repo = parseGitHubRepo(manifest.repository);
  const repoSlug = `${repo.owner}/${repo.repo}`;
  const defaultReleaseUrl = `https://github.com/${repoSlug}/releases`;
  const install = detectInstallMode(pluginRoot, { configDir });
  const cacheFile = path.join(dataDir, "update-check.json");
  const now = nowFn();
  const cached = readUpdateCache(cacheFile);

  const buildResult = (remote, { fromCache = false, error = "" } = {}) => {
    const latest = remote?.latest_version ? parseSemver(remote.latest_version)?.normalized || null : null;
    const hasUpdate = Boolean(latest && (compareSemver(latest, currentVersion) ?? 0) > 0);
    const restartRequired = (compareSemver(currentVersion, effectiveRunning) ?? 0) > 0;
    return {
      current_version: currentVersion,
      running_version: effectiveRunning,
      latest_version: latest,
      tag_name: remote?.tag_name || (latest ? `v${latest}` : null),
      has_update: hasUpdate,
      restart_required: restartRequired,
      install_mode: install.mode,
      can_auto_update: install.canAutoUpdate,
      release_url: safeGitHubUrl(remote?.release_url, defaultReleaseUrl),
      release_notes: remote?.release_notes || "",
      published_at: remote?.published_at || "",
      checked_at: remote?.checked_at || now,
      source: fromCache ? "cache" : (remote?.source || undefined),
      ...(error ? { error } : {}),
    };
  };

  if (!force && cached && cached.repo === repoSlug && typeof cached.checked_at === "number" && now - cached.checked_at < ttlMs && cached.latest_version) {
    return buildResult(cached, { fromCache: true });
  }

  try {
    const remote = await fetchRemoteReleaseInfo({ ...repo, currentVersion, fetchImpl });
    const record = { ...remote, repo: repoSlug, checked_at: now };
    writeUpdateCache(cacheFile, record);
    return buildResult(record);
  } catch (err) {
    return buildResult(cached && cached.repo === repoSlug ? cached : null, {
      fromCache: Boolean(cached && cached.repo === repoSlug),
      error: err?.message || String(err),
    });
  }
}

async function runGit(execFileImpl, repoDir, args, timeout = 30000) {
  const { stdout, stderr } = await execFileImpl("git", ["-C", repoDir, ...args], {
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout || ""), stderr: String(stderr || "") };
}

function validateRequiredFiles(dir) {
  for (const rel of REQUIRED_RUNTIME_FILES) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`升级包缺少必要文件: ${rel}`);
    }
  }
}

function validateExtractedTree(rootDir, expectedName, expectedVersion, currentVersion) {
  const realRoot = fs.realpathSync(rootDir);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`安全校验失败：升级包包含符号链接 (${path.relative(realRoot, full)})`);
      }
      if (!st.isFile() && !st.isDirectory()) {
        throw new Error(`安全校验失败：升级包包含不支持的条目 (${path.relative(realRoot, full)})`);
      }
      if (!isWithinDir(realRoot, path.resolve(full))) {
        throw new Error("安全校验失败：升级包路径越界");
      }
      if (st.isDirectory()) walk(full);
    }
  };
  walk(realRoot);
  validateRequiredFiles(realRoot);
  const manifest = readPluginManifest(realRoot);
  if (manifest.name !== expectedName) {
    throw new Error(`升级包插件名不匹配 (${manifest.name})`);
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(`升级包版本 (${manifest.version}) 与目标版本 (${expectedVersion}) 不一致`);
  }
  if ((compareSemver(manifest.version, currentVersion) ?? 0) <= 0) {
    throw new Error(`升级包版本 (${manifest.version}) 未高于当前版本 (${currentVersion})`);
  }
  return manifest;
}

function listTreeFiles(rootDir, skipTopNames = new Set()) {
  const files = new Set();
  const dirs = [];
  const walk = (dir, relBase = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? path.join(relBase, entry.name) : entry.name;
      if (!relBase && skipTopNames.has(entry.name)) continue;
      if (COPY_SKIP_NAMES.has(entry.name) || entry.name.endsWith(".pyc")) continue;
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        dirs.push(rel);
        walk(full, rel);
      } else if (st.isFile()) {
        files.add(rel);
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return { files, dirs };
}

function copyFilteredTree(srcDir, dstDir, skipTopNames = new Set()) {
  const { files } = listTreeFiles(srcDir, skipTopNames);
  for (const rel of files) {
    const src = path.join(srcDir, rel);
    const dst = path.join(dstDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.copyFileSync(src, tmp);
      if (process.platform !== "win32") {
        try { fs.chmodSync(tmp, fs.statSync(src).mode & 0o777); } catch {}
      }
      fs.renameSync(tmp, dst);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      fs.copyFileSync(src, dst);
      if (process.platform !== "win32") {
        try { fs.chmodSync(dst, fs.statSync(src).mode & 0o777); } catch {}
      }
    }
  }
  return files;
}

export function syncPluginDirectory(srcDir, dstDir, { preserve = new Set([INSTALL_MARKER, "node_modules", ".git"]) } = {}) {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-bridge-bak-"));
  try {
    const oldTree = listTreeFiles(dstDir, preserve);
    copyFilteredTree(dstDir, backupDir, preserve);
    try {
      const newFiles = copyFilteredTree(srcDir, dstDir, preserve);
      for (const oldRel of oldTree.files) {
        if (!newFiles.has(oldRel)) {
          fs.rmSync(path.join(dstDir, oldRel), { force: true });
        }
      }
      // Prune empty directories left behind (deepest first)
      for (const oldDir of [...oldTree.dirs].sort((a, b) => b.length - a.length)) {
        const full = path.join(dstDir, oldDir);
        try {
          if (fs.existsSync(full) && fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } catch {}
      }
    } catch (syncErr) {
      // Best-effort rollback so the installed plugin is never left half-written
      try {
        const currentTree = listTreeFiles(dstDir, preserve);
        const restored = copyFilteredTree(backupDir, dstDir, preserve);
        for (const rel of currentTree.files) {
          if (!restored.has(rel)) fs.rmSync(path.join(dstDir, rel), { force: true });
        }
      } catch {}
      throw syncErr;
    }
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

async function downloadGitHubArchive(urls, destPath, { fetchImpl }) {
  let lastErr = null;
  for (const initialUrl of urls) {
    try {
      let currentUrl = initialUrl;
      let res = null;
      for (let hop = 0; hop < 6; hop++) {
        const parsed = new URL(currentUrl);
        if (parsed.protocol !== "https:" || !ALLOWED_ARCHIVE_HOSTS.has(parsed.hostname.toLowerCase())) {
          throw new Error(`安全拦截：不允许的下载域名 (${parsed.hostname})`);
        }
        res = await fetchWithTimeout(fetchImpl, currentUrl, {
          redirect: "manual",
          headers: { "User-Agent": "agy-codex-bridge-updater" },
        }, DOWNLOAD_TIMEOUT_MS);
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) throw new Error(`下载重定向缺少目标地址 (HTTP ${res.status})`);
          currentUrl = new URL(loc, currentUrl).toString();
          continue;
        }
        break;
      }
      if (!res || !res.ok) {
        const status = res?.status ?? 0;
        lastErr = new Error(`下载升级包失败 (HTTP ${status})`);
        if (status === 404) continue;
        throw lastErr;
      }
      const contentLength = Number(res.headers.get("content-length") || 0);
      if (contentLength > MAX_ARCHIVE_BYTES) {
        throw new Error("升级包体积超出安全上限 (25MB)");
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error("下载的升级包为空");
      if (buf.length > MAX_ARCHIVE_BYTES) throw new Error("升级包体积超出安全上限 (25MB)");
      fs.writeFileSync(destPath, buf);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("下载升级包失败");
}

async function extractArchive(execFileImpl, archivePath, stagingDir, isWin) {
  if (!isWin) {
    await execFileImpl("tar", ["-xzf", archivePath, "-C", stagingDir], { timeout: 30000, windowsHide: true });
    return;
  }
  try {
    await execFileImpl("tar", ["-xf", archivePath, "-C", stagingDir], { timeout: 30000, windowsHide: true });
  } catch {
    const ps = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${stagingDir.replace(/'/g, "''")}' -Force`;
    await execFileImpl("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 45000, windowsHide: true });
  }
}

export async function applyUpdate({
  pluginRoot,
  dataDir,
  runningVersion,
  targetVersion,
  fetchImpl = globalThis.fetch,
  execFileImpl = execFileAsync,
  nowFn = Date.now,
  configDir,
  platform = process.platform,
}) {
  const status = await checkForUpdate({
    pluginRoot,
    dataDir,
    runningVersion,
    force: true,
    fetchImpl,
    nowFn,
    configDir,
  });
  if (status.error && !status.latest_version) {
    throw new Error(`检测远端版本失败：${status.error}`);
  }
  if (!status.has_update || !status.latest_version) {
    return {
      ok: true,
      already_up_to_date: true,
      from_version: status.current_version,
      to_version: status.current_version,
      install_mode: status.install_mode,
      restart_required: status.restart_required,
      status,
    };
  }
  if (targetVersion) {
    const parsedTarget = parseSemver(targetVersion);
    if (!parsedTarget || parsedTarget.normalized !== status.latest_version) {
      throw new Error(`目标版本校验失败（期望 ${status.latest_version}）`);
    }
  }
  const install = detectInstallMode(pluginRoot, { configDir });
  if (!install.canAutoUpdate) {
    throw new Error("当前安装目录不可自动写入，请手动更新插件。");
  }

  const fromVersion = status.current_version;
  const manifestBefore = readPluginManifest(pluginRoot);
  const repo = parseGitHubRepo(manifestBefore.repository);

  if (install.mode === "git" || install.mode === "git-copy") {
    const { stdout: porcelain } = await runGit(execFileImpl, install.repoDir, ["status", "--porcelain"]);
    if (porcelain.trim()) {
      const err = new Error("本地仓库存在未提交改动，已取消自动升级以防覆盖代码。请先提交或暂存后再试。");
      err.code = "dirty_worktree";
      throw err;
    }
    const { stdout: branchOut } = await runGit(execFileImpl, install.repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branchOut.trim() === "HEAD") {
      throw new Error("当前仓库处于游离 HEAD 状态，请先切换到正常分支再升级。");
    }
    let upstreamRef = "";
    try {
      const { stdout: upOut } = await runGit(execFileImpl, install.repoDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      upstreamRef = upOut.trim();
    } catch {
      throw new Error("当前分支未绑定远端跟踪分支，请手动执行 git pull 更新。");
    }
    const remoteName = upstreamRef.split("/")[0] || "origin";
    if (!/^[A-Za-z0-9._-]+$/.test(remoteName)) {
      throw new Error(`远端名称无效 (${remoteName})，请手动执行 git pull 更新。`);
    }
    await runGit(execFileImpl, install.repoDir, ["fetch", "--tags", remoteName]);
    await runGit(execFileImpl, install.repoDir, ["pull", "--ff-only"]);
    validateRequiredFiles(install.repoDir);
    const pulledManifest = readPluginManifest(install.repoDir);
    if ((compareSemver(pulledManifest.version, fromVersion) ?? 0) <= 0) {
      throw new Error(`已拉取远端分支，但当前分支 plugin.json 版本仍为 v${pulledManifest.version}（目标 v${status.latest_version}）。请检查所在分支。`);
    }
    if (install.mode === "git-copy" && install.syncTarget) {
      syncPluginDirectory(install.repoDir, install.syncTarget);
    }
  } else if (install.mode === "standalone") {
    const isWin = platform === "win32";
    const ext = isWin ? "zip" : "tar.gz";
    const tag = status.tag_name && /^v?[0-9A-Za-z._-]+$/.test(status.tag_name) ? status.tag_name : `v${status.latest_version}`;
    const urls = [`https://github.com/${repo.owner}/${repo.repo}/archive/refs/tags/${tag}.${ext}`];
    if (status.source === "github-main") {
      urls.push(`https://github.com/${repo.owner}/${repo.repo}/archive/refs/heads/main.${ext}`);
    }
    const workTmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-bridge-upd-"));
    try {
      const archivePath = path.join(workTmp, `release.${ext}`);
      const stagingDir = path.join(workTmp, "stage");
      fs.mkdirSync(stagingDir, { recursive: true });
      await downloadGitHubArchive(urls, archivePath, { fetchImpl });
      await extractArchive(execFileImpl, archivePath, stagingDir, isWin);
      const entries = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      const extractedRoot = entries.length === 1 && fs.existsSync(path.join(stagingDir, entries[0].name, "plugin.json"))
        ? path.join(stagingDir, entries[0].name)
        : (fs.existsSync(path.join(stagingDir, "plugin.json")) ? stagingDir : null);
      if (!extractedRoot) {
        throw new Error("升级包结构无效：未找到 plugin.json");
      }
      validateExtractedTree(extractedRoot, manifestBefore.name, status.latest_version, fromVersion);
      syncPluginDirectory(extractedRoot, install.syncTarget);
    } finally {
      fs.rmSync(workTmp, { recursive: true, force: true });
    }
  }

  const afterManifest = readPluginManifest(pluginRoot);
  const toVersion = afterManifest.version;
  const refreshed = await checkForUpdate({
    pluginRoot,
    dataDir,
    runningVersion,
    force: false,
    ttlMs: DEFAULT_TTL_MS,
    fetchImpl,
    nowFn,
    configDir,
  });

  return {
    ok: true,
    already_up_to_date: false,
    from_version: fromVersion,
    to_version: toVersion,
    install_mode: install.mode,
    restart_required: (compareSemver(toVersion, parseSemver(runningVersion)?.normalized || fromVersion) ?? 0) > 0,
    status: refreshed,
  };
}
