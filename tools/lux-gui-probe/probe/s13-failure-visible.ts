import { AcpClient } from "./acp.ts";
const url = "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";
const updates: any[] = [];
const c = await AcpClient.connect({ url, onUpdate: (_s, u) => updates.push(u) });
await c.initialize();
const { sessionId } = await c.sessionNew(cwd);
const r = await c.prompt(sessionId, "FAIL 一下");
console.log("prompt →", JSON.stringify(r));
console.log("实时 updates:", updates.map((u) => u.sessionUpdate).join(","));
console.log("notice:", JSON.stringify(updates.filter((u) => u.sessionUpdate === "notice"), null, 0).slice(0, 400));

// 重放里也应该看到这次失败
const replay: any[] = [];
const d = await AcpClient.connect({ url, onUpdate: (_s, u) => replay.push(u) });
await d.initialize();
await d.sessionLoad(sessionId, cwd);
console.log("重放 updates:", replay.map((u) => u.sessionUpdate).join(","));
console.log("重放里的 notice:", JSON.stringify(replay.filter((u) => u.sessionUpdate === "notice")).slice(0, 300));
c.close(); d.close();
