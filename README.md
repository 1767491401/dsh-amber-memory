# DSH Amber Memory · 琥珀记忆

DSH Amber Memory（琥珀记忆）是给 DeepSeek Harness（DSH）用的分层记忆插件。它把一份普通的 Markdown 文件夹当作记忆库：常驻的核心记忆每轮都在，每轮再按需检索几段相关记忆（带原文引用片段），另有一本可以互链的「认识 wiki」，以及每天第一次启动时的一次 dreaming 整理。

> 仓库：`dsh-amber-memory`　·　显示名：DSH Amber Memory（琥珀记忆）　·　MIT License
>
> 为什么叫琥珀：记忆像琥珀，一层一层把时间包在里面。

## 三层架构（+ dreaming）

| 层 | 代码 | 做什么 |
|---|---|---|
| ① 常驻核心记忆 | `lib/blocks.js`、`lib/state.js`、`lib/anchor.js` | 每轮都在的三块常驻 context：`state.md`（上一轮留下的状态，890）、`core.md`（核心记忆，900）、`threads.md`（最近的线索，910）。`state.js` 另给一对 `state_note` / `state_settle` 工具记「此刻的状态」；`anchor.js` 在会话第一轮（和换窗后）递一份只给路径的读档指令书。 |
| ② 每轮检索 · 相关片段 citations (BM25) | `lib/index.js`、`lib/recall.js`、`lib/search.js` | 在每轮用户输入的 step 1 扫记忆目录 → 拼 frontmatter 清单（≤200 条，按 mtime 倒序）→ 用小模型 side query 挑 ≤5 篇 → 把「相关的记忆」消息插进本轮。每条 citation = 文件 + 代码按用户话用 **BM25** 从原文里挑的 `quote` 片段（中文 2–4 字 n-gram + 英文词，k1=1.2，b=0.75）。预取不阻塞：step 1 发 promise，下个 pre-step 若已 settle 才收。 |
| ③ 认识 wiki | `lib/wiki.js`、`lib/memoryread.js` | `wiki/` 一主题一页，页名即标题，页与页用 `[[标题]]` 互链；`index.md` 是手写的目录（≤3000 字，会话开始注入）。以 `引用：` 开头的行（反引号里是路径，「」里是原文）会被逐条核对，对不上就报「引用过期」。`memory_read` 是读记忆的工具：`date` / `keyword` / `page`，或什么都不给看索引。 |
| ④ dreaming | `lib/dreaming.js` | 每天第一次启动 DSH（apply 后 30 秒、每分钟查一次）给每个合格的会话发一条「醒来的 dreaming」提示词：回看「上次总结到 → 现在」的原话，改错、合并、补链接、整理 `index.md`。`dreaming.json` 记 `firstBoot` / `summarizedAt`。 |

支撑模块：`lib/who.js`（谁能看到记忆的资格闸）、`lib/scope.js`（不合格会话的 memory 工具收窄）、`lib/rawlog.js`（原话落盘到 `raw/YYYY-MM-DD.txt`）、`lib/config.js`（路径默认值）。

更细的数据流、钩子顺序、算法与文件格式见 [docs/architecture.md](./docs/architecture.md)。

## 安装

1. 把 `dsh-amber-memory/` 这个目录放到 DSH 的插件目录，或作为本地 bundle 加载。
2. 在 profile 的条目里按 `cordis.patch.yml` 加一行（名字四处必须一致）：

   ```yaml
   - insert:
       - id: dsh-amber-memory
         name: dsh-amber-memory
         config:
           enabled: true
           memoryRoot: D:\your\memory
   ```

3. 准备记忆目录（见下）。至少要有一个 `core.md`；其余可以慢慢长出来。

> `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，DSH 会读它。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` = 整个插件不干活。 |
| `memoryRoot` | `<DSH_HOME>/memory` | 记忆目录，**必须可配置**。`DSH_HOME` 不设时是 `~/.dsh`。 |
| `recallModel` | `{ provider: "magpie", model: "group/dp" }` | 每轮检索的 side query 用的小模型（`{ provider, model }`）。 |
| `state` | — | `state_note` 的 TTL 设置：`moodTtlHours`（24）、`whereTtlHours`（12）、`topicTtlHours`（12）、`maxTopics`（3）。 |
| `restrictedTools` | `["memory_read","state_note","state_settle"]` | 给不合格会话 deny 的工具名单（`lib/scope.js`）。 |
| `text` | — | 可选：覆盖 `anchor.js` 的读档指令书文本。 |

