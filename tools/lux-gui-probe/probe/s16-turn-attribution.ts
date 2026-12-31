import { AcpClient } from "./acp.ts";
const url = "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";

const seen: Array<{ kind: string; span?: string; text?: string }> = [];
const c = await AcpClient.connect({ url, record: [], onUpdate: (_s, u) => {
  const last = c?.record?.filter((f: any) => f.dir === "in" && f.method === "session/update").slice(-1)[0];
  seen.push({ kind: u.sessionUpdate, span: last?.params?._meta?.lux?.spanId, text: u.content?.text ?? u.title });
}});
await c.initialize();
const { sessionId } = await c.sessionNew(cwd);

// A 开始跑（SLOW：20 秒慢流）
const pA = c.prompt(sessionId, "SLOW 二十秒").then((r) => ({ who: "A", ...r }), (e) => ({ who: "A", err: String(e) }));
await new Promise((r) => setTimeout(r, 1500));
// A 还在跑时排队 B
const pB = c.prompt(sessionId, "排队的那句 hi").then((r) => ({ who: "B", ...r }), (e) => ({ who: "B", err: String(e) }));
await new Promise((r) => setTimeout(r, 1500));
c.cancel(sessionId);                       // 取消 A
const [a, b] = await Promise.all([pA, pB]);
console.log("A →", JSON.stringify(a), "| B →", JSON.stringify(b));

const spans = [...new Set(seen.map((s) => s.span).filter(Boolean))];
console.log("spanId 个数:", spans.length, spans.map((s) => String(s).slice(0, 8)));
for (const sp of spans) {
  const ev = seen.filter((s) => s.span === sp).map((s) => s.kind);
  console.log(" ", String(sp).slice(0, 8), "→", ev.join(","));
}
const noSpan = seen.filter((s) => !s.span).length;
console.log("没带 spanId 的 update:", noSpan);
c.close();
