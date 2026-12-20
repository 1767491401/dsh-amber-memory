/**
 * Always-on core memory blocks (常驻核心记忆).
 *
 * Three small context blocks are attached to every eligible agent:
 *   890  amber-memory-state    <memoryRoot>/state.md    — the previous turn's own note
 *   900  amber-memory-core     <memoryRoot>/core.md     — the always-on core memory card
 *   910  amber-memory-threads  <memoryRoot>/threads.md  — short running threads
 *
 * They follow the same pattern as the wiki index: systemPrompt.context with a
 * text() callback, so every change is seen next turn without re-registering.
 */

import fs from "node:fs";
import path from "node:path";

export const BLOCK_SPECS = [
  { key: "state", file: "state.md", order: 890, name: "amber-memory-state", title: "【现在的状态 · 上一轮留下的】" },
  { key: "core", file: "core.md", order: 900, name: "amber-memory-core", title: "【核心记忆 · 每轮都在】" },
  { key: "threads", file: "threads.md", order: 910, name: "amber-memory-threads", title: "【最近的线索 · 每轮换】" },
];

/** Text for one block; "" when the file is missing or empty. */
export function blockText(memoryRoot, spec) {
  try {
    const p = path.join(memoryRoot, spec.file);
    if (!fs.existsSync(p)) return "";
    const text = String(fs.readFileSync(p, "utf8") || "").trim();
    if (!text) return "";
    return spec.title + "\n\n" + text + "\n";
  } catch {
    return "";
  }
}

/** Attach the three context blocks to an agent; returns the disposer array. */
export function attachBlocks(agent, memoryRoot) {
  const sp = agent && agent.ctx && agent.ctx.systemPrompt;
  if (!sp || typeof sp.context !== "function") return [];
  const offs = [];
  for (const spec of BLOCK_SPECS) {
    try {
      offs.push(sp.context({
        name: spec.name,
        order: spec.order,
        interpolate: false,
        text: () => blockText(memoryRoot, spec),
      }));
    } catch {}
  }
  return offs;
}
