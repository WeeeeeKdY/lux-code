import { AcpClient } from "./acp.ts";
const http = "http://127.0.0.1:8899";
const c = await AcpClient.connect({ url: "ws://127.0.0.1:8899/acp" });
await c.initialize();
const { sessionId } = await c.sessionNew("/private/tmp/lux-gui-work");
await c.prompt(sessionId, "hi");
const before = (await (await fetch(`${http}/activity`)).json()).sessions.map((s: any) => s.sessionId);
console.log("连接还在时 /activity:", before.length, "条");
c.close();
await new Promise((r) => setTimeout(r, 200));
const mid = (await (await fetch(`${http}/activity`)).json()).sessions.map((s: any) => s.sessionId);
console.log("断开 200ms 后（还在 grace 里）:", mid.length, "条");
for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 300));
  const now = (await (await fetch(`${http}/activity`)).json()).sessions.map((s: any) => s.sessionId);
  if (now.length === 0) { console.log(`释放了：约 ${200 + (i + 1) * 300}ms 后 /activity 空`); break; }
  if (i === 19) console.log("没释放！还是", now.length, "条");
}
