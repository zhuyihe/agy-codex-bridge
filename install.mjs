#!/usr/bin/env node
// Cross-platform installer; requires only Node.js standard library modules.
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

function resolvePythonCommand(windows) {
  if (process.env.PYTHON_BIN) return { cmd: process.env.PYTHON_BIN, prefixArgs: [] };
  const candidates = windows
    ? [
        { cmd: 'python', prefixArgs: [] },
        { cmd: 'py', prefixArgs: ['-3'] },
        { cmd: 'python3', prefixArgs: [] },
      ]
    : [
        { cmd: 'python3', prefixArgs: [] },
        { cmd: 'python', prefixArgs: [] },
      ];
  const probe = 'import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 2)';
  for (const candidate of candidates) {
    const res = spawnSync(candidate.cmd, [...candidate.prefixArgs, '-c', probe], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) return candidate;
  }
  return null;
}

function copyPluginFiles(srcDir, dstDir) {
  const skip = new Set(['.git', '__pycache__', '.DS_Store', 'node_modules']);
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (skip.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) {
        walk(src, dst);
      } else if (entry.isFile()) {
        const tmp = `${dst}.${process.pid}.tmp`;
        try {
          fs.copyFileSync(src, tmp);
          fs.renameSync(tmp, dst);
        } catch {
          try { fs.rmSync(tmp, { force: true }); } catch {}
          fs.copyFileSync(src, dst);
        }
      }
    }
  };
  walk(srcDir, dstDir);
}

function main() {
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) {
    if (!['--dry-run', '--uninstall'].includes(flag)) {
      throw new Error(`未知参数 / Unknown option: ${flag}`);
    }
  }
  const dryRun = flags.has('--dry-run');
  const uninstall = flags.has('--uninstall');
  const windows = process.platform === 'win32';
  let root = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(root, 'plugin.json'))) {
    const parent = path.dirname(root);
    if (parent === root) throw new Error('未找到插件根目录 / plugin.json not found');
    root = parent;
  }
  root = fs.realpathSync(root);
  const configDir = path.resolve(process.env.GEMINI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config'));
  const target = path.join(configDir, 'plugins', 'agy-codex-bridge');
  const marker = '.agy-codex-bridge-install.json';
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  // Resolve parent aliases even when the destination has not been created yet.
  // A destination link is unlinked only, so compare its location, not its referent.
  let ancestor = existing?.isSymbolicLink() ? path.dirname(target) : target;
  const suffix = existing?.isSymbolicLink() ? [path.basename(target)] : [];
  while (!fs.existsSync(ancestor)) {
    suffix.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  const realTarget = path.join(fs.realpathSync(ancestor), ...suffix);
  if (root === realTarget || root.startsWith(realTarget + path.sep)) {
    throw new Error('目标目录包含源仓库，请更换 GEMINI_CONFIG_DIR / Target contains source repository');
  }
  if (windows && realTarget.startsWith(root + path.sep)) {
    throw new Error('复制目标不能位于源仓库内 / Copy target must be outside source repository');
  }
  if (existing && !existing.isSymbolicLink()) {
    const owned = existing.isDirectory()
      && fs.existsSync(path.join(target, marker))
      && JSON.parse(fs.readFileSync(path.join(target, marker), 'utf8')).installer === 'agy-codex-bridge';
    if (!owned) throw new Error(`保留已有目录，请先移走 / Existing path preserved; move it first: ${target}`);
  }
  console.log(`插件源 / Source: ${root}`);
  console.log(`安装位置 / Destination: ${target}`);
  if (dryRun) {
    console.log(uninstall
      ? '预演：移除插件链接或安装副本 / Dry run: remove plugin link or managed copy'
      : `预演：${windows ? '复制插件（共用根 mcp_config.json）' : '创建或更新软链'} / Dry run: ${windows ? 'copy plugin (shared root mcp_config.json)' : 'create or update symlink'}`);
    if (!uninstall) console.log('预演：运行 doctor --json / Dry run: run Python environment checks');
    return;
  }
  if (uninstall) {
    if (existing) {
      if (existing.isSymbolicLink()) fs.unlinkSync(target);
      else fs.rmSync(target, { recursive: true });
    }
    console.log('卸载完成 / Uninstalled');
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (windows) {
    // Stage outside plugins/ on the same volume so Antigravity never observes a half-copied plugin directory.
    const stamp = `${process.pid}-${Date.now()}`;
    const staging = path.join(configDir, `.agy-codex-bridge-staging-${stamp}`);
    const backup = path.join(configDir, `.agy-codex-bridge-old-${stamp}`);
    try {
      fs.cpSync(root, staging, {
        recursive: true,
        filter: (source) => !['.git', '__pycache__', '.DS_Store', 'node_modules'].includes(path.basename(source)) && !source.endsWith('.pyc'),
      });
      fs.writeFileSync(path.join(staging, marker), JSON.stringify({ installer: 'agy-codex-bridge', source: root }) + '\n');
      if (!existing) {
        fs.renameSync(staging, target);
      } else if (existing.isSymbolicLink()) {
        fs.unlinkSync(target);
        fs.renameSync(staging, target);
      } else {
        let swapped = false;
        try {
          fs.renameSync(target, backup);
          try {
            fs.renameSync(staging, target);
            swapped = true;
          } catch (swapErr) {
            try { fs.renameSync(backup, target); } catch {}
            throw swapErr;
          }
        } catch (lockErr) {
          // If a running MCP process holds target as its cwd on Windows, overlay files atomically in place.
          if (!swapped && ['EPERM', 'EBUSY', 'EACCES'].includes(lockErr?.code)) {
            copyPluginFiles(staging, target);
          } else {
            throw lockErr;
          }
        }
      }
    } finally {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(backup, { recursive: true, force: true }); } catch {}
    }
  } else {
    if (existing) {
      if (existing.isSymbolicLink()) fs.unlinkSync(target);
      else fs.rmSync(target, { recursive: true });
    }
    fs.symlinkSync(root, target, 'dir');
  }
  console.log('安装完成 / Installed');

  const script = path.join(target, 'skills', 'agy-codex-bridge', 'scripts', 'codex_ctl.py');
  const py = resolvePythonCommand(windows);
  const doctor = py
    ? spawnSync(py.cmd, [...py.prefixArgs, script, 'doctor', '--json'], {
        encoding: 'utf8', timeout: 30000, windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      })
    : { error: new Error('Python 3.9+ not found (checked PYTHON_BIN, python, py -3, python3)'), status: 1, stdout: '', stderr: '' };
  if (doctor.error || doctor.status !== 0) {
    console.log(`安装检查未完成 / Environment check could not run: ${doctor.error?.message || doctor.stderr.trim()}`);
    console.log('请安装 Python 3.9+（或设置 PYTHON_BIN）后运行 / Install Python 3.9+ (or set PYTHON_BIN) and run:');
    console.log(windows ? `& python "${script}" doctor --json` : `python3 "${script}" doctor --json`);
    return;
  }
  const report = JSON.parse(doctor.stdout);
  console.log(report.ok ? '安装检查通过 / All checks passed' : '安装检查：环境待完善 / Environment setup needed');
  for (const check of report.checks) {
    console.log(`${check.ok ? '✓ PASS' : '✗ FAIL'} ${check.name}: ${check.detail}`);
    if (!check.ok) console.log(`  修复建议 / Fix: ${check.fix_hint}`);
  }
}

try {
  main();
} catch (error) {
  console.error(`安装失败 / Installation failed: ${error.message}`);
  process.exitCode = 1;
}
