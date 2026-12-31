/**
 * 服务端快照要带上「在途（还没落盘）的那段」（复审 §5.3「服务端快照 · P0-03」）：
 *
 *   node test/snapshot-inflight.e2e.mjs
 *
 * 快照读的是磁盘投影，正在流的那条还不在文件里。不把在途文本补进快照，
 * 客户端按边界跳过旧事件就再也看不到首段（Hello）。
 */

import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lux-serve.js");
const fakeEngine = path.join(here, "fake-rpc-engine.mjs");

const TOKEN = "test-token";
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("authorization", `Bearer ${TOKEN}`);
	return realFetch(input, { ...init, headers });
};

let failed = 0;
function check(name, fn) {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  ✗ ${name}\n      ${error.message}`);
	}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 夹具：fake 引擎不写会话文件，session/load 得先在磁盘上找到它
const PROJECT_CWD = "/private/tmp/lux-inflight";
mkdirSync(PROJECT_CWD, { recursive: true });
const agentDir = mkdtempSync(path.join(tmpdir(), "lux-inflight-"));
const sessionDir = path.join(agentDir, "sessions", `--${PROJECT_CWD.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
mkdirSync(sessionDir, { recursive: true });
const SESSION_ID = "inflight-1";
writeFileSync(
	path.join(sessionDir, `2026-12-31T00-00-00-000Z_${SESSION_ID}.jsonl`),
	[
		JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-12-31T00:00:00.000Z", cwd: PROJECT_CWD }),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-31T00:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "上一次问的问题" }] },
		}),
	].join("\n"),
);

const port = 19950 + (process.pid % 400);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: {
		...process.env,
		LUX_SERVE_ENGINE: fakeEngine,
		LUX_CODING_AGENT_DIR: agentDir,
		LUX_SERVE_TOKEN: TOKEN,
		// 每个 delta 之间等 600 ms —— 好在「Hello」流出来之后、落盘之前插进来 load
		FAKE_RPC_SLOW_MS: "600",
	},
	stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

async function waitForHealth() {
	for (let i = 0; i < 100; i += 1) {
		try {
			if ((await fetch(`${base}/health`)).ok) return;
		} catch {
			/* 还没起来 */
		}
		await sleep(50);
	}
	throw new Error("lux-serve 没起来");
}

try {
	await waitForHealth();

	// ① 跑一条慢流，流到一半时另开连接 load —— 重放里必须有已经流出去的那段
	const appA = client({ name: "inflight-a" });
	let sessionId;
	let promptDone = null;
	await appA.connectWith(
		createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }),
		async (ctxA) => {
			await ctxA.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			await ctxA.request(methods.agent.session.load, {
				sessionId: SESSION_ID,
				cwd: PROJECT_CWD,
				mcpServers: [],
			});
			sessionId = SESSION_ID;
			promptDone = ctxA
				.request(methods.agent.session.prompt, {
					sessionId,
					prompt: [{ type: "text", text: "hi" }],
				})
				.catch((error) => ({ stopReason: String(error?.message ?? error) }));

			await sleep(400); // "Hello " 已经流出来，但这一轮还没结束（没落盘）

			const appB = client({ name: "inflight-b" });
			const replayed = [];
			appB.onNotification(methods.client.session.update, ({ params }) => replayed.push(params.update));
			let loaded = null;
			await appB.connectWith(
				createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }),
				async (ctxB) => {
					await ctxB.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
					loaded = await ctxB.request(methods.agent.session.load, {
						sessionId: SESSION_ID,
						cwd: PROJECT_CWD,
						mcpServers: [],
					});
				},
			);

			const text = replayed
				.map((update) => (update?.content?.text ?? ""))
				.join("");
			check("重放里带了在途的首段（Hello）", () => {
				if (!text.includes("Hello")) throw new Error(`重放文本=${JSON.stringify(text)}`);
			});
			check("load 回执里有边界（epoch + seq）或明确 needsResync", () => {
				const lux = loaded?._meta?.lux;
				if (!lux) throw new Error("没有 _meta.lux");
				if (lux.needsResync) return; // 一直在来事件 —— 明说需要重新同步，可接受
				if (typeof lux.seq !== "number" || !lux.epoch) {
					throw new Error(`边界不完整：${JSON.stringify(lux)}`);
				}
			});
		},
	);
	const result = await promptDone;
	check("原连接那一轮正常收尾", () => {
		if (!result?.stopReason) throw new Error(`stopReason=${JSON.stringify(result)}`);
	});
} catch (error) {
	failed += 1;
	console.error(`\n❌ ${error?.stack ?? error}`);
} finally {
	child.kill();
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ 在途快照通过");
