#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, "plugin.json"))) {
  const parent = path.dirname(root);
  if (parent === root) throw new Error("Cannot locate plugin.json above the launcher");
  root = parent;
}
const bundled = path.join(root, "mcp-app", "dist", "server.mjs");
const entry = fs.existsSync(bundled) ? bundled : path.join(root, "mcp-app", "server.mjs");
const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), ".codex") },
});
child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
child.on("exit", (code, signal) => { process.exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1); });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
