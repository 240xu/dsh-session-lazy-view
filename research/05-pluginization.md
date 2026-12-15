# 插件化可行性分析

> 状态：仅分析，**未做插件原型**。目标是回答「冷开逻辑能否做成 `dsh plugin add` 的 npm 包，而不是改 `node_modules` 的 `.cjs` 补丁」。

## 1. 为什么现在不是插件

现在的冷开由三部分组成：

1. `dsh-long-session/plugins/dsh-surface-checkpoint`：**写端，已经是 Cordis 插件**（不过尚未装进 lab profile，checkpoint 是用 `checkpoint-capture-0300.mjs` 离线抓的）。
2. `patch/cold-open.js`：纯逻辑模块（帧扫描、行索引、懒窗口、checkpoint 校验、`hydrateCold`）。
3. `patch/apply-wiring.cjs`：对 5 个包的**源码替换**（9 处）——这部分才是非插件形态。

`apply-wiring` 改的是：`dsh-session` 导出、`dsh-session-persistence-jsonl` 的 `readZstdPrefix` 短路、`dsh-session-data-persisted` 的 `openRead/openWrite` 冷分支、`dsh-session-store` 的 `Session` 构造器、`dsh-session-query` 的 `snapshotLive`。

## 2. 插件能挂的接缝

Cordis 插件拿到的是**活着的服务实例**，可以包方法（社区 `dsh-coldread-cache` 就这么做：挂载时替换 6 个后端方法，卸载时还原，不改 DSH 文件）。

| 服务 | 实例方法 | 能做什么 |
|---|---|---|
| `ctx.sessionPersistence`（`JsonlSessionPersistence`） | `open`、`readStoredLog`、`decodeStoredLog` | 短路解码、返回懒窗口；或包装 handle 的 `read` |
| `ctx.sessionData`（`PersistedSessionDataService`） | `openRead`、`openWrite`、`open` | 冷分支：返回不展开的 `SessionData` |
| `ctx.sessions`（`SessionStore`） | `prepare(data, options)` | 构造冷 `Session`（但 `prepare` 里调 `Session.fromData`，而 `Session` 是导出的） |
| `ctx.sessionTitle` / `ctx.tokenMeter` / `ctx.sessionQuery` / 其它 | 服务方法 | 第二层「冷-aware 快路径」的候选（`dsh-surface-checkpoint` 已经在用 `ctx.get("tokenMeter")` / `ctx.get("sessionTitle")`） |

`Session` 类从 `@deepseek-ai/dsh-session-store` 导出（`export { Session, SessionPreparation, SessionStore, validateSessionLog }`）。

## 3. 插件够不着的地方（以及它们有没有用）

### 3.1 `SurfaceManager` 不导出

`SurfaceManager` 是 `dsh-session-store/lib/index.js` 内的私有类，未出现在 export 列表。冷开的核心动作之一是把 checkpoint 的 `_state` 塞回去。

- **可行但耦合的绕法**（`hydrateCold` 目前对 `Session.fromRestore` 的内部用法同理）：先让 `Session.fromData` 造一个空 Session，再直接写 `session.surfaceManager._state = { nodes, replaceGeneration, contentGeneration, projectedMessages, projections }`、`_lastProcessedSeq = cut`、`baseSeq`、`log`、`sm.log` 等。都是下划线私有字段；需要版本守卫 + 失败回退到全量恢复。
- **干净方案**：上游导出 `Session.fromCheckpoint(...)` 工厂或导出 `SurfaceManager` / `hydrate` 接口，让插件只用公开 API。

### 3.2 模块私有函数改不到

`apply-wiring` / 0.2.x `apply-cold-open` 里改到的函数不是服务方法，而是模块内私有函数：

- `validateStoredEvents`、`freezeStoredEvents`（`dsh-session-persistence` / `dsh-session-persistence-jsonl`）
- `foldSessionTitle`（`dsh-session-title`）
- `currentItems`（`dsh-message-feedback`）
- `buildSessionEventSearchDocuments`、`observeLive` 等（`dsh-session-query` / `dsh-session-query-sqlite`）

