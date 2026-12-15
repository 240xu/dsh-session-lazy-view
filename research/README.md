# 长会话冷开与懒加载：研究档案

> 本目录是 `@240xu/dsh-session-lazy-view` 仓库的研究档案（研究仓库模式），记录 **DSH 0.3.0-rc.1 长会话冷开（cold open）与懒加载** 方向的实验、测量、正确性验证、限制和未决问题。
> 结论时间：2026-12-13 ~ 2026-12-15，测试机：Termux Android aarch64（Node 26.13.1）+ wuming x86_64（Node 24.22.2）。

## 核心结论（TL;DR）

1. **只打开会话（不构建消息）时，冷开是净收益。**
   - 脚本级（`WIRING_SKIP_MESSAGES=1`，真实 33,227 事件会话，cut 19,936）：
     - 首开 `217.0 → 113.2 MB` RSS（−48%），`heap 108.3 → 29.8 MB`（−73%）；
     - 第二轮 `216.9 → 148.4 MB` RSS（−32%）。
   - 真实实例（独立 `DSH_HOME` + 3090 端口，`/api/session.export` 触发）：
     - 峰值 RSS `789–794 → 405–408 MB`（−48%）；
     - 打开耗时 `2573–3097 → 731–810 ms`（约 3.5× 快）。
2. **请求态不能省。** `deriveMessages()` 必须为全部 13,314 条消息构造（约 43.8M 字符，按 DSH `CHARS_PER_TOKEN=4` 约 11M tokens）；加载方式无法避免。`deriveMessages()` 本身只多 0.3 MB heap——消息对象引用 surface 字符串，45 MB 是文本本体。发消息时 DSH 自带的 `compaction-basic`（默认 `auto: true`、`thresholdRatio: 0.8`）会在发送前压缩上下文；这是 DSH 行为，不是冷开引入的。
3. **单帧 zstd 日志（导入会话常见）的整帧解压不可避免。** 旗舰会话 14.17 MB 只有 2 帧（header 帧 + 14.85 MB body 帧），zstd 帧内无随机访问，每次打开都要一次性解压出 58.8 MB 明文。能省的是 JSON 解析和对象保留：帧内行偏移索引（`Int32Array`）只解析尾部 13,290 行，前缀按需解析（`windowDecompress: 1`、`windowLazyParses: 13290`、`windowRehydrates: 0`）。
4. **多帧日志可做帧级懒加载。** 原生会话往往多帧（本机语料最密 1017 帧 / 3.6 MB）；冷窗口只解压需要的帧。真实 462 帧小会话稳态 RSS −22%、heap −61%；合成 199 帧 10 万事件峰值 −36%、heap −82%。
5. **请求序列化峰值可减。** `JSON.stringify` 构造 47,370,203 字符（含中文 → two-byte，约 90 MB）：改为流式 JSON body（chunked）后，heap 峰值增量 91.9 → 60.8 MB（−31 MB），RSS 增量 233.1 → 90.0 MB（−143 MB），绝对峰值 455.3 → 303.6 MB（−152 MB），耗时中位 +44 ms。已打到生产 `~/opt/dsh-0300`（默认开，`DSH_STREAM_PAYLOAD=0` 可关），**尚未重启**。
6. **插件化**是分发/升级/卸载问题，不改变上面的 zstd 物理下界。插件形式尚未原型验证；主要耦合点是 `SurfaceManager` 未导出。

## 必须一起读的限定

