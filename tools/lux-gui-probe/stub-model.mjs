// 最小 OpenAI 兼容的 stub 模型：给 PR 1 的协议验证用（免费、可重复、行为可控）。
//
//   POST /v1/chat/completions  stream=true  SSE
//   行为由最后一条 user 消息里的关键词决定：
//     TOOL  → 调一次 bash 工具（触发 guard 的审批）
//     SLOW  → 慢速流式（每 1s 一个 chunk，共 20 个 ≈ 20s，用来测「生成中加载」）
//     FAIL  → HTTP 500
//     其它  → 流式回 "OK"
const PORT = Number(process.env.STUB_PORT ?? 8799);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-stub", object: "chat.completion.chunk", created: 1, model: "stub",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

const server = (await import("node:http")).createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  const messages = body.messages ?? [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = typeof lastUser?.content === "string"
    ? lastUser.content
    : (lastUser?.content ?? []).map((p) => p.text ?? "").join(" ");
  console.log(`[stub] ${req.method} ${req.url} stream=${body.stream} tools=${(body.tools ?? []).length} text=${text.slice(0, 60).replace(/\n/g, " ")}`);

  if (req.url?.includes("/chat/completions") === false) {
    res.writeHead(404).end();
    return;
  }
  if (text.includes("FAIL")) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "stub failure", type: "server_error" } }));
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  // 已经有工具结果了 → 说明工具跑完了，回一句文本收尾（否则会无限循环调工具）
  const hasToolResult = messages.some((m) => m.role === "tool");
  if (text.includes("TOOL") && !hasToolResult) {
    // 先给一句文本，再发 tool call
    res.write(chunk({ role: "assistant", content: "我来跑一下。" }));
    res.write(chunk({
      tool_calls: [{
        index: 0, id: "call_stub_1", type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "rm -rf /tmp/lux-gui-stub-target" }) },
      }],
    }));
    res.write(chunk({}, "tool_calls"));
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const times = text.includes("SLOW") ? 20 : 1;
  res.write(chunk({ role: "assistant", content: times === 1 ? "OK" : "SLOW" }));
  for (let i = 1; i < times; i++) {
    await sleep(1000);
    res.write(chunk({ content: ` ${i}` }));
  }
  res.write(chunk({}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
});

server.listen(PORT, "127.0.0.1", () => console.log(`[stub] listening on http://127.0.0.1:${PORT}`));
