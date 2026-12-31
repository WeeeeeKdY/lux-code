/**
 * P0-05 启动与授权（TECH §6 / T19）：
 *
 *   node test/auth.e2e.mjs
 *
 * 以前 `lux serve` 零鉴权、只绑 127.0.0.1 —— 任何网页都能发 simple request 上来。
 * 现在：启动码（只给本机进程申领）→ 一次性兑换成会话 token；浏览器请求必须同源 + 带 token；
 * Host 白名单防 DNS rebinding；本机进程（没有 Origin 头）照旧放行。
 */

import path from "node:path";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lux-serve.js");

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

const agentDir = mkdtempSync(path.join(tmpdir(), "lux-auth-"));
/** 本机客户端的凭证：用 LUX_SERVE_TOKEN 钉住，省得每次去读 serve.json */
const serveToken = "auth-e2e-local-token";
const port = 19700 + (process.pid % 1500);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: {
		...process.env,
		LUX_CODING_AGENT_DIR: agentDir,
		LUX_SERVE_TOKEN: serveToken,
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

/** 带任意头去戳（fetch 不让改 Host，这里用 node:http）。 */
function rawRequest(pathname, { method = "GET", headers = {}, body = null } = {}) {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, path: pathname, method, headers },
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
			},
		);
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

try {
	await waitForHealth();

	// ── 1) 凭证是身份认证，不是「没有 Origin 就免检」（复审 §5.2）──
	console.log("① 身份认证：没有 Origin 也得带凭证");
	{
		// 浏览器同源 GET/HEAD 本来就不带 Origin —— 这条就是复审指出的洞
		const noOriginNoToken = await fetch(`${base}/activity`);
		check("没有 Origin 也没有 token 读 /activity → 401（不能靠缺 Origin 免检）", () => {
			if (noOriginNoToken.status !== 401) throw new Error(`状态 ${noOriginNoToken.status}`);
		});

		// 本机客户端走「受保护的本地通道」：serve.json（0600）里的 token
		const serveInfo = JSON.parse(readFileSync(path.join(agentDir, "serve.json"), "utf-8"));
		check("serve.json 里带本机凭证（文件 0600）", () => {
			if (typeof serveInfo?.token !== "string" || serveInfo.token.length < 16) {
				throw new Error(`token=${serveInfo?.token}`);
			}
			const mode = statSync(path.join(agentDir, "serve.json")).mode & 0o777;
			if (mode !== 0o600) throw new Error(`权限 ${mode.toString(8)}`);
		});

		const local = await fetch(`${base}/activity`, {
			headers: { authorization: `Bearer ${serveInfo.token}` },
		});
		check("本机客户端带上 serve.json 的 token → 200", () => {
			if (local.status !== 200) throw new Error(`状态 ${local.status}`);
		});
		const localWs = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/acp?token=${serveInfo.token}`);
			ws.on("open", () => {
				ws.close();
				resolve("open");
			});
			ws.on("error", () => resolve("denied"));
		});
		check("本机客户端 WS 带 token → 连上", () => {
			if (localWs !== "open") throw new Error("连不上");
		});
		const bareWs = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`);
			ws.on("open", () => {
				ws.close();
				resolve("open");
			});
			ws.on("error", () => resolve("denied"));
		});
		check("WS 没有 token → 被拒（无 Origin 也不行）", () => {
			if (bareWs !== "denied") throw new Error("居然连上了");
		});
	}

	// ── 2) 跨站页面：直接被挡 ──
	console.log("② 跨站页面");
	{
		const evil = await fetch(`${base}/activity`, { headers: { origin: "http://evil.example" } });
		check("别的站点发来的请求 → 403", () => {
			if (evil.status !== 403) throw new Error(`状态 ${evil.status}`);
		});
		const crossSite = await rawRequest("/activity", { headers: { "sec-fetch-site": "cross-site" } });
		check("Sec-Fetch-Site: cross-site → 403", () => {
			if (crossSite.status !== 403) throw new Error(`状态 ${crossSite.status}`);
		});
		const rebinding = await rawRequest("/health", { headers: { host: `evil.example:${port}` } });
		check("Host 不在白名单（DNS rebinding）→ 403", () => {
			if (rebinding.status !== 403) throw new Error(`状态 ${rebinding.status}`);
		});
	}

	// ── 3) 同源浏览器：读写都要 token ──
	console.log("③ 同源浏览器没有 token");
	{
		const sameOrigin = `http://127.0.0.1:${port}`;
		const read = await fetch(`${base}/activity`, { headers: { origin: sameOrigin } });
		check("同源但没 token 读 /activity → 401", () => {
			if (read.status !== 401) throw new Error(`状态 ${read.status}`);
		});
		const write = await fetch(`${base}/sessions`, {
			method: "POST",
			headers: { origin: sameOrigin, "content-type": "application/json" },
			body: JSON.stringify({ cwd: here }),
		});
		check("同源但没 token 写 POST /sessions → 401", () => {
			if (write.status !== 401) throw new Error(`状态 ${write.status}`);
		});
		const health = await fetch(`${base}/health`, { headers: { origin: sameOrigin } });
		check("/health 同源不要 token → 200", () => {
			if (health.status !== 200) throw new Error(`状态 ${health.status}`);
		});
		const steal = await fetch(`${base}/auth/bootstrap`, {
			method: "POST",
			headers: { origin: sameOrigin, "content-type": "application/json" },
			body: "{}",
		});
		check("浏览器不能自己申领启动码（/auth/bootstrap 带 Origin → 403）", () => {
			if (steal.status !== 403) throw new Error(`状态 ${steal.status}`);
		});
	}

	// ── 4) 启动码 → 一次性兑换成 token ──
	console.log("④ 启动码换 token");
	{
		const minted = await (await fetch(`${base}/auth/bootstrap`, { method: "POST" })).json();
		check("本机进程能申领启动码", () => {
			if (typeof minted?.code !== "string" || minted.code.length < 16) throw new Error(`code=${minted?.code}`);
		});

		const first = await fetch(`${base}/auth/exchange`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: minted.code }),
		});
		const issued = await first.json();
		check("兑换成功，拿到 token", () => {
			if (first.status !== 200) throw new Error(`状态 ${first.status}：${JSON.stringify(issued)}`);
			if (typeof issued?.token !== "string") throw new Error("没有 token");
		});

		const again = await fetch(`${base}/auth/exchange`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: minted.code }),
		});
		check("启动码不能重复兑换（第二次 401）", () => {
			if (again.status !== 401) throw new Error(`状态 ${again.status}`);
		});

		const sameOrigin = `http://127.0.0.1:${port}`;
		const withToken = await fetch(`${base}/activity`, {
			headers: { origin: sameOrigin, authorization: `Bearer ${issued.token}` },
		});
		check("带上 token 的同源请求 → 200", () => {
			if (withToken.status !== 200) throw new Error(`状态 ${withToken.status}`);
		});
		const viaQuery = await fetch(`${base}/activity?token=${issued.token}`, { headers: { origin: sameOrigin } });
		check("token 也能走 ?token=（SSE / WS 用得上）", () => {
			if (viaQuery.status !== 200) throw new Error(`状态 ${viaQuery.status}`);
		});
		const bogus = await fetch(`${base}/activity`, {
			headers: { origin: sameOrigin, authorization: "Bearer nope" },
		});
		check("假的 token → 401", () => {
			if (bogus.status !== 401) throw new Error(`状态 ${bogus.status}`);
		});

		// ── 5) WS 握手套同一套 ──
		console.log("⑤ WebSocket 握手");
		const wsDenied = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, { headers: { origin: sameOrigin } });
			ws.on("open", () => {
				ws.close();
				resolve("open");
			});
			ws.on("error", () => resolve("denied"));
		});
		check("浏览器 WS 没 token → 握手被拒", () => {
			if (wsDenied !== "denied") throw new Error("居然连上了");
		});
		const wsOk = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/acp?token=${issued.token}`, {
				headers: { origin: sameOrigin },
			});
			ws.on("open", () => {
				ws.close();
				resolve("open");
			});
			ws.on("error", () => resolve("denied"));
		});
		check("浏览器 WS 带 token → 连上", () => {
			if (wsOk !== "open") throw new Error("连不上");
		});
		const wsLocal = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/acp?token=${serveToken}`);
			ws.on("open", () => {
				ws.close();
				resolve("open");
			});
			ws.on("error", () => resolve("denied"));
		});
		check("本机 ACP 客户端带 serve.json 的 token → 连上", () => {
			if (wsLocal !== "open") throw new Error("被拦了");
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
console.log("\n✅ 启动与授权全部通过");
