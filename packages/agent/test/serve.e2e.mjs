/**
 * `lux-serve` 的 e2e：HTTP + SSE，引擎换成假引擎（不调 LLM）。
 *
 *   node test/serve.e2e.mjs
 *
 * 两个场景各自起一个服务（env 不同）：
 *   1. 普通 turn：/health、/sessions、SSE、prompt(202/wait=1)、cancel、DELETE
 *   2. 审批：SSE 收到 permission_request → POST /permission 放行 → turn 继续
 */

import path from "node:path";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";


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

/** 起一个 lux-serve（端口按 pid+偏移，避免撞车），等到 /health 通。 */
async function startServer(port, env = {}) {
	const base = `http://127.0.0.1:${port}`;
	// 每个场景一个临时 agent 目录：别把 serve.json 写进真实的 ~/.lux/agent
	const agentDir = env.LUX_CODING_AGENT_DIR ?? mkdtempSync(path.join(tmpdir(), "lux-serve-agent-"));
	const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
		env: {
			...process.env,
			LUX_SERVE_ENGINE: fakeEngine,
			LUX_CODING_AGENT_DIR: agentDir,
			LUX_SERVE_TOKEN: TOKEN,
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout.on("data", (chunk) => process.stdout.write(chunk));
	child.stderr.on("data", (chunk) => process.stderr.write(chunk));
	for (let i = 0; i < 100; i += 1) {
		try {
			if ((await fetch(`${base}/health`)).ok) return { base, child, agentDir };
		} catch {
			/* 还没起来 */
		}
		await sleep(50);
	}
	child.kill();
	throw new Error(`端口 ${port} 上的 lux-serve 没起来`);
}

/** 开一个 SSE 连接，把事件吐回数组。 */
async function subscribe(base, sessionId, query = "") {
	const res = await fetch(`${base}/sessions/${sessionId}/events${query}`);
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	const events = [];
	let buffer = "";
	void (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			buffer += decoder.decode(value, { stream: true });
			let index;
			while ((index = buffer.indexOf("\n\n")) >= 0) {
				const block = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				const data = block
					.split("\n")
					.filter((line) => line.startsWith("data: "))
					.map((line) => line.slice(6))
					.join("");
				if (data) events.push(JSON.parse(data));
			}
		}
	})();
	return { res, events, close: () => reader.cancel().catch(() => {}) };
}

