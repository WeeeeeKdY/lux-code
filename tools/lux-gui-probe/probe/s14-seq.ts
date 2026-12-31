import { AcpClient } from "./acp.ts";
const url = "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

const record: any[] = [];
const c = await AcpClient.connect({ url, record });
await c.initialize();
const { sessionId } = await c.sessionNew(cwd);
await c.prompt(sessionId, "hi");

const seqs = record
  .filter((f: any) => f.dir === "in" && f.method === "session/update")
  .map((f: any) => f.params?._meta?.lux);
console.log("update 上的 _meta.lux（前 6）:", JSON.stringify(seqs.slice(0, 6)));
const nums = seqs.map((m: any) => m?.seq).filter((n: any) => typeof n === "number");
const monotonic = nums.every((n: number, i: number) => i === 0 || n === nums[i - 1] + 1);
console.log("seq 连续单调:", monotonic, "| 条数:", nums.length, "| epoch:", seqs[0]?.epoch?.slice(0, 8));

const d = await AcpClient.connect({ url });
await d.initialize();
const loadRes = await d.sessionLoad(sessionId, cwd);
console.log("session/load 的 _meta.lux:", JSON.stringify(loadRes?._meta?.lux));
c.close(); d.close();
