import { execFileSync } from "node:child_process";
import { AcpClient } from "./acp.ts";

const url = process.env.ACP_URL ?? "ws://127.0.0.1:8900/acp";
const sessionId = process.env.SESSION_ID!;
const cwd = process.env.SESSION_CWD!;
if (!sessionId || !cwd) throw new Error("需要 SESSION_ID 和 SESSION_CWD");

let updates = 0;
let bytes = 0;
const kinds: Record<string, number> = {};
const client = await AcpClient.connect({
  url,
  onUpdate: (_sid, u) => {
    updates++;
    kinds[u.sessionUpdate] = (kinds[u.sessionUpdate] ?? 0) + 1;
  },
});
// 粗略统计重放字节数：录下来的 session/update 帧的 JSON 长度
const t0 = Date.now();
await client.initialize();
const t1 = Date.now();
await client.sessionLoad(sessionId, cwd);
const ms = Date.now() - t1;
for (const f of client.record) {
  if ((f as any).method === "session/update") bytes += JSON.stringify(f).length;
}
const rss = (() => {
  try {
    const out = execFileSync("ps", ["-eo", "pid,rss,command"], { encoding: "utf8" });
    return out.split("\n").filter((l) => /lux-serve|lux\.js|--mode rpc/.test(l) && !/grep/.test(l))
      .map((l) => l.trim().split(/\s+/).slice(0, 2).join(":") + "KB");
  } catch { return []; }
})();
console.log(JSON.stringify({
  sessionId, initMs: t1 - t0, loadMs: ms, updates, replayedBytes: bytes, kinds, rss,
}, null, 2));
client.close();
