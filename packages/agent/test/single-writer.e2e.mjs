/**
 * 单会话单写者（复审 §5.2「M1 放行前」）：
 *
 *   node test/single-writer.e2e.mjs
 *
 * 同一条会话（按规范路径）同时只能有一个引擎实例。HTTP `POST /sessions {sessionId}` 与
 * ACP `session/load` 并发恢复同一个路径时，后来的复用已在跑 / 正在建的实例 ——
 * 以前两边都 `createSession`，会起两个引擎写同一份文件、抢同一把锁。
 */

import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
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

const PROJECT_CWD = "/private/tmp/lux-single-writer";
mkdirSync(PROJECT_CWD, { recursive: true });

const agentDir = mkdtempSync(path.join(tmpdir(), "lux-single-writer-"));
const sessionDir = path.join(agentDir, "sessions", `--${PROJECT_CWD.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
mkdirSync(sessionDir, { recursive: true });

/** 造一条会话文件，返回 { sessionId, file } */
function makeSession(sessionId) {
	const file = path.join(sessionDir, `2026-12-31T00-00-00-000Z_${sessionId}.jsonl`);
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-12-31T00:00:00.000Z", cwd: PROJECT_CWD }),
			JSON.stringify({
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: "2026-12-31T00:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: "上一次的问题" }] },
			}),
		].join("\n"),
	);
	return { sessionId, file };
}

const ID_HTTP = "sw-http-1";
const ID_MIXED = "sw-mixed-1";
const httpFixture = makeSession(ID_HTTP);
const mixedFixture = makeSession(ID_MIXED);

const port = 19800 + (process.pid % 1200);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: {
		...process.env,
		LUX_SERVE_ENGINE: fakeEngine,
		LUX_CODING_AGENT_DIR: agentDir,
		LUX_SERVE_TOKEN: TOKEN,
		LUX_SESSION_IDLE_MS: "400",
		FAKE_RPC_EXIT_MS: "300",
	},
	stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

/** serve 现在一共有几个引擎子进程在跑 */
function engineCount() {
	try {
		const out = execFileSync("pgrep", ["-P", String(child.pid)], { encoding: "utf-8" });
		return out.trim().split("\n").filter(Boolean).length;
	} catch {
		return 0;
	}
}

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

const takeOver = (sessionId) =>
	fetch(`${base}/sessions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId, cwd: PROJECT_CWD }),
	});

try {
	await waitForHealth();

	// ── 1) 同一会话并发恢复两次（HTTP）──
	console.log("① 并发恢复同一个路径（HTTP ×2）");
	{
		const [a, b] = await Promise.all([takeOver(ID_HTTP), takeOver(ID_HTTP)]);
		const [ja, jb] = [await a.json(), await b.json()];
		check("两次都成功，返回同一个会话", () => {
			if (a.status !== 200 || b.status !== 200) throw new Error(`状态 ${a.status}/${b.status}`);
			if (ja.sessionId !== ID_HTTP || jb.sessionId !== ID_HTTP) throw new Error(JSON.stringify([ja, jb]));
		});
		check("只起了一个引擎", () => {
			const n = engineCount();
			if (n !== 1) throw new Error(`引擎数 ${n}`);
		});
		check("写锁只有一把（serve 的 pid）", () => {
			const lockPath = `${httpFixture.file}.lock`;
			if (!existsSync(lockPath)) throw new Error("没有锁");
			const lock = JSON.parse(readFileSync(lockPath, "utf-8"));
			if (lock.pid !== child.pid) throw new Error(`锁的 pid=${lock.pid}`);
		});
	}

	// ── 2) HTTP 与 ACP 同时恢复同一条（双端并发）──
	console.log("② 双端并发（HTTP + ACP 同时 load 同一条）");
	{
		const app = client({ name: "single-writer-e2e" });
		let acpError = null;
		await app.connectWith(
			createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }),
			async (ctx) => {
				await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
				const [httpRes, loads] = await Promise.all([
					takeOver(ID_MIXED).then((r) => r.json().catch(() => null)),
					ctx
						.request(methods.agent.session.load, { sessionId: ID_MIXED, cwd: PROJECT_CWD, mcpServers: [] })
						.then((r) => r)
						.catch((error) => {
							acpError = String(error?.message ?? error);
							return null;
						}),
				]);
				check("HTTP 与 ACP 都没报错（ACP 的 load 回的是模型信息 + _meta.lux）", () => {
					if (!httpRes?.sessionId) throw new Error(`HTTP=${JSON.stringify(httpRes)}`);
					if (acpError) throw new Error(`ACP：${acpError}`);
					if (!loads?._meta?.lux) throw new Error(`ACP 回了 ${JSON.stringify(loads)?.slice(0, 120)}`);
				});
			},
		);
		await sleep(200);
		check("两条路共用同一个引擎（总共 2 个：第 1 条 + 这条）", () => {
			const n = engineCount();
			if (n !== 2) throw new Error(`引擎数 ${n}（应为 2）`);
		});
	}

	// ── 3) 释放之后再恢复：只有一个引擎，锁还在 ──
	console.log("③ 回收期间重开");
	{
		// 上一步那条 ACP 连接已经断了 → 等空闲释放（它才有人看过，才有空闲计时）
		let released = false;
		for (let i = 0; i < 40; i += 1) {
			await sleep(100);
			const list = (await (await fetch(`${base}/activity`)).json()).sessions;
			if (!list.some((s) => s.sessionId === ID_MIXED)) {
				released = true;
				break;
			}
		}
		check("空闲之后第 2 条被释放", () => {
			if (!released) throw new Error("没释放");
		});
		const [a, b] = await Promise.all([takeOver(ID_MIXED), takeOver(ID_MIXED)]);
		check("立刻重开两次都要成功（不 409、不 500）", () => {
			if (a.status !== 200 || b.status !== 200) throw new Error(`状态 ${a.status}/${b.status}`);
		});
		await sleep(600);
		const list = (await (await fetch(`${base}/activity`)).json()).sessions;
		check("重开之后只有一条在跑（按 id 数）", () => {
			const same = list.filter((s) => s.sessionId === ID_MIXED);
			if (same.length !== 1) throw new Error(`同 id 的实例有 ${same.length} 个`);
		});
	}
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
console.log("\n✅ 单写者全部通过");
