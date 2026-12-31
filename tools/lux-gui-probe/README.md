# lux-gui-probe — Lux GUI 的 PR 1 协议验证

验证 `lux-serve` 的 ACP（`/acp` WS）与 HTTP 面，产出能力矩阵与夹具。**只用于协议验证，不是产品代码。**

结果见 [`REPORT.md`](./REPORT.md)。

## 跑法

```bash
# 1) stub 模型（OpenAI 兼容 SSE，可控输出：TOOL / SLOW / FAIL / 普通文本）
node stub-model.mjs                       # 默认 http://127.0.0.1:8799

# 2) 隔离的 agentDir + serve
mkdir -p /tmp/probe-agent && cp models.example.json /tmp/probe-agent/models.json
echo '{"defaultTools":["+codemode"]}' > /tmp/probe-agent/settings.json
LUX_CODING_AGENT_DIR=/tmp/probe-agent LUX_SERVE_PORT=8899 lux-serve

# 3) 场景
WORK_CWD=/tmp/lux-gui-work node probe/s1-basic.ts
node probe/s2-permission.ts
node probe/s3-cancel-fail-replay.ts
node probe/s6-isolation.ts
node probe/s7-bystander.ts
node probe/s8-load-during-generation.ts
node probe/s10-concurrent-and-refresh.ts
# 大历史基线（用真实 agentDir 的 serve：LUX_SERVE_PORT=8900 lux-serve）
SESSION_ID=… SESSION_CWD=… ACP_URL=ws://127.0.0.1:8900/acp node probe/s9-baseline.ts
```

需要 Node ≥ 22（自带 `WebSocket`）；脚本是 TS，靠 Node 的类型剥离直接跑（**不要用参数属性**，strip-only 模式不支持）。

## 夹具

`fixtures/*.json` = `{ scenario, cwd, sessionId, frames, updates }`，`frames` 是收发的每一帧
（`dir: "in" | "out"`）。脱敏过：只有会话 id、/tmp 下的路径、stub 模型的输出。
