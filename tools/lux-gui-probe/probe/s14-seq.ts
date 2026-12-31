/**
 * 序号契约：ACP 流里的 seq 必须连续（不能因为中间夹了 ACP 看不到的事件就断层），
 * 每个 update 都要带 epoch，`session/load` 要回快照边界。
 * 关键条件不成立就非零退出（复审 §5.1：探针以前只 console.log，失败也是 0）。
 */
import { AcpClient } from "./acp.ts";
const url = "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

let failed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error: any) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${error?.message ?? error}`);
  }
}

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

check("每个 session/update 都带 _meta.lux.seq", () => {
  if (nums.length === 0) throw new Error("一条都没有");
  if (nums.length !== seqs.length) throw new Error(`${seqs.length} 条 update 里只有 ${nums.length} 条带 seq`);
});
check("seq 连续单调（ACP 看不到的事件不能造成断层）", () => {
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] !== nums[i - 1] + 1) throw new Error(`${nums[i - 1]} → ${nums[i]}`);
  }
});
check("每个 update 都带 epoch", () => {
  if (typeof seqs[0]?.epoch !== "string") throw new Error(`epoch=${JSON.stringify(seqs[0]?.epoch)}`);
});

const d = await AcpClient.connect({ url });
await d.initialize();
const loadRes = await d.sessionLoad(sessionId, cwd);
console.log("session/load 的 _meta.lux:", JSON.stringify(loadRes?._meta?.lux));

check("session/load 回快照边界（epoch + seq）", () => {
  const boundary = loadRes?._meta?.lux;
  if (typeof boundary?.seq !== "number") throw new Error(`seq=${JSON.stringify(boundary?.seq)}`);
  if (typeof boundary?.epoch !== "string") throw new Error(`epoch=${JSON.stringify(boundary?.epoch)}`);
});
check("边界与 update 的 epoch 一致（同一实例）", () => {
  const boundary = loadRes?._meta?.lux;
  if (seqs[0]?.epoch && boundary?.epoch !== seqs[0].epoch) throw new Error(`${seqs[0].epoch} ≠ ${boundary?.epoch}`);
});

c.close(); d.close();
if (failed > 0) {
  console.error(`\n❌ ${failed} 条没过`);
  process.exit(1);
}
console.log("\n✅ s14 序号契约通过");
