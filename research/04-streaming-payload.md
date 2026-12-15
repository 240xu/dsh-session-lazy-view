# 请求体流式序列化（streaming payload）

## 1. 问题

`dsh-llm-deepseek` 与 `@earendil-works/pi-ai` 的请求路径都用 `JSON.stringify` 把整个请求体拼成一个字符串再交给 `fetch`。

对于 13,314 条消息的会话：

- `JSON.stringify({ messages })` = **47,370,203 字符**（UTF-8 49,580,530 字节）
- 含中文 → V8 使用 two-byte 表示 → **约 90 MB** 单个字符串
- 实测 heap 峰值 +91.9 MB、RSS 增量 +233.1 MB（`rt-peak`：请求时 +90.3 MB heap）

请求结束字符串被丢弃，但峰值已经把进程内存推上去。每个请求都会重建一次。

## 2. 设计

模块：`dsh-long-session/patch/stream-payload.js`（复制到各 patch 目标旁）

- `createJsonBodyStream(body, fields)` → `ReadableStream<Uint8Array>`
  - 用生成器 `emit(value)` 逐元素/逐属性序列化：
    - 数组逐项（`undefined` 写成 `null`）
    - 对象逐属性（跳过 `undefined` / function / symbol；key 用 `JSON.stringify(key)`）
    - 其它值为 `JSON.stringify` 整体
  - 按约 64 KB 合并 fragment 后用 `TextEncoder` 编码
  - 产出字节与 `JSON.stringify({ ...body, ...fields })` **完全一致**
- `jsonBodyText(body, fields)`：拼成单个字符串，仅用于兜底与校验
- `streamPayloadEnabled()`：`DSH_STREAM_PAYLOAD !== "0"`（默认开）

## 3. 落点

1. **`dsh-llm-deepseek/lib/index.js`**（Anthropic Messages 路径）
   - import `createJsonBodyStream, jsonBodyText, streamPayloadEnabled`
   - `prepareRequestExtensions` 先 `jsonBodyText({}, extensions.fields)` 校验扩展字段可序列化（保留原本“合并失败则退回基础 body”的语义），再
     `payload = streamPayloadEnabled() ? createJsonBodyStream(body, extensions.fields) : jsonBodyText(body, extensions.fields)`
   - `fetch` 加 `duplex: "half"`
2. **`@earendil-works/pi-ai/dist/api/json-request.js`**（OpenAI completions / responses 等共用 `postJsonRequest`）
   - `body: streamPayloadEnabled() ? createJsonBodyStream(payload) : JSON.stringify(payload)`，并加 `duplex: "half"`

> 上游小瑕疵：`dsh-llm-deepseek` 声明了 `this.fetchImpl = options.fetch ?? globalThis.fetch`，但真正请求用裸 `fetch(...)`，官方 fetch 注入在这条路径上不生效。pi-ai 走 `options.fetch ?? globalThis.fetch` 是好的。若做插件包装，包 `globalThis.fetch` 两条路径都能覆盖。

## 4. 等价性验证

`stream-equiv-check.mjs`：

- 6/6 边界用例字节相等：`undefined`、数组空洞、emoji、NaN/Infinity/-0、空对象/空数组、转义字符
- 真实 payload：`ok: true`，`bytes: 49,580,530`，`consumed: 49,580,530`，`chars: 47,370,203`
- HTTP 回环（本地 server，undici `fetch` + `duplex: "half"`）：`ok: true`，`transfer-encoding: "chunked"`，`content-length: null`，服务端收到的字节与参考值相等

## 5. 真实 provider 门禁（chunked 是否被接受）

对同一 body，比较「`content-length` 字符串」与「chunked 流式」：

| provider | API | plain | streamed | 结论 |
|---|---|---|---|---|
| onyxaxis | openai-completions | 404 模型不存在 | 404 同一错误 | 一致 |
| straitapi | openai-responses | 503 `model_not_in_group` | 503 同一错误 | 一致 |
| workbuddy-cn | openai-responses | 200 `resp_a9791d…` | 200 `resp_30849a51…` | 一致（真实响应） |

能够走到「模型不存在 / 分组不含模型」这一层，说明 body 已被完整解析，chunked framing 没问题。

`stream-gate-check.mjs` 也验证了开关：

- `jsonBodyText(body, {}) === JSON.stringify(body)`：true（47,370,203 字符）
- `DSH_STREAM_PAYLOAD` 未设（默认流式）：200，`resp_f1580d6c…`
- `DSH_STREAM_PAYLOAD=0`：200，`resp_de5924d19…`

## 6. 内存 / 耗时 A/B（详见 02-measurements 第 5 节）

每变体独立进程，各 3 轮，取中位数：

| 指标 | 字符串路径 | 流式路径 | 差 |
|---|---:|---:|---:|
| 耗时 | 523 ms | 567 ms | +44 ms |
| heap 峰值增量 | 91.9 MB | 60.8 MB | −31.1 MB |
| RSS 峰值增量 | 233.1 MB | 90.0 MB | −143.1 MB |
| 绝对峰值 RSS | 455.3 MB | 303.6 MB | −151.7 MB |
| 绝对峰值 heap | 201.9 MB | 170.7 MB | −31.2 MB |

**权衡**：用约 +8% CPU 时间换 143 MB 峰值 RSS；对内存紧张的移动端值得，内存宽裕时可关掉。

## 7. 部署状态（2026-12-15）

- `dsh-long-session` 仓库新增 `patch/stream-payload.js`、`patch/apply-stream-payload.cjs`（尚未提交）。
- lab `~/dsh-lab-0300`：已打补丁。
- 生产 `~/opt/dsh-0300`：已打补丁（`dsh-llm-deepseek` + pi-ai 两处），每文件 `.bak-before-stream` 备份；**3080 进程尚未重启**（补丁在其启动之后写入）。
- 回退：设 `DSH_STREAM_PAYLOAD=0` 重启；或恢复 `.bak-before-stream`。
- 重打：`node patch/apply-stream-payload.cjs <runtime>`（幂等，锚点漂移中止）。
