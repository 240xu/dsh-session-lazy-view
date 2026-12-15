# 正确性验证、限制与未验证项

## 1. 正确性验证矩阵

| 检查 | 对象 | 结果 |
|---|---|---|
| `checkpoint-equiv-0300.mjs` | checkpoint + 尾折叠 vs 全量折叠 | `VERDICT: EQUIVALENT`；13,314 nodes；0 unresolved |
| `spike-cold-open-0300.mjs` | 真实 33k 会话冷开 | `EQUIVALENT (append-only)` |
| `cold-window-check-0300.mjs` | 真实 33k / 17 事件日志 | `WINDOW: PASS` ×2 |
| `line-index-check-0300.mjs` | 行索引 + 严格帧扫描（含假 magic 诱饵） | `LINE-INDEX: PASS`：at/slice/materialize/下标访问全等；越界 undefined；诱饵魔数只出 1 个事件 |
| `synthetic-surface-check-0300.mjs` | projection、replacement、3 次 cross-cut、code-hash 拒绝 | `SYNTHETIC: PASS` |
| `synthetic-multiframe-check-0300.mjs` | 3,001 帧 / 192,000 事件，一次索引 | `MULTIFRAME: PASS` |
| `checkpoint-capture-0300.mjs` | 检查点写入端 round-trip | `CHECKPOINT: PASS`（cut / nodes / generations / projectedMessages / digest 全等） |
| `wiring-check-0300.mjs` | 0.3.0-rc.1 接线后的真实会话 | `WIRING: PASS` |
| `stream-equiv-check.mjs` | 流式 JSON 字节等价 | 6/6 边界用例 + 真实 payload 49,580,530 B 逐字节相等 + HTTP chunked 回环相等 |
| 真实 provider chunked 门禁 | onyxaxis / straitapi / workbuddy-cn | 前三者 plain 与 streamed 返回**同一状态**（404 / 503 / 200）；workbuddy 两次均真实 200 响应 |
| `stream-gate-check.mjs` | 开/关 kill switch | `jsonBodyTextEqualsStringify: true`（47,370,203 字符）；stream on 200、string off 200 |

`WIRING: PASS` 细节（真实 33,227 事件会话，cut 19,936）：

- surface `nodes`: 13,314 完全相同
- `replaceGeneration` / `contentGeneration`: 相同
- `projectedMessages`: 相同
- `deriveMessages()`: 13,314 条消息全部相同
- `data.eventAt(seq)`: 0 / cut / end 相同
- `data.snapshotEvents(0, 20)`: 相同
- 冷恢复后 `append`：`seq = 33227`（续接正确）
- `firstLiveSeq = 19,937`，`inheritedEventCount = 0`

## 2. 限制（必须向用户交代）

1. **单帧 zstd 不能懒解压。**
   zstd 帧内没有随机访问；旗舰导入会话只有 2 帧（header + 14.85 MB body），每次打开必须一次性解压出 **58.8 MB** 明文。能省下的是之后的 JSON 解析与事件保留。
   多帧日志才能只解压需要的帧；本机原生会话多数多帧（最密 1017 帧 / 3.6 MB）。

2. **峰值 RSS 仍包含这次解压。**
   `releaseBodies()` 把 arrayBuffers 从 59.5 MB 降到 0.6 MB，但 RSS 不降（glibc 不把释放的 native 页还给 OS）；第二轮冷开 RSS 从 113.2 回升到 148.4，第三轮起稳定。这不是泄漏。

3. **前缀明文占比 79.5%。**
   58.8 MB 明文里 46.7 MB 是 checkpoint 已覆盖的前缀，12.1 MB 才是尾部所需；不调用 `releaseBodies` 时它们一直留在 arrayBuffers 中。调用后前缀读会重解压整帧（≈170 ms/次，`rehydrates=1`）。

4. **跨 cut 读会重解压。**
   `surfaceOp: replace` 才会产生 cross-cut 读；实测真实会话 0 次。

5. **请求态全量不可省。**
   发消息要 `deriveMessages()` 13,314 条消息（43.8M 字符，≈11M tokens）。`deriveMessages` 本身只 +0.3 MB heap；45 MB 是文本本体。请求结束后稳态仍约 108.8 MB。
   11M tokens 对 128k 窗口约 86 倍；`dsh-base` 自带 `compaction-basic` 默认 `auto: true` / `thresholdRatio: 0.8`，真正发送时 DSH 会自动压缩上下文 —— 这是 DSH 行为，不是冷开引入的；用户拒绝的是我们主动加 compaction，与此无关。

6. **多帧性能代价。**
   462 帧小会话：冷开打开反而略慢（167 → 257 ms，一次性帧索引预建），稳态 RSS 只 −22%；索引扫描造成 889 次解压。预建索引之前它会解码 2,976 帧、峰值 166 MB（比 full 108 MB 更高）。

7. **UI 完整打开路径未验证。**
   实例 A/B 的触发是 `/api/session.export`（该端点可能返回 500，但冷开已发生、`cold-open.log` 有 attach 记录），不是浏览器 UI 点击打开。`apply-wiring.cjs` 只是 9 处最小接线；0.2.x 的 75 处 cold-aware 快路径（title / token meter / message feedback / search / projection cache / fork / resume 等）没有移植到 0.3.0-rc.1，完整 UI 路径中这些消费方可能再次全量折叠日志。
   另外 lab 树曾因只打了部分补丁（缺 `attachCheckpoint` 导出）导致 persistence import 失败、session 服务全部 pending；已修复并写回 `apply-wiring.cjs`。

8. **语料数据问题（与冷开无关）。**
   本机 45 个会话经 0.3.0-rc.1 surface validator：43 合法；`session-436c20ab…` 是 v2 旧格式；`session-5b38ad99…`（1,756 事件 / 751 帧）与 `session-44711190…`（216 事件）含 `sourceEventSeqs: [[10,14]]` 嵌套数组（message-ops/v1 回滚路径写出），在 0.3.0-rc.1 下**全量恢复也打不开**。

9. **解码器复用不采用。**
   单帧旗舰会话（2 帧）收益为 0；1017 帧会话 58.9 → 18.7 ms（3.15×）但绝对只省几十 ms，且绑定 Node 私有 stream 内部结构（`_handle` / `_writeState` / `kError`）。

10. **插件化尚未原型验证。**
    `SurfaceManager` 不导出；`Session` 在 `dsh-session-store` 导出；`validateStoredEvents` / `freezeStoredEvents` 等模块私有函数无法从插件改到；profile 插件在真实 Host 下 import `@deepseek-ai/dsh-session-store` 是否可行还未测（裸 node 从 profile 目录解析到的是全局 0.1.7，不代表 Host 行为）。

## 3. 其它记录

- **内核对内存说的修正**：早期把 `deriveMessages()` 放进「打开」测量，得出「冷开含派生消息时 RSS 净负」；后来用 `WIRING_SKIP_MESSAGES=1` 重新测「只打开」场景，得到首开 −48% / heap −73%。打开会话不需要构建消息，所以两者是不同场景，结论以「只打开」为准，请求态单列。
- **`deriveMessages` 成本**：+0.3 MB heap（引用字符串），不是 45 MB。
- **旧 doc 状态**：`dsh-long-session/docs/port/2026-12-14-wiring-results.md` 仍记录着「含 deriveMessages」的负结论（且未包含后续的只打开测量、流式序列化、实例 A/B）；本目录为最新汇总。