插件不能直接替换它们，只能：
1. 包装调用它们的**服务方法**（若该功能通过服务暴露）；或
2. 绕过：在更高层接缝直接提供已冷处理的结果；或
3. 等上游。

### 3.3 0.2.x `apply-cold-open.cjs` 的 75 处 = 两类

| 类别 | 内容 | 价值 | 插件可行性 |
|---|---|---|---|
| **冷-aware 快路径** | title 记忆化 / token meter 从 checkpoint 起算 / message feedback 只折尾部 / 搜索索引增量 / projection cache `seedCells` / fork seed 物化 / prompt receipts / agent-loop resume 反向扫描 | **有价值**：否则冷会话一旦被 title / 搜索 / token meter / feedback 等碰到，又退回全量折叠 | 部分可包服务方法；部分只能改私有函数或等上游 |
| **诊断 / 无关** | provider timing、search 阶段计时、volatile system-prompt 合并、search 工具回声过滤 | **对内存目标没有价值** | — 应从方案里剔除 |

### 3.4 最小打开路径 vs 完整 UI

- **最小打开路径（4 个接缝）**：persistence 短路、data-persisted 冷分支、Session 冷初始化、session-query `snapshotLive`。这是实测 A/B 所依赖的，价值明确。
- **75 处快路径**：完整 UI 路径（列表标题、搜索、token meter、feedback、resume）都需要，否则部分交互会全量折叠。价值是真实的，但属于第二阶段。

## 4. 选项

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. 全插件** | 包 `sessionPersistence` / `sessionData` / `sessions.prepare`；用私有字段写 `surfaceManager._state` | 不改安装目录；`dsh plugin remove` 可干净卸载；跟 profile 走、升级不失效 | 私有字段耦合（需版本守卫）；75 处快路径要逐服务包装或重写 |
| **B. 上游导出 API** | 上游提供 `Session.fromCheckpoint(...)` 或导出 `SurfaceManager` / 校验钩子 | 最干净，所有人都能用 | 需要等上游；当前 0.3.0-rc.1 没有 |
| **C. 保持补丁** | 继续用 `.cjs` 改文件 | 已跑通，数字已知 | 升级即失效；卸载要手动拷 `.bak`；与社区插件形态不一致 |

**建议**：先做**最小打开路径的插件原型**（方案 A，只接 4 个接缝），验证私有字段耦合在真实 Host 上是否稳定；通过后再逐步补第二层快路径，同时向上游提 `Session.fromCheckpoint`。

## 5. 未回答问题（动手前必须先测）

1. profile 里的插件在**真实 Host** 进程内能否 `import "@deepseek-ai/dsh-session-store"`？
   裸 `node` 从 `~/.dsh/profiles/web` 解析到的是全局安装的 0.1.7（`/usr/lib/node_modules/@deepseek-ai/dsh/...`），不是 `~/opt/dsh-0300` 的 0.3.0-rc.1；这不能代表 Host 的 loader 行为（也可能说明 bundle 需要走别的 resolve 方式）。
2. 插件的 `ctx.sessionPersistence` 是否在所有 profile/预设下都能拿到（`inject` 声明顺序、服务生命周期）。
3. 包装 `decodeStoredLog` 后，`validateStoredEvents` / `freezeStoredEvents` 在内部仍会遍历 `events`；要么在更高层（`openRead`/`prepare`）绕开，要么上游提供可跳过的校验钩子。
4. 0.3.0-rc.1 的 `SessionStore.prepare` 签名与调用点（`agent-loop` 的 `SessionPreparation` 等）在冷会话下的回归验证。
5. 浏览器 UI 打开路径（不是 `/api/session.export`）的端到端验证，以及第二层快路径缺失时的实际回退行为。