资格闸读 `<memoryRoot>/scope.json`（全部可省；没有这个文件 = 对所有会话放行）：

```json
{
  "autoInject": true,
  "workspaces": ["D:\\your\\workspace"],
  "excludeSessions": [],
  "bindings": { "<session-id>": true }
}
```

- `workspaces` 非空时要求会话的 cwd 在这个白名单里；`bindings` 非空时要求会话在绑定表里；`excludeSessions` 里的会话永不注入。

## 记忆目录约定

```
<memoryRoot>/
├── core.md               # 常驻核心记忆（每轮都在）
├── state.md              # 可选：上一轮留下的状态正文（常驻块）
├── threads.md            # 可选：最近的线索（常驻块）
├── scope.json            # 可选：资格闸
├── wiki/
│   ├── index.md          # 目录（≤3000 字，会话开始注入）
│   └── <topic>.md        # 一主题一页，用 [[标题]] 互链，用 引用： 引原文
├── journal/YYYY-MM-DD.md # 日记（memory_read(date=) 读它）
├── events/ worklog/ work/ # 可选分类（清单里当类型用）
└── raw/YYYY-MM-DD.txt    # rawlog.js 写的原话落盘
```

`<memoryRoot>` 下的 `.md` 都会被扫进清单（`_` 开头和 `.bak` 除外）。`wiki/`、`journal/`、`events/`、`worklog/`、`work/` 是建议的分类目录名。

## 文件表

| 文件 | 作用 |
|---|---|
| `lib/index.js` | 插件入口 `apply(ctx, config)`：pre-step 检索预取、wiki context（880）+ 两段提示（881/882）、三块常驻 context、`memory_read` 注册、dreaming/state/anchor/scope/rawlog 调度。`export name = "dsh-amber-memory"`、`export inject = ["llm","systemPrompt","tools"]`。 |
| `lib/config.js` | `dshHome()` / `defaultMemoryRoot()` / `resolveMemoryRoot(config)`。 |
| `lib/recall.js` | 扫目录 `scanMemory`、`buildManifest`、BM25 `relevantSnippet`、`selectionPrompt`、`searchingPastPrompt`、`trustingRecallPrompt`、`filterResult`。 |
| `lib/search.js` | `pickMemory()`：`ctx.llm.stream` 的 side query + `pick_memory_files` 工具 + 合法路径过滤。 |
| `lib/wiki.js` | wiki 读侧：读页、`[[链接]]` 关系、`引用：` 抽取与过期、`indexText`、`wikiGaps`、`writePage`。 |
| `lib/memoryread.js` | `memory_read` 工具：`date` / `keyword` / `page` / 索引。 |
| `lib/dreaming.js` | `dreamPrompt` / `catchUpPrompt`、`datesBetween`、`recentRawDays`、`scheduleDreaming`、`dreaming.json` 账。 |
| `lib/blocks.js` | 三块常驻 context：`state.md`(890) → `core.md`(900) → `threads.md`(910)。 |
| `lib/state.js` | 常驻状态笔记：`state_note` / `state_settle` 工具 + context（240）+ 跨会话 `latest.json` 兜底。 |
| `lib/anchor.js` | 会话首轮的读档指令书（只给路径，不灌正文），换窗后按窗口号再给一次。 |
| `lib/scope.js` | 非合格会话 `tools.restrict({ deny })`，只动这个 agent 的 scope。 |
| `lib/rawlog.js` | 读 zstd 会话日志 → 按天写 `raw/YYYY-MM-DD.txt`（公共前缀 diff，不重复）。 |
| `lib/who.js` | 资格闸 `shouldInject(sid, memoryRoot)` + `scope.json` 读端 + 会话 cwd 解析。 |
| `docs/architecture.md` | 架构细稿：数据流、钩子顺序、算法、格式。 |
| `README.md` | 本文件。 |
| `LICENSE` | MIT License。 |

## 来源与灵感

- Anthropic — *The Components of Agent Memory*（agent memory 的组件与分层思路）
- Claude Code — `findRelevantMemories`（按需召回相关记忆文件的机制）
- `dsh-world` 的 wiki 实现（一主题一页、`[[标题]]` 互链）

以上是 **reference（灵感来源），不是代表**：本仓库是独立实现的通用版本，与上述项目或作者没有隶属、合作或背书关系。代码为本项目重写的精简通用版；没有搬运任何个人数据或私有内容。

## License

MIT License · Copyright 2026 DSH Amber Memory contributors — 见 [LICENSE](./LICENSE)。
