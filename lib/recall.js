/**
 * Layer 2 · recall — the local variant of Claude Code's `findRelevantMemories`.
 *
 * At the first step of a user turn: scan every .md under the memory root
 * (up to 200, newest first), build a manifest from frontmatter descriptions,
 * ask a small side-query model to pick up to 5 "definitely useful" files,
 * then attach the picked files plus a relevant snippet (BM25) as one
 * context message.
 *
 * Prefetch is non-blocking: a promise is started at step 1 and the next
 * pre-step collects it if it has settled (otherwise it skips this turn).
 *
 * Two anti-noise rules, taken from Claude's instructions:
 *   1. When unsure, do not pick.
 *   2. Do not pick usage docs for a tool; do pick its warnings and pitfalls.
 */

import fs from "node:fs";
import path from "node:path";
import { dshHome } from "./config.js";

export const MAX_SCAN = 200;
export const MAX_PICK = 5;

const isSkipped = (name) => /\.bak/i.test(name) || /^\s*_/.test(path.basename(name));

/** Recursively scan .md files under the memory root, newest first. */
export function scanMemory(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      if (!e.name.toLowerCase().endsWith(".md")) continue;
      if (isSkipped(e.name)) continue;
      try {
        const st = fs.statSync(p);
        out.push({ file: p, name: e.name, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
  };
  walk(root);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_SCAN);
}

/** frontmatter description, or the first heading, or the first line. */
export function readDescription(file, name) {
  try {
    const t = fs.readFileSync(file, "utf8").slice(0, 4000);
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(t);
    if (m) {
      const d = /\bdescription\s*:\s*(.+)/.exec(m[1]);
      if (d) return d[1].trim().replace(/^["']|["']$/g, "").slice(0, 200);
    }
    const line = t.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"));
    const heading = t.split(/\r?\n/).find((l) => l.startsWith("#"));
    if (heading) return heading.replace(/^#+\s*/, "").trim().slice(0, 120);
    if (line) return line.trim().slice(0, 120);
  } catch {}
  return name.replace(/\.md$/i, "");
}

/** A plain text preview of the file (frontmatter and headings removed). */
export function textPreview(file, width = 160) {
  try {
    let t = fs.readFileSync(file, "utf8");
    t = t.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const lines = t.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !/^#+\s/.test(s));
    let text = lines.join(" ").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
    if (text.length > width) text = text.slice(0, width).replace(/\s+\S*$/, "") + "…";
    return text;
  } catch {
    return "";
  }
}

/**
 * Relevant snippet: score paragraphs of this file with BM25 against the
 * user's words and return the best paragraph, cut around the hit.
 *
 * Tokens = CJK 2–4 character n-grams + latin/digit words; tf saturation
 * k1=1.2, length normalisation b=0.75, plus IDF. Local only, no model call.
 * If nothing matches, fall back to textPreview().
 */
const STOP_WORDS = new Set(["什么", "这个", "那个", "我们", "你们", "然后", "一个", "一下", "是不是", "可以", "怎么", "为什么", "因为", "所以", "但是", "如果", "就是", "没有", "还是", "这些", "那些", "现在", "其实", "不是"]);

function tokenize(text) {
  const t = String(text || "").toLowerCase();
  const out = new Map();
  const add = (s) => {
    if (s.length >= 2 && !STOP_WORDS.has(s)) out.set(s, Math.max(out.get(s) || 0, Math.min(4, s.length)));
  };
  for (const m of t.matchAll(/[a-z0-9_]{2,}/g)) add(m[0]);
  for (const seq of t.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let n = 2; n <= 4; n++) for (let i = 0; i + n <= seq.length; i++) add(seq.slice(i, i + n));
  }
  return [...out.entries()].map(([s, w]) => ({ s, w }));
}

export function relevantSnippet(file, userText = "", width = 160) {
  try {
    let t = fs.readFileSync(file, "utf8");
    t = t.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    if (!userText || !String(userText).trim()) return textPreview(file, width);
    const terms = tokenize(userText);
    const blocks = t.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    if (!blocks.length) return textPreview(file, width);
    const sentences = blocks.map((b) => b.replace(/\s+/g, " ").replace(/\*\*/g, ""));
    const N = sentences.length;
    const avgLen = sentences.reduce((a, b) => a + b.length, 0) / Math.max(1, N);
    const k1 = 1.2, b = 0.75;
    const vocab = terms.map((x) => {
      const df = sentences.reduce((a, s) => a + (s.includes(x.s) ? 1 : 0), 0);
      return { ...x, idf: Math.log(1 + (N - df + 0.5) / (df + 0.5)) };
    });
    let best = null, bestScore = -1, bestTerm = "";
    for (const s of sentences) {
      let score = 0, term = "", termScore = 0;
      for (const { s: tok, w, idf } of vocab) {
        const n = s.split(tok).length - 1;
        if (!n) continue;
        const contribution = w * idf * (n * (k1 + 1)) / (n + k1 * (1 - b + b * s.length / Math.max(1, avgLen)));
        score += contribution;
        if (contribution > 0 && (term === "" || contribution > termScore)) { term = tok; termScore = contribution; }
      }
      if (score > bestScore) { bestScore = score; best = s; bestTerm = term; }
    }
    if (!best || bestScore <= 0) return textPreview(file, width);
    if (best.length <= width) return best;
    const at = bestTerm ? Math.max(0, best.indexOf(bestTerm)) : 0;
    let start = Math.max(0, at - Math.floor(width / 3));
    if (start + width > best.length) start = best.length - width;
    return (start > 0 ? "…" : "") + best.slice(start, start + width).trim() + (start + width < best.length ? "…" : "");
  } catch {
    return "";
  }
}

/** A diary page's description is often just a date. Use its "###" headings as hints. */
export function sectionHints(file) {
  try {
    const t = fs.readFileSync(file, "utf8");
    const names = [...t.matchAll(/^###\s+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 6);
    return names.join(" / ").slice(0, 240);
  } catch {
    return "";
  }
}

/** mtime -> "today" / "yesterday" / "N days ago" */
export function daysAgo(mtimeMs, now = Date.now()) {
  const d = Math.floor((now - mtimeMs) / 86400000);
  if (d <= 0) return "today";
  if (d === 1) return "yesterday";
  return `${d} days ago`;
}

/** Path relative to the memory root (short, for the manifest). */
export function shortPath(file, root) {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith("..") ? rel.split(path.sep).join("/") : String(file).replace(/^[\\/]+/, "");
}

/** Build the one-line-per-file manifest. */
export function buildManifest(items, root, now = Date.now()) {
  const lines = [];
  for (const x of items) {
    const p = x.file.replace(/\\/g, "/").toLowerCase();
    const isJournal = p.includes("/journal/") || p.includes("/worklog/");
    const kind = p.includes("/worklog/") ? "worklog"
      : p.includes("/journal/") ? "journal"
      : p.includes("/wiki/") ? "wiki"
      : p.includes("/events/") ? "event"
      : p.includes("/work/") ? "work"
      : "memory";
    const desc = isJournal ? sectionHints(x.file) || readDescription(x.file, x.name) : readDescription(x.file, x.name);
    lines.push(`- ${shortPath(x.file, root)} | ${kind} | ${daysAgo(x.mtime, now)} | ${desc}`);
  }
  return lines.join("\n");
}

/** The selection prompt (a compact version of findRelevantMemories' rules). */
export function selectionPrompt(manifestText, userText) {
  return [
    "你在帮一个助手从它的记忆文件清单里挑出「这一轮可能有用的」文件。",
    "",
    "规则：",
    "1. 只能从下面的清单里挑，**最多 5 个**。",
    "2. 拿不准就不要选（宁缺毋滥）。",
    "3. 如果用户最近在用的某个工具，其记忆只是该工具的使用文档——不要选；但关于该工具的**警告、坑点**仍然要选。",
    "4. 用 pick_memory_files 工具回答（files: 路径数组，最多 5 个）——路径照清单里「- 」后面那一串抄，一字不差（相对 memoryRoot）。没法用工具时就只输出 JSON：{\"files\": [\"路径\", ...]}。",
    "",
    "【用户这一轮说的话】",
    String(userText || "").slice(0, 2000),
    "",
    "【记忆文件清单】（按修改时间倒序，最多 200 条）",
    manifestText,
  ].join("\n");
}

/** "Searching past context" section (after Claude's searching-past-context section). */
export function searchingPastPrompt(root) {
  const sessions = path.join(dshHome(), "sessions");
  return [
    "## 找过去的上下文（Searching past context）",
    "",
    "找过去的上下文时：",
    "1. 先搜记忆目录里的 *.md：",
    "   grep -rn \"\" \"" + root + "\" --include=\"*.md\"",
    "2. 还找不到，再搜项目转录（最后手段——文件大、慢）：",
    "   grep -rn \"\" \"" + sessions + "\" --include=\"*.jsonl.zstd\"",
    "用窄的词搜（报错信息、文件路径、函数名），别用宽泛的词。",
  ].join("\n");
}

/** "Before recommending from memory" section (after Claude's TRUSTING_RECALL_SECTION). */
export function trustingRecallPrompt() {
  return [
    "## 从记忆里推荐之前（Before recommending from memory）",
    "",
    "记忆里点名的一个函数、文件或 flag，只是写那条记忆的时候存在过——可能已经改名、删了，或根本没合进去。要照它推荐之前：",
    "- 记忆提到文件路径：先确认那个文件还在。",
    "- 记忆提到函数或 flag：先 grep 它。",
    "- 用户要照你的推荐去做（不只是问历史）：先验证。",
    "",
    "「记忆说 X 存在」不等于「X 现在存在」。",
    "",
    "记忆里写的仓库状态（活动日志、架构快照）是冻在时间里的。用户问「最近 / 现在」的状态，优先看 git log 或直接读代码，别信快照。",
  ].join("\n");
}

/**
 * Parse the model's JSON / tool-call arguments, filter to valid paths, and
 * return at most MAX_PICK citations: { file, quote }.
 * `quote` is a BM25 snippet cut from the original file by code.
 */
export function filterResult(raw, validPaths, root, userText = "") {
  const tryParse = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const text = String(raw ?? "");
  let j = null;
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (m) j = tryParse(m[1].trim());
  if (j === null) j = tryParse(text.trim());
  if (j === null) {
    const a = text.indexOf("{"), b = text.lastIndexOf("}");
    if (a >= 0 && b > a) j = tryParse(text.slice(a, b + 1));
  }
  if (j === null) return [];
  const list = Array.isArray(j?.files) ? j.files : Array.isArray(j) ? j : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const isString = typeof item === "string";
    const file = String(isString ? item : (item && (item.file ?? item.path)) ?? "").trim();
    if (!validPaths.has(file) || seen.has(file)) continue;
    seen.add(file);
    const full = path.isAbsolute(file) ? file : path.join(root, file);
    out.push({ file, quote: relevantSnippet(full, userText) });
    if (out.length >= MAX_PICK) break;
  }
  return out;
}
