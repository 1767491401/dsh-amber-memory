# Architecture — DSH Amber Memory（琥珀记忆）

本文是 `README.md` 的细稿：数据流、钩子顺序、算法和文件格式。

## 1. 总览

DSH Amber Memory 把一份普通 Markdown 文件夹（`memoryRoot`）当作长期记忆。插件不给模型「灌」记忆正文：它把**清单和指针**放进上下文，让模型自己 `read`。

```
            ┌───────────────────────── 常驻（每轮都在）─────────────────────────┐
            │  state note (240) · wiki index (880) · 两条提示 (881/882)        │
            │  state.md (890) · core.md (900) · threads.md (910)               │
            └──────────────────────────────────────────────────────────────────┘
user turn → agent/pre-step (step 1)
              ├─ scanMemory(memoryRoot) → buildManifest → pickMemory（side query，prefetch）
              ├─ 已 settle → 【相关的记忆】 + quote（BM25 片段）
              └─ anchor：首轮/换窗的 read 指令书
                              ↓
               模型自己 read 文件 → 回答
                              ↓
              memory_read 工具（date / keyword / page / 索引）
              state_note / state_settle → 常驻状态
              dreaming：每天第一次启动 → 回看 → 改 wiki
```

## 2. 钩子与上下文顺序

`lib/index.js` 的 `apply(ctx, config)` 在加载时注册：

| 注册点 | 名称 | 顺序 | 说明 |
|---|---|---:|---|
| `systemPrompt.context` | `amber-memory-state-note` | 240 | `lib/state.js`，`required: true`，状态笔记 |
| `systemPrompt.context` | `amber-memory-wiki` | 880 | `lib/index.js`，`wiki/index.md` 的 `indexText()`（≤3000 字） |
| `systemPrompt.context` | `amber-memory-search-past` | 881 | `searchingPastPrompt(memoryRoot)`，静态文本 |
| `systemPrompt.context` | `amber-memory-trust-recall` | 882 | `trustingRecallPrompt()`，静态文本 |
| `systemPrompt.context` | `amber-memory-state` | 890 | `lib/blocks.js`，`state.md` |
| `systemPrompt.context` | `amber-memory-core` | 900 | `lib/blocks.js`，`core.md` |
| `systemPrompt.context` | `amber-memory-threads` | 910 | `lib/blocks.js`，`threads.md` |

- 上下文都是 `text: () => ...` 的回调：下一次取时重读文件，改了立刻生效。
- `systemPrompt.context` 的 `interpolate: false`：文本按原样，不做模板插值。
- `agent/created`：对新 agent 挂 wiki/提示/三块（`attachWikiContext`）。
- `agent/pre-step`（`{ prepend: true }`）：`lib/index.js` 的检索层；`lib/anchor.js` 的读档指令书。
- 定时器：`scheduleDreaming`（apply 30 秒后首跑，之后每 60 秒）；`scheduleRawLog`（同样 30 秒后、每 60 秒）。
- `ctx.get("agents").list()` 的回填：加载时已开着的 agent 也挂一遍（scope 也回填）。

## 3. ① 常驻核心记忆

### 3.1 三块（`lib/blocks.js`）

`BLOCK_SPECS` 三行：

| key | 文件 | order | context 名 |
|---|---|---:|---|
| state | `<memoryRoot>/state.md` | 890 | `amber-memory-state` |
| core | `<memoryRoot>/core.md` | 900 | `amber-memory-core` |
| threads | `<memoryRoot>/threads.md` | 910 | `amber-memory-threads` |

`blockText(memoryRoot, spec)` 读文件 → 前面加一行小标题，末尾补一个换行。文件不在/空 → `""`（不占 token）。`attachBlocks(agent, memoryRoot)` 用同一个 `agent.ctx.systemPrompt.context` 接口挂上，返回 disposer 数组。

### 3.2 常驻状态笔记（`lib/state.js`）

