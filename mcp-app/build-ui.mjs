import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "dist");
fs.mkdirSync(outDir, { recursive: true });
const pluginManifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "plugin.json"), "utf8"));
const appVersion = typeof pluginManifest.version === "string" ? pluginManifest.version : "0.0.0";

const jsResult = await esbuild.build({
  entryPoints: [path.join(__dirname, "ui", "main.tsx")],
  bundle: true,
  format: "esm",
  jsx: "automatic",
  minify: true,
  write: false,
  target: ["es2022"],
  define: {
    "process.env.NODE_ENV": '"production"',
    __APP_VERSION__: JSON.stringify(appVersion),
  },
});

const jsCode = jsResult.outputFiles[0].text;
const glisseCss = fs.readFileSync(path.join(__dirname, "node_modules", "glisse", "dist", "styles.css"), "utf8");
const appCss = fs.readFileSync(path.join(__dirname, "ui", "style.css"), "utf8");

const html = `<!doctype html>
<html lang="zh-CN" data-glisse-refraction="off">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Codex Tasks</title>
  <style id="glisse-styles">${glisseCss}</style>
  <style>${appCss}</style>
</head>
<body>
  <div id="root">
    <div class="boot-preload" role="status" aria-label="Loading Codex Tasks">
      <div class="boot-emblem" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3"></rect>
          <path d="M5.2 6.2 7 8 5.2 9.8M8.3 9.8h2.5"></path>
        </svg>
      </div>
      <div class="boot-title">Codex Tasks</div>
      <div class="boot-bar" aria-hidden="true"><span></span></div>
    </div>
  </div>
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
