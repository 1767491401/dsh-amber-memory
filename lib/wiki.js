/**
 * Layer 3 · the wiki ("acquaintance" pages) — a small linked knowledge book.
 *
 * One topic per .md file; the file name is the page title and [[links]] join
 * pages. `index.md` is a hand-curated table of contents (<= 3000 chars) that
 * is injected at session start. `引用：` lines carry a verbatim quote plus
 * the file it came from; a quote that no longer matches its source is stale.
 *
 * This module is the read side: relations, links, index text, gaps.
 * Writing pages happens by hand (or during dreaming).
 */

import fs from "node:fs";
import path from "node:path";
import { defaultMemoryRoot } from "./config.js";

export const WIKI_DIR = "wiki";
export const INDEX_PAGE = "index";
export const MAX_INDEX_CHARS = 3000;

const key = (t) => String(t || "").trim().toLowerCase();
const isIndex = (page) => key(page.title) === key(INDEX_PAGE);
const sort = (a) => [...a].sort((x, y) => String(x).localeCompare(String(y), "zh"));

const CITATION_RE = /^\s*引用[：:]\s*`([^`\r\n]+)`\s*「(.*)」\s*$/;

/** W3C-style text normalisation used for quote comparison. */
const normalizeQuote = (s) => String(s || "")
  .normalize("NFKC")
  .replace(/\*\*/g, "")
  .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
  .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
  .replace(/[\u2010-\u2015\u2212]/g, "-")
  .replace(/\s+/g, "")
  .toLowerCase();

/** How many times the quote occurs in the text (0 = stale, >1 = ambiguous). */
export function citationCount(text, quote) {
  const hay = normalizeQuote(text), needle = normalizeQuote(quote);
  if (!needle) return 0;
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) >= 0) {
    n++;
    i += needle.length;
  }
  return n;
}

/** W3C TextQuoteSelector-style prefix/suffix context (code only, not shown to the model). */
export function citationContext(text, quote, width = 16) {
  const src = String(text || ""), q = String(quote || "").trim();
  const out = [];
  if (!q) return out;
  let i = 0;
  while ((i = src.indexOf(q, i)) >= 0) {
    const before = Array.from(src.slice(0, i)).slice(-width).join("");
    const after = Array.from(src.slice(i + q.length)).slice(0, width).join("");
    out.push({ before, after });
    i += q.length;
  }
  return out;
}

/** Extract `引用：` lines from a page -> [{ path, quote, line }] (1-based). */
export function extractCitations(content) {
  const out = [];
  const lines = String(content || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(CITATION_RE);
    if (m && m[1].trim() && m[2].trim()) out.push({ path: m[1].trim(), quote: m[2].trim(), line: i + 1 });
  }
  return out;
}

/** A page's stale citations -> [{ path, quote, line, reason }]. */
export function staleCitations(page, root) {
  const out = [];
  const base = root || (page && page.path ? path.dirname(path.dirname(page.path)) : undefined);
  if (!base) return out;
  for (const q of extractCitations(page.content)) {
    const p = path.isAbsolute(q.path) ? q.path : path.join(base, q.path);
    let text;
    try {
      text = fs.readFileSync(p, "utf8");
    } catch {
      out.push({ ...q, reason: "file not found" });
      continue;
    }
    if (citationCount(text, q.quote) === 0) out.push({ ...q, reason: "source changed" });
  }
  return out;
}

/** Normalise a page name: strip [[ ]], .md/.txt, trim, lowercase. */
export function pageKey(t) {
  return String(t ?? "").trim().replace(/^\[\[/, "").replace(/\]\]$/, "").replace(/\.(md|txt)$/i, "").trim().toLowerCase();
}

export function findPage(all, title) {
  const k = pageKey(title);
  if (!k) return undefined;
  return all.find((p) => pageKey(p.title) === k);
}

/** Near title suggestions (substring match; otherwise most recently modified). */
export function nearTitles(all, title, count = 8) {
  const w = pageKey(title);
  const contains = all.filter((p) => {
    const n = pageKey(p.title);
    return n.includes(w) || w.includes(n);
  });
  const pool = contains.length ? contains : [...all].sort((a, b) => b.mtime - a.mtime);
  return pool.slice(0, count).map((p) => p.title);
}

/** Read all wiki pages -> [{ title, path, content, mtime }]. */
export function readAllPages(root = defaultMemoryRoot()) {
  const dir = path.join(root, WIKI_DIR);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith(".md")) continue;
    if (/\.bak/i.test(e.name) || /^_/.test(e.name)) continue;
    const p = path.join(dir, e.name);
    try {
      const st = fs.statSync(p);
      out.push({ title: e.name.replace(/\.md$/i, ""), path: p, content: fs.readFileSync(p, "utf8"), mtime: st.mtimeMs });
    } catch {}
  }
  return out;
}

/** Extract [[link]] titles from a page (deduped). */
export function extractLinks(content) {
  const out = [];
  for (const m of String(content || "").matchAll(/\[\[([^\[\]\n]+?)\]\]/g)) {
    const t = m[1].trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** A page's relations: links / linkedFrom / missing / staleRefs. */
export function pageRelations(page, all) {
  const titles = new Set(all.map((x) => key(x.title)));
  const links = sort(extractLinks(page.content));
  const linkedFrom = sort(all
    .filter((o) => o !== page && !isIndex(o) && extractLinks(o.content).some((t) => key(t) === key(page.title)))
    .map((o) => o.title));
  const missing = sort(links.filter((t) => !titles.has(key(t))));
  const stale = staleCitations(page);
  const perKind = 20;
  const more = {};
  for (const [k, a] of [["links", links], ["linkedFrom", linkedFrom], ["missing", missing]]) {
    if (a.length > perKind) more[k] = a.length - perKind;
  }
  return {
    links: links.slice(0, perKind),
    linkedFrom: linkedFrom.slice(0, perKind),
    missing: missing.slice(0, perKind),
    ...(stale.length ? { staleRefs: stale.slice(0, 5).map((q) => q.path) } : {}),
    ...(Object.keys(more).length ? { more } : {}),
  };
}

/** The text injected at session start: index.md (up to 3000 chars) or a page list. */
export function indexText(all, root) {
  const index = all.find(isIndex)?.content.trim();
  const head = `【我写过的 wiki】页面在 ${path.join(root, WIKI_DIR)}，一个主题一个文件，页和页用 [[标题]] 互相链接。想看哪一页，用 memory_read(page=「页名」)；想查哪一页提到过某件事，用 memory_read(keyword=…)。`;
  if (index) {
    const cut = index.length > MAX_INDEX_CHARS ? index.slice(0, MAX_INDEX_CHARS) : index;
    const rest = index.length > MAX_INDEX_CHARS ? `\n（目录后面还有 ${index.length - MAX_INDEX_CHARS} 字没读进来，要看全就读 index.md。）` : "";
    return `${head}\n下面是我自己整理的目录：\n<index.md>\n${cut}\n</index.md>${rest}`;
  }
  const others = all.filter((x) => !isIndex(x)).sort((a, b) => b.mtime - a.mtime);
  if (!others.length) return undefined;
  const lines = [];
  let used = 0;
  for (const x of others) {
    const line = `- [[${x.title}]]`;
    const n = Array.from(line).length + (lines.length ? 1 : 0);
    if (used + n > MAX_INDEX_CHARS) break;
    lines.push(line);
    used += n;
  }
  const cut = lines.length < others.length ? `\n（只列出最近改过的 ${lines.length} 页，共 ${others.length} 页，其余用 memory_read 翻。）` : "";
  return `${head}\n还没有整理目录（每晚回顾时可以写 index.md），这些是我写过的页，最近改过的在前：\n${lines.join("\n")}${cut}`;
}

/** Problems worth fixing during the nightly pass: broken links, unindexed pages, stale quotes. */
export function wikiGaps(all) {
  const titles = new Set(all.map((x) => key(x.title)));
  const broken = [];
  for (const page of all) for (const t of extractLinks(page.content)) if (!titles.has(key(t))) broken.push(`${page.title} → ${t}`);
  const index = all.find(isIndex)?.content.toLowerCase() ?? "";
  const notIndexed = all.filter((x) => !isIndex(x) && !index.includes(key(x.title))).map((x) => x.title);
  const stale = all.filter((x) => staleCitations(x).length).map((x) => x.title);
  const parts = [];
  if (broken.length) parts.push(`${broken.length} 处 [[链接]] 指向还没有的页：${broken.slice(0, 5).join("、")}（可以改指已有页、去掉无用链接，值得单独记的再建页）`);
  if (notIndexed.length) parts.push(index ? `${notIndexed.length} 页还不在 index.md 里：${notIndexed.slice(0, 5).join("、")}` : `有 ${notIndexed.length} 页，还没有 index.md`);
  if (stale.length) parts.push(`${stale.length} 页里有「引用：」指向的原文已经改过：${stale.slice(0, 5).join("、")}`);
  return parts.length ? "wiki 页的情况：" + parts.join("；") + "。整理 wiki 时顺手处理。" : undefined;
}

/** Write a page (new or overwrite). Returns { ok, path, bytes }. */
export function writePage(title, content, root = defaultMemoryRoot()) {
  const dir = path.join(root, WIKI_DIR);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const name = String(title).replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 80) || "untitled";
    const p = path.join(dir, name + ".md");
    fs.writeFileSync(p, String(content ?? ""), "utf8");
    return { ok: true, path: p, bytes: Buffer.byteLength(String(content ?? ""), "utf8") };
  } catch (e) {
    return { ok: false, path: "", reason: String(e && e.message || e) };
  }
}