- **实例 A/B 的触发路径**：用 `/api/session.export`（此前手工调用返回过 500，但已触发冷开；`cold-open.log` 有 `attach ok cut=19936 events=33228 open=608ms`）。不是完整浏览器 UI 打开路径，UI 路径（title / token meter / message feedback / search 等）未验证。
- **第二轮 RSS 回升**：冷开首开 113.2 MB → 第二轮 148.4 MB，因为 glibc 不归还已释放的 native buffer（第三轮起稳定）。这是 native 分配器行为，不是泄漏。
- **旧结论「冷开净负收益」已修正**：那是把 `deriveMessages()` 算进「打开」场景的结果（cold 206.6 / 289 / 290 vs full 213.7 / 216.6 / 215.5）。打开会话不构建消息，所以用户最关心的「打开」场景是净收益。
- **`releaseBodies()` 释放前缀明文**：arrayBuffers `59.5 → 0.6 MB`，但 RSS 不降（glibc 保留页）；前缀再读会重新解压整帧（rehydrate，约 170 ms）。
- **request 态全量**：`JSON.stringify` 请求体峰值约 +90 MB heap；稳态 108.8 MB 是 43.8M 字符文本本体，不压缩内容就降不下去。

## 文档索引

| 文档 | 内容 |
|---|---|
| [01-cold-open-design.md](01-cold-open-design.md) | 问题背景、日志/帧模型、检查点、懒窗口算法、0.3.0-rc.1 接线（9 处） |
| [02-measurements.md](02-measurements.md) | 全部实测数据与条件（脚本级/实例级/请求态/流式/解码器/释放） |
| [03-verification-and-limits.md](03-verification-and-limits.md) | 正确性验证矩阵、限制、语料数据问题、未验证项 |
| [04-streaming-payload.md](04-streaming-payload.md) | 请求体流式序列化：设计、等价性、provider 验证、内存 A/B、开关 |
| [05-pluginization.md](05-pluginization.md) | 插件化可行性：可用接缝、私有内部、不能插件化的部分的价值、选项 |
| [06-community.md](06-community.md) | 社区项目扫描与 `dsh-coldread-cache` 对比 |
| [07-reproduce.md](07-reproduce.md) | 复现命令、工具清单、原型代码位置 |

## 状态一览（2026-12-15）

| 项 | 状态 |
|---|---|
| 等价性 spike（checkpoint + 尾折叠 ≡ 全量折叠） | ✅ `VERDICT: EQUIVALENT`，13,314 nodes，0 unresolved |
| 懒窗口 / 帧内切分 / 合成多帧 | ✅ `WINDOW` / `LINE-INDEX` / `MULTIFRAME` / `SYNTHETIC: PASS` |
| 0.3.0-rc.1 接线（5 包 9 处） | ✅ lab 已应用，`WIRING: PASS`（nodes / messages / eventAt / snapshotEvents / append seq 全等） |
| 实例级 A/B（冷开开/关） | ✅ 2 轮，峰值 RSS −48%，打开 3.5× |
| 流式请求体 | ✅ 字节等价 49,580,530 B；3 个真实 provider 通过；生产已打补丁（未重启） |
| 解码器复用（私有 stream handle） | ❌ 不采用：2 帧旗舰会话收益 0；1017 帧会话 58.9 → 18.7 ms（3.15×），绝对收益几十 ms，且耦合 Node 私有 API |
| `releaseBodies()` 释放前缀明文 | ✅ arrayBuffers 59.5 → 0.6 MB；❌ RSS 不降（glibc） |
| 浏览器 UI 完整打开路径 | ❌ 未验证（需要 0.2.x 那 75 处 cold-aware 快路径的 0.3.0 移植） |
| 插件化原型 | ❌ 未开始（本目录 05 是可行性分析） |

## 代码与实验产物位置

- 原型与工具：`~/dsh-long-session`（remote `https://github.com/juanweimao/dsh-long-session.git`）
  - `patch/cold-open.js`：懒窗口 / 帧扫描 / 行索引 / 检查点校验 / hydrate
  - `patch/apply-wiring.cjs`：0.3.0-rc.1 接线（9 处）+ 幂等 / 锚点漂移中止
  - `patch/stream-payload.js` + `patch/apply-stream-payload.cjs`：请求体流式序列化
  - `plugins/dsh-surface-checkpoint/`：检查点写入端（插件形态）
  - `tools/*.mjs`：验证与基准脚本
- 本仓库：`research/` 文档 + `lib/` 插件实现（只读 lazy viewer）。

## 研究日期

2026-12-13 ~ 2026-12-15（Asia/Shanghai）
