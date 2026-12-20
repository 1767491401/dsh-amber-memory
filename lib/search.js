/**
 * Layer 2 · search — one small side query that picks up to 5 memory files.
 *
 * Shape follows Claude Code's findRelevantMemories:
 *   - once per user turn (not every step)
 *   - non-blocking: the caller starts the promise as a prefetch
 *   - JSON/tool-call output -> filtered against the valid path set -> max 5
 *
 * DSH's ctx.llm.stream has no response_format field, so the JSON schema
 * constraint is served by a one-argument tool: pick_memory_files.
 */

import { BlockAssembler } from "@deepseek-ai/dsh-llm";
import { selectionPrompt, filterResult } from "./recall.js";

/** Default side-query model; override with config.recallModel. */
export const DEFAULT_MODEL = { provider: "magpie", model: "group/dp" };

export const pickFilesTool = {
  name: "pick_memory_files",
  description: "从记忆文件清单里挑出这一轮可能有用的文件（最多 5 个）。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      files: { type: "array", items: { type: "string" }, description: "照清单里「- 」后面那一串原样抄，最多 5 个" },
    },
    required: ["files"],
  },
};

/**
 * Send one side query.
 * @param ctx {{ llm: { stream(opts): AsyncIterable } }}
 * @param manifestText string
 * @param userText string
 * @param validPaths Set<string>
 * @param {{provider?:string, model?:string, signal?:AbortSignal, maxTokens?:number, root?:string}} [opts]
 * @returns {Promise<{files: Array<{file:string,quote:string}>, raw: string, usage?: any}>}
 */
export async function pickMemory(ctx, manifestText, userText, validPaths, opts = {}) {
  const provider = opts.provider || DEFAULT_MODEL.provider;
  const model = opts.model || DEFAULT_MODEL.model;

  const assembler = new BlockAssembler();
  for await (const chunk of ctx.llm.stream({
    provider,
    model,
    system: selectionPrompt(manifestText, userText),
    messages: [{ role: "user", content: [{ type: "text", text: userText || "" }] }],
    tools: [pickFilesTool],
    maxTokens: opts.maxTokens || 800,
    temperature: 0,
    signal: opts.signal,
  })) {
    assembler.push(chunk);
  }

  const finish = assembler.finish;
  if (finish && finish.kind === "error") {
    throw new Error("side query error: " + JSON.stringify(finish.failure ?? finish));
  }

  const blocks = assembler.blocks();
  const toolBlock = blocks.find((b) => b && b.type === "tool-call" && b.name === pickFilesTool.name);
  const raw = toolBlock
    ? String(toolBlock.arguments || "")
    : blocks.filter((b) => b && b.type === "text").map((b) => b.text).join("");

  const files = filterResult(raw, validPaths, opts.root || "", userText);
  return { files, raw, usage: assembler.usage };
}
