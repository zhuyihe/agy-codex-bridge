// Run with: node tests/test_updater.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyUpdate,
  checkForUpdate,
  compareSemver,
  detectInstallMode,
  parseGitHubRepo,
  parseSemver,
} from "../mcp-app/updater.mjs";

function writePluginFixture(dir, version, extraFiles = {}) {
  fs.mkdirSync(path.join(dir, "mcp-app", "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", "agy-codex-bridge", "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({
    name: "agy-codex-bridge",
    version,
    repository: "https://github.com/zhuyihe/agy-codex-bridge",
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "mcp_config.json"), '{"mcpServers":{}}\n');
  fs.writeFileSync(path.join(dir, "mcp-app", "dist", "server.mjs"), `// server ${version}\n`);
  fs.writeFileSync(path.join(dir, "mcp-app", "dist", "board.html"), `<html>${version}</html>\n`);
  fs.writeFileSync(path.join(dir, "skills", "agy-codex-bridge", "scripts", "codex_ctl.py"), `# ctl ${version}\n`);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeArchive(srcParentDir, folderName, outArchivePath, isWin) {
  if (!isWin) {
    execFileSync("tar", ["-czf", outArchivePath, "-C", srcParentDir, folderName], { windowsHide: true });
    return;
  }
  try {
    execFileSync("tar", ["-a", "-cf", outArchivePath, "-C", srcParentDir, folderName], { windowsHide: true });
  } catch {
    const ps = `Compress-Archive -Path '${path.join(srcParentDir, folderName).replace(/'/g, "''")}' -DestinationPath '${outArchivePath.replace(/'/g, "''")}' -Force`;
    execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true });
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-updater-test-"));
try {
  // 1. Semver & repo parsing
  assert.equal(parseSemver("v0.5.1")?.normalized, "0.5.1");
  assert.equal(parseSemver("1.2.3-rc.1")?.normalized, "1.2.3-rc.1");
  assert.equal(parseSemver("../evil"), null);
  assert.equal(compareSemver("0.5.1", "0.5.0"), 1);
  assert.equal(compareSemver("0.5.0", "0.5.0"), 0);
  assert.equal(compareSemver("0.5.0-beta.1", "0.5.0"), -1);
  assert.equal(compareSemver("0.5.0-beta.2", "0.5.0-beta.10"), -1);
  assert.equal(compareSemver("0.10.0", "0.9.9"), 1);
  assert.deepEqual(parseGitHubRepo("https://github.com/zhuyihe/agy-codex-bridge.git"), {
    owner: "zhuyihe",
    repo: "agy-codex-bridge",
  });

  // 2. checkForUpdate: GitHub release API + cache TTL + fallback to raw main
  const configDir = path.join(tmp, "gemini-config");
  const pluginsDir = path.join(configDir, "plugins");
  const standaloneRoot = path.join(pluginsDir, "agy-codex-bridge");
  const dataDir = path.join(tmp, "data");
  writePluginFixture(standaloneRoot, "0.5.0", {
    "obsolete.txt": "remove-me\n",
    [path.join("node_modules", "keep.txt")]: "keep-deps\n",
  });
  assert.equal(detectInstallMode(standaloneRoot, { configDir }).mode, "standalone");

  const outsideRoot = path.join(tmp, "outside");
  writePluginFixture(outsideRoot, "0.5.0");
  assert.equal(detectInstallMode(outsideRoot, { configDir }).mode, "readonly");

  let fetchCount = 0;
  let clock = 1_800_000_000_000;
  const releaseFetch = async (url) => {
    fetchCount++;
    if (url.includes("/releases/latest")) {
      return new Response(JSON.stringify({
        tag_name: "v0.5.1",
        html_url: "https://github.com/zhuyihe/agy-codex-bridge/releases/tag/v0.5.1",
        body: "Fix elapsed timer & disable scroll refraction.",
        published_at: "2026-12-07T08:00:00Z",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const firstCheck = await checkForUpdate({
    pluginRoot: standaloneRoot,
    dataDir,
    runningVersion: "0.5.0",
    fetchImpl: releaseFetch,
    nowFn: () => clock,
    configDir,
  });
  assert.equal(firstCheck.has_update, true);
  assert.equal(firstCheck.latest_version, "0.5.1");
  assert.equal(firstCheck.source, "github-release");
  assert.equal(fetchCount, 1);

  // Cached within TTL
  clock += 60_000;
  const cachedCheck = await checkForUpdate({
    pluginRoot: standaloneRoot,
    dataDir,
    runningVersion: "0.5.0",
    fetchImpl: releaseFetch,
    nowFn: () => clock,
    configDir,
  });
  assert.equal(cachedCheck.source, "cache");
  assert.equal(fetchCount, 1);

  // Fallback to raw plugin.json when GitHub API returns 403 rate limit
  const fallbackFetch = async (url) => {
    if (url.includes("/releases/latest")) return new Response("rate limited", { status: 403 });
    if (url.includes("raw.githubusercontent.com")) {
      return new Response(JSON.stringify({ name: "agy-codex-bridge", version: "0.5.2" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };
  const fbCheck = await checkForUpdate({
    pluginRoot: standaloneRoot,
    dataDir,
    runningVersion: "0.5.0",
    force: true,
    fetchImpl: fallbackFetch,
    nowFn: () => clock,
    configDir,
  });
  assert.equal(fbCheck.latest_version, "0.5.2");
  assert.equal(fbCheck.source, "github-main");

  // 3. Standalone archive upgrade: security checks + clean update + preserve node_modules + remove obsolete file
  const isWin = process.platform === "win32";
  const ext = isWin ? "zip" : "tar.gz";
  const pkgStage = path.join(tmp, "pkg-stage");
  const pkgFolder = "agy-codex-bridge-0.5.1";
  writePluginFixture(path.join(pkgStage, pkgFolder), "0.5.1", { "new-feature.txt": "hello 0.5.1\n" });
  const goodArchive = path.join(tmp, `good.${ext}`);
  makeArchive(pkgStage, pkgFolder, goodArchive, isWin);
  const goodArchiveBuf = fs.readFileSync(goodArchive);

  // 3a. Reject untrusted redirect host
  await assert.rejects(
    () => applyUpdate({
      pluginRoot: standaloneRoot,
      dataDir,
      runningVersion: "0.5.0",
      configDir,
      fetchImpl: async (url) => {
        if (url.includes("/releases/latest")) return releaseFetch(url);
        return new Response(null, { status: 302, headers: { location: "https://evil.example.com/payload.tar.gz" } });
      },
    }),
    /不允许的下载域名/,
  );

  // 3b. Reject symlink inside archive on POSIX (symlink escape protection)
  if (!isWin) {
    const evilStage = path.join(tmp, "evil-stage");
    writePluginFixture(path.join(evilStage, pkgFolder), "0.5.1");
    fs.symlinkSync("/etc/hosts", path.join(evilStage, pkgFolder, "escape-link"));
    const evilArchive = path.join(tmp, "evil.tar.gz");
    makeArchive(evilStage, pkgFolder, evilArchive, false);
    const evilBuf = fs.readFileSync(evilArchive);
    await assert.rejects(
      () => applyUpdate({
        pluginRoot: standaloneRoot,
        dataDir,
        runningVersion: "0.5.0",
        configDir,
        fetchImpl: async (url) => {
          if (url.includes("/releases/latest")) return releaseFetch(url);
          return new Response(evilBuf, { status: 200 });
        },
      }),
      /符号链接/,
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(standaloneRoot, "plugin.json"), "utf8")).version, "0.5.0");
  }

  // 3c. Reject mismatched targetVersion
  await assert.rejects(
    () => applyUpdate({
      pluginRoot: standaloneRoot,
      dataDir,
      runningVersion: "0.5.0",
      targetVersion: "9.9.9",
      configDir,
      fetchImpl: releaseFetch,
    }),
    /目标版本校验失败/,
  );

  // 3d. Successful standalone upgrade through allowed codeload.github.com redirect
  const standaloneRes = await applyUpdate({
    pluginRoot: standaloneRoot,
    dataDir,
    runningVersion: "0.5.0",
    targetVersion: "0.5.1",
    configDir,
    fetchImpl: async (url) => {
      if (url.includes("/releases/latest")) return releaseFetch(url);
      if (url.startsWith("https://github.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: `https://codeload.github.com/zhuyihe/agy-codex-bridge/legacy.${ext}/v0.5.1` },
        });
      }
      if (url.startsWith("https://codeload.github.com/")) {
        return new Response(goodArchiveBuf, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(standaloneRes.ok, true);
  assert.equal(standaloneRes.from_version, "0.5.0");
  assert.equal(standaloneRes.to_version, "0.5.1");
  assert.equal(standaloneRes.restart_required, true);
  assert.equal(fs.existsSync(path.join(standaloneRoot, "new-feature.txt")), true);
  assert.equal(fs.existsSync(path.join(standaloneRoot, "obsolete.txt")), false, "obsolete file pruned");
  assert.equal(fs.existsSync(path.join(standaloneRoot, "node_modules", "keep.txt")), true, "node_modules preserved");

  // 4. Git mode (dirty guard + clean ff-only pull) & git-copy mode (Windows copy sync)
  const bareRepo = path.join(tmp, "origin.git");
  fs.mkdirSync(bareRepo, { recursive: true });
  git(bareRepo, ["init", "--bare", "-q"]);
  git(bareRepo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const seedRepo = path.join(tmp, "seed");
  fs.mkdirSync(seedRepo, { recursive: true });
  git(seedRepo, ["init", "-q"]);
  git(seedRepo, ["checkout", "-q", "-b", "main"]);
  writePluginFixture(seedRepo, "0.5.0", { "old.txt": "v050\n" });
  git(seedRepo, ["add", "."]);
  git(seedRepo, ["commit", "-q", "-m", "v0.5.0"]);
  git(seedRepo, ["remote", "add", "origin", bareRepo]);
  git(seedRepo, ["push", "-q", "-u", "origin", "main"]);

  const localClone = path.join(tmp, "local-clone");
  execFileSync("git", ["clone", "-q", bareRepo, localClone], { windowsHide: true });
  assert.equal(detectInstallMode(localClone, { configDir }).mode, "git");

  // Advance remote to 0.5.1
  fs.rmSync(path.join(seedRepo, "old.txt"));
  writePluginFixture(seedRepo, "0.5.1", { "fresh.txt": "v051\n" });
  git(seedRepo, ["add", "-A"]);
  git(seedRepo, ["commit", "-q", "-m", "v0.5.1"]);
  git(seedRepo, ["push", "-q", "origin", "main"]);

  // 4a. Dirty worktree must be rejected without touching local edit
  const dirtyFile = path.join(localClone, "dirty-local.txt");
  fs.writeFileSync(dirtyFile, "do-not-lose\n");
  await assert.rejects(
    () => applyUpdate({
      pluginRoot: localClone,
      dataDir,
      runningVersion: "0.5.0",
      fetchImpl: releaseFetch,
      configDir,
    }),
    (err) => err.code === "dirty_worktree",
  );
  assert.equal(fs.readFileSync(dirtyFile, "utf8"), "do-not-lose\n");
  fs.rmSync(dirtyFile);

  // 4b. Clean git-copy mode (Windows installer layout) pulls source repo AND syncs copy
  const managedCopy = path.join(pluginsDir, "agy-codex-bridge-win-copy");
  writePluginFixture(managedCopy, "0.5.0", {
    "old.txt": "v050\n",
    ".agy-codex-bridge-install.json": JSON.stringify({ installer: "agy-codex-bridge", source: localClone }) + "\n",
    [path.join("node_modules", "marker.txt")]: "stay\n",
  });
  assert.equal(detectInstallMode(managedCopy, { configDir }).mode, "git-copy");

  const gitCopyRes = await applyUpdate({
    pluginRoot: managedCopy,
    dataDir,
    runningVersion: "0.5.0",
    fetchImpl: releaseFetch,
    configDir,
  });
  assert.equal(gitCopyRes.ok, true);
  assert.equal(gitCopyRes.install_mode, "git-copy");
  assert.equal(gitCopyRes.to_version, "0.5.1");
  assert.equal(gitCopyRes.restart_required, true);
  assert.equal(fs.existsSync(path.join(localClone, "fresh.txt")), true);
  assert.equal(fs.existsSync(path.join(managedCopy, "fresh.txt")), true);
  assert.equal(fs.existsSync(path.join(managedCopy, "old.txt")), false);
  assert.equal(fs.existsSync(path.join(managedCopy, ".agy-codex-bridge-install.json")), true);
  assert.equal(fs.existsSync(path.join(managedCopy, "node_modules", "marker.txt")), true);

  console.log("updater tests OK");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
