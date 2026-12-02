#!/usr/bin/env node
// Cross-platform installer; requires only Node.js standard library modules.
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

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
  const target = path.join(configDir, 'plugins', 'codex-bridge');
  const marker = '.codex-bridge-install.json';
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
      && JSON.parse(fs.readFileSync(path.join(target, marker), 'utf8')).installer === 'codex-bridge';
    if (!owned) throw new Error(`保留已有目录，请先移走 / Existing path preserved; move it first: ${target}`);
  }
  console.log(`插件源 / Source: ${root}`);
  console.log(`安装位置 / Destination: ${target}`);
  if (dryRun) {
    console.log(uninstall
      ? '预演：移除插件链接或安装副本 / Dry run: remove plugin link or managed copy'
      : `预演：${windows ? '复制插件并使用 Windows MCP 配置' : '创建或更新软链'} / Dry run: ${windows ? 'copy plugin and select Windows MCP config' : 'create or update symlink'}`);
    if (!uninstall) console.log('预演：运行 doctor --json / Dry run: run Python environment checks');
    return;
  }
  if (existing) {
    if (existing.isSymbolicLink()) fs.unlinkSync(target);
    else fs.rmSync(target, { recursive: true });
  }
  if (uninstall) {
    console.log('卸载完成 / Uninstalled');
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (windows) {
    fs.cpSync(root, target, {
      recursive: true,
      filter: (source) => !['.git', '__pycache__', '.DS_Store'].includes(path.basename(source)) && !source.endsWith('.pyc'),
    });
    fs.copyFileSync(path.join(target, 'mcp_config.windows.json'), path.join(target, 'mcp_config.json'));
    fs.rmSync(path.join(target, 'mcp_config.windows.json'));
    fs.writeFileSync(path.join(target, marker), JSON.stringify({ installer: 'codex-bridge', source: root }) + '\n');
  } else {
    fs.symlinkSync(root, target, 'dir');
  }
  console.log('安装完成 / Installed');

  const script = path.join(target, 'skills', 'codex-bridge', 'scripts', 'codex_ctl.py');
  let doctor;
  for (const python of windows ? ['python3', 'python'] : ['python3']) {
    doctor = spawnSync(python, [script, 'doctor', '--json'], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (!doctor.error && doctor.status === 0) break;
  }
  if (doctor.error || doctor.status !== 0) {
    console.log(`安装检查未完成 / Environment check could not run: ${doctor.error?.message || doctor.stderr.trim()}`);
    console.log('请安装 Python 3.9+ 后运行 / Install Python 3.9+ and run:');
    console.log(`python${windows ? '' : '3'} "${script}" doctor --json`);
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
