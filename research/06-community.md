# 社区项目扫描与对比

> 2026-12-14 通过 DSH 插件市场索引与 GitHub 搜索做的扫描。结论只代表当时可见的内容。

## 1. 生态概况

- `dshworks/awesome-dsh-plugins` 的 **Memory & sessions** 分类约 **6,961** 条；`https://cdn.dsh.so/market/index.json` 认证市场用 `memory / session / compaction` 搜出 60 条；GitHub `dsh-plugin` topic 下大量仓库。
- 绝大多数围绕 **compaction / memory / handoff**（改内容、折上下文）或 **session 管理 / 搜索 / 只读查看**。
- 专门处理「首次冷读加载方式」的只有 `dsh-coldread-cache` 一个；没有发现第二个 cold open 实现。

## 2. 唯一直接相关的项目：`dsh-coldread-cache`

仓库：<https://github.com/iuuuuuuuu/dsh-coldread-cache>

它的定位是**「追加后读取」的常驻解析缓存**，不是首次打开的冷开：

- 不改 DSH 安装目录文件；挂载时在运行中的 `dsh-session-persistence-jsonl` 实例上替换 6 个方法，卸载时还原。
- 根因描述与我们一致：JSONL 后端本身只缓存 2 条日志、key 是 stat 派生的 revision，**每次追加都会改 revision** → 几乎每次读都整份冷读。
- 做法：每个会话保留一个常驻解码器，文件没变直接返回；变长时只读新增字节并喂给常驻解码器；其它情况回退到后端原逻辑。
- 实测：
  - 追加后一次读：原始 2.9–6.0 s → 挂插件 0.13–0.51 s（5.8×–12.5×；修掉每轮全量冻结后约 22×–64×）
  - 常驻预算默认 128 MB（源字节）≈ 1 GB 堆（解析后内存 ≈ 源字节 8×）
  - 头部缓存：`list()` 1499 → 762 ms（1.97×）；`listArtifacts` 2964 → 701 ms（4.23×）
  - 解码器：它也用 Node 私有 zstd 复用上下文，实测 2.07×
- 它对「只读打开能否免费」的原话（要点）：**这只能保护「追加后读」；「让只读打开真正免费」仍然是 core change**。
- 与我们的关系：**互补**。它省重复冷读（驻留进程、追加后读取），我们省首次冷读（打开时不用折叠前缀）；都指向「整份冷读是根因」。

## 3. 其它只读 / 帧工具（改不到加载路径）

| 项目 | 是什么 |
|---|---|
| 本仓库 `@240xu/dsh-session-lazy-view` | 只读会话查看器：stat-only 列表 + 只解压最后 1–2 帧的 tail 查看/搜索/时间线；不改变 DSH 正常加载路径 |
| [dsh-session-repair](https://dsh-plugin.org/plugins/snow-the/dsh-session-repair) | 修复会话帧 / 未知事件，扫描帧数/行数/header 校验，只读 scan 与写入修复分开 |
| [dsh-session-health](https://awesome-dsh-plugin.com/p/omdsh-dev/dsh-session-health) | 会话健康 / 帧扫描（与官方 `scanZstdFrames` 的差分测试） |
| [dsh-zstd-frame](https://dsh.deepseek404.com/detail.php?id=hy-sde%2Fdsh-zstd-frame) | 提取出的 zstd frame primitives（scan / compress / decompress / multi-frame decoder） |
| [dsh-session-search-pro](https://github.com/LeslieWylie/dsh-session-search-pro) | 直接读会话文件、做帧扫描/全文搜索 |

这些帮的是「查看 / 修复 / 搜索」，都没有改变 `Session` 恢复时「解码整帧 + `JSON.parse` 全部行 + `SurfaceManager` 全量折叠」的路径。

## 4. 社区生态大方向（供背景）

- 压缩/记忆类：`dsh-auto-compaction`、`dsh-refuse-compaction`、AgentFrame `dsh-compaction`（[讨论 #866](https://github.com/deepseek-ai/deepseek-harness/discussions/866)）、`dsh-fish-memory`、`dsh-suzu-memory` 等；`dsh-coldread-cache`、本仓库之外的冷加载未见实现。
- 插件目录：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin>；讨论 #4997 介绍 DSH Plugin Hub（[链接](https://github.com/deepseek-ai/deepseek-harness/discussions/4997)）。

## 5. 我们的定位

- **首次冷读 / 冷开**：检查点 + 懒窗口 + 帧内行索引，**不改内容**，只优化加载。
- 不重复社区已经做过的：不重写压缩/handoff/记忆，不做常驻解析缓存（那是 `dsh-coldread-cache` 的地盘）。
- 潜在组合：cold open（首次） + 常驻解析缓存（追加后重复读）两者叠加，可覆盖「打开」与「追加后读」两条路径。
