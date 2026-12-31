import { AcpClient } from "./acp.ts";
const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

const a = await AcpClient.connect({ url });
const b = await AcpClient.connect({ url });
a.autoPermission = null; b.autoPermission = null;      // 都不自动应答
await a.initialize(); await b.initialize();            // B 先连上（旁观者）

const sa = (await a.sessionNew(cwd)).sessionId;
const promptP = a.prompt(sa, "TOOL 跑一下命令").then(
  (r) => ({ ok: true, r }), (e) => ({ ok: false, e: String(e) }),
);

for (let i = 0; i < 40 && a.permissions.length === 0; i++) await new Promise((r) => setTimeout(r, 250));
await new Promise((r) => setTimeout(r, 500));
console.log("A 收到审批请求:", a.permissions.length, "| B 收到审批请求:", b.permissions.length, "(B 没 load 这个会话)");

// B 断开（旁观者走了）
b.close();
await new Promise((r) => setTimeout(r, 800));

// A 还能自己答"允许"吗?
const req = a.record.find((f: any) => f.dir === "in" && f.method === "session/request_permission");
if (req) { a.respondPermission(req.id, "allow"); console.log("A 回了 allow"); }
const res = await promptP;
const toolUpdates = a.record.filter((f: any) => f.method === "session/update" && f.params?.update?.sessionUpdate === "tool_call_update");
console.log("prompt 结果:", JSON.stringify(res).slice(0, 120));
console.log("tool 结果:", toolUpdates.map((f: any) => f.params.update.status),
  JSON.stringify(toolUpdates[0]?.params.update.rawOutput ?? "").slice(0, 160));
a.close();
