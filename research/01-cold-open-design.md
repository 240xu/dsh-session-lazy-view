# 冷开设计：检查点 + 懒窗口 + 帧内切分

## 1. 问题

DSH 0.3.0-rc.1 的会话日志是 `session.v4.jsonl.zstd`：一串独立的 zstd 帧拼接。帧 0 是 header（一行 JSON），后续帧是事件批次（每行一个 JSON 事件）。恢复一个会话时，`JsonlSessionPersistence.readStoredLog` → `decodeStoredLog` → `readZstdPrefix` → `scanZstdFrames` 会：

1. 定位所有帧并解压每一帧；
2. 对每一行 `JSON.parse` 成事件对象；
3. `Session.fromData` 把全部事件经 `SurfaceManager` 折叠成 surface。

实测旗舰导入会话：`14.17 MB` zstd（`14,857,329 B`），**2 帧**（header 帧 + `14,857,171 B` body 帧），解压后 **58.8 MB** 明文，共 `33,227` 个事件（日志含 header 共 `33,228` 行）。全量恢复在脚本里峰值 `422.4 MB` RSS（仅打开、不构建消息），稳态 `217 MB`；包含请求构建时更高（见 [02-measurements.md](02-measurements.md)）。

目标：**不压缩内容**，只改变加载方式，降低「打开会话」的 RSS 与时间。

## 2. 思路

两个持久化/懒加载原语：

1. **检查点（sidecar）**：`dsh-surface-checkpoint` 在 `turn/end` / `compaction/end` / `session/created` 时，把 `SurfaceManager._state`（`nodes` / `replaceGeneration` / `contentGeneration` / `projectedMessages` / 用过的投影类型）连同身份字段和两个指纹写到 `$DSH_HOME/surface-checkpoints/<sessionId>.json`：
   - `headerHash`：header JSON 的 sha256
   - `boundaryHash`：cut 处事件的 sha256
   - `cut`：surface 折叠到的 seq

   这样前缀事件不需要再被 `SurfaceManager` 重放。
2. **懒窗口（`cold-open.js`）**：把日志暴露成一个 array-like 窗口，`at(seq)` 按需解压/解析；prefix 不 eager parse。

打开时：

- `attachCheckpoint({meta, buffer})` 校验 checkpoint 与 header/boundary，构造 `createColdWindow({buffer, cut, indexPath})`；
- `hydrateCold({Session, SessionLogOffset, sessionId, options, projections})` 用 checkpoint 的 `_state` 直接还原 `surfaceManager`，日志是懒窗口（prefix 按需，tail 正常折叠）。

任何校验失败或异常都返回 `undefined`，调用方退回原来的全量解码/恢复。

## 3. 日志/帧算法细节

### 3.1 帧边界扫描

- `frameEndAt(buf, start)`：按 zstd 帧格式解析 magic + descriptor + window/dict/content-size 头，再走 block headers（lastBlock / type / payload size），检查 checksum。不靠 `indexOf(MAGIC)` 猜帧。
- `frameHeaderPlausible(buf, start)`：只检查帧头合法（用于被截断的末帧）；内容里的假 magic 不会通过 block-header walk。
- `frameStartsIn(buf)`：一次扫描返回候选帧起始位置；完成的帧直接跳过其内容，不会在帧内找 magic。

### 3.2 帧内行索引（对单帧超大 body 的关键）

- `scanLines(buf)`：用 `Int32Array` 存每行的 `[start,end)` 字节偏移；33k 行约 `264 KB`；不创建字符串。
- `firstEventLine(buf, scanned)`：找第一行带数字 `seq` 的事件，不 materialize 整帧；得到帧的 `firstSeq`/`lastSeq`。
- `createLineIndex(buf, scanned, {preParseFrom, stats, rehydrate})`：
  - 从 `cut+1`（`preParseFrom`）起 eager parse 尾部；
  - 前缀保持字节偏移，只有访问时 `JSON.parse`；LRU 缓存默认 `256` 条，避免反复解析；
  - `release()` 释放明文；之后的访问通过 `rehydrate` 重新解压整帧（统计 `rehydrates`）；
  - 超过 `LINE_INDEX_MIN_LINES = 5000` 行的帧才走 line index（否则直接小数组解析）。

### 3.3 `createColdWindow`（窗口）

