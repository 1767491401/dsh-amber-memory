/**
 * rawlog — write the day's real conversation to <memoryRoot>/raw/YYYY-MM-DD.txt.
 *
 * Reads the DSH session log (session.v4.jsonl.zstd), splits it by local day,
 * and appends plain text lines like:
 *
 *   [2026-01-02 09:30:00 USER]
 *   ...
 *
 *   [2026-01-02 09:30:05 ASSISTANT]
 *   ...
 *
 * Details kept from the original: zstd frames are split on the 0x28 0xB5 0x2F
 * 0xFD magic (a whole-file zstdDecompressSync only returns the first frame);
 * user/message text lives in data.content and assistant in data.message.content;
 * injected messages (plugin:*, runtime-context, ...) are skipped; appends use a
 * common-prefix diff so re-runs never duplicate text.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { dshHome } from "./config.js";

const FRAME = [0x28, 0xb5, 0x2f, 0xfd];

function bareId(name) {
  const n = String(name || "");
  return n.startsWith("session-") ? n.slice(8) : n;
}

/** Every session directory on disk (both layouts). */
export function listSessionDirs() {
  const out = [];
  const root = path.join(dshHome(), "sessions");
  let tops = [];
  try { tops = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  for (const d of tops) {
    const name = String(d.name || "");
    if (!name) continue;
    if (!name.startsWith("--")) {
      if (fs.existsSync(path.join(root, name, "session.v4.jsonl.zstd"))) out.push({ id: name, dir: path.join(root, name), dirName: "" });
      continue;
    }
    let subs = [];
    try { subs = fs.readdirSync(path.join(root, name), { withFileTypes: true }).filter((x) => x.isDirectory()); } catch { continue; }
    for (const s of subs) {
      const sub = String(s.name || "");
      if (fs.existsSync(path.join(root, name, sub, "session.v4.jsonl.zstd"))) out.push({ id: sub, dir: path.join(root, name, sub), dirName: name });
    }
  }
  return out;
}

export function findSessionLog(sessionId) {
  if (!sessionId) return "";
  const target = bareId(sessionId);
  for (const x of listSessionDirs()) {
    if (bareId(x.id) !== target) continue;
    const p = path.join(x.dir, "session.v4.jsonl.zstd");
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return "";
}

function eachFrame(buf, cb) {
  const marks = [];
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === FRAME[0] && buf[i + 1] === FRAME[1] && buf[i + 2] === FRAME[2] && buf[i + 3] === FRAME[3]) marks.push(i);
  }
  if (!marks.length) {
    try { cb(zlib.zstdDecompressSync(buf).toString("utf8")); } catch {}
    return;
  }
  for (let k = 0; k < marks.length; k++) {
    const start = marks[k], end = k + 1 < marks.length ? marks[k + 1] : buf.length;
    try { cb(zlib.zstdDecompressSync(buf.subarray(start, end)).toString("utf8")); } catch {}
  }
}

function textOf(content) {
  return (Array.isArray(content) ? content : [])
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text).join("\n").trim();
}

const NOT_HUMAN = new Set(["time-context", "runtime-context", "skill-catalog", "compact-checkpoint", "speak-up"]);
export function isHumanSource(kind) {
  const k = String(kind || "");
  if (!k) return true;
  if (k.startsWith("plugin:")) return false;
  return !NOT_HUMAN.has(k);
}

const cache = new Map();

