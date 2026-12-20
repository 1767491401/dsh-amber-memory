/**
 * DSH Amber Memory — plugin entry point.
 *
 * The memory is a plain folder of Markdown files (default: <DSH_HOME>/memory;
 * override with config.memoryRoot):
 *
 *   ① 常驻核心记忆   blocks.js  · state.js  · anchor.js
 *        always-on context blocks + a resident state note + a first-turn
 *        reading guide.
 *   ② 每轮检索       index.js → recall.js → search.js
 *        at step 1 of each user turn, scan the manifest, ask a small side
 *        query to pick <=5 files, attach them with BM25 citation snippets.
 *   ③ 认识 wiki      wiki.js · memoryread.js
 *        one-topic-per-page linked wiki + index.md + memory_read tool.
 *   ④ dreaming       dreaming.js
 *        first-boot-of-the-day consolidation prompt and ledger.
 *
 * Supporting modules: who.js (eligibility), scope.js (tool restriction),
 * rawlog.js (raw conversation archive), config.js (path defaults).
 */

import fs from "node:fs";
import path from "node:path";
import { dshHome, resolveMemoryRoot } from "./config.js";
import { scanMemory, buildManifest, shortPath, daysAgo, searchingPastPrompt, trustingRecallPrompt } from "./recall.js";
import { pickMemory } from "./search.js";
import { shouldInject } from "./who.js";
import { readAllPages, indexText } from "./wiki.js";
import { register as registerMemoryRead } from "./memoryread.js";
import { scheduleDreaming } from "./dreaming.js";
import { attachBlocks } from "./blocks.js";
import { apply as attachState } from "./state.js";
import { apply as attachAnchor } from "./anchor.js";
import { apply as attachScope } from "./scope.js";
import { scheduleRawLog } from "./rawlog.js";

export const name = "dsh-amber-memory";
/** Needs ctx.llm (search.js → ctx.llm.stream) + the systemPrompt and tools planes. */
export const inject = ["llm", "systemPrompt", "tools"];

function log(line) {
  try {
    fs.appendFileSync(path.join(dshHome(), "dsh-amber-memory.log"), new Date().toISOString().slice(11, 19) + " " + line + "\n");
  } catch {}
}

/** Reload keeps the module-level values alive via globalThis (same as the original). */
const shared = (globalThis.__dshAmberMemory ??= {});
const alreadySurfaced = (shared.alreadySurfaced ??= new Map());
const MAX_SURFACED = 60;
const prefetches = (shared.prefetches ??= new Map());

/** Human text only: messages whose source.kind === "user" (fallback: bare role:user). */
function extractUserText(messages) {
  const real = messages.filter((m) => m && m.role === "user" && m.source && m.source.kind === "user");
  const candidates = real.length ? real : messages.filter((m) => m && m.role === "user" && !m.source);
  const parts = [];
  for (const m of candidates) {
    const c = m.content;
    if (typeof c === "string") parts.push(c);
    else if (Array.isArray(c)) for (const p of c) if (p && typeof p.text === "string") parts.push(p.text);
  }
  return parts.join("\n").trim();
}

