import { AcpClient } from "./acp.ts";
const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const http = "http://127.0.0.1:8899";
const cwd = "/tmp/lux-gui-work";                       // 故意用符号链接路径 → 顺便测 ?cwd= 的 realpath
const cwdReal = "/private/tmp/lux-gui-work";
const get = async (p: string) => (await fetch(http + p)).json();
const post = async (p: string, body: unknown) => {
  const r = await fetch(http + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

// 1) 一个声明 `permissions: "http"` 的连接（Web 的做法）
const a = await AcpClient.connect({ url });
a.autoPermission = null;
await a.initialize("http");
const sa = (await a.sessionNew(cwd)).sessionId;
const promptP = a.prompt(sa, "TOOL 跑一下命令").then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: String(e) }));

await new Promise((r) => setTimeout(r, 2500));
console.log("① http 模式下 A 收到 request_permission:", a.permissions.length, "（期望 0）");

// 2) /activity 能看到待审批（含在批什么）
const act1 = await get(`/activity?cwd=${encodeURIComponent(cwd)}`);
const row1 = act1.sessions?.find((s: any) => s.sessionId === sa);
console.log("② /activity（/tmp 别名 cwd）:", row1 ? JSON.stringify({ status: row1.status, running: row1.running, lastAction: row1.lastAction, pending: row1.pending }) : "没找到");

// 3) 刷新：把 A 断掉（页面刷新），再连一个新的
a.close();
await new Promise((r) => setTimeout(r, 600));
const b = await AcpClient.connect({ url });
b.autoPermission = null;
await b.initialize("http");

const act2 = await get(`/activity?cwd=${encodeURIComponent(cwdReal)}`);
const row2 = act2.sessions?.find((s: any) => s.sessionId === sa);
console.log("③ 刷新后 pending 仍在:", row2?.pending?.length ?? 0, "| 原 prompt:", JSON.stringify(await promptP).slice(0, 80));

// 4) 用 HTTP 应答（两次并发 → 一个 200 一个 409）
const req = row2?.pending?.[0];
if (req) {
  const [r1, r2] = await Promise.all([
    post(`/sessions/${sa}/permission`, { requestId: req.requestId, confirmed: true }),
    post(`/sessions/${sa}/permission`, { requestId: req.requestId, confirmed: true }),
  ]);
  console.log("④ 并发 HTTP 应答:", r1.status, r2.status, "（期望 200 / 409）");
}
await new Promise((r) => setTimeout(r, 800));
const act3 = await get(`/activity?cwd=${encodeURIComponent(cwd)}`);
const row3 = act3.sessions?.find((s: any) => s.sessionId === sa);
console.log("⑤ 应答后 pending:", row3?.pending?.length ?? "会话不在", "| status:", row3?.status);

// 6) 新连接 load 这条会话 → 重放里应看到工具完成
let toolStatus: string[] = [];
const c = await AcpClient.connect({ url, onUpdate: (_s, u) => { if (u.sessionUpdate === "tool_call_update") toolStatus.push(u.status); } });
await c.initialize("http");
await c.sessionLoad(sa, cwdReal);
console.log("⑥ 重放里的 tool_call_update:", toolStatus);
b.close(); c.close();
