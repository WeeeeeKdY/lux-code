/**
 * 静态托管 + `lux web`（M1 前的最后一块服务端能力）：
 *
 *   node test/web-static.e2e.mjs
 *
 * 1) 页面（空壳）不带 token 也能拿，但**数据接口照样要凭证**
 * 2) 路径穿越出不了 web 目录；API 路径不会被 SPA 回退吃掉
 * 3) `lux web` 能自己起 serve、申领一次性启动码、给出可用的 URL
 */

import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lux-serve.js");
const webBin = path.join(here, "..", "bin", "lux-web.js");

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

const TOKEN = "test-token";
const base0 = "http://127.0.0.1:";

const agentDir = mkdtempSync(path.join(tmpdir(), "lux-web-static-"));
const webDir = path.join(agentDir, "web");
mkdirSync(path.join(webDir, "assets"), { recursive: true });
writeFileSync(path.join(webDir, "index.html"), "<!doctype html><div id=root>lux</div>");
writeFileSync(path.join(webDir, "assets", "app.js"), "console.log('lux')");
// 越界的靶子：它在 webDir 外面
writeFileSync(path.join(agentDir, "secret.txt"), "顶机密");

const port = 19900 + (process.pid % 400);
const base = `${base0}${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: {
		...process.env,
		LUX_CODING_AGENT_DIR: agentDir,
		LUX_SERVE_TOKEN: TOKEN,
		LUX_SERVE_WEB_DIR: webDir,
	},
	stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

const authed = (url, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("authorization", `Bearer ${TOKEN}`);
	return fetch(url, { ...init, headers });
};

async function waitForHealth(url) {
	for (let i = 0; i < 100; i += 1) {
		try {
			if ((await fetch(`${url}/health`)).ok) return true;
		} catch {
			/* 还没起来 */
		}
		await sleep(60);
	}
	return false;
}

try {
	await waitForHealth(base);

	console.log("① 页面空壳不要 token，数据接口仍然要");
	{
		const index = await fetch(`${base}/`);
		const html = await index.text();
		check("GET / 不带 token → 200 且是 index.html", () => {
			if (index.status !== 200) throw new Error(`状态 ${index.status}`);
			if (!html.includes('id=root')) throw new Error(`body=${html.slice(0, 60)}`);
		});
		const asset = await fetch(`${base}/assets/app.js`);
		check("GET /assets/app.js → 200 + JS 的 content-type", () => {
			if (asset.status !== 200) throw new Error(`状态 ${asset.status}`);
			if (!String(asset.headers.get("content-type")).includes("javascript")) {
				throw new Error(`content-type=${asset.headers.get("content-type")}`);
			}
		});
		const data = await fetch(`${base}/sessions`);
		check("数据接口 /sessions 不带 token 仍然 401", () => {
			if (data.status !== 401) throw new Error(`状态 ${data.status}`);
		});
		const dataAuthed = await authed(`${base}/sessions`);
		check("带 token 的 /sessions → 200", () => {
			if (dataAuthed.status !== 200) throw new Error(`状态 ${dataAuthed.status}`);
		});
	}

	console.log("② 路径穿越与 SPA 回退");
	{
		const escaped = await fetch(`${base}/..%2fsecret.txt`);
		const body = escaped.status === 200 ? await escaped.text() : "";
		check("跨出 web 目录的请求拿不到东西", () => {
			if (body.includes("顶机密")) throw new Error("把 web 目录外的文件发出去了");
		});
		const spa = await fetch(`${base}/some/front-end/route`);
		check("没有扩展名的前端路由回退到 index.html", () => {
			if (spa.status !== 200) throw new Error(`状态 ${spa.status}`);
		});
		const apiMiss = await fetch(`${base}/sessions/does-not-exist/messages`);
		check("API 前缀不会被 SPA 回退吃成 index.html", () => {
			if (apiMiss.status === 200) throw new Error("API 路径回了 200");
		});
		// /workspace 也是 API 前缀（以前漏了 → /workspace/diff 会被吞成 index.html）
		const workspace = await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(webDir)}`);
		const workspaceText = await workspace.text();
		check("/workspace/diff 回的是 JSON，不是 index.html", () => {
			if (workspaceText.includes("<!doctype html")) throw new Error("被 SPA 回退吃掉了");
		});
	}

	console.log("③ lux web：自己起 serve + 申领启动码");
	{
		// 用一个**没有 serve 在跑**的 agentDir
		const fresh = mkdtempSync(path.join(tmpdir(), "lux-web-cli-"));
		const freshWeb = path.join(fresh, "web");
		mkdirSync(freshWeb, { recursive: true });
		writeFileSync(path.join(freshWeb, "index.html"), "<div id=root>lux</div>");
		const cliPort = port + 1;
		const child2 = spawn(process.execPath, [webBin, "--no-open", "--port", String(cliPort)], {
			env: { ...process.env, LUX_CODING_AGENT_DIR: fresh },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child2.stdout.on("data", (chunk) => (out += chunk));
		child2.stderr.on("data", (chunk) => (err += chunk));
		const code = await new Promise((resolve) => child2.on("exit", resolve));

		const match = /http:\/\/[^\s]+\?bootstrap=([0-9a-f]+)/.exec(out);
		check("lux web 跑完退出 0 并打印带启动码的 URL", () => {
			if (code !== 0) throw new Error(`退出码 ${code}：${err.slice(0, 200)}`);
			if (!match) throw new Error(`输出=${out.slice(0, 200)}`);
		});
		check("它把 serve 起起来了", () => {
			if (!out.includes("起一个")) throw new Error(`输出=${out.slice(0, 200)}`);
		});
		if (match) {
			const cliBase = `http://127.0.0.1:${cliPort}`;
			const alive = await waitForHealth(cliBase);
			check("新起的 serve 是活的", () => {
				if (!alive) throw new Error("没起来");
			});
			const exchanged = await fetch(`${cliBase}/auth/exchange`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code: match[1] }),
			});
			const issued = await exchanged.json().catch(() => ({}));
			check("URL 里的启动码能换到 token（整条链路通了）", () => {
				if (exchanged.status !== 200) throw new Error(`状态 ${exchanged.status}：${JSON.stringify(issued)}`);
				if (typeof issued.token !== "string") throw new Error("没有 token");
			});
			const page = await fetch(`${cliBase}/`);
			check("起起来的 serve 也在托管页面", () => {
				if (page.status !== 200) throw new Error(`状态 ${page.status}`);
			});
		}
		// 收摊：把 lux web 起起来的那个 serve 关掉
		try {
			const serve = JSON.parse(
				(await import("node:fs")).readFileSync(path.join(fresh, "serve.json"), "utf-8"),
			);
			process.kill(serve.pid, "SIGTERM");
		} catch {
			/* 已经没了 */
		}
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
console.log("\n✅ 静态托管 + lux web 通过");
