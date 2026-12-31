/**
 * 空闲释放（`LUX_SESSION_IDLE_MS`）：没人看着且空闲的会话要被释放掉（引擎进程 + 写锁不滞留）。
 *
 *   node test/session-release.e2e.mjs
 *
 * 「空闲窗口内重连不会被释放」用真引擎的探针验（`tools/lux-gui-probe` 的 `s18-idle-release`）——
 * fake engine 不写会话文件，`session/load` 会 Resource not found，这里没法重连回来。
 */

import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";


// 授权（P0-05 复审 §5.2）：除了 /health 与 /auth/*，一律要有效凭证。
// 测试里用一份固定的：serve 起的时候用 LUX_SERVE_TOKEN 钉住它，客户端这边自动带上。
const TOKEN = "test-token";
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init = {}) => {
	// 注意别把 Headers 实例展开成普通对象（展开会得到 {}，连 content-type 一起丢）
	const headers = new Headers(init.headers ?? {});
	headers.set("authorization", `Bearer ${TOKEN}`);
	return realFetch(input, { ...init, headers });
};

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lux-serve.js");
const fakeEngine = path.join(here, "fake-rpc-engine.mjs");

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

const port = 19300 + (process.pid % 2000);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: {
		...process.env,
		LUX_SERVE_ENGINE: fakeEngine,
		LUX_SERVE_TOKEN: TOKEN,
		LUX_CODING_AGENT_DIR: mkdtempSync(path.join(tmpdir(), "lux-release-")),
		LUX_SESSION_IDLE_MS: "300",
	},
	stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

const activity = async () => (await (await fetch(`${base}/activity`)).json()).sessions;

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

	let sessionId;
	const app = client({ name: "release-e2e" });
	await app.connectWith(createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }), async (ctx) => {
		await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
		sessionId = (await ctx.request(methods.agent.session.new, { cwd: here, mcpServers: [] })).sessionId;
		await ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "hi" }] });
	});
	// 连接已随 connectWith 关闭 —— 等空闲窗口过去

	let released = false;
	for (let i = 0; i < 40; i += 1) {
		await sleep(100);
		if (!(await activity()).some((s) => s.sessionId === sessionId)) {
			released = true;
			break;
		}
	}
	check("断开 + 空闲窗口之后，会话被释放（/activity 里没了）", () => {
		if (!released) throw new Error("4 秒了还在");
	});
} catch (error) {
	failed += 1;
	console.error(`\n❌ ${error?.message ?? error}`);
} finally {
	child.kill();
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ 空闲释放全部通过");
