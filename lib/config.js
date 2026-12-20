/**
 * Configuration helpers.
 *
 * Every path is resolved at call time. Nothing here is tied to a particular
 * machine or user name: the memory root defaults to <DSH_HOME>/memory and can
 * always be overridden with the plugin's `memoryRoot` option.
 */

import os from "node:os";
import path from "node:path";

/** DSH home directory: DSH_HOME, or ~/.dsh when the env var is not set. */
export function dshHome() {
  const fromEnv = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), ".dsh");
}

/** Default memory root: <DSH_HOME>/memory. */
export function defaultMemoryRoot() {
  return path.join(dshHome(), "memory");
}

/** Resolve the configured memory root. config.memoryRoot wins. */
export function resolveMemoryRoot(config = {}) {
  const raw = config && typeof config.memoryRoot === "string" ? config.memoryRoot.trim() : "";
  return raw ? path.resolve(raw) : defaultMemoryRoot();
}
