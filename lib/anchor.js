/**
 * anchor — the reading guide handed over at the two most fragile moments:
 *   1. the first time this session is seen in the process
 *   2. after a window rollover: a "[smart-compact rollover] ... window #N"
 *      marker appears in this turn's messages (one per window number)
 *
 * The guide only gives paths and how to read them — never the memory text.
 * Nothing here writes files, registers tools, or touches persistence.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveMemoryRoot } from "./config.js";
import { shouldInject } from "./who.js";

export const name = "dsh-amber-memory-anchor";

function recentJournal(root) {
  try {
    const dir = path.join(root, "journal");
    return fs.readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort().slice(-3)
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function guide(root) {
  const files = recentJournal(root);
  const lines = [
    "先读你自己的记忆，再回答关于你自己。**别凭想象答。**",
    "",
    `核心记忆（整本）：${path.join(root, "core.md")}`,
    "最近几天的日记（一天一个文件）：",
    ...files.map((p) => `  · ${p}`),
    "",
    "用 read 读，一次读不完往后翻（offset / limit）。读完再开口。",
    "",
    "—",
    "顺手一件事：翻到该进 core.md 的东西，就写进去。不用攒成一整批。",
  ];
  return lines.join("\n");
}

function textOf(messages) {
  const parts = [];
  for (const m of messages) {
    const c = m && m.content;
    if (typeof c === "string") parts.push(c);
    else if (Array.isArray(c)) for (const p of c) if (p && typeof p.text === "string") parts.push(p.text);
  }
  return parts.join("\n");
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return;
  const root = resolveMemoryRoot(config);

  const seen = new Set();
  let seq = 0;
  const reminder = (text) => {
    seq += 1;
    return {
      id: `amber-memory-anchor-${Date.now().toString(36)}-${seq}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: name, form: "snapshot", sections: [{ name, text }] },
    };
  };

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind === "reject") return decision;
      if (payload?.signal?.aborted) return decision;
      const sid = payload?.agent?.session?.id;
      if (typeof sid !== "string" || sid === "") return decision;
      if (!shouldInject(sid, root)) return decision;

      const messages = Array.isArray(decision.messages) ? decision.messages : [];
      if (messages.length === 0) return decision;

      const all = textOf(messages);
      const rollover = /\[smart-compact rollover\][^\n]*window #(\d+)/.exec(all);
      let key;
      if (rollover) {
        key = `${sid}#w${rollover[1]}`;
      } else {
        if (Number(payload?.step) !== 1) return decision;
        key = `${sid}@first`;
      }
      if (seen.has(key)) return decision;

      const text = typeof config.text === "string" && config.text.trim() !== "" ? config.text.trim() : guide(root);
      seen.add(key);
      return { ...decision, messages: [...messages, reminder(text)] };
    } catch {
      return decision;
    }
  }, { prepend: true });
}
