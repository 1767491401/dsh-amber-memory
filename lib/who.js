/**
 * Eligibility gate — should this session receive the amber memory injection?
 *
 * Reads <memoryRoot>/scope.json (every field is optional):
 *
 *   {
 *     "autoInject": true,
 *     "workspaces": ["D:\\workspace"],
 *     "excludeSessions": ["..."],
 *     "bindings": { "<session-id>": true }
 *   }
 *
 * Four checks, mirroring the original gate:
 *   1. autoInject !== false
 *   2. the session id is not in excludeSessions
 *   3. the session id is in bindings (only when bindings is non-empty)
 *   4. the session's cwd is in workspaces (only when workspaces is non-empty)
 *
 * If scope.json is absent the gate stays open (all sessions are eligible).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { dshHome } from "./config.js";

/** DSH's session-directory name encoding: C:\work\demo -> C-work~4E0Edemo */
export function encodeDir(dir) {
  let s = String(dir).replace(/:/g, "");
  s = s.replace(/[\\/]/g, "-");
  s = s.replace(/[^\x00-\x7F]/g, (c) => "~" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0"));
  return s;
}

export function readScope(memoryRoot) {
  const empty = { autoInject: true, workspaces: [], excludeSessions: [], bindings: null };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(memoryRoot, "scope.json"), "utf8"));
    if (!j || typeof j !== "object") return empty;
    return {
      autoInject: j.autoInject !== false,
      workspaces: Array.isArray(j.workspaces) ? j.workspaces.map(encodeDir) : [],
      excludeSessions: Array.isArray(j.excludeSessions) ? j.excludeSessions.map(String) : [],
      bindings: j.bindings && typeof j.bindings === "object" ? j.bindings : null,
    };
  } catch {
    return empty;
  }
}

function readCwdFromLog(file) {
  try {
    const buf = fs.readFileSync(file).subarray(0, 1024 * 1024);
    const starts = [];
    for (let i = 0; i + 4 <= buf.length; i++) {
      if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i);
    }
    for (let k = 0; k < Math.min(starts.length, 16); k++) {
      const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
      try {
        const text = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString("utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line);
            if (e.type === "session" && e.cwd) return String(e.cwd);
          } catch {}
        }
      } catch {
        continue;
      }
    }
  } catch {}
  return "";
}

const workspaceCache = new Map();

/** The working directory recorded in the session log header ("" if unknown). */
export function sessionWorkspace(sid) {
  const id = String(sid || "");
  if (workspaceCache.has(id)) return workspaceCache.get(id);
  let cwd = "";
  try {
    const sessionsRoot = path.join(dshHome(), "sessions");
    for (const d of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const candidates = [
        path.join(sessionsRoot, d.name, id, "session.v4.jsonl.zstd"),
        path.join(sessionsRoot, d.name, "session.v4.jsonl.zstd"),
        path.join(sessionsRoot, id, "session.v4.jsonl.zstd"),
      ];
      for (const p of candidates) {
        if (!fs.existsSync(p)) continue;
        cwd = readCwdFromLog(p);
        if (cwd) break;
      }
      if (cwd) break;
    }
  } catch {}
  workspaceCache.set(id, cwd);
  return cwd;
}

/** The one question everyone asks: may this session see the memory layer? */
export function shouldInject(sid, memoryRoot) {
  try {
    const scope = readScope(memoryRoot);
    if (!scope.autoInject) return false;
    const id = String(sid || "");
    if (scope.excludeSessions.includes(id)) return false;
    if (scope.bindings && Object.keys(scope.bindings).length > 0) {
      if (!(id in scope.bindings) && !(id.replace(/^session-/, "") in scope.bindings)) return false;
    }
    if (scope.workspaces.length > 0) {
      const cwd = sessionWorkspace(id);
      if (!cwd || !scope.workspaces.includes(encodeDir(cwd))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
