/**
 * scope — keep the memory tools out of sessions that are not allowed to see
 * the memory layer.
 *
 * The context blocks are gated by shouldInject(), but tools are registered
 * globally. On every agent we check the workspace; for non-eligible sessions
 * we call agent.ctx.tools.restrict({ deny }) for this agent only — the
 * profile is untouched and the plugin is not unloaded.
 *
 * config.restrictedTools overrides the default deny list.
 */

import { resolveMemoryRoot } from "./config.js";
import { shouldInject } from "./who.js";

export const name = "dsh-amber-memory-scope";
export const inject = ["tools"];

const DEFAULT_RESTRICTED_TOOLS = ["memory_read", "state_note", "state_settle"];

export function apply(ctx, config = {}) {
  if (config && config.enabled === false) return;
  const root = resolveMemoryRoot(config);
  const restricted = Array.isArray(config.restrictedTools) ? config.restrictedTools : DEFAULT_RESTRICTED_TOOLS;

  const seen = new Set();
  const restrictOne = (agent) => {
    try {
      const sid = String(agent?.session?.id || "");
      if (!sid || seen.has(sid)) return;
      seen.add(sid);
      if (shouldInject(sid, root)) return;
      const tools = agent?.ctx?.tools;
      if (!tools || typeof tools.restrict !== "function") return;
      tools.restrict({ deny: restricted });
    } catch {}
  };

  try {
    ctx.on("agent/created", (p) => restrictOne(p?.agent || p));
  } catch {}

  try {
    const service = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
    const list = service && typeof service.list === "function" ? service.list() || [] : [];
    for (const a of list) restrictOne(a);
  } catch {}
}
