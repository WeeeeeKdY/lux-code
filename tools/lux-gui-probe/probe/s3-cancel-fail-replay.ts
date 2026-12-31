import { writeFileSync } from "node:fs";
import { AcpClient } from "./acp.ts";

const url = process.env.ACP_URL ?? "ws://127.0.0.1:8899/acp";
const cwd = process.env.WORK_CWD ?? "/tmp/lux-gui-work";

async function scenario(name: string, fn: (c: AcpClient, updates: any[]) => Promise<void>) {
  const record: any[] = [];
  const updates: any[] = [];
  const client = await AcpClient.connect({ url, record, onUpdate: (sid, u) => updates.push({ sid, u }) });
  client.autoPermission = "allow";
  await client.initialize();
  await fn(client, updates);
  writeFileSync(`fixtures/${name}.json`, JSON.stringify({ scenario: name, cwd, frames: record, updates }, null, 2));
  client.close();
}

// s3a 取消：SLOW 流（stub 每 1s 一个 chunk，共 20 个），3s 后 cancel
await scenario("s3a-cancel", async (client, updates) => {
  const { sessionId } = await client.sessionNew(cwd);
  const p = client.prompt(sessionId, "SLOW 跑二十秒");
  setTimeout(() => client.cancel(sessionId), 3000);
  try {
    const r = await p;
    console.log("s3a cancel →", JSON.stringify(r), "updates:", updates.map((u) => u.u.sessionUpdate).join(","));
  } catch (e) {
    console.log("s3a cancel → error:", (e as Error).message, "updates:", updates.map((u) => u.u.sessionUpdate).join(","));
  }
});

// s3b 失败：stub 返回 500
await scenario("s3b-failure", async (client) => {
  const { sessionId } = await client.sessionNew(cwd);
  try {
    const r = await client.prompt(sessionId, "FAIL 一下");
    console.log("s3b failure →", JSON.stringify(r));
  } catch (e) {
    console.log("s3b failure → error:", (e as Error).message);
  }
});

// s3c 重放：先在会话里跑一句（产生历史），再用 session/load 重放
await scenario("s3c-replay", async (client, updates) => {
  const { sessionId } = await client.sessionNew(cwd);
  await client.prompt(sessionId, "第一句 hi");
  updates.length = 0;
  await client.sessionLoad(sessionId, cwd);
  console.log("s3c replay → updates:", updates.map((u) => u.u.sessionUpdate).join(","),
    "| chunks:", updates.map((u) => (u.u.content?.text ?? u.u.title ?? "")).slice(0, 6));
});
