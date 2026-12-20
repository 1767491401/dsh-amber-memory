/**
 * memory_read — the read-side tool for the memory folder.
 *
 * Three ways to use it:
 *   - date    -> read that day's journal (+ events)
 *   - keyword -> search journal / events / wiki / work
 *   - page    -> open a wiki page with its links, backlinks, missing links
 *   - nothing -> the index (which days, how many wiki pages)
 *
 * Keyword hits are numbered [1][2]...; call memory_read(keyword=same, item=N)
 * to read that hit in full.
 */

import fs from "node:fs";
import path from "node:path";
import { readAllPages, findPage, nearTitles, pageRelations, staleCitations } from "./wiki.js";
import { defaultMemoryRoot } from "./config.js";

export const TOOL_NAME = "memory_read";

/** Pull a session id out of whatever exec shape the host hands us. */
function sessionIdOf(exec) {
  const get = (o, k) => { try { const v = o && o[k]; return v == null ? "" : String(v).trim(); } catch { return ""; } };
  const candidates = [
    get(exec?.agent, "id"), get(exec?.agent?.session, "id"), get(exec?.agent, "sessionId"),
    get(exec, "agentId"), get(exec, "sessionId"), get(exec?.session, "id"),
    get(exec?.runContext?.agent, "id"), get(exec?.context?.agent, "id"), get(exec, "id"),
  ];
  for (const c of candidates) if (c) return c;
  return "";
}

/** Recursively list .md files (skip .bak and _-prefixed). */
function listFiles(root) {
  const out = [];
  const walk = (d) => {
    let es;
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.toLowerCase().endsWith(".md")) continue;
      if (/\.bak/i.test(e.name) || /^_/.test(e.name)) continue;
      out.push(p);
    }
  };
  walk(root);
  return out;
}

/** Keyword split: whitespace separated, deduped, at most 5. */
function termsOf(word) {
  return [...new Set(String(word).split(/\s+/u).filter(Boolean))].slice(0, 5);
}

/** A hit line, clipped around the first match. */
function clipLine(line, terms, width = 160) {
  const s = String(line || "").replace(/\r$/, "");
  if (s.length <= width) return s;
  let at = -1;
  for (const t of terms) { const i = s.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const start = Math.max(0, (at < 0 ? 0 : at) - 40);
  return (start > 0 ? "…" : "") + s.slice(start, start + width) + (start + width < s.length ? "…" : "");
}

/** Up to `limit` matching lines, numbered; if only the title matched, use the first non-empty line. */
function hitLines(text, terms, limit = 5) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    if (terms.some((t) => lines[i].includes(t))) out.push({ line: i + 1, text: clipLine(lines[i], terms) });
  }
  if (!out.length) {
    for (let i = 0; i < lines.length; i++) if (lines[i].trim()) { out.push({ line: i + 1, text: clipLine(lines[i].trim(), terms) }); break; }
  }
  return out;
}

/**
 * Register the memory_read tool.
 * @param ctx
 * @param {{memoryRoot?: string}} config
 */
