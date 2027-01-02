#!/usr/bin/env node
/**
 * `lux serve` —— HTTP + SSE 入口，给 Web / Desktop 前端直连。
 *
 * 和 `lux acp` 共用同一个 SessionRuntime（单写者串行队列 + 标准事件流），
 * 区别只是传输：那边是 stdio JSON-RPC，这边是 REST + SSE。
 *
 * 端点：
 *   GET    /health                  → { ok: true }
 *   GET    /sessions                → { sessions: [{ sessionId, cwd, title, updatedAt }] }
 *                                   （?cwd=<路径> 只看那个目录的）
 *   POST   /sessions                { cwd, model? } → 201 { sessionId }
 *                                   { sessionId } → 200 接管磁盘上的旧会话
 *   GET    /sessions/:id/events     → SSE（text/event-stream），每条事件一行 data；
 *                                    带 ?since=<seq>&epoch=<n> 时先补断线期间漏掉的事件
 *                                   （payload 里带 kind = {domain}.{action} 与 processed_at）
 *   GET    /sessions/:id/state      → { status }（idle / running / completed / failed）
 *   POST   /sessions/:id/prompt     { text } → { accepted: true }
 *                                   （加 ?wait=1 则等这个 turn 结束，回 { stopReason }）
 *   POST   /sessions/:id/cancel     → { ok: true }
 *   POST   /sessions/:id/title      { title } → { title }（改名；不在跑的写 session_info 行）
 *   POST   /sessions/:id/permission { requestId, confirmed, always? } → { ok: true }
 *                                   （回答 SSE 里的 permission_request；always=本次会话都允许）
 *   DELETE /sessions/:id            → { ok: true }（停掉会话进程；?history=1 连会话文件一起删）
 *
 * 另外把**同一套 ACP 方法**挂在 `/acp` 上（Streamable HTTP + WebSocket）：
 * 编辑器/客户端连上来就能用 session/list、session/load、session/prompt 这一整套，
 * 而且看到的是**这个服务里（以及磁盘上）的全部会话**，不用自己再起一个子进程。
 *   POST/GET/DELETE /acp            → ACP over Streamable HTTP
 *   ws://host:port/acp              → ACP over WebSocket
 *
 * 环境变量：
 *   LUX_SERVE_PORT   监听端口（默认 8790）
 *   LUX_SERVE_HOST   监听地址（默认 127.0.0.1；要开放出去得自己设）
 *
 * 发现：起来之后往 `<agentDir>/serve.json` 写一份 `{ pid, host, port, url, acpUrl }`
 * —— 客户端（desktop 的 ACP provider 插件、以后的 `lux attach`）读它就知道本机有没有在跑的
 * serve。pid 还活着才算数（陈旧文件忽略）；退出时删掉，只删自己那份。
 */

import "./ensure-dist.js";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeHttpHandler, createNodeWebSocketUpgradeHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { WebSocketServer } from "ws";
// dist 用**动态** import：静态 import 会在链接阶段就解析，ensure-dist 那句提示来不及跑
// （dist 缺失时就甩一串 ERR_MODULE_NOT_FOUND）。顶层 await 不影响后面用法。
const { getAgentDir } = await import("../dist/config.js");
import { createAcpAgent } from "./runtime/acp-agent.js";
import { activeLock, describeLock } from "./runtime/session-lock.js";
import { createAuth } from "./runtime/auth.js";
import { workspaceDiff } from "./runtime/workspace-diff.js";
import { appendSessionInfo, deleteSession, findSession, listSessions, normalizeCwd, readProjectedMessagesAsync } from "./runtime/session-store.js";
import { SessionRuntime } from "./runtime/session-runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = createRequire(import.meta.url)("../package.json");

