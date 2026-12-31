import { AcpClient } from "./acp.ts";
const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

// ── 场景 1：两个连接对同一请求并发应答 ──
{
  const a = await AcpClient.connect({ url });
  const b = await AcpClient.connect({ url });
  a.autoPermission = null; b.autoPermission = null;
  await a.initialize(); await b.initialize();
  const sa = (await a.sessionNew(cwd)).sessionId;
  await a.prompt(sa, "hi");                // 先跑一句：文件落盘后 session/load 才找得到（否则 -32002）
  await b.sessionLoad(sa, cwd);            // B 也订阅这条会话（两个页面都在看它 —— 合法场景）
  const promptP = a.prompt(sa, "TOOL 跑一下命令").then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: String(e) }));
  for (let i = 0; i < 40 && (a.permissions.length === 0 || b.permissions.length === 0); i++) await new Promise((r) => setTimeout(r, 250));
  const ra = a.record.find((f: any) => f.dir === "in" && f.method === "session/request_permission");
  const rb = b.record.find((f: any) => f.dir === "in" && f.method === "session/request_permission");
  console.log("并发应答：A 请求", !!ra, "B 请求", !!rb);
  if (ra && rb) {
    a.respondPermission(ra.id, "allow");
    await new Promise((r) => setTimeout(r, 200));
    b.respondPermission(rb.id, "deny");            // 第二个应答
    await new Promise((r) => setTimeout(r, 300));
  }
  const res = await promptP;
  const tool = a.record.filter((f: any) => f.method === "session/update" && f.params?.update?.sessionUpdate === "tool_call_update");
  console.log("  结果:", JSON.stringify(res).slice(0, 80), "| tool:", tool.map((f: any) => f.params.update.status));
  a.close(); b.close();
  await new Promise((r) => setTimeout(r, 300));
}

// ── 场景 2：刷新页面（唯一连接断开，审批还挂着）──
{
  const a = await AcpClient.connect({ url });
  a.autoPermission = null;
  await a.initialize();
  const sa = (await a.sessionNew(cwd)).sessionId;
  const promptP = a.prompt(sa, "TOOL 跑一下命令").then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: String(e) }));
  for (let i = 0; i < 40 && a.permissions.length === 0; i++) await new Promise((r) => setTimeout(r, 250));
  console.log("刷新：A 拿到审批请求，然后断开（模拟刷新）");
  a.close();                                      // 断开
  await new Promise((r) => setTimeout(r, 500));
  // 新连上来（刷新后的页面）：还能看到/回答这条审批吗？
  const b = await AcpClient.connect({ url });
  b.autoPermission = null;
  await b.initialize();
  const state = await (await fetch(`http://127.0.0.1:8899/sessions/${sa}/state`)).json().catch((e) => ({ error: String(e) }));
  console.log("  刷新后 /state:", JSON.stringify(state));
  console.log("  刷新后的连接收到审批请求:", b.permissions.length, "| 原 prompt:", JSON.stringify(await promptP).slice(0, 90));

  // 刷新后（原连接已断）还能不能答？—— /activity 见到 pending，用 HTTP 应答
  const act = await (await fetch("http://127.0.0.1:8899/activity")).json();
  const row = act.sessions?.find((s: any) => s.sessionId === sa);
  console.log("  刷新后 /activity pending:", row?.pending?.length ?? 0);
  const req = row?.pending?.[0];
  if (req) {
    const r = await fetch(`http://127.0.0.1:8899/sessions/${sa}/permission`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: req.requestId, confirmed: true }),
    });
    console.log("  刷新后 HTTP 应答:", r.status, "（期望 200）");
  }
  b.close();
}
