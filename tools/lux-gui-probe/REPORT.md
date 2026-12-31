# Lux GUI PR 1 · 协议验证报告（T04 能力矩阵）

**v0.1 · 2026-12-31 · 记录人 lux**

环境：`lux-serve` 0.2.5（`~/LangChainPractice/Lux-code` 工作区），隔离 agentDir
（`~/IdeaProjects/lux-gui-probe/agentdir`，`LUX_CODING_AGENT_DIR`），`stub-model.mjs` 当模型
（OpenAI 兼容 SSE，可控制输出：`TOOL` / `SLOW` / `FAIL` / 普通文本）。全部断言在
`probe/*.ts`，夹具在 `fixtures/`。

复现：`node stub-model.mjs` → `LUX_CODING_AGENT_DIR=… LUX_SERVE_PORT=8899 lux-serve` →
`node probe/s1-basic.ts` 等。

---

## 1　能力矩阵（T04）

| 能力 | ACP（`/acp` WS） | HTTP（`/sessions…`） | 结论 |
| --- | --- | --- | --- |
| 握手/能力发现 | `initialize` ✅ | `/health` ✅ | 可用 |
| 列会话 | `session/list {cwd}` ✅（**无 running/status**） | `GET /sessions?cwd=`（有 running/status） | 两处互补；**`?cwd=` 有 bug**（见 §3-11） |
| 新建 | `session/new {cwd, mcpServers:[]}` ✅ | `POST /sessions {cwd}` | **`mcpServers` 是必填**，漏了 → `-32602` |
| 恢复（不重放） | `session/resume {sessionId, cwd}` ✅ | — | 可用（本次未细测） |
| 加载 + 历史重放 | `session/load` ✅（整条消息一个 chunk） | — | 可用；**生成中加载会缺 delta**（§3-10） |
| 发送 | `session/prompt` ✅（turn 结束才返回） | `POST /sessions/:id/prompt` ✅ | 可用 |
| 取消 | `session/cancel` → `stopReason: cancelled` ✅ | `POST …/cancel` | 可用 |
| 流式文本 | `session/update · agent_message_chunk` ✅ | SSE `text_delta` | 可用 |
| 思考流 | `agent_thought_chunk` ✅ | SSE `thinking_delta` | 可用 |
| 工具调用 | `tool_call` / `tool_call_update` ✅ | SSE `tool_start/tool_end` | 可用；`rawOutput` 是 MCP 形状（`{content:[{type:'text',text}], structuredContent}`）|
| 审批 | `session/request_permission`（请求）✅ | `POST …/permission` ✅ + `/sessions` 有 `running` 但**无 pending 列表** | ACP 可用但**归属在连接上**（见 §3-9、§3-12）；HTTP 侧还没有 pending 查询 |
| 运行状态/最近动作 | ❌ 没有（`session_status` 被 `toAcpUpdate` 丢弃） | `/sessions` 有 `running/status`；**无 lastAction** | Island 仍缺 `/activity`（T13） |
| 失败可见性 | ❌ 看不到（§3-6） | `/state` 也只回 `idle` | **失败在两端都看不出来** |
| 写锁冲突 | `-32000 会话正在被另一个进程使用（被 pid 1816 占用，自 …）` ✅ | 同 | 错误形状可用（msg 里有 pid + 时间） |
| `clientMessageId` 幂等 | `_meta.clientMessageId` ✅（runtime `promptIds`） | 同 | 可用（本次未测重复） |
| Diff | ❌ | ❌ | 未实现（T12） |

## 2　PR 1 复现结果（对应开发手册 P0/P1）