function argValue(flag) {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const port = Number(argValue("--port") ?? process.env.LUX_SERVE_PORT ?? 8790);
const host = argValue("--host") ?? process.env.LUX_SERVE_HOST ?? "127.0.0.1";

/**
 * Web 客户端页面（T03/lux-web 的 dist）从哪儿发：
 * `--web <dir>` → `LUX_SERVE_WEB_DIR` → `<agentDir>/web`。
 * 目录不存在就是「没有页面」，不影响服务（现在的形态还没到必须装页面的阶段）。
 * 每次请求都重新判断一下 —— 这样 `lux web` 把 dist 摆进去之后不用重启 serve。
 */
function webDir() {
	const explicit = argValue("--web") ?? process.env.LUX_SERVE_WEB_DIR;
	const dir = explicit ?? join(getAgentDir(), "web");
	return existsSync(join(dir, "index.html")) ? dir : null;
}

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
};

/** 把请求路径解析到 webDir 里的一个文件；越界（../）或没有就返回 null。 */
function staticFile(dir, pathname) {
	if (!dir) return null;
	const rel = decodeURIComponent(pathname).replace(/^\/+/, "");
	const full = resolve(dir, rel || "index.html");
	if (full !== resolve(dir) && !full.startsWith(resolve(dir) + sep)) return null;
	try {
		if (statSync(full).isFile()) return full;
	} catch {
		/* 没有这个文件 */
	}
	// SPA 回退：没有扩展名的路径交给 index.html（/、/sessions/xxx 这类前端路由）
	if (!extname(rel)) {
		const index = join(dir, "index.html");
		return existsSync(index) ? index : null;
	}
	return null;
}

/**
 * 这个 cwd 是不是「已授权的工作区」（P0-05 的项目边界）：
 * 只认本服务见过的会话的工作区 —— 不接受任意绝对路径。
 * 比较前都做 realpath，符号链接绕不过去。
 */
function isAuthorizedWorkspace(cwd) {
	let wanted;
	try {
		wanted = realpathSync(cwd);
	} catch {
		return false;
	}
	const known = new Set();
	for (const entry of runtime.activities()) {
		try {
			known.add(realpathSync(entry.cwd));
		} catch {
			/* 目录没了就不算 */
		}
	}
	for (const session of listSessions()) {
		try {
			known.add(realpathSync(session.cwd));
		} catch {
			/* 同上 */
		}
	}
	return known.has(wanted);
}

/** API 路径不许被 SPA 回退吃掉（它们该回 JSON 404，不是 index.html）。 */
const API_PREFIXES = ["/acp", "/health", "/activity", "/sessions", "/auth", "/workspace"];

/** 去掉 --port/--host 及其值，剩下的原样传给引擎。 */
function engineArgs(argv) {
	const out = [];
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--port" || argv[i] === "--host" || argv[i] === "--web") {
			i += 1;
			continue;
		}
		out.push(argv[i]);
	}
	return out;
}

const runtime = new SessionRuntime({
	entry: process.env.LUX_SERVE_ENGINE || join(here, "lux.js"),
	baseArgs: engineArgs(process.argv.slice(2)),
});

/**
 * ACP 端点：每个客户端连接一个独立的 acp-agent（各自往自己的连接推通知），
 * 但它们共享同一个 SessionRuntime —— 也就是共享同一批会话进程与单写者队列。
 */
const acpServer = new AcpServer({
	createAgent: () => {
		const { app, attach } = createAcpAgent({ runtime, version: pkg.version });
		return {
			connect(stream) {
				const connection = app.connect(stream);
				attach(connection);
				return connection;
			},
		};
	},
});
const handleAcpHttp = createNodeHttpHandler(acpServer);
const acpWebSockets = new WebSocketServer({ noServer: true });
const handleAcpUpgrade = createNodeWebSocketUpgradeHandler(acpServer, acpWebSockets);

/** sessionId → Set<res>：SSE 订阅者 */
const subscribers = new Map();

runtime.on("event", (event) => {
	const listeners = subscribers.get(event.sessionId);
	if (!listeners) return;
	const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
	for (const res of listeners) {
		try {
			res.write(payload);
		} catch {
			listeners.delete(res);
		}
	}
});

/** 单条工具输出的上限：跟重放一致（64 KB 字符）。超了就截断并记个记号。 */
const MESSAGE_OUTPUT_LIMIT = 64 * 1024;