export function apply(ctx, config = {}) {
  if (config && config.enabled === false) { log("apply called with enabled=false -> skip"); return; }

  const memoryRoot = resolveMemoryRoot(config);
  const recallModel = config.recallModel || undefined; // { provider, model }
  let messageSeq = 0;

  /** Turn picks into the "related memory" message with citations. null = all seen before. */
  function buildRecall(decision, messages, sid, picks, ages) {
    const fileOf = (x) => (typeof x === "string" ? x : (x && (x.file || x.path)) || "");
    const seen = alreadySurfaced.get(sid) || [];
    const fresh = picks.filter((x) => !seen.includes(fileOf(x)));
    if (fresh.length === 0) return null;
    for (const x of fresh) seen.push(fileOf(x));
    while (seen.length > MAX_SURFACED) seen.shift();
    alreadySurfaced.set(sid, seen);

    const hasOld = fresh.some((x) => (ages.get(fileOf(x)) || "today") !== "today");
    const lines = ["【相关的记忆 · 这一轮可能用得上（读了再看，不要凭印象）】"];
    for (const x of fresh) {
      const f = fileOf(x);
      lines.push("  · " + f + "（saved " + (ages.get(f) || "?") + "）");
      if (x && typeof x === "object" && x.quote) lines.push("    「" + x.quote + "」");
    }
    if (hasOld) lines.push("⚠ 这些是时间点的观察，不是实时状态——涉及代码行为 / file:line 的断言可能已过期，用前先对现在的情况验证。");
    lines.push("用 read 读。要更早的，用 memory_read。");
    const text = lines.join("\n");
    return { ...decision, messages: [...messages, {
      id: `amber-memory-${Date.now().toString(36)}-${++messageSeq}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: name, form: "snapshot", sections: [{ name, text }] },
    }] };
  }

  function zeroHit(decision, messages) {
    const text = "【相关的记忆】这一轮没挑到相关的旧记忆——这次没挑到，不代表过去没有。要更早的，用 memory_read 翻。";
    return { ...decision, messages: [...messages, {
      id: `amber-memory-null-${Date.now().toString(36)}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: name, form: "snapshot", sections: [{ name, text }] },
    }] };
  }

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind === "reject") return decision;
      if (payload?.signal?.aborted) return decision;

      const sid = payload?.agent?.session?.id;
      if (typeof sid !== "string" || !sid) return decision;
      if (Number(payload?.step) !== 1 && !prefetches.has(sid)) return decision;
      if (!shouldInject(sid, memoryRoot)) return decision;

      const messages = Array.isArray(decision.messages) ? decision.messages : [];

      // Collect a prefetch that settled since the previous pre-step.
      let carried = null;
      const pre = prefetches.get(sid);
      if (pre && pre.done) {
        prefetches.delete(sid);
        if (pre.error) {
          log("prefetch failed: " + String((pre.error && pre.error.stack) || pre.error).split("\n").slice(0, 3).join(" | "));
        } else if (!pre.picks.length) {
          carried = zeroHit(decision, messages);
        } else {
          const r = buildRecall(decision, messages, sid, pre.picks, pre.ages);
          if (r) carried = r;
        }
      }

      if (Number(payload?.step) !== 1) return carried || decision;
      if (messages.length === 0) return carried || decision;

      const userText = extractUserText(messages);
      if (!userText) return carried || decision;
      if (prefetches.has(sid)) return carried || decision; // previous prefetch still in flight

      const items = scanMemory(memoryRoot);
      if (items.length === 0) return carried || decision;
      const manifest = buildManifest(items, memoryRoot);
      const valid = new Set(items.map((x) => shortPath(x.file, memoryRoot)));
      const byShort = new Map(items.map((x) => [shortPath(x.file, memoryRoot), x.file]));
      const ages = new Map(items.map((x) => [x.file, daysAgo(x.mtime)]));

      const stub = { done: false, error: null, picks: [], ages };
      prefetches.set(sid, stub);
      Promise.resolve()
        .then(() => pickMemory(ctx, manifest, userText, valid, { ...(recallModel || {}), signal: payload?.signal, root: memoryRoot }))
        .then((result) => {
          stub.picks = result.files.map((x) => ({ ...x, file: byShort.get(x.file) || x.file }));
          stub.done = true;
        })
        .catch((e) => { stub.error = e; stub.done = true; });

      return carried || decision;
    } catch (e) {
      log("pre-step error: " + String((e && e.stack) || e).split("\n").slice(0, 3).join(" | "));
      return decision;
    }
  }, { prepend: true });

  // memory_read tool
  try { registerMemoryRead(ctx, { memoryRoot }); } catch (e) {}

  // wiki index + the two static recall prompts, plus the three always-on blocks
  const wikiAttached = new Set();
  const attachWikiContext = (agent) => {
    try {
      if (!agent || !agent.session) return;
      const sid = String(agent.session.id || "");
      if (!sid || wikiAttached.has(sid)) return;
      if (!shouldInject(sid, memoryRoot)) return;
      const sp = agent.ctx && agent.ctx.systemPrompt;
      if (!sp || typeof sp.context !== "function") return;

      sp.context({
        name: "amber-memory-wiki",
        order: 880,
        interpolate: false,
        text: () => {
          try {
            const all = readAllPages(memoryRoot);
            if (all.length === 0) return "";
            return indexText(all, memoryRoot) || "";
          } catch { return ""; }
        },
      });
      wikiAttached.add(sid);

      try {
        sp.context({ name: "amber-memory-search-past", order: 881, interpolate: false, text: searchingPastPrompt(memoryRoot) });
        sp.context({ name: "amber-memory-trust-recall", order: 882, interpolate: false, text: trustingRecallPrompt() });
      } catch (e) {}
      try { attachBlocks(agent, memoryRoot); } catch (e) {}
    } catch (e) {}
  };

  try {
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
    const list = agents && typeof agents.list === "function" ? agents.list() || [] : [];
    for (const a of list) attachWikiContext(a);
  } catch (e) {}
  try { ctx.on("agent/created", (p) => attachWikiContext(p && (p.agent || p))); } catch (e) {}

  try { scheduleDreaming(ctx, { memoryRoot, log, shouldInject: (sid) => shouldInject(sid, memoryRoot) }); } catch (e) {}
  try { attachState(ctx, { ...config, memoryRoot }); } catch (e) {}
  try { attachAnchor(ctx, { ...config, memoryRoot }); } catch (e) {}
  try { attachScope(ctx, { ...config, memoryRoot }); } catch (e) {}
  try { scheduleRawLog(ctx, { memoryRoot, log, shouldInject: (sid) => shouldInject(sid, memoryRoot) }); } catch (e) {}
}