| 编号 | 复现 | 结果 |
| --- | --- | --- |
| **P0-01** 跨连接串消息 | `s6-isolation.ts` | ✅ 成立。B 从未 `session/load` A 的会话，仍收到 A 的 3 条 `session/update`；`s7` 里 B 也收到了审批请求 |
| **P0-02** 旁观者断开 | `s7-bystander.ts` | ✅ 成立。A 拿到审批；B（旁观）也拿到；B 断开 → A 的 `allow` 到得太晚，工具结果变成「用户拒绝执行：递归删除 …」 |
| **P0-03** 生成中加载 | `s8-load-during-generation.ts` | ✅ 成立。B 中途 `load`：重放只有 user + 已完成消息，接着只收到 `" 3"` 之后的 delta（**0/1/2 丢了**），且无 seq 可检测 |
| **P0-04** 长任务 / 双向 RPC | `s3-cancel` / `s2` | 长任务正常（`prompt` 20s 仍可 cancel）；双向 RPC 正常（`request_permission` 是服务端→客户端请求）。**未测**：15s 默认超时误报、双向同 id |
| **P0-05** 启动与授权 | 未做 | serve 当前**无鉴权**（§6 方案未实施） |
| **P1-01** 大历史基线 | `s9-baseline.ts` | 18.8 MB 会话 → `load` **1.44 s / 955 条 update / 1.2 MB 重放**；64.7 MB → 1.37 s / 129 条 / 162 KB。**401.6 MB 那条被别的进程占着，没量到**（写锁）。重放字节远小于文件 → 重放本身不是瓶颈，**瓶颈更可能在 `get_messages`/引擎**，需拿一条没被占的大文件再测 |
| **P1-02** `/activity` 扫描目录 | 未做 | 现状 `GET /sessions` 每次都 `readdirSync` 整个 sessions 根目录（`listSessions`），1s 轮询会一直扫盘 |
| **P1-03** clientMessageId | 未测重复 | 本次只确认字段存在 |
| **P1-04** Turn 归属 | — | 未做 |

## 3　新发现（写代码前必须知道）

1. **`session/new` 和 `session/load` 的 `mcpServers` 是必填**（`[]`）。漏了 → `-32602 Invalid params`。TECH §2.1 的载荷表要补这一列。
2. **`session/request_permission` 的 `title` 是确认框标题**（`需要确认（rm-destructive）`，括号里是规则 id），**命令本体在 `toolCall.rawInput.message`**。UI 要同时取这两处 —— 只看 `title` 不知道在批什么。
3. **隔离 agentDir 里 `lux` 仍会自动注册自带 extensions-pi**（含 **pi-guard**）。我自己写的 fixture 门禁扩展导致「同一个 bash 调用弹了两次审批」（guard 一次 + fixture 一次），只答一个 → 另一个未答被当拒绝。PR 1 的夹具直接用真 guard（`rm -rf` 命中 `rm-destructive` → ask）即可，**不需要自造门禁**。
4. **审批选项**：`allow` / `allow_always` / `deny`（`optionId` 白名单，见 `permissionVerdict`）；allow → 工具 `completed`，deny → `tool_call_update.status: "failed"` + `rawOutput` 里带拒绝原因文本。
5. **取消**：`session/cancel` → `session/prompt` 返回 `{stopReason: "cancelled"}`，之前已推送的 delta 保留。
6. **模型失败在 ACP 上看不出来**：stub 返回 HTTP 500 → 引擎重试 2 次 → `session/prompt` 仍返回 `{stopReason: "end_turn"}`，**一条 `session/update` 都没有**（runtime 发了 `session_status: failed`，但 `toAcpUpdate` 只映射 4 种事件，丢了）。`GET /sessions/:id/state` 也只回 `idle`。→ Web 客户端**无法区分「答完了」和「失败了」**，必须在 PR 2 里补（映射 `session_status` 或在 `/activity` 里给 error）。
7. **重放形状 = 整条消息一个 chunk**（`user_message_chunk` / `agent_message_chunk`），实时 = 逐 delta —— 印证 TECH §4.3 的规则；本次夹具可直接用来断言。
8. **`session/update` 的 `tool_call_update.rawOutput` 是 MCP 形状**：`{content:[{type:"text",text}], structuredContent:{output,truncated,exit_code,…}}`；`details` 在失败时可能是 `{}`。
9. **两个连接对同一审批并发应答：先到的赢，第二个被静默丢弃**（没有 409，也没有错误）。HTTP 的 `POST …/permission` 才会回 409。
10. **刷新 = 审批丢失**：唯一连接断开后，`session/prompt` 直接以 `connection closed` 失败，`/state` 变 `idle`；刷新后新连接**收不到**那条待审批（`permissions.length === 0`）。→ PRD「刷新后仍可处理未过期请求」**当前不成立**。
11. **`GET /sessions?cwd=` 对符号链接路径匹配不上**：会话文件里记的是 `/private/tmp/lux-gui-work`，查询传 `/tmp/lux-gui-work` → `resolve()` 不 realpath → 返回 0 条。macOS 上 `/tmp`、`/var` 都中招。
12. **连接断开不释放会话**：客户端 close 后，引擎子进程与写锁都留着（8900 serve：3 个 `lux` 子进程各 ~55 MB，锁文件 pid 仍是 serve）。→ 每 load 一条会话就多一个进程，直到 serve 退出。
13. **`session/status` 只能通过 HTTP 拿**（`/sessions` 的 `running/status`）；`/sessions/:id/state` 有，但只在「这个会话在本 serve 进程里」时才回，否则 404 `这个会话不在本进程里跑`。

