/**
 * ACP over HTTP / WebSocket（`lux serve` 的 /acp 端点）的 e2e。
 *
 *   node test/acp-serve.e2e.mjs
 *
 * 验的是：不用起 `lux acp` 子进程，连到常驻的 `lux serve` 也能走完整套 ACP
 * （initialize → session/new → session/prompt → session/update）。
 */

import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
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

const port = 19000 + (process.pid % 2000);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	// 临时 agent 目录：别把 serve.json 写进真实的 ~/.lux/agent
	env: {
		...process.env,
		LUX_SERVE_ENGINE: fakeEngine,
		LUX_SERVE_TOKEN: TOKEN,
		LUX_CODING_AGENT_DIR: mkdtempSync(path.join(tmpdir(), "lux-acp-serve-")),
	},
	stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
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

/** 拿一条 ACP 连接，走 initialize → session/new → session/prompt。 */
async function runAcp(stream, label) {
	const app = client({ name: `acp-serve-e2e-${label}` });
	const updates = [];
	app.onNotification(methods.client.session.update, ({ params }) => updates.push(params.update));
	let init;
	let sessionId;
	let stopReason;
	await app.connectWith(stream, async (ctx) => {
		init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
		const session = await ctx.request(methods.agent.session.new, { cwd: here, mcpServers: [] });
		sessionId = session.sessionId;
		const result = await ctx.request(methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "hi" }],
		});
		stopReason = result.stopReason;
	});
	return { init, sessionId, stopReason, updates };
}

