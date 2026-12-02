import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "dist");
fs.mkdirSync(outDir, { recursive: true });

const jsResult = await esbuild.build({
  entryPoints: [path.join(__dirname, "ui", "main.ts")],
  bundle: true,
  format: "esm",
  minify: true,
  write: false,
  target: ["es2022"],
});

const jsCode = jsResult.outputFiles[0].text;
const cssCode = fs.readFileSync(path.join(__dirname, "ui", "style.css"), "utf8");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Codex Tasks</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="root"></div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

const outFile = path.join(outDir, "board.html");
fs.writeFileSync(outFile, html, "utf8");
console.log(`Built ${outFile} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);

const serverFile = path.join(outDir, "server.mjs");
await esbuild.build({
  entryPoints: [path.join(__dirname, "server.mjs")],
  outfile: serverFile,
  platform: "node",
  format: "esm",
  bundle: true,
  external: ["node:*"],
  target: ["node20"],
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
console.log(`Built ${serverFile} (${(fs.statSync(serverFile).size / 1024).toFixed(1)} KB)`);