async function createSession(base, body = { cwd: here }) {
	const res = await fetch(`${base}/sessions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return res.json();
}

// ── 场景 1：普通 turn ────────────────────────────────────────────
console.log("场景 1：普通 turn");
{
	const port = 18000 + (process.pid % 2000);
	const { base, child, agentDir } = await startServer(port);
	try {
		const health = await (await fetch(`${base}/health`)).json();
		check("/health", () => {
			if (health.ok !== true) throw new Error(JSON.stringify(health));
		});

		const serveInfo = JSON.parse(readFileSync(path.join(agentDir, "serve.json"), "utf-8"));
		check("起来后写了 <agentDir>/serve.json（带端口 / ACP 地址 / pid）", () => {
			if (serveInfo.port !== port) throw new Error(`port=${serveInfo.port}`);
			if (serveInfo.pid !== child.pid) throw new Error(`pid=${serveInfo.pid} 应为 ${child.pid}`);
			if (serveInfo.acpUrl !== `ws://127.0.0.1:${port}/acp`) throw new Error(`acpUrl=${serveInfo.acpUrl}`);
		});

		const listed = await (await fetch(`${base}/sessions`)).json();
		check("GET /sessions 返回会话列表（空库也是一个空数组）", () => {
			if (!Array.isArray(listed.sessions)) throw new Error(JSON.stringify(listed));
		});

		const missing = await fetch(`${base}/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sessionId: "不存在的会话" }),
		});
		check("POST /sessions 给不存在的 sessionId → 404", () => {
			if (missing.status !== 404) throw new Error(`status=${missing.status}`);
		});

		const created = await createSession(base);
		check("POST /sessions 返回 sessionId", () => {
			if (!created.sessionId) throw new Error(JSON.stringify(created));
		});
		check("sessionId 用的是引擎那一侧的 id", () => {
			if (created.sessionId !== "fake-session-1") throw new Error(`sessionId=${created.sessionId}`);
		});

		const sse = await subscribe(base, created.sessionId);
		check("SSE 响应头是 text/event-stream", () => {
			const type = String(sse.res.headers.get("content-type") ?? "");
			if (!type.includes("text/event-stream")) throw new Error(`content-type=${type}`);
		});

		const promptRes = await fetch(`${base}/sessions/${created.sessionId}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi" }),
		});
		check("POST /prompt 返回 202 accepted", () => {
			if (promptRes.status !== 202) throw new Error(`status=${promptRes.status}`);
		});

		for (let i = 0; i < 200 && !sse.events.some((e) => e.type === "turn_done"); i += 1) await sleep(25);

		check("SSE 收到 text_delta 两条", () => {
			const text = sse.events
				.filter((e) => e.type === "text_delta")
				.map((e) => e.text)
				.join("");
			if (text !== "Hello world") throw new Error(`拼出来是 ${JSON.stringify(text)}`);
		});

		check("SSE 收到 tool_start / tool_end / turn_done", () => {
			for (const type of ["tool_start", "tool_end", "turn_done"]) {
				if (!sse.events.some((e) => e.type === type)) throw new Error(`没收到 ${type}`);
			}
			const end = sse.events.find((e) => e.type === "tool_end");
			if (end.name !== "bash" || end.isError !== false) throw new Error(JSON.stringify(end));
		});

		check("每条事件都带 kind（{domain}.{action}）和 processed_at", () => {
			if (sse.events.length === 0) throw new Error("一条事件都没收到");
			for (const event of sse.events) {
				if (typeof event.kind !== "string" || !event.kind.includes(".")) {
					throw new Error(`kind 不对：${JSON.stringify(event).slice(0, 160)}`);
				}
				if (Number.isNaN(Date.parse(event.processed_at))) {
					throw new Error(`processed_at 不对：${JSON.stringify(event).slice(0, 160)}`);
				}
			}
		});

		check("规范名齐全：agent.message / agent.tool_use / agent.tool_result / span.start / span.end", () => {
			const kinds = new Set(sse.events.map((e) => e.kind));
			for (const kind of ["agent.message", "agent.tool_use", "agent.tool_result", "span.start", "span.end"]) {
				if (!kinds.has(kind)) throw new Error(`没收到 kind=${kind}；实际有：${[...kinds].join(", ")}`);
			}
		});

		check("turn_start 与 turn_done 的 spanId 对得上", () => {
			const start = sse.events.find((e) => e.type === "turn_start");
			const end = sse.events.find((e) => e.type === "turn_done");
			if (!start?.spanId) throw new Error(`turn_start 没带 spanId：${JSON.stringify(start)}`);
			if (start.spanId !== end?.spanId) throw new Error(`spanId 对不上：${start.spanId} vs ${end?.spanId}`);
		});

		check("turn_done 带 stop_reason（对外统一 snake_case）", () => {
			const end = sse.events.find((e) => e.type === "turn_done");
			if (end.stop_reason !== "end_turn") throw new Error(JSON.stringify(end));
		});

		check("会话状态机：running → idle，且 idle 那条带 stop_reason", () => {
			const statuses = sse.events.filter((e) => e.type === "session_status").map((e) => e.status);
			if (!statuses.includes("running")) throw new Error(`没看到 running：${statuses.join(",")}`);
			const idle = sse.events.filter((e) => e.type === "session_status" && e.status === "idle").pop();
			if (!idle) throw new Error(`没看到 idle：${statuses.join(",")}`);
			if (idle.stop_reason !== "end_turn") throw new Error(`idle 事件缺 stop_reason：${JSON.stringify(idle)}`);
		});

		const stateRes = await (await fetch(`${base}/sessions/${created.sessionId}/state`)).json();
		check("GET /sessions/:id/state 回 idle（turn 跑完了）", () => {
			if (stateRes.status !== "idle") throw new Error(JSON.stringify(stateRes));
		});

		const unknownState = await fetch(`${base}/sessions/不存在的会话/state`);
		check("GET /sessions/:id/state 给不存在的会话 → 404", () => {
			if (unknownState.status !== 404) throw new Error(`status=${unknownState.status}`);
		});

		const waited = await fetch(`${base}/sessions/${created.sessionId}/prompt?wait=1`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "again" }),
		});
		const waitedBody = await waited.json();
		check("POST /prompt?wait=1 等 turn 结束并回 stopReason", () => {
			if (waitedBody.stopReason !== "end_turn") throw new Error(JSON.stringify(waitedBody));
		});

		const del = await fetch(`${base}/sessions/${created.sessionId}`, { method: "DELETE" });
		check("DELETE /sessions/:id", () => {
			if (del.status !== 200) throw new Error(`status=${del.status}`);
		});

		await sse.close();
	} finally {
		child.kill();
	}
}