try {
	await waitForHealth();

	// ── ACP over WebSocket ────────────────────────────────────────
	console.log("ACP over WebSocket（ws://…/acp）");
	{
		const stream = createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket });
		const r = await runAcp(stream, "ws");
		check("initialize 拿到了协议版本与能力", () => {
			if (r.init?.protocolVersion !== PROTOCOL_VERSION) throw new Error(`protocolVersion=${r.init?.protocolVersion}`);
			if (r.init?.agentCapabilities?.loadSession !== true) throw new Error("缺 loadSession");
		});
		check("session/new + session/prompt 跑完（stopReason=end_turn）", () => {
			if (!r.sessionId) throw new Error("没拿到 sessionId");
			if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
		});
		check("session/update 推到了（文本 + 工具）", () => {
			const text = r.updates
				.filter((u) => u.sessionUpdate === "agent_message_chunk")
				.map((u) => u.content?.text ?? "")
				.join("");
			if (text !== "Hello world") throw new Error(`文本=${JSON.stringify(text)}`);
			if (!r.updates.some((u) => u.sessionUpdate === "tool_call")) throw new Error("没收到 tool_call");
		});
	}

	// ── ACP over Streamable HTTP ──────────────────────────────────
	console.log("\nACP over Streamable HTTP（/acp）");
	{
		const stream = createHttpStream(`${base}/acp`);
		const r = await runAcp(stream, "http");
		check("initialize + session/new + prompt 都通了", () => {
			if (r.init?.protocolVersion !== PROTOCOL_VERSION) throw new Error("initialize 没回");
			if (!r.sessionId) throw new Error("没拿到 sessionId");
			if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
		});
		check("session/update 推到了", () => {
			const text = r.updates
				.filter((u) => u.sessionUpdate === "agent_message_chunk")
				.map((u) => u.content?.text ?? "")
				.join("");
			if (text !== "Hello world") throw new Error(`文本=${JSON.stringify(text)}`);
		});
	}

	// ── 跨连接隔离（P0-01）：没 load 这条会话的连接收不到它的 update ──
	console.log("\n跨连接隔离");
	{
		const aStream = createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket });
		const bStream = createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket });
		const b = client({ name: "acp-serve-e2e-iso-b" });
		const bUpdates = [];
		b.onNotification(methods.client.session.update, ({ params }) => bUpdates.push(params.update));

		// B 只握连接、不 load 任何会话；A  meanwhile 跑一整轮
		const bDone = b.connectWith(bStream, async (ctx) => {
			await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			await sleep(1200);
		});
		const a = await runAcp(aStream, "iso-a");
		await bDone;

		check("A 跑完了，B 一条 session/update 也没收到", () => {
			if (a.stopReason !== "end_turn") throw new Error(`A stopReason=${a.stopReason}`);
			if (bUpdates.length > 0) throw new Error(`B 收到了 ${bUpdates.length} 条`);
		});
	}

	// ── /activity 活动摘要（Island 数据源，只看内存）──────────────
	console.log("\n/activity 活动摘要");
	{
		const stream = createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket });
		const r = await runAcp(stream, "activity");
		const act = await (await fetch(`${base}/activity`)).json();
		const row = act.sessions?.find((s) => s.sessionId === r.sessionId);
		check("/activity 里有刚跑完的会话：status=idle、lastAction 是工具", () => {
			if (!row) throw new Error("没列出来");
			if (row.status !== "idle" || row.running !== false) throw new Error(`status=${row.status} running=${row.running}`);
			if (row.lastAction?.kind !== "tool") throw new Error(`lastAction=${JSON.stringify(row.lastAction)}`);
			if (!Array.isArray(row.pending)) throw new Error("缺 pending");
		});
		const other = await (await fetch(`${base}/activity?cwd=${encodeURIComponent("/nonexistent-dir")}`)).json();
		check("/activity?cwd= 按 cwd 过滤", () => {
			if ((other.sessions?.length ?? 0) !== 0) throw new Error(`别的 cwd 也列出来了：${other.sessions?.length}`);
		});
	}

	// ── 失败可见（session_error → ACP notice）+ 事件序号 seq/epoch ──
	// 注：`session/load` 的快照边界 `_meta.lux{epoch,seq}` 用真引擎验过（tools/lux-gui-probe 的 s14-seq），
	// fake engine 不写会话文件，`load` 找不到它。
	console.log("\n失败可见与事件序号");
	{
		const stream = createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket });
		const app = client({ name: "acp-serve-e2e-fail" });
		const updates = [];
		const metas = [];
		app.onNotification(methods.client.session.update, ({ params }) => {
			updates.push(params.update);
			if (params._meta?.lux) metas.push(params._meta.lux);
		});
		let sessionId;
		await app.connectWith(stream, async (ctx) => {
			await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			sessionId = (await ctx.request(methods.agent.session.new, { cwd: here, mcpServers: [] })).sessionId;
			await ctx.request(methods.agent.session.prompt, {
				sessionId,
				prompt: [{ type: "text", text: "请 FAIL 一下" }],
			});
		});
		check("模型失败送出 notice（severity=error，带原因）", () => {
			const notice = updates.find((u) => u.sessionUpdate === "notice");
			if (!notice) throw new Error("没收到 notice");
			if (notice.severity !== "error") throw new Error(`severity=${notice.severity}`);
			if (!String(notice.description ?? "").includes("500")) throw new Error(`description=${notice.description}`);
		});
		check("session/update 带 _meta.lux.spanId，且同一 turn 里一致", () => {
			const spans = new Set(metas.map((m) => m.spanId).filter((x) => typeof x === "string"));
			if (spans.size !== 1) throw new Error(`spanId 有 ${spans.size} 个：${[...spans].join(",")}`);
		});
		check("session/update 带 _meta.lux{seq,epoch}，seq 递增", () => {
			if (metas.length === 0) throw new Error("没有 _meta.lux");
			if (typeof metas[0].epoch !== "string") throw new Error("缺 epoch");
			for (let i = 1; i < metas.length; i += 1) {
				if (metas[i].epoch !== metas[0].epoch) throw new Error("epoch 变了");
				if (metas[i].seq !== metas[i - 1].seq + 1) throw new Error(`seq 不连续 ${metas[i - 1].seq}→${metas[i].seq}`);
			}
		});
	}

	// ── 不存在的 cwd → 明确的错（不是 -32603，也不是留个僵尸会话）──
	console.log("\nsession/new 的 cwd 校验");
	{
		const stream = createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket });
		const app = client({ name: "acp-serve-e2e-cwd" });
		let failure;
		await app.connectWith(stream, async (ctx) => {
			await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			failure = await ctx
				.request(methods.agent.session.new, { cwd: "/no/such/dir-xyz", mcpServers: [] })
				.then(() => null, (error) => error);
		});
		check("不存在的 cwd → -32000 且消息里有路径", () => {
			if (!failure) throw new Error("居然建成功了");
			if (!String(failure.message).includes("工作目录不存在")) throw new Error(`message=${failure.message}`);
			if (!String(failure.message).includes("/no/such/dir-xyz")) throw new Error("消息里缺路径");
		});
	}

	// ── 别的 upgrade 路径要被掐掉 ─────────────────────────────────
	console.log("\n非 /acp 的 WebSocket 升级");
	{
		const rejected = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/not-acp`);
			ws.on("open", () => resolve(false));
			ws.on("error", () => resolve(true));
			setTimeout(() => resolve(true), 2000);
		});
		check("ws://…/not-acp 被拒绝（只接 /acp）", () => {
			if (!rejected) throw new Error("居然连上了");
		});
	}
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
console.log("\n✅ ACP over HTTP/WS 全部通过");