- 常量：`FRAME_CACHE=24`，`CHUNK=4 MB`，`MATERIALIZE_LIMIT=20000`，`LINE_INDEX_MIN_LINES=5000`。
- `frameAt(start,end)`：解压并构造缓存帧；大帧走 line index，小帧保留解析后的数组。
- `frameMeta(start,end)`：只解压并返回 `firstSeq/lastSeq`，不保留事件（dense index / sidecar 校验用）。
- 帧索引预建：前 4 MB 内帧数 > 2 时 `buildIndex()`（多帧日志）；单帧日志跳过（避免白解压 58 MB）。
- `walkBack(target, maxFrames=2000)`：从 EOF 向前找包含目标 seq 的帧；遇到大于 CHUNK 的帧用文件末尾作为帧尾重试。
- 窗口对象：`length` / `firstSeq` / `lastSeq` / `at` / `slice` / `materialize` / `get` / `findLast` / `entries` / `map` / `filter` / `toReversed` / `push`（幂等）/ `releaseBodies` / `close` / `__makeView` / `__makeTail`；顶层 Proxy 支持数字下标 `view[i]`。
- `attachCheckpoint`：校验 `checkpointVersion===1`、`sessionId`、`formatVersion`（`doc.formatVersion === meta.version`）、`identity`（`createdAt`/`cwd`/`isSeeded`/`inheritedEventCount`）、`boundaryHash`；通过则记录 `attach ok cut=... events=... open=...ms` 到 `$DSH_HOME/cold-open.log`。
- `hydrateCold`：从 `options.seed`（懒窗口）和 checkpoint 还原。用 `Session.fromRestore(sessionId, [], meta, ...)` 造空 Session，然后：
  - 直接用 checkpoint 的 `nodes` / `replaceGeneration` / `contentGeneration` / `projectedMessages` / `projections` 覆盖 `surfaceManager._state`；
  - `surfaceManager._lastProcessedSeq = cut`，`sm.baseSeq = cut+1`，日志用 `__makeTail(cut+1)`；
  - 恢复 `derived`（requestContext / toolHistory / title / tokenMeter）和 `firstLiveSeq`；
  - `snapshotEvents` / `ownEvents` 返回基于 fullProxy 的 slice；
  - 校验 `headerHash`、projections 的 code hash；失败返回 `undefined`。

## 4. 0.3.0-rc.1 接线（`apply-wiring.cjs`）

`apply-wiring.cjs` 对 5 个包、9 处做源码替换（幂等；锚点漂移即 abort；每个被改文件留 `.bak-before-wiring`）：

| 包 | 改动 |
|---|---|
| `dsh-session` | 导出 `attachCheckpoint`（供 JSONL 后端 import） |
| `dsh-session-persistence-jsonl` | `readZstdPrefix` 用 `attachCheckpoint` 命中后直接返回 `cold.window`，不解码 body；`freezeStoredEvents` 对 `events.__cold` 跳过整表冻结 |
| `dsh-session-data-persisted` | `openWrite`/`openRead` 冷分支：不展开窗口，返回 `ColdPersistedSessionData`（`append()` 只清 `eventsSnapshot`） |
| `dsh-session-store` | `Session` 构造器冷分支 `__coldInit`：用 `data.events.__makeTail(cut+1)` 和 checkpoint `_state` 构造 `SurfaceManager` |
| `dsh-session-query` | `snapshotLive` 对 cold 不 `structuredClone` 全量事件 |

> 注意：lab 曾因只打了部分补丁（`dsh-session` 未导出 `attachCheckpoint`）导致 `dsh-session-persistence-jsonl` import 失败、session 服务全部 pending；该修复已写回 `apply-wiring.cjs` 的 `re-export attachCheckpoint` 步骤。

## 5. 旧 `apply-cold-open.cjs` 的 75 处是什么

`dsh-long-session` 里还有一份 0.2.x 时代的 `apply-cold-open.cjs`（75 处编辑，涉及 title / token meter / message feedback / session search / projection cache / fork / agent-loop / system-prompt 等）。它的锚点依赖 `Session.fromRestore`，在 0.3.0-rc.1 中不存在，**未应用到 lab**。这些改动分两类：

- **冷-aware 快路径**（有价值）：避免冷会话被 title / token meter / message feedback / search / projection cache / fork / resume 等路径碰到时又退回全量折叠。
- **诊断/无关改动**（与内存目标无关）：provider timing、search phase timing、volatile system prompt、search 工具回声过滤等。

要验证完整的浏览器 UI 打开路径，需要把第一类快路径移植到 0.3.0-rc.1（或等插件化方案逐服务包装）。

## 6. 开关与文件约定

- 开关：`DSH_COLD_OPEN=1` 强制开；`DSH_COLD_OPEN=0` 强制关；否则看 `$DSH_HOME/cold-open.on` 是否存在。
- 检查点目录：`$DSH_HOME/surface-checkpoints/`；可用 `DSH_COLD_CHECKPOINT_DIR` 覆盖目录。
- 检查点文件名：`<sessionId>.json`；索引 sidecar `<sessionId>.idx`。
- 诊断日志：`$DSH_HOME/cold-open.log`（`attach` / `hydrate` / `capture` 统计与拒绝原因）。
