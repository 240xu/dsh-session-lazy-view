# 复现与实验产物

实验原型在同机 `~/dsh-long-session` 仓库（remote `https://github.com/juanweimao/dsh-long-session.git`），本目录只保存结论与数据。以下命令以手机 Termux 环境为例。

## 1. 被试会话与检查点

```bash
BIG=$HOME/.dsh/sessions/--data-data-com.termux-files-home--/session-6f6914a0-1095-f759-a4a5-1506e7906e3c/session.v4.jsonl.zstd
SC=$HOME/dsh-long-session/.spike/checkpoints/session-6f6914a0-1095-f759-a4a5-1506e7906e3c.json
```

- 会话：14.17 MB zstd / 2 帧 / 33,227 事件 / 58.8 MB 明文。
- 检查点由 `tools/checkpoint-capture-0300.mjs` 离线写出（44 KB，`cut=19936`），或由 `dsh-surface-checkpoint` 插件在线写入 `$DSH_HOME/surface-checkpoints/`。
- lab 运行时：`~/dsh-lab-0300`（冷开接线 + 流式补丁）；生产：`~/opt/dsh-0300`（仅流式补丁）。

## 2. 正确性

```bash
# 全量折叠 vs checkpoint+尾折叠（不需要 runtime）
node tools/checkpoint-equiv-0300.mjs "$BIG" 19936
# → VERDICT: EQUIVALENT（13,314 nodes / 0 unresolved）

# 冷窗口（不需要 runtime）
node tools/cold-window-check-0300.mjs "$BIG"
# → WINDOW: PASS

# 帧内行索引（含假 magic 诱饵）
node tools/line-index-check-0300.mjs "$BIG"
# → LINE-INDEX: PASS

# 接线后的 Session 等价（需要 DSH_RUNTIME 指向打了 wiring 的树）
DSH_RUNTIME=$HOME/dsh-lab-0300 node --expose-gc --max-old-space-size=3072 \
  tools/wiring-check-0300.mjs "$BIG" "$SC"
# → WIRING: PASS（nodes / projectedMessages / messages / eventAt / snapshotEvents / append seq）
```

## 3. 内存

```bash
# 只打开、不构建消息（脚本级，2 轮）
WIRING_SKIP_MESSAGES=1 WIRING_REPEAT=2 DSH_RUNTIME=$HOME/dsh-lab-0300 \
  node --expose-gc --max-old-space-size=3072 \
  tools/wiring-memory-0300.mjs "$BIG" "$SC" cold
WIRING_SKIP_MESSAGES=1 WIRING_REPEAT=2 DSH_RUNTIME=$HOME/dsh-lab-0300 \
  node --expose-gc --max-old-space-size=3072 \
  tools/wiring-memory-0300.mjs "$BIG" "$SC" full
```

不带 `WIRING_SKIP_MESSAGES=1` 即「含 `deriveMessages`」的请求态对照（旧负结论的测量条件）。

## 4. 真实实例级 A/B（独立 DSH_HOME + 3090）

```bash
# ~/.dsh-cold 已拷贝 ~/.dsh（99MB），含检查点和 cold-open.on
node .spike/instance-cold-ab.mjs
```

`instance-cold-ab.mjs` 每轮：停 3090 实例 → 用 `DSH_HOME=~/.dsh-cold` 启动 `~/dsh-lab-0300` → 等 token → `GET /api/session.export?sessionId=…` → 采样 `/proc/<pid>/status` 的 VmRSS → 停实例。冷开开关用 `DSH_COLD_OPEN=0` 做 OFF 对照。

## 5. 其它实验脚本（`.spike/`，本地实验草稿）

| 脚本 | 用途 | 产出 |
|---|---|---|
| `.spike/token-est.mjs` | 消息文本量、token 估算、按角色分布 | `textChars=43,800,717` 等 |
| `.spike/rt-layers.mjs` | 全量加载各阶段 heap/RSS | 基线 → log → surface → messages → payload |
| `.spike/rt-peak.mjs` | 请求峰值与释放回落 | steady 108.8 / during 199.1 / after 108.8 |
| `.spike/frames-count.mjs` / `decoder-probe.mjs` | 数帧、帧大小、整帧解码耗时 | 2 帧 / 58.8 MB / 1052 ms |
| `.spike/decoder-ab.mjs` | 公开逐帧 vs 复用私有 zstd 上下文 | 58.9 vs 18.7 ms（1017 帧会话） |
| `.spike/prefix-bytes.mjs` | cut 前后明文占比 | 前缀 46.7 MB（79.5%）/ 尾 12.1 MB |
| `.spike/release-win.mjs` | releaseBodies 的 arrayBuffers / RSS | arrayBuffers 59.5→0.6 MB；RSS 不降 |
| `.spike/stream-equiv-check.mjs` | 流式 JSON 字节等价 + HTTP 回环 | 49,580,530 B 全等 |
| `.spike/stream-memory-one.mjs` | 流式 A/B 单变体进程 | 3 轮数据（§02 第 5 节） |
| `.spike/chunked-gate.mjs` | 3 个真实 provider 是否接受 chunked | 状态一致 / workbuddy 200 |
| `.spike/stream-gate-check.mjs` | kill switch + jsonBodyText 等式 | 开/关都 200 |
| `.spike/instance-cold-ab.mjs` | 实例级冷开 A/B | 789→408 MB / 3.5× |

## 6. 部署/回滚速查

- 冷开开关：`DSH_COLD_OPEN=0` 强制关、`1` 强制开；默认看 `$DSH_HOME/cold-open.on`。
- 冷开补丁应用：`node patch/apply-wiring.cjs <runtime>`（幂等；锚点漂移中止；备份 `.bak-before-wiring`）。
- 流式补丁应用：`node patch/apply-stream-payload.cjs <runtime>`（幂等；备份 `.bak-before-stream`）；关闭用 `DSH_STREAM_PAYLOAD=0`。
- 生产 `~/opt/dsh-0300` 当前只有流式补丁且 3080 未重启；冷开未上生产。
- 实验 `~/.dsh-cold`（99MB）保留；3090 实例已停。