// ── 场景 2：审批 ────────────────────────────────────────────────
console.log("\n场景 2：SSE 收到审批请求 → HTTP 回答");
{
	const port = 18200 + (process.pid % 2000);
	const { base, child } = await startServer(port, { FAKE_RPC_CONFIRM: "1" });
	try {
		const created = await createSession(base);
		const sse = await subscribe(base, created.sessionId);

		void fetch(`${base}/sessions/${created.sessionId}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi" }),
		});

		for (let i = 0; i < 200 && !sse.events.some((e) => e.type === "permission_request"); i += 1) await sleep(25);

		const request = sse.events.find((e) => e.type === "permission_request");
		check("SSE 收到 permission_request（带 requestId / title / message）", () => {
			if (!request) throw new Error("没收到 permission_request");
			if (!request.requestId) throw new Error("缺 requestId");
			if (request.title !== "需要确认") throw new Error(`title=${request.title}`);
			if (!String(request.message).includes("rm -rf")) throw new Error(`message=${request.message}`);
		});
		check("审批没回之前不会往下跑（没有 tool_start）", () => {
			if (sse.events.some((e) => e.type === "tool_start")) throw new Error("居然已经跑了工具");
		});

		const answer = await fetch(`${base}/sessions/${created.sessionId}/permission`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requestId: request?.requestId, confirmed: true }),
		});
		check("POST /permission 返回 200", () => {
			if (answer.status !== 200) throw new Error(`status=${answer.status}`);
		});

		for (let i = 0; i < 200 && !sse.events.some((e) => e.type === "turn_done"); i += 1) await sleep(25);

		check("放行后 turn 跑完：permission_result / 文本 / 工具 / turn_done", () => {
			const result = sse.events.find((e) => e.type === "permission_result");
			if (result?.confirmed !== true) throw new Error(`permission_result=${JSON.stringify(result)}`);
			if (!sse.events.some((e) => e.type === "tool_start")) throw new Error("工具没跑");
			if (!sse.events.some((e) => e.type === "turn_done")) throw new Error("turn 没结束");
		});

		const again = await fetch(`${base}/sessions/${created.sessionId}/permission`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requestId: request?.requestId, confirmed: true }),
		});
		check("重复回答同一条 → 409", () => {
			if (again.status !== 409) throw new Error(`status=${again.status}`);
		});

		await sse.close();
	} finally {
		child.kill();
	}
}

// ── 场景 3：会话级授权（always）───────────────────────────────
console.log("\n场景 3：同一条规则连问两次，第一次回 always=true");
{
	const port = 18400 + (process.pid % 2000);
	const { base, child } = await startServer(port, { FAKE_RPC_CONFIRM: "2" });
	try {
		const created = await createSession(base);
		const sse = await subscribe(base, created.sessionId);

		void fetch(`${base}/sessions/${created.sessionId}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi" }),
		});

		for (let i = 0; i < 200 && !sse.events.some((e) => e.type === "permission_request"); i += 1) await sleep(25);
		const request = sse.events.find((e) => e.type === "permission_request");

		await fetch(`${base}/sessions/${created.sessionId}/permission`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requestId: request?.requestId, confirmed: true, always: true }),
		});

		for (let i = 0; i < 200 && !sse.events.some((e) => e.type === "turn_done"); i += 1) await sleep(25);

		check("同一条规则只发了一条 permission_request", () => {
			const count = sse.events.filter((e) => e.type === "permission_request").length;
			if (count !== 1) throw new Error(`发了 ${count} 条`);
		});
		check("第二条是自动放行的（permission_result.auto = true）", () => {
			const auto = sse.events.filter((e) => e.type === "permission_result" && e.auto === true);
			if (auto.length !== 1) throw new Error(`auto 的 ${auto.length} 条`);
			if (auto[0].rule !== "write-outside") throw new Error(`rule=${auto[0].rule}`);
		});
		check("turn 跑完了", () => {
			if (!sse.events.some((e) => e.type === "turn_done")) throw new Error("turn 没结束");
			if (!sse.events.some((e) => e.type === "tool_start")) throw new Error("工具没跑");
		});

		await sse.close();
	} finally {
		child.kill();
	}
}

