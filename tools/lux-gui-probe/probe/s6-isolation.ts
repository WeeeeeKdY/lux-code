import { AcpClient } from "./acp.ts";
const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

const aUpdates: any[] = [];
const bUpdates: any[] = [];
const a = await AcpClient.connect({ url, onUpdate: (sid, u) => aUpdates.push({ sid, u }) });
const b = await AcpClient.connect({ url, onUpdate: (sid, u) => bUpdates.push({ sid, u }) });
a.autoPermission = "allow"; b.autoPermission = "allow";
await a.initialize(); await b.initialize();

// A 建自己的会话并开始跑
const sa = (await a.sessionNew(cwd)).sessionId;
// B 完全不碰 A 的会话，只看它会不会收到 A 的更新
const p = a.prompt(sa, "SLOW 二十秒");
await new Promise((r) => setTimeout(r, 2500));
await a.cancel(sa);
await p.catch(() => {});

console.log("P0-01 跨连接串消息：");
console.log("  A 收到的 update 数:", aUpdates.length, "| 会话:", [...new Set(aUpdates.map((u) => u.sid.slice(0, 8)))]);
console.log("  B 收到的 update 数:", bUpdates.length, "| 会话:", [...new Set(bUpdates.map((u) => u.sid.slice(0, 8)))]);
console.log("  B 收到 A 的会话:", bUpdates.some((u) => u.sid === sa) ? "是 → 串了（bug 成立）" : "否");
a.close(); b.close();
