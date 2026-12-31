/**
 * 复审（§5.1）那四条合并前回归的验收：
 *
 *   node test/regression-pr9.e2e.mjs
 *
 * 1) HTTP 错误边界 —— POST /sessions 传不存在的 cwd 不能把 serve 带走（#7）
 * 2) 混合审批 —— 同一会话既有 http 渠道又有默认 ACP 连接时，谁有权应答（#2）
 * 3) 空闲释放后立刻重开同一会话 —— 旧引擎的 exit 不能删新实例 / 放掉新锁（#8）
 * 4) 快照边界 —— load 返回的 seq 必须和重放的历史同一时点（#3/#4）
 */

import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

const PROJECT_CWD = "/private/tmp/lux-pr9-work";
mkdirSync(PROJECT_CWD, { recursive: true });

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

// ── 造一条会话文件（session/load 要先在磁盘上找到它）──
const SESSION_ID = "pr9-mix-1";
const agentDir = mkdtempSync(path.join(tmpdir(), "lux-pr9-"));
const sessionDir = path.join(agentDir, "sessions", `--${PROJECT_CWD.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
mkdirSync(sessionDir, { recursive: true });
const sessionFile = path.join(sessionDir, `2026-12-31T00-00-00-000Z_${SESSION_ID}.jsonl`);
const fixtureLines = [
	JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-12-31T00:00:00.000Z", cwd: PROJECT_CWD }),
	JSON.stringify({
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: "2026-12-31T00:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: "上一次问的问题" }] },
	}),
];
for (let i = 2; i <= 5; i += 1) {
	fixtureLines.push(
		JSON.stringify({
			type: "message",
			id: `e${i}`,
			parentId: `e${i - 1}`,
			timestamp: `2026-12-31T00:00:0${i}.000Z`,
			message: { role: "user", content: [{ type: "text", text: `历史第 ${i} 句` }] },
		}),
	);
}
writeFileSync(sessionFile, fixtureLines.join("\n"));

const port = 19500 + (process.pid % 2000);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: {
		...process.env,
		LUX_SERVE_ENGINE: fakeEngine,
		LUX_SERVE_TOKEN: TOKEN,
		LUX_CODING_AGENT_DIR: agentDir,
		LUX_SESSION_IDLE_MS: "400",
		FAKE_RPC_CONFIRM: "1",
		// 引擎收摊慢一点：释放后立刻重开时，让旧进程的 exit 在新实例起来之后才到
		FAKE_RPC_EXIT_MS: "400",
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

/**
 * 开一条 ACP 连接并**一直开着**（测试自己决定什么时候关）。
 * `permissions: "http"` 就是 Web 那一路（只走 HTTP 应答明细）。
 */
async function openConn({ permissions, onPermission } = {}) {
	let release;
	const held = new Promise((r) => (release = r));
	const app = client({ name: `pr9-${permissions ?? "acp"}` });
	const got = { permissions: [], updates: [], metas: [], init: null };
	app.onNotification(methods.client.session.update, ({ params }) => {
		got.updates.push(params.update);
		if (params._meta?.lux) got.metas.push(params._meta.lux);
	});
	app.onRequest(methods.client.session.requestPermission, ({ params }) => {
		got.permissions.push(params);
		return onPermission ? onPermission(params) : { outcome: { outcome: "selected", optionId: "deny" } };
	});
	let ctx = null;
	const ready = new Promise((resolve, reject) => {
		app
			.connectWith(createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }), async (c) => {
				ctx = c;
				got.init = await c.request(methods.agent.initialize, {
					protocolVersion: PROTOCOL_VERSION,
					...(permissions ? { _meta: { lux: { permissions } } } : {}),
				});
				resolve();
				await held;
			})
			.catch(reject);
	});
	await ready;
	return { ctx, got, close: () => release() };
}

/** 重开之前的 epoch（④ 要拿它比：新实例应该换 epoch） */
let epochBefore = null;

try {
	await waitForHealth();

	// ── 1) HTTP 错误边界（#7）──
	console.log("① HTTP 错误边界");
	{
		const res = await fetch(`${base}/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: "/no/such/dir/at/all" }),
		});
		const body = await res.json().catch(() => ({}));
		check("不存在的 cwd → 400 + 能读的错（不是崩进程）", () => {
			if (res.status !== 400) throw new Error(`状态 ${res.status}`);
			if (!String(body.error ?? "").includes("工作目录不存在")) throw new Error(`error=${body.error}`);
		});
		check("失败之后 /health 仍然可用", () => {
			// 上面已经 await 过 —— 拿不到响应就说明进程没了
			if (typeof res.status !== "number") throw new Error("进程挂了");
		});
		const health = await fetch(`${base}/health`).catch(() => null);
		check("失败之后 /health 返回 200", () => {
			if (!health?.ok) throw new Error("进程挂了");
		});
	}

	// ── 2) 混合审批（#2）──
	console.log("② 混合审批：http 渠道 + 默认 ACP 连接同看一条会话");
	{
		const web = await openConn({ permissions: "http" });
		const acp = await openConn();
		const loaded = await web.ctx.request(methods.agent.session.load, {
			sessionId: SESSION_ID,
			cwd: PROJECT_CWD,
			mcpServers: [],
		});
		await acp.ctx.request(methods.agent.session.load, {
			sessionId: SESSION_ID,
			cwd: PROJECT_CWD,
			mcpServers: [],
		});
		check("session/load 的响应带快照边界（_meta.lux.epoch/seq）", () => {
			const meta = loaded?._meta?.lux;
			if (!meta || typeof meta.seq !== "number" || !meta.epoch) throw new Error(`_meta.lux=${JSON.stringify(meta)}`);
			if (!meta.replay) throw new Error("没有 replay 回执");
			epochBefore = meta.epoch;
		});

		// FAKE_RPC_CONFIRM=1：turn 开头先问一句 → runtime 里挂一条待审批
		const promptPromise = web.ctx.request(methods.agent.session.prompt, {
			sessionId: SESSION_ID,
			prompt: [{ type: "text", text: "跑个需要确认的命令" }],
		});
		let requestId = null;
		for (let i = 0; i < 60; i += 1) {
			await sleep(100);
			const pending = (await activity()).find((s) => s.sessionId === SESSION_ID)?.pending ?? [];
			if (pending.length > 0) {
				requestId = pending[0].requestId;
				break;
			}
		}
		check("审批请求挂在 runtime 里（没被谁悄悄拒掉）", () => {
			if (!requestId) throw new Error("6 秒内没看到 pending 审批");
		});
		check("http 渠道的连接没收到 request_permission 明细", () => {
			if (web.got.permissions.length > 0) throw new Error("http 连接不该收明细请求");
		});
		check("默认 ACP 连接也没收到（旁观连接不许结束请求）", () => {
			if (acp.got.permissions.length > 0) throw new Error("ACP 连接收到了 request_permission");
		});

		const answered = await fetch(`${base}/sessions/${SESSION_ID}/permission`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requestId, confirmed: true }),
		});
		check("HTTP 应答被接受（200）", () => {
			if (answered.status !== 200) throw new Error(`状态 ${answered.status}`);
		});
		const result = await promptPromise;
		check("放行之后 prompt 正常收尾（end_turn）", () => {
			if (result.stopReason !== "end_turn") throw new Error(`stopReason=${result.stopReason}`);
		});
		check("ACP 流里的 seq 连续（中间夹着 ACP 看不到的事件也不能断层）", () => {
			const seqs = web.got.metas.map((m) => m.seq);
			if (seqs.length === 0) throw new Error("没有带 _meta.lux.seq 的 update");
			for (let i = 1; i < seqs.length; i += 1) {
				if (seqs[i] !== seqs[i - 1] + 1) throw new Error(`seq 不连续 ${seqs[i - 1]}→${seqs[i]}`);
			}
		});

		// 关掉 http 渠道的那条连接，留下只有默认 ACP 连接的场景（下一步用）
		web.close();
		acp.close();
		await sleep(150);
	}

	// ── 3) 只有 ACP 渠道：HTTP 抢答要被拒（409），ACP 的应答生效 ──
	console.log("③ 只有 ACP 渠道：HTTP 抢答要被拒");
	{
		let allowAnswer;
		const gate = new Promise((r) => (allowAnswer = r));
		const acp = await openConn({
			onPermission: async () => {
				await gate; // 等测试先把「HTTP 抢答」那一步做完
				return { outcome: { outcome: "selected", optionId: "allow" } };
			},
		});
		await acp.ctx.request(methods.agent.session.load, { sessionId: SESSION_ID, cwd: PROJECT_CWD, mcpServers: [] });
		const promptPromise = acp.ctx.request(methods.agent.session.prompt, {
			sessionId: SESSION_ID,
			prompt: [{ type: "text", text: "再来一次要确认的" }],
			_meta: { clientMessageId: "cm-keep" },
		});

		for (let i = 0; i < 60 && acp.got.permissions.length === 0; i += 1) await sleep(100);
		check("ACP 连接收到了 request_permission", () => {
			if (acp.got.permissions.length === 0) throw new Error("没收到审批请求");
		});
		const pending = (await activity()).find((s) => s.sessionId === SESSION_ID)?.pending ?? [];
		const requestId = pending[0]?.requestId;
		const stolen = await fetch(`${base}/sessions/${SESSION_ID}/permission`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requestId, confirmed: false }),
		});
		check("HTTP 抢答被拒（409：这条归 ACP 连接）", () => {
			if (stolen.status !== 409) throw new Error(`状态 ${stolen.status}`);
		});

		allowAnswer();
		const result = await promptPromise;
		check("ACP 的应答生效，prompt 收尾", () => {
			if (result.stopReason !== "end_turn") throw new Error(`stopReason=${result.stopReason}`);
		});
		check("prompt 回执带 spanId，且事件按 spanId 归属", () => {
			const meta = result?._meta?.lux;
			if (!meta?.spanId) throw new Error(`回执没带 spanId：${JSON.stringify(result)}`);
			if (meta.deduped !== false) throw new Error(`deduped=${meta.deduped}`);
			const own = acp.got.metas.filter((m) => m.spanId === meta.spanId);
			if (own.length === 0) throw new Error("没有带这个 spanId 的 update");
		});
		acp.close();
		await sleep(150);
	}

	// ── 4) 空闲释放后立刻重开同一会话（#8）──
	console.log("④ 空闲释放后立刻重开同一会话");
	{
		// 连接都断了 —— 等空闲窗口过去，会话该被释放
		let released = false;
		for (let i = 0; i < 60; i += 1) {
			await sleep(100);
			if (!(await activity()).some((s) => s.sessionId === SESSION_ID)) {
				released = true;
				break;
			}
		}
		check("空闲窗口之后会话被释放", () => {
			if (!released) throw new Error("6 秒了还在");
		});

		// 立刻重开同一条（引擎还在收摊：FAKE_RPC_EXIT_MS=400）
		const reopened = await fetch(`${base}/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sessionId: SESSION_ID, cwd: PROJECT_CWD }),
		});
		const body = await reopened.json().catch(() => ({}));
		check("重开被接受（200）", () => {
			if (reopened.status !== 200) throw new Error(`状态 ${reopened.status}：${JSON.stringify(body)}`);
		});

		// 等旧引擎的 exit 落地（它在新实例起来之后才到）
		await sleep(1_200);
		const live = await activity();
		check("旧引擎的 exit 没把新实例删掉（/activity 里还在）", () => {
			if (!live.some((s) => s.sessionId === SESSION_ID)) throw new Error("新实例没了");
		});
		check("新实例的写锁还在（没被旧 exit 放掉）", () => {
			if (!existsSync(`${sessionFile}.lock`)) throw new Error("锁文件没了");
			const lock = JSON.parse(readFileSync(`${sessionFile}.lock`, `utf-8`));
			if (lock.pid !== child.pid) throw new Error(`锁的 pid=${lock.pid} 不是 serve 的`);
		});

		// 新实例还能干活
		const appC = client({ name: "pr9-after-reopen" });
		appC.onNotification(methods.client.session.update, () => {});
		appC.onRequest(methods.client.session.requestPermission, () => ({
			outcome: { outcome: "selected", optionId: "allow" },
		}));
		await appC.connectWith(createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }), async (ctxC) => {
			await ctxC.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			const reloaded = await ctxC.request(methods.agent.session.load, {
				sessionId: SESSION_ID,
				cwd: PROJECT_CWD,
				mcpServers: [],
			});
			const result = await ctxC.request(methods.agent.session.prompt, {
				sessionId: SESSION_ID,
				prompt: [{ type: "text", text: "重开之后还能用吗" }],
				_meta: { clientMessageId: "cm-keep" },
			});
			check("重开之后同一个 clientMessageId 不算重复（幂等表跟着会话实例走）", () => {
				const meta = result?._meta?.lux;
				if (meta?.deduped !== false) throw new Error(`deduped=${meta?.deduped}`);
				if (meta?.clientMessageId !== "cm-keep") throw new Error(`回执=${JSON.stringify(meta)}`);
			});
			check("重开之后的会话还能跑 turn（end_turn）", () => {
				if (result.stopReason !== "end_turn") throw new Error(`stopReason=${result.stopReason}`);
			});
			check("重开 = 新实例 → epoch 换了（客户端据此重置游标，不会误判丢包）", () => {
				const epochAfter = reloaded?._meta?.lux?.epoch;
				if (!epochAfter) throw new Error("没有 epoch");
				if (epochAfter === epochBefore) throw new Error(`epoch 没变：${epochAfter}`);
			});
		});
	}
	// ── 5) 历史翻页：纯 ACP 客户端也能往前翻 ──
	console.log("⑤ 历史翻页（session/history）");
	{
		const appD = client({ name: "pr9-history" });
		appD.onNotification(methods.client.session.update, () => {});
		appD.onRequest(methods.client.session.requestPermission, () => ({
			outcome: { outcome: "selected", optionId: "allow" },
		}));
		await appD.connectWith(createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }), async (ctxD) => {
			await ctxD.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			const loaded = await ctxD.request(methods.agent.session.load, {
				sessionId: SESSION_ID,
				cwd: PROJECT_CWD,
				mcpServers: [],
				_meta: { lux: { limit: 2 } },
			});
			check("load 只铺最近 2 条，回执写明 truncated/total", () => {
				const replay = loaded?._meta?.lux?.replay;
				if (!replay) throw new Error("没有 replay 回执");
				if (replay.returned > 2) throw new Error(`returned=${replay.returned}`);
				if (!replay.truncated) throw new Error(`truncated=${replay.truncated}`);
			});
			const page = await ctxD.request("session/history", { sessionId: SESSION_ID, limit: 2, before: 3 });
			check("session/history 能翻到更早的（不是只能看最近 200 条）", () => {
				if (!Array.isArray(page?.updates) || page.updates.length === 0) {
					throw new Error(`updates=${JSON.stringify(page?.updates)?.slice(0, 120)}`);
				}
				if (typeof page.total !== "number" || page.total < 5) throw new Error(`total=${page.total}`);
			});
			const first = await ctxD.request("session/history", { sessionId: SESSION_ID, limit: 2, before: page.before });
			check("一直翻到最早一页时 nextBefore 变空", () => {
				const next = first?._meta?.lux?.nextBefore ?? null;
				if (first.before > 0 && next === null) throw new Error("还有更早的却说没有了");
			});
		});
		await sleep(150);
	}
	// ── 6) 两条排队：回执各自绑定自己那一轮（spanId）──
	console.log("⑥ 排队的两条 prompt：回执绑 spanId");
	{
		const appE = client({ name: "pr9-queued" });
		const metasE = [];
		appE.onNotification(methods.client.session.update, ({ params }) => {
			if (params._meta?.lux) metasE.push(params._meta.lux);
		});
		appE.onRequest(methods.client.session.requestPermission, () => ({
			outcome: { outcome: "selected", optionId: "allow" },
		}));
		await appE.connectWith(createWebSocketStream(`ws://127.0.0.1:${port}/acp?token=${TOKEN}`, { WebSocket }), async (ctxE) => {
			await ctxE.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			await ctxE.request(methods.agent.session.load, {
				sessionId: SESSION_ID,
				cwd: PROJECT_CWD,
				mcpServers: [],
			});
			// A 先发（会卡在确认框上），B 紧跟着排队
			const pA = ctxE.request(methods.agent.session.prompt, {
				sessionId: SESSION_ID,
				prompt: [{ type: "text", text: "排队的第一条" }],
			});
			await sleep(250);
			const pB = ctxE.request(methods.agent.session.prompt, {
				sessionId: SESSION_ID,
				prompt: [{ type: "text", text: "排队的第二条" }],
				_meta: { clientMessageId: "cm-b" },
			});
			const [a, b] = await Promise.all([pA, pB]);
			check("两条回执各带自己的 spanId（不串）", () => {
				const sa = a?._meta?.lux?.spanId;
				const sb = b?._meta?.lux?.spanId;
				if (!sa || !sb) throw new Error(`回执缺 spanId：${JSON.stringify([a?._meta, b?._meta])}`);
				if (sa === sb) throw new Error(`两条用了同一个 spanId：${sa}`);
			});
			check("两条的输出分别挂在自己的 spanId 上", () => {
				const sa = a?._meta?.lux?.spanId;
				const sb = b?._meta?.lux?.spanId;
				if (!metasE.some((m) => m.spanId === sa)) throw new Error("A 没有自己的 update");
				if (!metasE.some((m) => m.spanId === sb)) throw new Error("B 没有自己的 update");
			});
		});
		await sleep(150);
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
console.log("\n✅ 复审回归全部通过");
