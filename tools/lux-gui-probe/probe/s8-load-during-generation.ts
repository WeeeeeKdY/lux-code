import { AcpClient } from "./acp.ts";
const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

const a = await AcpClient.connect({ url });
a.autoPermission = "allow";
await a.initialize();
const sa = (await a.sessionNew(cwd)).sessionId;
// 先来一轮短的，攒点历史
await a.prompt(sa, "第一句 hi");

// 开始慢流（20s）
const p = a.prompt(sa, "SLOW 二十秒");
await new Promise((r) => setTimeout(r, 2500));   // 生成中

// B 此时 load 同一条会话
const bUpdates: any[] = [];
const b = await AcpClient.connect({ url, onUpdate: (sid, u) => bUpdates.push({ at: Date.now(), update: u.sessionUpdate, text: u.content?.text ?? u.title ?? "" }) });
b.autoPermission = "allow";
await b.initialize();
const t0 = Date.now();
await b.sessionLoad(sa, cwd);
console.log("B 的 load 用了", Date.now() - t0, "ms；重放期间收到的 update:", bUpdates.map((u) => u.update).join(","));
bUpdates.length = 0;

// 等 A 的流继续推一点
await new Promise((r) => setTimeout(r, 3000));
console.log("load 之后 B 收到的（应只有 A 的实时 delta）:", bUpdates.map((u) => `${u.update}:${JSON.stringify(u.text).slice(0, 20)}`).slice(0, 8));
await a.cancel(sa);
await p.catch(() => {});
a.close(); b.close();
