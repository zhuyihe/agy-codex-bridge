import { marked } from "marked";
import { t } from "./i18n";

marked.setOptions({
  gfm: true,
  breaks: true,
});

const ALLOWED_TAGS = new Set([
  "P", "BR", "H1", "H2", "H3", "H4", "H5", "H6",
  "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "CODE",
  "TABLE", "THEAD", "TBODY", "TR", "TH", "TD",
  "STRONG", "B", "EM", "I", "DEL", "S", "HR", "A", "SPAN", "DIV",
]);

function isSafeHref(href: string): boolean {
  const raw = href.trim();
  if (!raw || /[\x00-\x1f]/.test(raw)) return false;
  const lower = raw.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    return true;
  }
  if (lower.startsWith("file://")) {
    try {
      const u = new URL(raw);
      return u.protocol === "file:" && (!u.hostname || u.hostname.toLowerCase() === "localhost");
    } catch {
      return false;
    }
  }
  if (raw.startsWith("//") || raw.startsWith("#")) return false;
  if (raw.startsWith("/")) {
    return !raw.startsWith("/\\");
  }
  if (/^[A-Za-z]:[\\/]/.test(raw)) return true;
  if (raw.includes(":")) return false;
  const segments = raw.replace(/\\/g, "/").split("/");
  if (segments.some((seg) => seg === ".." || seg.toLowerCase() === "%2e%2e")) return false;
  return true;
}

function sanitizeNode(node: Node): void {
  const children = Array.from(node.childNodes);
  for (const child of children) {
    if (child.nodeType === Node.COMMENT_NODE) {
      child.remove();
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    if (!ALLOWED_TAGS.has(el.tagName)) {
      if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "IFRAME" || el.tagName === "OBJECT") {
        el.remove();
      } else {
        const text = document.createTextNode(el.textContent || "");
        el.replaceWith(text);
      }
      continue;
    }
    let mdHref: string | null = null;
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === "href" && el.tagName === "A") {
        if (isSafeHref(attr.value)) {
          mdHref = attr.value.trim();
        }
        el.removeAttribute(attr.name);
      } else if (name === "class" && el.tagName === "CODE" && /^language-[a-z0-9_+-]+$/i.test(attr.value)) {
        // Keep safe language-* class on fenced code blocks
      } else {
        el.removeAttribute(attr.name);
      }
    }
    if (mdHref !== null) {
      el.setAttribute("data-md-href", mdHref);
      el.setAttribute("role", "link");
      el.setAttribute("tabindex", "0");
    }
    sanitizeNode(el);
  }
}

export function renderSafeMarkdown(raw: string, copyLabel = t("code.copy")): string {
  if (!raw) return "";
  const html = marked.parse(raw, { async: false }) as string;
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  sanitizeNode(tpl.content);

  // Wrap tables for horizontal scrolling
  tpl.content.querySelectorAll("table").forEach((tbl) => {
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    tbl.parentNode?.insertBefore(wrap, tbl);
    wrap.appendChild(tbl);
  });

  // Add language header + copy button to fenced code blocks
  tpl.content.querySelectorAll("pre").forEach((pre) => {
    const code = pre.querySelector("code");
    const langMatch = code?.className.match(/language-([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1] : "";
    const wrap = document.createElement("div");
    wrap.className = "md-code-wrap";
    const bar = document.createElement("div");
    bar.className = "md-code-bar";
    const label = document.createElement("span");
    label.textContent = lang || "code";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "md-copy-btn";
    copyBtn.textContent = copyLabel;
    bar.append(label, copyBtn);
    pre.parentNode?.insertBefore(wrap, pre);
    wrap.append(bar, pre);
  });

  return tpl.innerHTML;
}