- 存储：`<DSH_HOME>/agents/dsh-amber-memory/state/<sessionId>.json`，另有 `latest.json` 一份跨会话兜底。
- 字段：`mood` / `moodAt` / `where` / `whereAt` / `topics[{text,at}]` / `updatedAt`。
- TTL：`moodTtlHours` 24、`whereTtlHours` 12、`topicTtlHours` 12、`maxTopics` 3。
- 工具：`state_note(mood?, where?, topics?)` 写；`state_settle(keyword?, mood?)` 放下。
- `render(state, cfg, { now, bootLabel, carried, toolNote, toolSettle })` → 注入段。`bootLabel` = 本次进程启动的 `HH:MM`（进程内固定、重启必变，保证重启后快照必重发）；`carried` 表示从 `latest.json` 接上的上一份。
- `readState(sid)` / `writeState(sid, state)`（原子写：写 `.tmp` 再 rename）/ `prune()` / `applyNote()` / `applySettle()` / `settingsOf()`。

### 3.3 读档指令书（`lib/anchor.js`）

`guide(memoryRoot)` 只给路径和读法：`core.md` 的路径 + `journal/` 最近 3 个日期文件。触发：

1. 本进程内第一次见到的会话：`payload.step === 1`，key = `<sid>@first`；
2. 换窗后：本轮 messages 里出现 `[smart-compact rollover] ... window #N`，key = `<sid>#wN`。

`seen: Set` 去重（只在进程内）。`config.text` 可覆盖文本。只在 `shouldInject(sid, memoryRoot)` 为真时生效。

### 3.4 资格闸（`lib/who.js`）与工具收窄（`lib/scope.js`）

`shouldInject(sid, memoryRoot)` 读 `<memoryRoot>/scope.json`:

```json
{ "autoInject": true, "workspaces": ["D:\\work"], "excludeSessions": [], "bindings": { "<sid>": true } }
```

四道：`autoInject !== false` → 不在 `excludeSessions` → 在 `bindings`（非空才查）→ cwd 在 `workspaces`（非空才查）。`sessionWorkspace(sid)` 读 `<DSH_HOME>/sessions/**/session.v4.jsonl.zstd` 首帧的 `{"type":"session","cwd":...}`。`encodeDir` 抄 DSH 的目录名编码（`:` 去掉、`\`→`-`、非 ASCII→`~XXXX`）。

`lib/scope.js`：对 `shouldInject` 不是真的 agent 调 `agent.ctx.tools.restrict({ deny: restrictedTools })`。默认 deny：`memory_read` / `state_note` / `state_settle`。只动这个 agent，不改 profile、不卸插件。

## 4. ② 每轮检索 · 相关片段 citations（BM25）

### 4.1 步骤（`lib/index.js` 的 `agent/pre-step`）

只在「每轮用户输入的第一个 step」（`Number(payload.step) === 1`）触发：

1. `extractUserText(messages)`：只认 `source.kind === "user"` 的 message（没 source 的退回 role user）。
2. `scanMemory(memoryRoot)` → 递归所有 `.md`（跳过 `.bak`、`_` 开头），按 mtime 倒序，最多 200 条。
3. `buildManifest(items, memoryRoot)` → 每行 `- 短路径 | 类型 | 几天前 | description`。
4. 发 `pickMemory(...)`：`ctx.llm.stream({ provider, model, system: selectionPrompt(...), tools: [pick_memory_files], maxTokens: 800, temperature: 0 })`；读回 tool-call 的 arguments（或 text）→ `filterResult()` 只留合法路径（`shortPath` 的集合）→ 去重 → ≤5 条 `{ file, quote }`。
5. `quote` = `relevantSnippet(fullPath, userText)`（纯本地算，不花模型 token）。
6. 结果做成一条 role `user` 的 message 插到本轮 messages 末尾：

   ```
   【相关的记忆 · 这一轮可能用得上（读了再看，不要凭印象）】
     · <短路径>（saved today）
       「<quote>」
   ── 有旧文件时另加一行「⚠ 这些是时间点的观察…」──
   用 read 读。要更早的，用 memory_read。
   ```

7. 一条也没挑到 → 加「【相关的记忆】这一轮没挑到相关的旧记忆……」一句。
8. 去重：`alreadySurfaced`（`Map<sid, string[]>`，FIFO 上限 60）。同一文件已给过就不再给（把名额让给新候选）。
9. **预取不阻塞**：step 1 的 pre-step 只 `Promise.resolve().then(...)` 发出去并在 `prefetches: Map<sid, {done,error,picks,ages}>` 里放一个桩，**不 await**；下一个 pre-step 若 `done` 就收货，没 settle 就跳过。上一发还在飞 → 本轮不重发。
10. 全部包在 try/catch：检索只是锦上添花，异常不许把这一步弄挂；错误写 `dsh-amber-memory.log`。

### 4.2 BM25 相关片段（`lib/recall.js` `relevantSnippet`）

- 切词：`tokenize(text)` — 小写后，英文/数字 `[a-z0-9_]{2,}` 整词 + 中文连续段取 2~4 字 n-gram；停词（「什么」「这个」…）丢掉，长度权重 `w = min(4, len)`。
- 段落：文件去掉 frontmatter，用空行切块。
- 对每个 query token 算 `idf = ln(1 + (N - df + 0.5) / (df + 0.5))`。
- 对每个段落：`score = Σ w·idf· (n·(k1+1)) / (n + k1·(1 − b + b·len/avgLen))`，k1 = 1.2，b = 0.75，n = token 在段内出现次数。
- 取最高分段落。若最高分 0 → 退回 `textPreview()`（去 frontmatter、去 `#` 标题、压成一行，截 160 字）。
- 截断时围绕最高的那个 token 取窗口（前后加 `…`）。