// ── 场景 4：会话文件管理（title / history 删除）─────────────
console.log("\n场景 4：会话文件管理（title / history 删除）");
{
	const agentDir = mkdtempSync(path.join(tmpdir(), "lux-serve-agent-"));
	const proj = mkdtempSync(path.join(tmpdir(), "lux-serve-proj-"));
	const sessionId = "01a25a23-dddd-71d8-ba4a-1851be4bda33";
	const dir = path.join(agentDir, "sessions", `--${proj.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `2026-12-12T01-02-03-000Z_${sessionId}.jsonl`);
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-12-12T01:02:03.000Z", cwd: proj }),
			JSON.stringify({ type: "message", id: "x1", parentId: null, message: { role: "user", content: [{ type: "text", text: "第一句" }] } }),
		].join("\n") + "\n",
	);

	const port = 18600 + (process.pid % 2000);
	const { base, child } = await startServer(port, { LUX_CODING_AGENT_DIR: agentDir });
	try {
		// 占用声明：别的进程占着 → 接管和删文件都 409
		writeFileSync(`${file}.lock`, JSON.stringify({ pid: 1, startedAt: "2026-12-16T00:00:00.000Z" }));
		const busyResume = await fetch(`${base}/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sessionId }),
		});
		check("会话被别的进程占着 → POST /sessions {sessionId} 返回 409", () => {
			if (busyResume.status !== 409) throw new Error(`status=${busyResume.status}`);
		});
		const busyDelete = await fetch(`${base}/sessions/${sessionId}?history=1`, { method: "DELETE" });
		check("会话被别的进程占着 → DELETE ?history=1 返回 409", () => {
			if (busyDelete.status !== 409) throw new Error(`status=${busyDelete.status}`);
		});
		check("409 之后文件还在", () => {
			if (!existsSync(file)) throw new Error("文件没了");
		});
		rmSync(`${file}.lock`, { force: true });

		const listed = await (await fetch(`${base}/sessions`)).json();
		check("GET /sessions 列出磁盘上的会话（标题取第一条用户发言）", () => {
			const s = listed.sessions.find((x) => x.sessionId === sessionId);
			if (!s) throw new Error("没列出目标会话");
			if (s.title !== "第一句") throw new Error(`title=${s.title}`);
		});
		check("列表项带上会话状态（不在这进程里跑的是 running=false / status=null）", () => {
			const s = listed.sessions.find((x) => x.sessionId === sessionId);
			if (s.running !== false) throw new Error(`running=${s.running}`);
			if (s.status !== null) throw new Error(`status=${s.status}`);
		});

		const titleRes = await fetch(`${base}/sessions/${sessionId}/title`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "  改个名  " }),
		});
		const titleBody = await titleRes.json();
		check("POST /sessions/:id/title（不在跑）存下归一化标题", () => {
			if (titleBody.title !== "改个名") throw new Error(JSON.stringify(titleBody));
		});

		const emptyTitle = await fetch(`${base}/sessions/${sessionId}/title`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "   " }),
		});
		check("空标题 → 400", () => {
			if (emptyTitle.status !== 400) throw new Error(`status=${emptyTitle.status}`);
		});

		await fetch(`${base}/sessions/${sessionId}`, { method: "DELETE" });
		check("DELETE /sessions/:id 默认只停进程，不动磁盘文件", () => {
			if (!existsSync(file)) throw new Error("会话文件被删了");
		});

		const hardDelete = await fetch(`${base}/sessions/${sessionId}?history=1`, { method: "DELETE" });
		check("DELETE ?history=1 删掉会话文件", () => {
			if (hardDelete.status !== 200) throw new Error(`status=${hardDelete.status}`);
			if (existsSync(file)) throw new Error("文件还在");
		});

		const listedAfter = await (await fetch(`${base}/sessions`)).json();
		check("删掉的会话不在 GET /sessions 里了", () => {
			if (listedAfter.sessions.some((x) => x.sessionId === sessionId)) throw new Error("还在列表里");
		});
	} finally {
		child.kill();
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 场景 5：幂等（clientMessageId）─────────────────────────────────
// 断线重连的客户端常把同一个 prompt 再发一次 —— 不去重就会把工具执行两遍。
console.log("\n场景 5：同一个 clientMessageId 发两次 → 引擎只跑一轮");
{
	const port = 18200 + ((process.pid + 7) % 2000);
	const { base, child } = await startServer(port);
	try {
		const created = await createSession(base);
		const sse = await subscribe(base, created.sessionId);

		const post = () =>
			fetch(`${base}/sessions/${created.sessionId}/prompt`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "hi", clientMessageId: "msg-1" }),
			});

		const first = await post();
		const second = await post();
		const firstBody = await first.json();
		const secondBody = await second.json();

		for (let i = 0; i < 200 && !sse.events.some((e) => e.type === "turn_done"); i += 1) await sleep(25);

		check("第一次：202 accepted，且没有 deduped 标记", () => {
			if (first.status !== 202) throw new Error(`status=${first.status}`);
			if (firstBody.deduped) throw new Error(JSON.stringify(firstBody));
		});
		check("第二次同 id：202 且带 deduped: true", () => {
			if (second.status !== 202) throw new Error(`status=${second.status}`);
			if (secondBody.deduped !== true) throw new Error(JSON.stringify(secondBody));
		});
		check("引擎只跑了一轮（SSE 里只有 1 个 turn_start）", () => {
			const starts = sse.events.filter((e) => e.type === "turn_start").length;
			if (starts !== 1) throw new Error(`turn_start=${starts}`);
		});
		await sse.close(); // 先关掉 SSE 再杀 serve，否则那条 fetch 会以「对端已关闭」reject
	} finally {
		child.kill();
	}
}

