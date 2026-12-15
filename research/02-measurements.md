# 实测数据（2026-12-13 ~ 2026-12-15）

## 0. 测量环境与数据源

- **手机**：Termux Android aarch64，Node 26.13.1，`--expose-gc --max-old-space-size=3072`。
- **wuming**：x86_64，Node 24.22.2（用于跨版本对照）。
- **会话**：`session-6f6914a0-1095-f759-a4a5-1506e7906e3c`
  - 日志 `14.17 MB` zstd（`14,857,329 B`）
  - 帧数 **2**（header 帧 + `14,857,171 B` body 帧）
  - 解压后 **58.8 MB** 明文
  - 事件 **33,227**（日志含 header 共 33,228 行）；cut = **19,936**
  - surface nodes / messages = **13,314**
  - 消息文本 **43,800,717** 字符（user 0.01M / assistant 33.41M / tool 10.38M）
- **检查点**：`session-6f6914a0-….json`，44 KB，`cut=19936`
- **冷窗口统计**（真实日志）：`decompress=1`、`lineIndexes=1`、`lazyParses=13290`、`rehydrates=0`

> 不同阶段的测量条件不同，下面按时间/场景分开列，**不要跨表直接比较绝对数**。

## 1. 第一代（frame-split 阶段，脚本级）

来源：`dsh-long-session/docs/port/2026-12-14-frame-split-results.md`。
这一代的 full 基线持有两份解码日志，绝对 RSS 偏高；冷开的数字仍可参考，最终结论以第 2 节为准。

真实导入会话（33,227 事件，2 帧，cut 19,936）：

| 指标 | full restore | cold open | 变化 |
|---|---:|---:|---:|
| peak RSS（手机） | 417.8 MB | 202.1 MB | −52% |
| steady RSS（手机） | 343.1 MB | 111.3 MB | −68% |
| heapUsed（手机） | 112.6 MB | 29.8 MB | −74% |
| external（手机） | 73.0 MB | 3.1 MB | −96% |
| open time（手机） | 1057 ms | 638 ms | −40% |
| peak RSS（wuming） | 395.7 MB | 248.5 MB | −37% |
| steady RSS（wuming） | 395.7 MB | 189.7 MB | −52% |
| heapUsed（wuming） | 117.6 MB | 30.6 MB | −74% |

原生多帧会话（1,782 事件，462 帧）：

| 指标 | full restore | cold open | 变化 |
|---|---:|---:|---:|
| steady RSS | 110.4 MB | 85.7 MB | −22% |
| heapUsed | 26.2 MB | 10.2 MB | −61% |
| decompressions | — | 889（462 index + reads） | — |

补：未做帧索引预建前，同一会话解码 2,976 帧，峰值 166 MB > full 的 108 MB；预建帧索引后才可用。

合成多帧（99,999 事件，199 帧）：

| 指标 | full restore | cold open | 变化 |
|---|---:|---:|---:|
| peak RSS | 302.0 MB | 193.6 MB | −36% |
| heapUsed | 118.1 MB | 21.4 MB | −82% |

（该合成会话每帧 500 行，低于 `LINE_INDEX_MIN_LINES=5000`，走帧级路径；`windowLineIndexes: 0` 属预期。）

## 2. 最终「只打开」脚本级测量（`WIRING_SKIP_MESSAGES=1`）

条件：真实会话，cut 19,936，同一进程形状；`wiring-memory-0300.mjs`，不调用 `deriveMessages()`。

| 轮次 | full RSS / heap | cold RSS / heap | cold heapTotal |
|---|---:|---:|---:|
| 1 | 217.0 MB / 108.3 MB | **113.2 MB / 29.8 MB** | 60.2 MB |
| 2 | 216.9 MB / 108.5 MB | **148.4 MB / 29.8 MB** | 80.2 MB |
| peak | **422.4 MB** | **247.6 MB** | — |

- 首开 RSS −48%，稳态 −32%，heap −73%。
- 窗口统计：`windowLazyParses: 13290`、`windowDecompress: 1`、`windowRehydrates: 0`。
- 第二轮 RSS 回升（113.2 → 148.4）是 glibc 不归还 native buffer；第三轮起稳定。

## 3. 真实实例级 A/B（独立 `DSH_HOME`，3090 端口）

