import { writeFileSync } from "node:fs";
import { AcpClient } from "./acp.ts";

const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = process.env.WORK_CWD ?? "/tmp/lux-gui-work";
const record: any[] = [];
const updates: any[] = [];

const client = await AcpClient.connect({ url, record, onUpdate: (sid, u) => updates.push({ sid, u }) });
client.autoPermission = "allow";

const init = await client.initialize();
console.log("initialize →", JSON.stringify(init).slice(0, 200));

const created = await client.sessionNew(cwd);
console.log("session/new →", created.sessionId);

const t0 = Date.now();
const res = await client.prompt(created.sessionId, "只回复 OK");
console.log("prompt →", JSON.stringify(res), `${Date.now() - t0}ms`);
console.log("updates:", updates.map((x) => x.u?.sessionUpdate).join(", "));

writeFileSync("fixtures/s1-basic.json", JSON.stringify({
  scenario: "s1-basic", note: "new session + 普通文本 prompt（stub 模型回 OK）",
  cwd, sessionId: created.sessionId, frames: record,
}, null, 2));
client.close();
