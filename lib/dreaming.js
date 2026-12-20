/**
 * dreaming — the consolidation pass for the first DSH start of each day.
 *
 * The prompt asks a future session to look back at the raw conversation since
 * the last summary: fix mistakes, merge pages, add links, promote what matters.
 * The window is "last summarized -> now", not a calendar day.
 *
 * Ledger: <DSH_HOME>/agents/dsh-amber-memory/dreaming.json
 *   firstBoot:    { [sid]: "YYYY-MM-DD" }   today's dream already sent
 *   summarizedAt: { [sid]: ISO string }     boundary for the next window
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readAllPages, wikiGaps } from "./wiki.js";
import { dshHome } from "./config.js";

export function todayString(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export function ledgerPath() {
  return path.join(dshHome(), "agents", "dsh-amber-memory", "dreaming.json");
}

export function readLedger() {
  try {
    const j = JSON.parse(fs.readFileSync(ledgerPath(), "utf8")) || {};
    const obj = (x) => (x && typeof x === "object" ? x : {});
    return { firstBoot: obj(j.firstBoot), summarizedAt: obj(j.summarizedAt) };
  } catch {
    return { firstBoot: {}, summarizedAt: {} };
  }
}

export function writeLedger(ledger) {
  try {
    const f = ledgerPath();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ firstBoot: ledger.firstBoot || {}, summarizedAt: ledger.summarizedAt || {} }, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Every YYYY-MM-DD between two dates, inclusive. */
export function datesBetween(from, to) {
  const out = [];
  if (!from || !to || from > to) return out;
  let t = Date.parse(from + "T00:00:00Z");
  const end = Date.parse(to + "T00:00:00Z");
  while (Number.isFinite(t) && t <= end && out.length < 400) {
    out.push(new Date(t).toISOString().slice(0, 10));
    t += 86400000;
  }
  return out;
}

/** The most recent dates (<= toDay) that have a raw conversation file. */
export function recentRawDays(root, toDay, take = 5) {
  try {
    return fs.readdirSync(path.join(root, "raw"))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(f))
      .map((f) => f.slice(0, 10))
      .filter((d) => d <= toDay)
      .sort()
      .slice(-take);
  } catch {
    return [];
  }
}

export function dreamPrompt(root, day = todayString()) {
  const wiki = path.join(root, "wiki");
  const gaps = wikiGaps(readAllPages(root));
  const lines = [
    "到点了。今晚的 dreaming。",
    "",
    "今天：`" + path.join(root, "journal", day + ".md") + "`（日记）",
    "原始对话：`" + path.join(root, "raw", day + ".txt") + "`（原话，改错时的依据）",
    "wiki：`" + wiki + "`（一个主题一页；目录 = index.md）",
    "",
    "要做的：",
    "1. 翻回今天的原话 → 有写错的就改（改完记得核对原话）。",
    "2. wiki 页：该新建的建，该合并的合并，该补 [[链接]] 的补，该改的改。",
    "   写 wiki：一题一页；引原话，别总结成表；先看已有的页（改不是新建）；写完在 index.md 添一行「- [[页名]] — 一句话」。",
    "3. 把要用的推到顶层（index.md 里）。",
    "4. 日期：相对日期转绝对日期（「昨天」→ 前一天）。",
  ];
  if (gaps) lines.push("", gaps);
  return lines.join("\n");
}

/** Dreaming prompt for a range: last summary -> now. */
export function catchUpPrompt(root, fromDay, toDay, lastAt = "") {
  const days = datesBetween(fromDay, toDay);
  const rawDays = days.filter((d) => fs.existsSync(path.join(root, "raw", d + ".txt")));
  const journalDays = days.filter((d) => fs.existsSync(path.join(root, "journal", d + ".md")));
  const rawLines = rawDays.length ? rawDays.map((d) => "- " + path.join(root, "raw", d + ".txt")).join("\n") : "（这几天没有原始对话文件）";
  const journalLines = journalDays.length ? journalDays.map((d) => "- " + path.join(root, "journal", d + ".md")).join("\n") : "（这几天没有日记文件）";
  const gaps = wikiGaps(readAllPages(root));
  const lines = [
    "到点了。这次是「醒来的 dreaming」——上次总结之后，到现在的一段。",
    "",
    "总结范围：" + fromDay + " → " + toDay,
    lastAt ? "上次总结到：" + lastAt + "（以这个时间为界，只看这之后）" : "上次总结到：（第一次，从最近几天看起）",
    "",
    "原始对话（这些天的原话，全看）：",
    rawLines,
    "日记：",
    journalLines,
    "wiki：" + path.join(root, "wiki") + "（一个主题一页；目录 = index.md）",
    "",
    "要做的：",
    "1. 翻回这几天的原话 → 有写错的就改（改完记得核对原话）。",
    "2. wiki 页：该新建的建，该合并的合并，该补 [[链接]] 的补，该改的改。",
    "3. 把要用的推到顶层（index.md 里）。",
    "4. 日期：相对日期转绝对日期。",
  ];
  if (gaps) lines.push("", gaps);
  return lines.join("\n");
}

/**
 * Schedule the daily first-boot dreaming pass.
 * - On apply: remember the local date; 30 s later try the first round.
 * - Every 60 s retry (agents may not be ready at startup yet).
 * - For each eligible session: if firstBoot[sid] !== today, send the prompt.
 */
export function scheduleDreaming(ctx, { memoryRoot, log = () => {}, shouldInject = () => true, now = () => new Date() } = {}) {
  const bootDay = todayString(now());
  let running = false;

  const firstRound = async () => {
    if (running) return;
    running = true;
    try {
      const nowDate = now();
      const day = todayString(nowDate);
      if (day !== bootDay) return;

      const service = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
      const list = service && typeof service.list === "function" ? service.list() || [] : [];

      for (const a of list) {
        const sid = String((a && a.session && a.session.id) || "");
        if (!sid || !shouldInject(sid)) continue;
        const ledger = readLedger();
        if (ledger.firstBoot[sid] === day) continue;

        const agent = service && typeof service.get === "function" ? service.get(sid) : a;
        if (!agent || typeof agent.followup !== "function") continue;

        const last = String(ledger.summarizedAt[sid] || "");
        let fromDay = day;
        if (last) {
          const d = new Date(last);
          fromDay = Number.isNaN(d.getTime()) ? last.slice(0, 10) : todayString(d);
        } else {
          const near = recentRawDays(memoryRoot, day, 5);
          fromDay = near[0] || day;
        }
        const text = catchUpPrompt(memoryRoot, fromDay, day, last);

        try {
          await agent.followup({
            id: randomUUID(),
            role: "user",
            content: [{ type: "text", text }],
            source: { kind: "plugin:dsh-amber-memory-dreaming" },
          });
        } catch (e) {
          log("造梦首启：递话失败 " + String(e?.message || e));
          continue;
        }
        ledger.firstBoot[sid] = day;
        ledger.summarizedAt[sid] = nowDate.toISOString();
        writeLedger(ledger);
      }
    } catch (e) {
      log("造梦首启出错：" + String(e?.message || e));
    } finally {
      running = false;
    }
  };

  const timer = typeof ctx.get === "function" ? ctx.get("timer") : undefined;
  if (timer && typeof timer.repeat === "function") ctx.effect(() => timer.repeat(firstRound, 60 * 1000));
  else { const t = setInterval(firstRound, 60 * 1000); ctx.effect(() => () => clearInterval(t)); }
  setTimeout(() => { try { firstRound(); } catch {} }, 30000);
  return firstRound;
}