/** Read a session log -> { events: [{time, day, role, text}], missing: [] } */
export function readSession(sessionId) {
  const file = findSessionLog(sessionId);
  if (!file) return { events: [], missing: ["找不到这个会话的日志"] };
  let sig = "";
  try { const st = fs.statSync(file); sig = st.mtimeMs + ":" + st.size; } catch {}
  const old = cache.get(sessionId);
  if (old && old.sig === sig) return old.value;

  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { return { events: [], missing: ["读不了：" + String(e?.message || e)] }; }
  const events = [];
  let rest = "";
  const feed = (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== "user/message" && e.type !== "assistant/message") continue;
      const kind = e.data && e.data.source && e.data.source.kind || "";
      if (e.type === "user/message" && !isHumanSource(kind)) continue;
      const content = e.type === "assistant/message" ? e.data && e.data.message && e.data.message.content : e.data && e.data.content;
      const text = textOf(content);
      if (!text || text.startsWith("<")) continue;
      const time = Number(e.time) || 0;
      const day = new Date(time + 8 * 3600 * 1000).toISOString().slice(0, 10);
      events.push({ time, day, role: e.type === "user/message" ? "USER" : "ASSISTANT", text });
    }
  };
  try { eachFrame(buf, feed); if (rest.trim()) feed("\n"); } catch (e) { return { events, missing: ["解到一半出错：" + String(e?.message || e)] }; }
  const value = { events, missing: [] };
  cache.set(sessionId, { sig, value });
  return value;
}

export function dayText(day, events) {
  const lines = [];
  for (const e of events) {
    const time = new Date(e.time + 8 * 3600 * 1000).toISOString().slice(11, 19);
    lines.push(`[${day} ${time} ${e.role}]`, e.text, "");
  }
  return lines.join("\n");
}

/** Append one day's text; only append the missing suffix (common-prefix diff). */
export function saveRawDay(memoryRoot, sessionId, day) {
  try {
    const cut = readSession(sessionId);
    const events = cut.events.filter((e) => e.day === day);
    if (!events.length) return 0;
    const text = dayText(day, events);
    const dir = path.join(memoryRoot, "raw");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, day + ".txt");
    if (!fs.existsSync(file)) fs.writeFileSync(file, text, "utf8");
    else {
      const old = fs.readFileSync(file, "utf8");
      let common = 0;
      const short = Math.min(old.length, text.length);
      while (common < short && old[common] === text[common]) common++;
      if (common !== short) return 0;
      if (text.length > old.length) fs.appendFileSync(file, "\n── 之后 ──\n" + text.slice(common), "utf8");
    }
    return events.length;
  } catch { return 0; }
}

const firstRound = new Set();
const lastStamp = new Map();
const lastRound = new Map();

/** Pull recent days for one session (5 days on first round, then 2). */
export function collectRaw(memoryRoot, sessionId) {
  let mt = 0;
  try { const p = findSessionLog(sessionId); if (p && fs.existsSync(p)) mt = fs.statSync(p).mtimeMs; } catch {}
  if (mt && lastRound.get(sessionId) === mt) return 0;
  const prev = lastStamp.get(sessionId) || 0;
  if (Date.now() - prev < 10 * 60 * 1000) return 0;
  lastStamp.set(sessionId, Date.now());
  const { events } = readSession(sessionId);
  const days = [...new Set(events.map((e) => e.day).filter(Boolean))].sort().slice(-(firstRound.has(sessionId) ? 2 : 5));
  firstRound.add(sessionId);
  if (mt) lastRound.set(sessionId, mt);
  let stored = 0;
  for (const d of days) stored += saveRawDay(memoryRoot, sessionId, d);
  return stored;
}

export function scheduleRawLog(ctx, { memoryRoot, log = () => {}, shouldInject = () => true, runAtStart = true } = {}) {
  let running = false;
  const round = () => {
    if (running) return;
    running = true;
    try {
      for (const x of listSessionDirs()) {
        try { if (shouldInject(x.id)) collectRaw(memoryRoot, x.id); } catch (e) { log("原话落盘失败：" + String(e?.message || e)); }
      }
    } catch (e) { log("原话落盘一轮出错：" + String(e?.message || e)); }
    finally { running = false; }
  };
  const timer = typeof ctx.get === "function" ? ctx.get("timer") : undefined;
  if (timer && typeof timer.repeat === "function") ctx.effect(() => timer.repeat(round, 60 * 1000));
  else { const t = setInterval(round, 60 * 1000); ctx.effect(() => () => clearInterval(t)); }
  if (runAtStart) setTimeout(() => { try { round(); } catch {} }, 30000);
  return round;
}