// ── 场景 6：SSE 补历史（?since=）──────────────────────────────────
// 断线重连的客户端只拿到「连上之后」的事件，中间那段是空白的 —— 带 since 就能补上。
console.log("\n场景 6：SSE ?since= 补上断线期间漏掉的事件");
{
	const port = 18200 + ((process.pid + 13) % 2000);
	const { base, child } = await startServer(port);
	try {
		const created = await createSession(base);
		const sse1 = await subscribe(base, created.sessionId);
		await fetch(`${base}/sessions/${created.sessionId}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi" }),
		});
		for (let i = 0; i < 200 && !sse1.events.some((e) => e.type === "turn_done"); i += 1) await sleep(25);

		const lastSeq = sse1.events[sse1.events.length - 1]?.seq;
		const epoch = sse1.events[sse1.events.length - 1]?.epoch;
		check("第一轮事件带 seq / epoch", () => {
			if (typeof lastSeq !== "number") throw new Error(`lastSeq=${lastSeq}`);
			if (!epoch) throw new Error(`epoch=${epoch}`);
		});
		await sse1.close();

		// 断线期间再跑一轮（这时没有订阅者）
		await fetch(`${base}/sessions/${created.sessionId}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi again" }),
		});
		for (let i = 0; i < 200; i += 1) {
			const st = await (await fetch(`${base}/sessions/${created.sessionId}/state`)).json();
			if (st.status === "idle") break;
			await sleep(25);
		}

		// 重连：带上一次收到的 seq
		const sse2 = await subscribe(base, created.sessionId, `?since=${lastSeq}&epoch=${epoch}`);
		for (let i = 0; i < 100 && !sse2.events.some((e) => e.type === "turn_done"); i += 1) await sleep(25);

		check("重连后补到了漏掉的那一轮（有 turn_done 和 text_delta）", () => {
			if (!sse2.events.some((e) => e.type === "turn_done")) throw new Error("没补到 turn_done");
			if (!sse2.events.some((e) => e.type === "text_delta")) throw new Error("没补到 text_delta");
		});
		check("补的事件都在 since 之后", () => {
			const stale = sse2.events.filter((e) => e.seq <= lastSeq);
			if (stale.length > 0) throw new Error(`补回来的有 ${stale.length} 条 seq <= ${lastSeq}`);
		});
		await sse2.close();

		// since 太旧（缓冲里已经没有）→ 告诉客户端该重新拿快照
		const sse3 = await subscribe(base, created.sessionId, `?since=-1&epoch=${epoch}`);
		for (let i = 0; i < 100 && !sse3.events.some((e) => e.type === "resync_required"); i += 1) await sleep(25);
		check("since 太旧 → 收到 resync_required", () => {
			if (!sse3.events.some((e) => e.type === "resync_required")) throw new Error("没收到 resync_required");
		});
		await sse3.close();
	} finally {
		child.kill();
	}
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ lux-serve 全部通过");
