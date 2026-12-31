import { AcpClient } from "./acp.ts";
const url = "ws://127.0.0.1:8899/acp";
const cwd = "/private/tmp/lux-gui-work";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ① 长任务 > 15s：没有任何一层超时把它掐掉
{
  const c = await AcpClient.connect({ url });
  await c.initialize();
  const { sessionId } = await c.sessionNew(cwd);
  const t0 = Date.now();
  // 不取消：stub 的 SLOW 是 20 秒慢流 —— 超过 15 秒仍应正常完成
  const r = await c.prompt(sessionId, "SLOW 二十秒").catch((e) => ({ err: String(e) }));
  console.log("① 长任务（>15s）：等了", Date.now() - t0, "ms →", JSON.stringify(r));
  c.close();
}

// ② 双向同 id：客户端请求用 id=0（服务端审批请求也是 0）
{
  const seen: any[] = [];
  const c = await AcpClient.connect({ url });
  c.autoPermission = "allow";
  await c.initialize();
  const { sessionId } = await c.sessionNew(cwd);
  (c as any).nextId = 0;                 // 让下一个请求（prompt）用 id 0 —— 和服务端审批请求 id 撞
  const recBefore = c.record.length;
  const r = await c.prompt(sessionId, "TOOL 跑一下命令");
  const frames = c.record.slice(recBefore);
  const reqId = frames.find((f: any) => f.dir === "out" && f.method === "session/prompt")?.id;
  const permId = frames.find((f: any) => f.dir === "in" && f.method === "session/request_permission")?.id;
  console.log("② 同 id：prompt 的 id =", reqId, "| 审批请求的 id =", permId, "| prompt 结果 =", JSON.stringify(r));
  c.close();
}

// ③ 取消后能再发一次
{
  const c = await AcpClient.connect({ url });
  await c.initialize();
  const { sessionId } = await c.sessionNew(cwd);
  const p = c.prompt(sessionId, "SLOW 二十秒");
  await sleep(1200);
  c.cancel(sessionId);
  const first = await p.catch((e) => ({ err: String(e) }));
  const second = await c.prompt(sessionId, "取消之后再发一句 hi").catch((e) => ({ err: String(e) }));
  console.log("③ 取消后：first =", JSON.stringify(first), "| second =", JSON.stringify(second));
  c.close();
}