条件：`~/dsh-lab-0300` 运行时；`~/.dsh-cold` 独立 DSH_HOME（含 checkpoint 与 `cold-open.on`）；每轮重启实例，冷开开/关交替；触发接口 `/api/session.export?sessionId=…`。
**注意**：这个触发不是完整浏览器 UI 打开路径；`session.export` 在此前手工调用时返回过 500，但冷开 attach 已发生，`cold-open.log` 有记录。该 A/B 在流式序列化补丁之前完成。

| 轮次 | 模式 | bootRss | idleRss | peakRss | settledRss | peak 增量 | openMs | cold attach |
|---|---|---:|---:|---:|---:|---:|---:|---|
| 1 | cold ON | 280 | 279 | **408** | 349 | +129 | **731** | 608 ms |
| 1 | cold OFF | 268 | 272 | **789** | 428 | +517 | 3097 | — |
| 2 | cold ON | 267 | 272 | **405** | 344 | +133 | **810** | 653 ms |
| 2 | cold OFF | 274 | 276 | **794** | 588 | +518 | 2573 | — |

- 峰值 RSS −381 MB（−48%）；打开耗时约快 3.5×。
- `cold-open.log`：`attach session-6f6914a0-… ok cut=19936 events=33228 open=608ms` / `open=653ms`（另有直接 curl 时的 506ms / 664ms，共 4 次 attach ok）。
- 关冷开的轮次 `cold-open.log` 无 attach 行。

## 4. 请求态分层（同一会话，全量加载 + 消息 + 序列化）

`--expose-gc`，逐阶段强制 GC 后记录（脚本 `.spike/rt-layers.mjs` / `.spike/rt-peak.mjs`）：

| 阶段 | heap | RSS |
|---|---:|---:|
| baseline | 9.6 MB | 65.4 MB |
| 1 log loaded | 107.9 MB | 218.1 MB |
| 2 surface folded | 108.5 MB | 208.8 MB |
| 3 messages derived | **108.8 MB** | 209.5 MB |
| 4 payload stringified | **199.1 MB** | **299.7 MB** |

另一组（`rt-peak.mjs`）：

| 阶段 | heap | RSS |
|---|---:|---:|
| baseline | 9.6 MB | 66.2 MB |
| runtime steady | 108.8 MB | 211.2 MB |
| during request | 199.1 MB | 301.7 MB |
| after release | 108.8 MB | 211.3 MB |
| second request | 199.1 MB | 302.8 MB |
| after second | 108.8 MB | 212.5 MB |

- `deriveMessages()` 只 +0.3 MB heap（108.5 → 108.8）：消息对象引用 surface 字符串，不复制内容。我早期说“`deriveMessages` 吃 45 MB”是错的，45 MB 是文本本体。
- 请求峰值 +90.3 MB heap 来自 `JSON.stringify`（47.37M 字符，中文 → two-byte ≈ 90 MB 字符串）；请求结束释放，回落稳态。
- request 稳态 108.8 MB 无法通过加载方式降低；除非不保留文本或压缩内容。

### 4.1 请求态（含 `deriveMessages`）时的冷开对照（修正前的负结论）

来源：`dsh-long-session/docs/port/2026-12-14-wiring-results.md`，`wiring-memory-0300.mjs` 未跳过消息，3 轮：

| 轮次 | full RSS / heap | cold RSS / heap |
|---|---|---:|
| 1 | 213.7 / 108.4 | 206.6 / 97.4 |
| 2 | 216.6 / 108.6 | 289.0 / 96.6 |
| 3 | 215.5 / 108.6 | 290.3 / 96.7 |

- heap 更小（97 vs 108），但 RSS 从第二轮起更差（+73 MB），因为冷开还要按需解析全部前缀节点来构建消息，且 native allocator 不归还。
- **这正是“只打开不构建消息”结果不同的原因**：打开会话时并不需要这些消息。

## 5. 请求体流式序列化 A/B

每变体独立进程，各 3 轮，`--expose-gc`；同一份 47.37M 字符 payload：

| 轮次 | 模式 | ms | base heap / RSS | peak heap / RSS | heap Δ | RSS Δ |
|---|---|---:|---|---|---:|---:|
| 1 | string | 523 | 110.0 / 222.8 | 201.8 / 455.9 | 91.9 | 233.1 |
| 2 | string | 530 | 109.9 / 222.3 | 202.0 / 455.3 | 92.1 | 232.9 |
| 3 | string | 457 | 110.1 / 209.0 | 201.9 / 442.1 | 91.8 | 233.1 |
| 1 | stream | 567 | 110.0 / 223.0 | 170.7 / 303.6 | 60.8 | 80.7 |
| 2 | stream | 582 | 110.1 / 212.0 | 169.3 / 302.0 | 59.2 | 90.0 |
| 3 | stream | 567 | 110.0 / 221.7 | 171.5 / 313.2 | 61.5 | 91.5 |