export function register(ctx, config = {}) {
  const root = config.memoryRoot || defaultMemoryRoot();
  try {
    const tools = typeof ctx.get === "function" ? ctx.get("tools") : undefined;
    if (!tools || typeof tools.register !== "function") return;

    tools.register({
      name: TOOL_NAME,
      description:
        "读记忆：给 date 看那天的日记；给 keyword 在日记/事件/wiki 里找；给 page 打开 wiki 页；什么都不给就给索引。想不起某件事时用它，别猜。" +
        "给 keyword 时，命中列表里每条前的 [1][2]… 是条号：想读那一条，就再调 memory_read(keyword=同一个词, item=N)。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          date: { type: "string", description: "YYYY-MM-DD（也认 12-19 这种）" },
          page: { type: "string", description: "wiki 页的页名（[[ ]] 里的字）——打开那一页，附带 链接 / 被链 / 缺页 / 引用过期（带行号）" },
          keyword: { type: "string", description: "要搜的词" },
          item: { type: "number", description: "上一次 memory_read(keyword=) 命中列表里的 [N] 号（1 起）——读那一条的全文" },
          maxChars: { type: "number", description: "最多返回多少字，默认 4000" },
        },
      },
      output: {
        schema: { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" }, text: { type: "string" } } },
        render(_a, v) { return [{ type: "text", text: String((v && v.text) || "") }]; },
      },
      async execute(args) {
        try {
          const limit = Math.max(600, Math.min(20000, Number(args?.maxChars) || 4000));
          let date = String(args?.date || "").trim();
          const keyword = String(args?.keyword || "").trim();
          const pageName = String(args?.page || "").trim();

          if (date && !/^\d{4}/.test(date)) date = new Date().getFullYear() + "-" + date.padStart(5, "0");
          const date2 = date.replace(/年|月|日/g, "-").replace(/[-/]+/g, "-").replace(/-$/, "");

          if (pageName) {
            const all = readAllPages(root);
            const page = findPage(all, pageName);
            if (!page) {
              const near = nearTitles(all, pageName);
              return { ok: false, text: near.length ? `没有叫「${pageName}」的 wiki 页。有的页：${near.join("、")}` : "还没有写过 wiki 页。" };
            }
            const r = pageRelations(page, all);
            const parts = [];
            if (r.links.length) parts.push("链接：" + r.links.map((t) => "[[" + t + "]]").join("、"));
            if (r.linkedFrom.length) parts.push("被链：" + r.linkedFrom.join("、"));
            if (r.missing.length) parts.push("缺页：" + r.missing.join("、"));
            const stale = staleCitations(page, root);
            if (stale.length) parts.push("引用过期：" + stale.slice(0, 5).map((q) => `${q.path} 第${q.line}行（${q.reason}）`).join("、"));
            const tail = parts.length ? "\n\n——\n" + parts.join("\n") : "";
            return { ok: true, text: String(page.content || "").slice(0, limit) + tail };
          }

          if (date) {
            const p = path.join(root, "journal", date2 + ".md");
            if (fs.existsSync(p)) {
              const text = fs.readFileSync(p, "utf8");
              return { ok: true, text: text.slice(0, limit) };
            }
            return { ok: false, text: "没有那天的日记：" + p };
          }

          if (keyword) {
            const terms = termsOf(keyword);
            const hits = [];
            for (const f of listFiles(root)) {
              try {
                const text = fs.readFileSync(f, "utf8");
                const title = path.basename(f).replace(/\.md$/i, "");
                const matched = terms.filter((t) => text.includes(t) || title.includes(t));
                if (!matched.length) continue;
                const count = terms.reduce((n, t) => n + text.split(t).length - 1 + (title.includes(t) ? 1 : 0), 0);
                hits.push({ f, text, title, matched: matched.length, count });
              } catch {}
            }
            hits.sort((a, b) => b.matched - a.matched || b.count - a.count || b.text.length - a.text.length);
            const item = Number(args?.item);
            if (Number.isInteger(item) && item >= 1) {
              const h = hits[item - 1];
              if (!h) return { ok: false, text: `第 ${item} 条没有：这次只命中 ${hits.length} 个文件。` };
              return { ok: true, text: h.f + "\n" + h.text.slice(0, limit) };
            }
            const lines = [`「${keyword}」命中 ${hits.length} 个文件：`];
            for (let i = 0; i < hits.length && i < 12; i++) {
              const h = hits[i];
              const titleOnly = h.matched > 0 && !terms.some((t) => h.text.includes(t));
              lines.push(`[${i + 1}] ${h.f} — 命中 ${h.matched} 词${titleOnly ? "（标题）" : ""}`);
              for (const l of hitLines(h.text, terms, 5)) lines.push(`  第${l.line}行：${l.text}`);
            }
            return { ok: hits.length > 0, text: lines.join("\n").slice(0, limit) };
          }

          // index
          const journalDir = path.join(root, "journal");
          const days = fs.existsSync(journalDir) ? fs.readdirSync(journalDir).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).map((n) => n.slice(0, 10)).sort() : [];
          const wikiDir = path.join(root, "wiki");
          const pages = fs.existsSync(wikiDir) ? fs.readdirSync(wikiDir).filter((n) => n.endsWith(".md")) : [];
          return {
            ok: true,
            text: "记忆索引：\n· 日记 " + days.length + " 天" + (days.length ? `（${days[0]} ~ ${days[days.length - 1]}）` : "") +
              "\n· wiki " + pages.length + " 页" + (pages.length ? "：" + pages.slice(0, 20).join("、") : "") + "\n给 date 或 keyword 再读。",
          };
        } catch (e) {
          return { ok: false, text: "memory_read 出错：" + String(e?.message || e) };
        }
      },
    });
  } catch (e) {}
}
