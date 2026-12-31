import { writeFileSync } from "node:fs";
import { AcpClient } from "./acp.ts";

const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = process.env.WORK_CWD ?? "/tmp/lux-gui-work";
const record: any[] = [];
const updates: any[] = [];

const client = await AcpClient.connect({ url, record, onUpdate: (sid, u) => updates.push({ sid, u }) });
client.autoPermission = process.env.DENY === "1" ? "deny" : "allow";
await client.initialize();
const { sessionId } = await client.sessionNew(cwd);
const res = await client.prompt(sessionId, "TOOL 跑一下命令");
console.log("prompt →", JSON.stringify(res));
console.log("updates:", updates.map((x) => x.u?.sessionUpdate).join(", "));
console.log("permission requests:", JSON.stringify(client.permissions, null, 2).slice(0, 600));
writeFileSync(`fixtures/s2-permission-${process.env.DENY === "1" ? "deny" : "allow"}.json`,
  JSON.stringify({ scenario: "s2-permission", cwd, sessionId, frames: record, updates }, null, 2));
client.close();