中位数：

| 指标 | string | stream | 差 |
|---|---:|---:|---:|
| ms | 523 | 567 | **+44 ms**（约 +8%） |
| heap Δ | 91.9 MB | 60.8 MB | **−31.1 MB** |
| RSS Δ | 233.1 MB | 90.0 MB | **−143.1 MB** |
| peak heap | 201.9 MB | 170.7 MB | −31.2 MB |
| peak RSS | 455.3 MB | 303.6 MB | **−151.7 MB** |

> 更正：早先对话里写的「+110 ms」是区间跨度的比较（457–530 vs 567–582）；同口径中位数是 **+44 ms**。

## 6. 解码器复用 A/B

- 旗舰会话：**2 帧**（header + 14,857,171 B body），`windowTargetLines=13290` 只覆盖 **1 帧**；`decodeAllMs=1052`、`perFrameMs=526`——整帧解压是主要成本，帧数太少，逐帧固定开销优化收益为 0。
- 本机语料扫描：38 个 >200 KB 会话，**8 个 >100 帧**；最密为 `session-c6aaad6c`：3.6 MB / **1017 帧**。
- 在 1017 帧会话上 A/B（交替轮次、每轮强制 gc、5 轮中位、解码字节完全相等）：

| | 中位耗时 |
|---|---:|
| 逐帧 `zstdDecompressSync`（公开 API） | 58.9 ms |
| 复用私有 stream 上下文 | 18.7 ms |
| 倍数 | **3.15×** |

结论：**不采用**。绝对收益几十 ms，旗舰会话为 0，且要耦合 Node 私有 `_handle` / `_writeState` / `kError`。

## 7. 前缀明文与 `releaseBodies()`

旗舰会话 body 帧明文 58.8 MB；按 cut（行 19,939）切分：

| 区域 | 明文 |
|---|---:|
| 前缀（checkpoint 已覆盖，不需要解析） | **46.7 MB（79.5%）** |
| 尾部（窗口真正需要） | 12.1 MB |

`release-win.mjs` 实测（`--expose-gc`）：

| 阶段 | heap | external | arrayBuffers | RSS |
|---|---:|---:|---:|---:|
| baseline | 4.5 MB | 2.3 MB | 0.1 MB | 50.8 MB |
| opened | 24.2 MB | 61.8 MB | **59.5 MB** | 158.9 MB |
| after-fold-walk | 24.8 MB | 61.9 MB | 59.5 MB | 266.5 MB |
| after-releaseBodies | 24.8 MB | 61.9 MB | **0.6 MB** | 263.6 MB |
| after-prefix-read | 24.1 MB | 61.9 MB | 59.5 MB | 265.8 MB |

- `releaseBodies()` 确实丢掉了明文（arrayBuffers 59.5 → 0.6 MB），但 **RSS 基本不降**（263.6）——glibc 保留已释放的 ArrayBuffer 页。
- 之后读前缀 `at(seq)` 仍正确：`rehydrate` 重新解压整帧（`rehydrates=1`），代价约 170 ms/次。
- 释放前后窗口 stats：`decompress=1`、`lineIndexes=1`、`lazyParses=33228`、`get=33228`；前缀读后 `get=33268`、`bytes` 36,183,081 → 51,040,252、`rehydrates=1`。

## 8. 文本与 token 估算

`token-est.mjs`（全量加载、13,314 条消息）：

| 项 | 值 |
|---|---:|
| 事件 | 33,227 |
| 消息 | 13,314 |
| 文本字符 | 43,800,717 |
| JSON（messages 数组） | 47,370,190 字符 |
| JSON（`{messages}` 请求体） | 47,370,203 字符 |
| UTF-8 字节 | **49,580,530 B** |
| 按 4 字符/token（DSH `CHARS_PER_TOKEN`） | **≈ 10.95M tokens** |
| 按 3.5 字符/token | ≈ 12.51M tokens |
| 按 2.2 字符/token（中文密集） | ≈ 19.91M tokens |

- 消息按角色：user 0.01M chars / assistant 33.41M chars / tool 10.38M chars。
- 128k 上下文窗口对比 ≈11M tokens → 约 **86 倍**；DSH `compaction-basic` 默认 `auto: true`, `thresholdRatio: 0.8`，发消息时会自动触发压缩（DSH 自身行为，与冷开无关）。