function truncateMessageOutput(message) {
	if (!message || message.role !== "toolResult") return message;
	const content = Array.isArray(message.content)
		? message.content
		: [{ type: "text", text: String(message.content ?? "") }];
	let budget = MESSAGE_OUTPUT_LIMIT;
	let truncated = false;
	const next = content.map((block) => {
		if (block?.type !== "text" || typeof block.text !== "string") return block;
		if (block.text.length <= budget) {
			budget -= block.text.length;
			return block;
		}
		truncated = true;
		const cut = `${block.text.slice(0, budget)}\n…（已截断，原长 ${block.text.length} 字符）`;
		budget = 0;
		return { ...block, text: cut };
	});
	return truncated ? { ...message, content: next, truncated: true } : message;
}

function json(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(text);
}

async function readBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	if (chunks.length === 0) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return null;
	}
}

/**
 * HTTP 错误边界：路由里任何未捕获的异常都不能把进程带走（以前 POST /sessions 传不存在的
 * cwd 会让未处理的拒绝直接退出整个 serve）。按错误类型给 400 / 409 / 500。
 */
function errorStatus(error) {
	if (error?.name === "SessionBusyError") return 409;
	const message = error instanceof Error ? error.message : String(error);
	if (/不存在|无效|缺 /.test(message)) return 400;
	return 500;
}

/** @type {ReturnType<typeof createAuth> | null} */
let auth = null;

const server = createServer((req, res) => {
	void handleRequest(req, res).catch((error) => {
		const message = error instanceof Error ? error.message : String(error);
		// 只记路径：查询串里可能有 ?token=，不能落进日志
		const pathname = String(req.url ?? "").split("?")[0];
		console.error(`[lux serve] ${req.method} ${pathname} 失败：${message}`);
		try {
			json(res, errorStatus(error), { error: message });
		} catch {
			/* 响应可能已经发出去了 */
		}
	});
});

