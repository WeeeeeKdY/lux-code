#!/usr/bin/env node
/**
 * `lux web` —— 在浏览器里打开 Lux。
 *
 * 干三件事：
 *   1. 有 `lux serve` 就复用，没有就起一个（detached，别绑在这个进程上）
 *   2. 用**本机通道**申领一次性启动码（`POST /auth/bootstrap`，只给没有 Origin 的本机进程）
 *   3. 开浏览器：`http://host:port/?bootstrap=<code>` —— 页面拿它换 token，然后清掉地址栏
 *
 * `--dist <dir>` 会把 lux-web 的构建产物摆到 `<agentDir>/web/`（serve 就在那儿找页面）。
 */

import "./ensure-dist.js";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serveBin = join(here, "lux-serve.js");

const agentDir = process.env.LUX_CODING_AGENT_DIR?.trim() || join(process.env.HOME ?? "", ".lux", "agent");
const webDir = join(agentDir, "web");

function argValue(flag) {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

/** 已经在跑的 serve（pid 活着才算）。 */
function findServe() {
	try {
		const parsed = JSON.parse(readFileSync(join(agentDir, "serve.json"), "utf-8"));
		if (typeof parsed?.pid !== "number" || typeof parsed?.port !== "number") return null;
		if (!isAlive(parsed.pid)) return null;
		return {
			host: typeof parsed.host === "string" && parsed.host ? parsed.host : "127.0.0.1",
			port: parsed.port,
			pid: parsed.pid,
		};
	} catch {
		return null;
	}
}

async function waitForHealth(base, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			if ((await fetch(`${base}/health`)).ok) return true;
		} catch {
			/* 还没起来 */
		}
		await sleep(150);
	}
	return false;
}

const dist = argValue("--dist");
if (dist) {
	if (!existsSync(join(dist, "index.html"))) {
		console.error(`[lux web] ${dist} 里没有 index.html —— 先在 lux-web 里 npm run build`);
		process.exit(1);
	}
	mkdirSync(webDir, { recursive: true });
	cpSync(dist, webDir, { recursive: true });
	console.log(`[lux web] 页面已摆到 ${webDir}`);
}

let serve = findServe();
if (!serve) {
	const port = Number(argValue("--port") ?? process.env.LUX_SERVE_PORT ?? 8790);
	console.log("[lux web] 没有在跑的 serve，起一个…");
	const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
		detached: true,
		stdio: "ignore",
		env: process.env,
	});
	child.unref();
	serve = { host: "127.0.0.1", port, pid: child.pid };
	if (!(await waitForHealth(`http://${serve.host}:${serve.port}`))) {
		console.error("[lux web] serve 没起来（看它自己的日志）。");
		process.exit(1);
	}
}

const base = `http://${serve.host}:${serve.port}`;

// 页面还没摆进去的话，先说清楚：服务能跑，但没东西可显示
if (!existsSync(join(webDir, "index.html"))) {
	console.error(
		`[lux web] 没有页面可托管：${webDir}/index.html 不存在。\n` +
			"          先在 lux-web 里 `npm run build`，然后 `lux web --dist <lux-web>/dist`。",
	);
	process.exit(1);
}

// 一次性启动码（本机通道：不带 Origin）
let issued;
try {
	const response = await fetch(`${base}/auth/bootstrap`, { method: "POST" });
	issued = await response.json();
	if (!response.ok) throw new Error(issued?.error ?? `状态 ${response.status}`);
} catch (error) {
	console.error(`[lux web] 申领启动码失败：${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}

// 启动目录也带给页面（§4.1「确保启动目录能传到页面」）：页面拿它预填工作目录输入
const url = `${base}/?bootstrap=${encodeURIComponent(issued.code)}&cwd=${encodeURIComponent(process.cwd())}`;
console.log(`[lux web] ${url}`);
console.log("[lux web] 启动码 60 秒内有效、只能兑换一次 —— 页面换完 token 会自动把它从地址栏清掉");

if (!process.argv.includes("--no-open")) {
	const open = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
	try {
		spawn(open, [url], { stdio: "ignore", detached: true }).unref();
	} catch {
		console.log("[lux web] 没能自动开浏览器，把上面那个地址拷到浏览器里就行");
	}
}
