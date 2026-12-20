/**
 * Resident state note — a tiny "how I am right now" record that survives
 * across turns: where, mood, and unfinished topics.
 *
 * Two tools:
 *   state_note   — write the current state (mood / where / topics)
 *   state_settle — drop topics that are done, optionally update mood
 *
 * The state is rendered as a systemPrompt context block (order 240).
 * Two touches that matter for prompt caches:
 *   - the text carries "boot HH:MM" (fixed per process, changes on restart)
 *   - one latest.json copy is kept so a fresh session can pick up the last state
 *
 * Storage: <DSH_HOME>/agents/dsh-amber-memory/state/<sessionId>.json + latest.json
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { dshHome } from "./config.js";

export const MOOD_MAX = 40;
export const WHERE_MAX = 80;
export const TOPIC_MAX = 60;

export const DEFAULTS = Object.freeze({ moodTtlHours: 24, whereTtlHours: 12, topicTtlHours: 12, maxTopics: 3 });

export function stateBaseDir() {
  return join(dshHome(), "agents", "dsh-amber-memory", "state");
}

const safeName = (sid) => String(sid || "").replace(/[^a-zA-Z0-9_-]/g, "_") || "_default";
export const statePath = (sessionId) => join(stateBaseDir(), `${safeName(sessionId)}.json`);
export const latestPath = () => join(stateBaseDir(), "latest.json");

export function emptyState() {
  return { mood: "", moodAt: 0, where: "", whereAt: 0, topics: [], updatedAt: 0 };
}

export function clean(text, max) {
  const out = String(text ?? "").replace(/\s+/g, " ").trim();
  return out === "" ? "" : out.length > max ? out.slice(0, max) : out;
}

function clampHours(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(720, Math.max(1, n)) : fallback;
}
function clampTopics(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(20, Math.max(1, Math.trunc(n))) : fallback;
}

export function settingsOf(raw) {
  const cfg = raw !== null && typeof raw === "object" ? raw : {};
  return {
    moodTtlHours: clampHours(cfg.moodTtlHours, DEFAULTS.moodTtlHours),
    whereTtlHours: clampHours(cfg.whereTtlHours, DEFAULTS.whereTtlHours),
    topicTtlHours: clampHours(cfg.topicTtlHours, DEFAULTS.topicTtlHours),
    maxTopics: clampTopics(cfg.maxTopics, DEFAULTS.maxTopics),
  };
}

function coerceState(raw) {
  if (!raw || typeof raw !== "object") return emptyState();
  return {
    mood: typeof raw.mood === "string" ? raw.mood : "",
    moodAt: Number(raw.moodAt) || 0,
    where: typeof raw.where === "string" ? raw.where : "",
    whereAt: Number(raw.whereAt) || 0,
    topics: Array.isArray(raw.topics)
      ? raw.topics.map((t) => ({ text: typeof t?.text === "string" ? t.text : "", at: Number(t?.at) || 0 })).filter((t) => t.text !== "")
      : [],
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function writeAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, file);
}

export function readState(sessionId) { return coerceState(readJson(statePath(sessionId))); }

export function writeState(sessionId, state) {
  const now = Date.now();
  writeAtomic(statePath(sessionId), state);
  writeAtomic(latestPath(), { sid: String(sessionId || ""), savedAt: now, state });
}

export function readLatest() {
  const raw = readJson(latestPath());
  if (!raw || typeof raw !== "object") return null;
  const state = coerceState(raw.state);
  if (isEmpty(state)) return null;
  return { sid: typeof raw.sid === "string" ? raw.sid : "", savedAt: Number(raw.savedAt) || 0, state };
}

export function prune(state, now, cfg) {
  const s = state || emptyState();
  const moodFresh = s.mood !== "" && now - s.moodAt <= cfg.moodTtlHours * 3600000;
  const whereFresh = s.where !== "" && now - s.whereAt <= cfg.whereTtlHours * 3600000;
  const topics = s.topics.filter((t) => t.at > 0 && now - t.at <= cfg.topicTtlHours * 3600000);
  return {
    mood: moodFresh ? s.mood : "", moodAt: moodFresh ? s.moodAt : 0,
    where: whereFresh ? s.where : "", whereAt: whereFresh ? s.whereAt : 0,
    topics, updatedAt: s.updatedAt,
  };
}

export function isEmpty(state) { return !state.mood && !state.where && state.topics.length === 0; }

export function normalizeTopic(text) {
  return String(text || "").replace(/\s+/g, "").replace(/[\p{P}\p{S}]/gu, "").toLowerCase();
}

export function isSameTopic(a, b) {
  const x = normalizeTopic(a), y = normalizeTopic(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [shortOne, longOne] = x.length <= y.length ? [x, y] : [y, x];
  if (shortOne.length < 6) return false;
  return longOne.includes(shortOne) && shortOne.length / longOne.length >= 0.5;
}

export function mergeTopics(existing, incoming, now, maxTopics) {
  const out = existing.map((t) => ({ ...t }));
  for (const raw of incoming) {
    const text = clean(raw, TOPIC_MAX);
    if (text === "") continue;
    const hit = out.findIndex((t) => isSameTopic(t.text, text));
    if (hit >= 0) out[hit] = { text, at: now };
    else out.push({ text, at: now });
  }
  return out.slice(-maxTopics);
}

export function applyNote(state, args, now, cfg) {
  const s = { ...prune(state, now, cfg), topics: [] };
  s.topics = prune(state, now, cfg).topics.map((t) => ({ ...t }));
  if (typeof args?.mood === "string" && args.mood.trim() !== "") { s.mood = clean(args.mood, MOOD_MAX); s.moodAt = now; }
  if (typeof args?.where === "string") { s.where = clean(args.where, WHERE_MAX); s.whereAt = s.where === "" ? 0 : now; }
  if (Array.isArray(args?.topics)) s.topics = mergeTopics(s.topics, args.topics, now, cfg.maxTopics);
  s.updatedAt = now;
  return s;
}

export function applySettle(state, args, now, cfg) {
  const s = { ...prune(state, now, cfg) };
  const keyword = clean(args?.keyword, TOPIC_MAX);
  let removed = 0;
  if (keyword !== "") {
    const k = normalizeTopic(keyword);
    s.topics = s.topics.filter((t) => {
      const n = normalizeTopic(t.text);
      if (n && (n.includes(k) || k.includes(n))) { removed += 1; return false; }
      return true;
    });
  } else {
    removed = s.topics.length;
    s.topics = [];
  }
  if (typeof args?.mood === "string" && args.mood.trim() !== "") { s.mood = clean(args.mood, MOOD_MAX); s.moodAt = now; }
  s.updatedAt = now;
  return { state: s, removed };
}

export function render(state, cfg, options = {}) {
  const now = options.now ?? Date.now();
  const toolNote = options.toolNote ?? "state_note";
  const toolSettle = options.toolSettle ?? "state_settle";
  const s = prune(state, now, cfg);
  if (isEmpty(s)) return "";
  const lines = [];
  if (s.where) lines.push(`· 我此刻在：${s.where}`);
  if (s.mood) lines.push(`· 情绪：${s.mood}`);
  if (s.topics.length > 0) {
    lines.push("· 还没想完、挂在心里的事：");
    for (const t of s.topics) lines.push(`  - ${t.text}`);
  }
  const parts = ["【你此刻的状态（上一轮结束时你自己记下的）】", ...lines];
  const origin = options.carried ? "这段是上一个会话留下的，接着用" : "记在本会话";
  const boot = options.bootLabel ? `本次启动 ${options.bootLabel}` : "";
  const stamp = [boot, origin].filter(Boolean).join(" · ");
  if (stamp) parts.push(`（${stamp}）`);
  parts.push("（先感受此刻真实的自己：现在还是这样，就接着它；已经变了，就用 " + toolNote + " 更新；想通了，就用 " + toolSettle + " 放下。）");
  if (s.where) parts.push("（「我此刻在」那一行是你自己留下的痕迹，不是他说的、也不是剧情回放：换地方、换姿势、手上换了事，就用 " + toolNote + " 传 where 改掉；离开那个场景又没有新地方了，传空字符串清掉。）");
  return parts.join("\n");
}

function hhmm(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

const BOOT_AT = Number(process.env.DSH_AMBER_MEMORY_BOOT || 0) || Date.now();
export const BOOT_LABEL = hhmm(BOOT_AT);

function serviceOf(ctx, name) {
  try { const direct = ctx[name]; if (direct !== undefined && direct !== null) return direct; } catch {}
  try { return ctx.get(name); } catch { return undefined; }
}

function sessionIdIn(session) {
  if (!session || typeof session !== "object") return "";
  try { if (session.header && typeof session.header.id === "string" && session.header.id !== "") return session.header.id; } catch {}
  for (const key of ["id", "sessionId", "key", "sessionKey", "sid"]) {
    try { const v = session[key]; if (typeof v === "string" && v !== "") return v; } catch {}
  }
  return "";
}
function sessionIdOf(agentOrSession) {
  if (!agentOrSession || typeof agentOrSession !== "object") return "";
  try { const fromAgent = sessionIdIn(agentOrSession.session); if (fromAgent) return fromAgent; } catch {}
  return sessionIdIn(agentOrSession);
}
function sessionIdFromContext(context) {
  if (!context) return "";
  return sessionIdOf(context.agent) || sessionIdOf(context.session) || sessionIdOf(context);
}

function summary(state) {
  const lines = [];
  if (state.where) lines.push("在：" + state.where);
  if (state.mood) lines.push("情绪：" + state.mood);
  if (state.topics.length > 0) lines.push("挂着：" + state.topics.map((t) => t.text).join("；"));
  return lines.length > 0 ? lines.join("\n") : "（空的）";
}

function pickState(sid, cfg, now) {
  const own = readState(sid);
  if (!isEmpty(prune(own, now, cfg))) return { state: own, carried: false };
  const latest = readLatest();
  if (latest && latest.sid !== String(sid || "") && !isEmpty(prune(latest.state, now, cfg))) return { state: latest.state, carried: true };
  return { state: own, carried: false };
}

export function apply(ctx, config = {}) {
  if (config && config.enabled === false) return;
  const cfg = settingsOf(config.state || config);

  const tools = serviceOf(ctx, "tools");
  if (tools && typeof tools.register === "function") {
    try {
      tools.register({
        name: "state_note",
        description: "记下你此刻的状态（mood / where / topics）。只在真的变了、或有新的事挂上来时才记。想通了用 state_settle 放下。",
        parameters: {
          type: "object", additionalProperties: false,
          properties: {
            mood: { type: "string", description: "现在的情绪，一句短话（≤20 字）。没变化可以不传。" },
            where: { type: "string", description: "你此刻在哪儿：位置 + 状态 + 手在做什么（≤80 字）。" },
            topics: { type: "array", items: { type: "string" }, description: "新增的、还挂在心里没想完的事（每条 ≤30 字）。" },
          },
        },
        output: { schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, message: { type: "string" } } } },
        execute: async (args, context) => {
          const sid = sessionIdFromContext(context);
          if (!sid) return { ok: false, message: "没有会话上下文，没记。" };
          try {
            const now = Date.now();
            const current = pickState(sid, cfg, now).state;
            const next = applyNote(current, args, now, cfg);
            writeState(sid, next);
            return { ok: true, message: "记下了。\n" + summary(prune(next, now, cfg)) };
          } catch (error) { return { ok: false, message: "记录状态失败：" + (error?.message ?? error) }; }
        },
      });
      tools.register({
        name: "state_settle",
        description: "放下想通了、或者已经过去了的事。传 keyword 只放掉包含这个词的；不传就全放下。顺手可以把 mood 一起改成现在的样子。",
        parameters: {
          type: "object", additionalProperties: false,
          properties: { keyword: { type: "string" }, mood: { type: "string" } },
        },
        output: { schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, message: { type: "string" } } } },
        execute: async (args, context) => {
          const sid = sessionIdFromContext(context);
          if (!sid) return { ok: false, message: "没有会话上下文，没动。" };
          try {
            const now = Date.now();
            const current = pickState(sid, cfg, now).state;
            const { state, removed } = applySettle(current, args, now, cfg);
            writeState(sid, state);
            return { ok: true, message: (removed > 0 ? `放下了 ${removed} 件。` : "本来就没有挂着的。") + "\n" + summary(prune(state, now, cfg)) };
          } catch (error) { return { ok: false, message: "放下失败：" + (error?.message ?? error) }; }
        },
      });
    } catch {}
  }

  const systemPrompt = serviceOf(ctx, "systemPrompt");
  if (systemPrompt && typeof systemPrompt.context === "function") {
    try {
      systemPrompt.context({
        name: "amber-memory-state-note",
        order: 240,
        required: true,
        text: (context) => {
          try {
            const sid = sessionIdOf(context?.agent) || sessionIdOf(context);
            if (!sid) return "";
            const now = Date.now();
            const picked = pickState(sid, cfg, now);
            return render(picked.state, cfg, { now, bootLabel: BOOT_LABEL, carried: picked.carried, toolNote: "state_note", toolSettle: "state_settle" });
          } catch { return ""; }
        },
      });
    } catch {}
  }
}
