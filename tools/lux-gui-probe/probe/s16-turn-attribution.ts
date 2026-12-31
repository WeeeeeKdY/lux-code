/**
 * turn 归属：两条 prompt 排在同一会话上，事件要各自挂在自己的 spanId 上；
 * 回执（session/prompt 的 `_meta.lux.spanId`）要能认领自己那一轮。
 * 关键条件不成立就非零退出（复审 §5.1）。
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

const seen: Array<{ kind: string; span?: string; text?: string }> = [];
const c = await AcpClient.connect({ url, record: [], onUpdate: (_s, u) => {
  const last = c?.record?.filter((f: any) => f.dir === "in" && f.method === "session/update").slice(-1)[0];
  seen.push({ kind: u.sessionUpdate, span: last?.params?._meta?.lux?.spanId, text: u.content?.text ?? u.title });
}});
await c.initialize();
const { sessionId } = await c.sessionNew(cwd);

// A 开始跑（SLOW：20 秒慢流）
const pA = c.prompt(sessionId, "SLOW 二十秒").then((r: any) => ({ who: "A", ...r }), (e: any) => ({ who: "A", err: String(e) }));
await new Promise((r) => setTimeout(r, 1500));
// A 还在跑时排队 B
const pB = c.prompt(sessionId, "排队的那句 hi").then((r: any) => ({ who: "B", ...r }), (e: any) => ({ who: "B", err: String(e) }));
await new Promise((r) => setTimeout(r, 1500));
c.cancel(sessionId);                       // 取消 A
const [a, b]: any[] = await Promise.all([pA, pB]);
console.log("A →", JSON.stringify(a), "| B →", JSON.stringify(b));

const spans = [...new Set(seen.map((s) => s.span).filter(Boolean))];
console.log("spanId 个数:", spans.length, spans.map((s) => String(s).slice(0, 8)));
for (const sp of spans) {
  const ev = seen.filter((s) => s.span === sp).map((s) => s.kind);
  console.log(" ", String(sp).slice(0, 8), "→", ev.join(","));
}
const noSpan = seen.filter((s) => !s.span).length;
console.log("没带 spanId 的 update:", noSpan);

check("两个 turn 各有自己的 spanId", () => {
  if (spans.length !== 2) throw new Error(`spans=${spans.length}：${spans.join(",")}`);
});
check("turn 内的 update 都带 spanId", () => {
  if (noSpan !== 0) throw new Error(`${noSpan} 条没带`);
});
check("两条 prompt 都收尾了（没有抛错）", () => {
  if (a?.err) throw new Error(`A：${a.err}`);
  if (b?.err) throw new Error(`B：${b.err}`);
});
check("回执带 spanId，且是那两个之一（请求能认领到自己那一轮）", () => {
  const sa = a?._meta?.lux?.spanId;
  const sb = b?._meta?.lux?.spanId;
  if (!sa || !sb) throw new Error(`回执缺 spanId：${JSON.stringify([a?._meta, b?._meta])}`);
  if (sa === sb) throw new Error(`两条回执同一个 spanId：${sa}`);
  if (!spans.includes(sa) || !spans.includes(sb)) throw new Error(`回执的 spanId 不在事件里：${sa} / ${sb}`);
});
check("两轮的 spanId 不交叉（各自的输出挂在自己那轮）", () => {
  const sa = a?._meta?.lux?.spanId;
  const sb = b?._meta?.lux?.spanId;
  if (!seen.some((s) => s.span === sa)) throw new Error("A 没有自己的 update");
  if (!seen.some((s) => s.span === sb)) throw new Error("B 没有自己的 update");
});

c.close();
if (failed > 0) {
  console.error(`\n❌ ${failed} 条没过`);
  process.exit(1);
}
console.log("\n✅ s16 turn 归属通过");