## 4　对 PR 2 的输入（按优先级）

1. **连接级订阅隔离**（P0-01）：`acp-agent` 的 `runtime.on("event")` 加 `sessionId ∈ 已 load 集合` 过滤；
   `attachExistingSession` 成功后登记，`connection.closed` 时注销。
2. **审批归属移到 runtime**（P0-02）：pending 记录 `sessionId/requestId/owner`；`permissions:"http"` 的连接不发
   `request_permission`；连接断开**不**自动 deny（交给 120s 超时或 HTTP 应答）。
3. **失败可见**（§3-6）：`toAcpUpdate` 映射 `session_status`（或加自定义 `sessionUpdate: "session_status_update"`），
   至少把 `failed` + error 文本送到客户端。
4. **快照/序号**（P0-03）：`session/load` 的返回加 `seq`/`runtimeEpoch`；实时事件带 seq，客户端据此判断缺口。
5. **`?cwd=` 归一化**（§3-11）：`realpathSync` 后再比，或在会话元数据里存归一化后的 cwd。
6. **会话释放**（§3-12）：`connection.closed` → 释放没人订阅的会话（或加 idle TTL），否则 Island 一多就涨进程。
7. **`/activity` 与 `lastAction`**（T13）：内存摘要 + 轮询，不要每秒扫目录。

## 5　夹具（`fixtures/`）

| 文件 | 内容 |
| --- | --- |
| `s1-basic.json` | initialize → session/new → 普通 prompt（stub 回 OK）→ `agent_message_chunk` |
| `s2-permission-allow.json` | TOOL → `request_permission` → allow → `tool_call`/`tool_call_update(completed)` |
| `s2-permission-deny.json` | 同上，deny → `tool_call_update(failed)` + 拒绝原因 |
| `s3a-cancel.json` | SLOW 流 3s 后 `session/cancel` → `stopReason: cancelled` |
| `s3b-failure.json` | stub 500 → `end_turn` 且**无 update**（§3-6 的证据） |
| `s3c-replay.json` | `session/load` 重放：`user_message_chunk` + `agent_message_chunk` |


---

## 6　PR 2–7 的复测（lux，2026-12-31）

上面 §1–§5 是 PR 1 当时的状态。后面几个 PR 修完，用新增的场景逐条复测：

| 场景 | 验什么 | 结果 |
| --- | --- | --- |
| `s6-isolation` | B 不 load 也不该收到 A 的 update（P0-01） | 修前 3 条 → 修后 **0 条** |
| `s7-bystander` | 旁观连接断开不该拒掉别人的审批（P0-02） | 修后 B 收不到审批、A 的 allow 生效（tool completed） |
| `s10-concurrent-and-refresh` | 并发应答先到赢；刷新后靠 HTTP 应答 | 200/409；刷新后 pending 仍在、HTTP 200 |
| `s11-http-permission-refresh` | `permissions:"http"` 不发 request_permission；`/activity` 有 pending；重连后能答 | 0 个 request_permission；pending 1；并发 200/409 |
| `s12-unanswered` | 没人应答 → 120 s 超时按拒绝 | 120.3 s 后 `end_turn`，tool `failed` |
| `s13-failure-visible` | 模型 500 → ACP `notice`（去重 1 条）+ 重放里也有 | ✅（修前 0 条 update） |
| `s14-seq` | `session/update._meta.lux{seq,epoch}`；`load` 回快照边界 | seq 连续；边界 `{epoch,seq:6}` |
| `s15-pagination` | 重放 limit 200 / truncated；`GET /sessions/:id/messages` 翻页 | `replay{limit:200,returned:200,total:687,truncated:true}`；两页正常 |
| `s16-turn-attribution` | turn 内事件带 spanId；取消 A 后 B 照旧执行 | 2 个 span；A `cancelled`、B `end_turn` |
| `s17-p0-04` | 长任务 >15 s、双向同 id、取消后再发 | 19.2 s `end_turn`；prompt id 0 == 审批 id 0 仍 `end_turn`；取消后能再发 |

**环境坑**：`/private/tmp/lux-gui-work` 被 macOS 清掉后，`session/new` 给了不存在的 cwd → 引擎 spawn 退出 →
以前只报「引擎已退出」。PR 7 之后是 `-32000 工作目录不存在：<path>`。
| `s18-idle-release` | 断开 + 空闲窗口 → 会话释放；有待审批 / grace 内重连 → 不释放 | grace 内还在、~500 ms 后释放；待审批时保持且 HTTP 能答；重连不释放 |
