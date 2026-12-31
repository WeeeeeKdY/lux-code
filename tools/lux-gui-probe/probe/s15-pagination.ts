import { AcpClient } from "./acp.ts";
const http = "http://127.0.0.1:8900";
const url = "ws://127.0.0.1:8900/acp";
const sid = process.env.SESSION_ID!;
const cwd = process.env.SESSION_CWD!;

let biggest = 0, updates = 0;
const c = await AcpClient.connect({ url, onUpdate: (_s, u) => {
  updates++;
  const out = u.rawOutput;
  if (out) biggest = Math.max(biggest, JSON.stringify(out).length);
}});
await c.initialize();
const t0 = Date.now();
const res = await c.sessionLoad(sid, cwd);
console.log("load ms:", Date.now() - t0, "| updates:", updates, "| 最大 rawOutput 字节:", biggest);
console.log("_meta.lux:", JSON.stringify(res?._meta?.lux));

const page1 = await (await fetch(`${http}/sessions/${sid}/messages?limit=3`)).json();
console.log("HTTP 第 1 页: total=%d before=%d nextBefore=%s msgs=%d", page1.total, page1.before, page1.nextBefore, page1.messages.length);
const page2 = await (await fetch(`${http}/sessions/${sid}/messages?limit=3&before=${page1.nextBefore}`)).json();
console.log("HTTP 第 2 页: before=%d nextBefore=%s msgs=%d roles=%s", page2.before, page2.nextBefore, page2.messages.length, page2.messages.map((m: any) => m.role).join(","));
c.close();