async function handleRequest(req, res) {
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
	const parts = url.pathname.split("/").filter(Boolean);

	// 静态页面（lux-web 的 dist）：只是空壳，不是数据 —— 不带 token 也放行
	const web = webDir();
	const isApi = API_PREFIXES.some((prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
	const asset = web && !isApi ? staticFile(web, url.pathname) : null;

	// 授权（P0-05）：Host 白名单 + 同源 + token。本机进程（没有 Origin 头）照旧放行。
	const denied = auth?.check(req, url, { publicAsset: Boolean(asset) });
	if (denied) return json(res, denied.status, { error: denied.error });

	// 静态文件：只认 GET / HEAD
	if (asset && (req.method === "GET" || req.method === "HEAD")) {
		const body = readFileSync(asset);
		res.writeHead(200, {
			"content-type": MIME[extname(asset)] ?? "application/octet-stream",
			"cache-control": "no-cache",
		});
		res.end(req.method === "HEAD" ? undefined : body);
		return;
	}

	// 一次性启动码：只给本机进程（浏览器带 Origin，一律拒）—— CLI 拿到后打开浏览器
	if (url.pathname === "/auth/bootstrap" && req.method === "POST") {
		if (req.headers.origin) return json(res, 403, { error: "启动码只能由本机进程申领" });
		return json(res, 200, auth.mintBootstrap());
	}

	// 浏览器用它换会话 token：启动码一次性，换过就作废（不能重复兑换）
	if (url.pathname === "/auth/exchange" && req.method === "POST") {
		const body = await readBody(req);
		if (body === null) return json(res, 400, { error: "body 不是 JSON" });
		const issued = auth.exchange(body.code);
		if (!issued) return json(res, 401, { error: "启动码无效或已经用过" });
		return json(res, 200, issued);
	}

	// ACP over Streamable HTTP（/acp）。WebSocket 走下面的 upgrade。
	if (url.pathname === "/acp" || url.pathname.startsWith("/acp/")) {
		handleAcpHttp(req, res);
		return;
	}

	if (req.method === "GET" && url.pathname === "/health") {
		return json(res, 200, { ok: true });
	}

	// T12 · 只读工作区变更 + Diff。cwd 必须在已授权的工作区里（见 isAuthorizedWorkspace）。
	if (url.pathname === "/workspace/diff" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd");
		if (!cwd) return json(res, 400, { error: "缺 cwd" });
		if (!isAuthorizedWorkspace(cwd)) return json(res, 403, { error: `这个工作区没有授权：${cwd}` });
		const result = await workspaceDiff({ cwd, path: url.searchParams.get("path") ?? undefined });
		if (result.error) return json(res, 400, { error: result.error });
		return json(res, 200, result);
	}

	// /activity —— Agent Island 的数据源：**只看内存**（不扫会话目录），给 1s 轮询用。
	// 历史会话不在本进程里 → 不在这个列表里（也就不会计入「运行中」）。
	if (parts[0] === "activity" && parts.length === 1 && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") ?? undefined;
		const wantCwd = cwd ? normalizeCwd(cwd) : undefined;
		const sessions = runtime
			.activities()
			.filter((a) => !wantCwd || normalizeCwd(a.cwd) === wantCwd);
		return json(res, 200, { sessions });
	}

	// /sessions
	if (parts[0] === "sessions" && parts.length === 1 && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") ?? undefined;
		const sessions = listSessions({ cwd });
		return json(res, 200, {
			sessions: sessions.map((session) => {
				// 在跑的会话带上状态机当前值；不在这个 serve 里跑的没状态可言（null）
				const status = runtime.sessionStatus(session.sessionId);
				return {
					sessionId: session.sessionId,
					cwd: session.cwd,
					title: session.title ?? null,
					updatedAt: session.updatedAt,
					running: status !== null,
					status,
				};
			}),
		});
	}

	if (parts[0] === "sessions" && parts.length === 1 && req.method === "POST") {
		const body = await readBody(req);
		if (body === null) return json(res, 400, { error: "body 不是 JSON" });
		// 给 sessionId = 接管磁盘上的旧会话（对应 ACP 的 session/load）
		if (typeof body.sessionId === "string" && body.sessionId) {
			const found = findSession(body.sessionId);
			if (!found) return json(res, 404, { error: `找不到会话：${body.sessionId}` });
			// 别的进程占着就不许开（引擎没有锁，这一层只能我们挡）
			const holder = activeLock(found.path);
			if (holder && holder.pid !== process.pid) {
				return json(res, 409, { error: `会话正在被另一个进程使用（${describeLock(holder)}）`, pid: holder.pid });
			}
			try {
				const { sessionId } = await runtime.createSession({
					cwd: found.cwd || body.cwd,
					sessionPath: found.path,
				});
				return json(res, 200, { sessionId });
			} catch (error) {
				if (error?.name === "SessionBusyError") {
					return json(res, 409, { error: error.message, pid: error.owner?.pid });
				}
				throw error;
			}
		}
		if (typeof body.cwd !== "string" || !body.cwd) return json(res, 400, { error: "缺 cwd" });
		const { sessionId } = await runtime.createSession({ cwd: body.cwd, model: body.model });
		return json(res, 201, { sessionId });
	}

	if (parts[0] === "sessions" && parts.length === 3) {
		const id = parts[1];
		const action = parts[2];

		if (action === "events" && req.method === "GET") {
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			res.write(": connected\n\n");
			// 断线重连：`?since=<seq>` 把漏掉的事件补上（同 tick 内先补再订阅，不会漏也不会重）
			const sinceParam = url.searchParams.get("since");
			if (sinceParam !== null) {
				const replay = runtime.eventsSince(id, { since: sinceParam, epoch: url.searchParams.get("epoch") });
				if (replay.gap) {
					// 补不了（缓冲已挤掉 / epoch 对不上 / 会话不在了）→ 让客户端重新拿快照
					res.write(
						`event: resync_required\ndata: ${JSON.stringify({
							type: "resync_required",
							sessionId: id,
							epoch: replay.epoch,
							seq: replay.seq,
						})}\n\n`,
					);
				} else {
					for (const e of replay.events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
				}
			}
			if (!subscribers.has(id)) subscribers.set(id, new Set());
			subscribers.get(id).add(res);
			runtime.addViewer(id, res);
			// SSE 订阅者走 HTTP 渠道（P0-02）：浏览器刷新后它能接管压在 runtime 里的审批
			runtime.setPermissionChannel(id, res, "http");
			const keepalive = setInterval(() => res.write(": ping\n\n"), 15_000);
			req.on("close", () => {
				clearInterval(keepalive);
				subscribers.get(id)?.delete(res);
				runtime.removeViewer(id, res);
				runtime.clearPermissionChannel(id, res);
			});
			return;
		}

		if (action === "prompt" && req.method === "POST") {
			const body = await readBody(req);
			if (body === null) return json(res, 400, { error: "body 不是 JSON" });
			if (typeof body.text !== "string") return json(res, 400, { error: "缺 text" });
			const wait = url.searchParams.get("wait") === "1";
			// 幂等：客户端（重连/重试）带上 clientMessageId，同一个 id 再发一次不会重复执行
			const clientMessageId =
				typeof body.clientMessageId === "string" && body.clientMessageId ? body.clientMessageId : undefined;
			const deduped = clientMessageId ? runtime.hasPrompt(id, clientMessageId) : false;
			const promise = runtime.prompt(id, body.text, { clientMessageId });
			if (!wait) {
				promise.catch(() => {});
				return json(res, 202, deduped ? { accepted: true, deduped: true } : { accepted: true });
			}
			try {
				const done = await promise;
				return json(res, 200, {
					stopReason: done.stopReason,
					spanId: done.spanId,
					...(deduped ? { deduped: true } : {}),
				});
			} catch (error) {
				return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (action === "title" && req.method === "POST") {
			const body = await readBody(req);
			if (body === null) return json(res, 400, { error: "body 不是 JSON" });
			const title = String(body.title ?? "")
				.replace(/\s+/g, " ")
				.trim();
			if (!title) return json(res, 400, { error: "标题不能为空" });
			if (runtime.hasSession(id)) {
				await runtime.setSessionName(id, title);
				return json(res, 200, { title });
			}
			// 不在跑的会话：直接往会话文件追加 session_info
			const stored = appendSessionInfo(id, title);
			if (!stored) return json(res, 404, { error: `找不到会话：${id}` });
			return json(res, 200, { title: stored });
		}

		// 会话状态（idle / running / completed / failed）。SSE 里也有 session.status 事件，
		// 这个端点给「先连上来问一句现在什么状态」的客户端用。
		if (action === "state" && req.method === "GET") {
			const status = runtime.sessionStatus(id);
			if (status === null) return json(res, 404, { error: `这个会话不在本进程里跑：${id}` });
			return json(res, 200, { sessionId: id, status });
		}

		// 历史翻页：`session/load` 只重放最近 200 条，更早的从这里取。
		// `before` 是投影里的下标（响应里的 `before` 可以直接当下一次的 `before`），
		// 不给就是最后一页。单条工具输出截断到 64 KB。
		if (action === "messages" && req.method === "GET") {
			const found = findSession(id);
			if (!found?.path) return json(res, 404, { error: `找不到会话：${id}` });
			const rawLimit = Number(url.searchParams.get("limit") ?? 100);
			const limit = Math.min(500, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100));
			// worker 线程里读：大会话同步读会把整个 serve（/health 和其它会话）挡住
			const { messages, total } = await readProjectedMessagesAsync(found.path);
			const rawBefore = url.searchParams.get("before");
			const parsedBefore = rawBefore === null ? total : Number(rawBefore);
			const before = Number.isFinite(parsedBefore) ? Math.max(0, Math.min(total, Math.floor(parsedBefore))) : total;
			const start = Math.max(0, before - limit);
			const page = messages.slice(start, before).map((message) => truncateMessageOutput(message));
			return json(res, 200, {
				sessionId: id,
				messages: page,
				total,
				before: start,
				nextBefore: start > 0 ? start : null,
			});
		}

		if (action === "cancel" && req.method === "POST") {
			await runtime.cancel(id);
			return json(res, 200, { ok: true });
		}

		if (action === "permission" && req.method === "POST") {
			const body = await readBody(req);
			if (body === null) return json(res, 400, { error: "body 不是 JSON" });
			if (typeof body.requestId !== "string" || !body.requestId) {
				return json(res, 400, { error: "缺 requestId" });
			}
			const handled = runtime.respondPermission(id, body.requestId, body.confirmed === true, {
				always: body.always === true,
				via: "http",
			});
			// 已经超时/已经被回答过：409，让调用方知道这一条没生效
			return json(res, handled ? 200 : 409, handled ? { ok: true } : { error: "没有这条待审批" });
		}
	}

	if (parts[0] === "sessions" && parts.length === 2 && req.method === "DELETE") {
		const id = parts[1];
		// ?history=1：连会话文件一起删（不可逆）。不带参数只停进程 —— 会话还在磁盘上，下次还能 list/load。
		if (url.searchParams.get("history") === "1") {
			const found = findSession(id);
			if (!found) return json(res, 404, { error: `找不到会话：${id}` });
			const holder = activeLock(found.path);
			if (holder && holder.pid !== process.pid) {
				return json(res, 409, { error: `会话正在被另一个进程使用（${describeLock(holder)}）`, pid: holder.pid });
			}
			if (runtime.hasSession(id)) await runtime.disposeSessionAndWait(id);
			if (!deleteSession(id)) return json(res, 404, { error: `删不掉会话文件：${id}` });
			return json(res, 200, { ok: true, deleted: true });
		}
		runtime.disposeSession(id);
		return json(res, 200, { ok: true });
	}

	return json(res, 404, { error: "not found" });
}

// ACP over WebSocket：只接 /acp，别的升级请求直接掐掉
server.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
	const path = url.pathname;
	if (path !== "/acp" && !path.startsWith("/acp/")) {
		socket.destroy();
		return;
	}
	// WS 握手套同一套检查（浏览器要带 `?token=`；本机 ACP 客户端没有 Origin，照旧）
	const denied = auth?.check(req, url);
	if (denied) {
		socket.write(`HTTP/1.1 ${denied.status} Forbidden\r\n\r\n`);
		socket.destroy();
		return;
	}
	handleAcpUpgrade(req, socket, head);
});

/** 发现文件：<agentDir>/serve.json —— 别的进程靠它找到这个 serve（和 workflow-server.json 一个路数）。 */
const serveInfoPath = join(getAgentDir(), "serve.json");

function writeServeInfo(actualPort) {
	try {
		mkdirSync(dirname(serveInfoPath), { recursive: true, mode: 0o700 });
		writeFileSync(
			serveInfoPath,
			JSON.stringify({
				pid: process.pid,
				host,
				port: actualPort,
				url: `http://${host}:${actualPort}`,
				acpUrl: `ws://${host}:${actualPort}/acp`,
				// 本机客户端的凭证（文件 0600）：CLI / ACP / TUI 读它来带 Authorization
				token: auth?.token,
				startedAt: new Date().toISOString(),
				version: pkg.version,
			}),
			{ mode: 0o600 },
		);
	} catch (error) {
		// 写不出发现文件不该拦着服务跑，但要说一声（否则客户端找不到还以为没起）
		console.error(`[lux serve] 写 ${serveInfoPath} 失败：${error instanceof Error ? error.message : String(error)}`);
	}
}

function removeServeInfo() {
	try {
		const current = JSON.parse(readFileSync(serveInfoPath, "utf-8"));
		// 只删自己那份：后来的 serve 可能已经接管了这个文件
		if (current?.pid !== process.pid) return;
		rmSync(serveInfoPath, { force: true });
	} catch {
		/* 没文件就算了 */
	}
}

server.listen(port, host, () => {
	const address = server.address();
	const actualPort = typeof address === "object" && address ? address.port : port;
	// 端口可能让系统挑（port=0），所以白名单得等真的监听上再生
	auth = createAuth({ host, port: actualPort });
	writeServeInfo(actualPort);
	console.log(
		`[lux serve] http://${host}:${actualPort}  （REST+SSE，ACP: /acp 与 ws://${host}:${actualPort}/acp）`,
	);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		removeServeInfo();
		process.exit(0);
	});
}
process.on("exit", () => removeServeInfo());