### 4.3 提示词

- `selectionPrompt(manifest, userText)`：三条规则（只能从清单挑，最多 5 个；拿不准不要选；工具用法文档不选，但警告/坑点要选）+ 用户这一轮的话 + 清单。
- `searchingPastPrompt(root)` / `trustingRecallPrompt()`：两段静态提示，挂 881/882（给模型「怎么去翻过去」「记忆可能会过期，先验证」的提醒）。

## 5. ③ 认识 wiki（`lib/wiki.js`）与 `memory_read`（`lib/memoryread.js`）

- 目录：`<memoryRoot>/wiki/`，一页一个 `.md` 文件，`title` = 文件名去 `.md`；`index.md` 是总目录（`MAX_INDEX_CHARS = 3000`）。
- 页面链接：`extractLinks(content)` 抽 `[[标题]]`；`pageRelations(page, all)` → `{links, linkedFrom, missing, staleRefs, more}`（每类截 20，超出进 `more`）。
- `引用：`：`/^\s*引用[：:]\s*`([^`\r\n]+)`\s*「(.*)」\s*$/` → `{path, quote, line}`。
  - `citationCount(text, quote)` 用 `normalizeQuote` 归一（NFKC、去 `**`、统一引号/破折号、去空白、小写）后计次。0 = 过期，>1 = 多处。
  - `citationContext(text, quote, width=16)` 给前缀/后缀（W3C TextQuoteSelector 的做法，只给代码用、不写进页面）。
  - `staleCitations(page, root)` → `[{path, quote, line, reason}]`：`file not found` / `source changed`。
- `indexText(all, root)`：有 `index.md` 就截 3000 字并包在 `<index.md>…</index.md>`；没有就按 mtime 列最近页（`- [[标题]]`）。头部说明 `memory_read` 的用法。
- `wikiGaps(all)`：断链、没进 index 的页、引用过期 → 一律给「整理 wiki 时顺手处理」一句。
- `writePage(title, content, root)` 新建/覆盖：文件名去 `\/:*?"<>|`，截 80 字。

`memory_read` 的参数：`date`（YYYY-MM-DD 或 12-19，读 `journal/<date>.md`）、`keyword`（空白分词、≤5 个；命中按命中词数→次数→长度排序；前 12 条带 `[1][2]…` 条号；`item=N` 读第 N 条全文）、`page`（wiki 页 + 关系 + 引用过期行号）、`maxChars`（600–20000，默认 4000）、空 → 索引。

## 6. ④ dreaming（`lib/dreaming.js`）

- 时机：**当天第一次启动 DSH**（`scheduleDreaming` 在 apply 时记 `bootDay`，30 秒后首跑，之后每 60 秒）。
- 每个 `shouldInject` 的会话：读 `<DSH_HOME>/agents/dsh-amber-memory/dreaming.json`：
  - `firstBoot[sid] === 今天` → 今天已发，跳。
  - 否则 `catchUpPrompt(memoryRoot, fromDay, toDay, lastAt)` 通过 `agent.followup()` 递一条 user message（`source.kind = "plugin:dsh-amber-memory-dreaming"`）。
  - `fromDay`：有 `summarizedAt[sid]` → 取它的本地日期；否则 `recentRawDays(root, day, 5)[0] || day`（最近 5 个有 `raw/` 的日期）。
  - 发成功：`firstBoot[sid] = day`，`summarizedAt[sid] = now.toISOString()`，`writeLedger`。
- 提示词内容：回看 range 内的 `raw/*.txt` 与 `journal/*.md`：改错、合并、补 `[[链接]]`、更新 `index.md`、相对日期转绝对日期；附 `wikiGaps`。
- `datesBetween(from, to)` 含两端、最多 400 天；`recentRawDays` 找 `raw/YYYY-MM-DD.txt`。

## 7. rawlog（`lib/rawlog.js`）

- 读 `<DSH_HOME>/sessions/**/session.v4.jsonl.zstd`（两种目录摆法都认）。
- zstd 多帧：按 `0x28 0xB5 0x2F 0xFD` 魔数切帧逐帧 `zstdDecompressSync`（整份解只出第一帧）。
- 只留 `user/message`（`source.kind` 不是 `plugin:*`、不在 `time-context`、`runtime-context`、`skill-catalog`、`compact-checkpoint`、`speak-up` 的）和 `assistant/message`；正文 `data.content` / `data.message.content`。
- 按天（+8h 时区）写 `raw/YYYY-MM-DD.txt`：`[YYYY-MM-DD HH:MM:SS USER]` 换行 正文 空行。
- 追加用公共前缀 diff（`── 之后 ──` 分隔），重复跑不写重。首轮补 5 天，之后 2 天，同会话 10 分钟节流，mtime 没变短路。

## 8. 配置与扩展

- 所有模块接受同一个 `config`（`lib/index.js` → `resolveMemoryRoot(config)` → `memoryRoot`）；`DSH_HOME` 环境变量决定 `~/.dsh` 的默认。
- `config.recallModel` 不写就用 `lib/search.js` 的 `DEFAULT_MODEL = { provider: "magpie", model: "group/dp" }`。
- 新增一个常驻块：往 `lib/blocks.js` 的 `BLOCK_SPECS` 加一行（`key/file/order/name/title`）。
- 新增一个 `memory_read` 参数：改 `lib/memoryread.js` 的 `parameters` 与 `execute`。
- 所有 context name 都是 `amber-memory-*`，跟别人不撞。

## 9. 灵感来源

参见 README「来源与灵感」：Anthropic *The Components of Agent Memory*、Claude Code `findRelevantMemories`、`dsh-world` 的 wiki 实现 —— **reference（参考），不是代表**。本代码是独立重写的通用精简版。

---

MIT © 2026 DSH Amber Memory contributors
