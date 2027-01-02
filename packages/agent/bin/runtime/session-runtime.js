/**
 * SessionRuntime —— ACP 和 HTTP/SSE 共用的那一层。
 *
 * 一个 session 一条写者链：**同一 session 的 prompt 串行执行**。
 * 为什么必须串行：引擎的会话文件是 append-only 的树，同一时刻两个 prompt 并发写会把
 * 上下文写岔（paseo 那边也是这么约束的：一个持久化 thread 只能有一个写者）。
 * 后面来了就在队列里等，不并发。
 *
 * 对外只发**标准事件**（和 ACP 无关，两个传输层都消费它）：
 *   text_delta        { text }                        kind=agent.message
 *   thinking_delta    { text }                        kind=agent.thinking
 *   tool_start        { id, name, args }              kind=agent.tool_use
 *   tool_end          { id, name, isError, durationMs, output }  kind=agent.tool_result
 *   permission_request{ requestId, title, message }   kind=user.tool_confirmation
 *   permission_result { requestId, confirmed, timedOut }  kind=user.tool_confirmation_result
 *   turn_start        { spanId }                      kind=span.start
 *   turn_done         { stopReason, stop_reason, spanId }  kind=span.end
 *   session_status    { status, stop_reason? }        kind=session.status
 *   stderr            { text }（调试用）              kind=runtime.log
 *
 * 每条事件都额外带 `kind`（对外的 `{domain}.{action}` 规范名，见 event-schema.js）
 * 和 `processed_at`（runtime 处理它的时刻）。`type` 保持原样 —— 老消费者不用改。
 *
 * 会话状态机（session.status 的 status）：idle → running → idle / completed / failed。
 * 以前只有一个内部的 `busy` 布尔，外部根本看不出「这个会话现在是跑着还是闲着」。
 *
 * 权限：引擎在 rpc 模式下 `ctx.hasUI` 为真，guard 的 ask 级操作会调 `ctx.ui.confirm` →
 * 发一条 `extension_ui_request`（method=confirm）然后**等回话**。等不到就永远挂着，
 * 所以这里必须有人回 `extension_ui_response`：传输层调 `respondPermission()`，
 * 超时没人回就按拒绝回（LUX_PERMISSION_TIMEOUT_MS，默认 120s）。
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { RpcClient } from "./rpc-client.js";
import { claimSessionLock, releaseSessionLock, SessionBusyError } from "./session-lock.js";
import { readProjectedMessages, readProjectedMessagesAsync } from "./session-store.js";
import {
	ACP_VISIBLE_EVENTS,
	SESSION_STATUS,
	decorateEvent,
	nextSessionStatus,
	sessionStatusEvent,
} from "./event-schema.js";

/**
 * 把「在途（还没落盘）」的那段补到快照末尾 —— 它已经流给客户端了，
 * 不补的话客户端按边界跳过旧事件就再也看不到它。
 */
function withInflight(messages, inflight) {
	if (!inflight || (!inflight.text && !inflight.thinking)) return messages;
	const content = [];
	if (inflight.thinking) content.push({ type: "thinking", thinking: inflight.thinking });
	if (inflight.text) content.push({ type: "text", text: inflight.text });
	if (content.length === 0) return messages;
	return [...messages, { role: "assistant", content }];
}

/** 会话文件路径的规范形式（符号链接 / 相对路径都归一）—— 单写者判重靠它。 */
function canonicalPath(p) {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

/** 审批没人回话就等这么久，然后按拒绝回（别让引擎无限挂着）。 */
/** 幂等：每个会话最多记这么多个 clientMessageId */
const MAX_PROMPT_IDS = 200;

/** 每个会话留最近这么多条事件，给断线重连的客户端补（`since` 游标） */
const MAX_RECENT_EVENTS = 1000;

const PERMISSION_TIMEOUT_MS = Number(process.env.LUX_PERMISSION_TIMEOUT_MS ?? 120_000);

/**
 * 没人订阅（没有 ACP 连接 / SSE 订阅）且空闲这么久之后，把会话释放掉。
 * 不能「断开就释放」：页面刷新后要能重连回同一条会话（待审批、跑的 turn 都还在）。
 */
const SESSION_IDLE_MS = Number(process.env.LUX_SESSION_IDLE_MS ?? 60_000);

/** 从 confirm 的标题里取规则 id（`需要确认（write-outside）`）。取不到就是 null。 */
function permissionRule(title) {
	const match = /[（(]([a-z0-9][a-z0-9-]*)[）)]\s*$/.exec(String(title ?? ""));
	return match ? match[1] : null;
}

/** 属于某个 turn 的事件（要带 spanId）。 */
const TURN_SCOPED_EVENTS = new Set([
	"text_delta",
	"thinking_delta",
	"tool_start",
	"tool_end",
	"permission_request",
	"permission_result",
	"session_error",
	"turn_start",
	"turn_done",
]);

/** 引擎事件 → 标准事件。不认识的原样丢掉（不过量转发）。 */
function normalizeEngineEvent(record) {
	switch (record.type) {
		case "message_update": {
			const inner = record.assistantMessageEvent;
			if (!inner) return null;
			if (inner.type === "text_delta" && typeof inner.delta === "string") {
				return { type: "text_delta", text: inner.delta };
			}
			if (inner.type === "thinking_delta" && typeof inner.delta === "string") {
				return { type: "thinking_delta", text: inner.delta };
			}
			return null;
		}
		case "tool_execution_start":
			return {
				type: "tool_start",
				id: String(record.toolCallId ?? ""),
				name: String(record.toolName ?? ""),
				args: record.args ?? null,
			};
		case "tool_execution_end":
			return {
				type: "tool_end",
				id: String(record.toolCallId ?? ""),
				name: String(record.toolName ?? ""),
				isError: record.isError === true,
				durationMs: record.durationMs,
				output: record.result ?? null,
			};
		case "extension_ui_request": {
			// 扩展（guard 等）向 UI 要输入。只有 confirm 是「要审批」的。
			const requestId = String(record.id ?? "");
			if (record.method === "confirm") {
				const title = record.title ?? "需要确认";
				return {
					type: "permission_request",
					requestId,
					title,
					message: record.message ?? "",
					// guard 把规则 id 写在标题里（`需要确认（write-outside）`）——
					// 会话级授权靠它对上「同一条规则」
					rule: permissionRule(title),
					raw: record,
				};
			}
			if (record.method === "select" || record.method === "input" || record.method === "editor") {
				// 这几种要回话，但我们这边没法呈现 —— 回 cancelled，别让扩展干等。
				return { type: "ui_unsupported", requestId, method: record.method };
			}
			// notify / setStatus / setWidget / setTitle / set_editor_text：不需要回话，丢掉。
			return null;
		}
		case "message_end": {
			// 这一轮读模型失败时，引擎把错误记成一条 assistant 消息（stopReason=error + errorMessage），
			// 然后照常 end_turn 收尾 —— 不把它翻出来，客户端分不清「答完了」和「失败了」。
			const message = record.message;
			// 只有真的 error 才算失败：用户取消时引擎写的也是 assistant + errorMessage，
			// 但 stopReason 是 "aborted"（`Request was aborted`）—— 那不是失败。
			if (message?.role === "assistant" && message.stopReason === "error") {
				return {
					type: "session_error",
					message: String(message.errorMessage ?? "模型调用失败"),
					stopReason: String(message.stopReason ?? "error"),
				};
			}
			return null;
		}
		case "agent_settled":
			return { type: "turn_done", stopReason: record.aborted ? "cancelled" : "end_turn" };
		default:
			return null;
	}
}

export class SessionRuntime extends EventEmitter {
	/**
	 * @param {object} options
	 * @param {string} options.entry 引擎入口（`bin/lux.js`）
	 * @param {string[]} [options.baseArgs] 每个 session 都带的引擎参数
	 */
	constructor({ entry, baseArgs = [] }) {
		super();
		this.entry = entry;
		this.baseArgs = baseArgs;
		/**
		 * 这次 runtime 实例的代号：重启后换一个。
		 * 客户端拿它判断「序号是不是又从头开始了」—— 不沿用旧序号（P0-03）。
		 */
		this.epoch = randomUUID();
		/** @type {Map<string, Session>} */
		this.sessions = new Map();
		/** 正在收摊的会话文件 → 等引擎真退出。同一条会话关了立刻重开要等它（同一把锁）。 */
		this.draining = new Map();
		/** 正在建的会话（规范路径 → promise）：并发恢复同一个路径时合并成一次创建（单写者）。 */
		this.creating = new Map();
	}

	/** 发一条对外事件：统一盖 `sessionId` / `kind` / `processed_at`。 */
	#emit(session, event) {
		// 旧一代的残响：会话被释放后同一条已被重新 load（新实例），旧引擎还没死透时
		// 吐出来的事件不能混进新一代的流里（还会带着从头开始的 seq）。
		if (this.sessions.get(session.id) !== session) return;
		session.updatedAt = Date.now();
		session.seq += 1;
		if (ACP_VISIBLE_EVENTS.has(event.type)) session.streamSeq += 1;
		// turn 内的事件都盖同一个 spanId：客户端排队发第二条时，能把「A 的剩余输出」
		// 和「B 的开始」分开（P1-04）。
		const spanId = event.spanId ?? (TURN_SCOPED_EVENTS.has(event.type) ? session.spanId : undefined);
		const emitted = {
			...decorateEvent(event, session.id),
			...(spanId ? { spanId } : {}),
			seq: session.seq,
			streamSeq: session.streamSeq,
			epoch: session.epoch,
		};
		session.recentEvents.push(emitted);
		if (session.recentEvents.length > MAX_RECENT_EVENTS) session.recentEvents.shift();
		this.emit("event", emitted);
	}

	/**
	 * 断线重连：把 `seq` 之后的事件补出来（`GET /sessions/:id/events?since=` 用它）。
	 *
	 * 为什么要它：SSE 只推「连上之后」的事件，重连的客户端会有一整段空白 —— 而客户端
	 * 自己并不知道漏了什么。带上上次收到的 `seq` 就能补上。
	 *
	 * `gap: true` = 那段事件已经被环形缓冲挤掉了（或者 `epoch` 对不上 = 会话被重新 load 过）
	 * → 客户端该走 `GET /sessions/:id/messages` 重新拿快照，而不是以为「什么都没发生」。
	 */
	eventsSince(sessionId, { since, epoch } = {}) {
		const session = this.sessions.get(sessionId);
		if (!session) return { events: [], gap: true, epoch: null, seq: null };
		// epoch 是 uuid 字符串（不是数字）——别拿 Number() 比
		if (epoch !== undefined && epoch !== null && String(epoch) !== String(session.epoch)) {
			return { events: [], gap: true, epoch: session.epoch, seq: session.seq };
		}
		const from = Number(since);
		if (!Number.isFinite(from)) return { events: [], gap: false, epoch: session.epoch, seq: session.seq };
		const buf = session.recentEvents;
		const oldest = buf.length > 0 ? buf[0].seq : session.seq + 1;
		if (from + 1 < oldest) return { events: [], gap: true, epoch: session.epoch, seq: session.seq };
		return { events: buf.filter((e) => e.seq > from), gap: false, epoch: session.epoch, seq: session.seq };
	}

	/** 这条会话当前的序号（快照边界：`session/load` 的响应里带它） */
	sessionSeq(sessionId) {
		const session = this.sessions.get(sessionId);
		return session ? { epoch: session.epoch, seq: session.streamSeq } : null;
	}

	/**
	 * 会话状态转移 + 发一条 `session.status`。
	 *
	 * 状态没变就不发（`force` 除外，创建时用它打一个初始快照）——
	 * 高频事件里刷重复状态只会逼消费者去写去重代码。
	 */
	#setStatus(session, next, detail = {}) {
		const status = nextSessionStatus(session.status, next);
		if (status === session.status && !detail.force) return status;
		session.status = status;
		this.#emit(session, sessionStatusEvent(status, detail));
		return status;
	}

	/**
	 * 开一个 session（= 起一个 `lux --mode rpc` 子进程）。
	 *
	 * **幂等对齐**：起完之后问一句 `get_state`，把引擎自己的 sessionId 拿过来当我们的 id。
	 * 为什么：`session/list` 列的是磁盘上会话文件的 id（引擎的），`session/load` 也要按它对上；
	 * 我们自己编一个 UUID 就和磁盘对不上了。引擎没起来/没回 sessionId 时保留临时 id。
	 *
	 * @param {{ cwd: string, model?: string, sessionPath?: string, extraArgs?: string[] }} options
	 *   sessionPath：要接管的旧会话文件（`session/load` 用）
	 */
	/**
	 * 开 / 接管一条会话。**单写者**（复审 §5.2）：同一条会话（按规范路径）同时只能有一个引擎实例。
	 * HTTP 的 `POST /sessions {sessionId}` 与 ACP 的 `session/load` 都走这里 ——
	 * 并发恢复同一个路径时，后来的复用已在跑 / 正在建的实例，不会再起第二个引擎。
	 */
	async createSession(options) {
		const { cwd, sessionPath } = options;
		// cwd 不存在时引擎 spawn 会直接退出（ENOENT），以前会留下一个僵尸会话、
		// 到第一次 prompt 才报「引擎已退出」—— 这里先拦，给个能读的错。
		if (cwd && !existsSync(cwd)) {
			throw new Error(`工作目录不存在：${cwd}`);
		}
		const key = sessionPath ? canonicalPath(sessionPath) : null;
		if (key) {
			const existing = this.#findBySessionFile(key);
			if (existing) return { sessionId: existing.id, cwd: existing.cwd, sessionFile: existing.sessionFile, reused: true };
			const inflight = this.creating.get(key);
			if (inflight) return inflight;
		}
		const run = this.#spawnSession(options);
		if (key) {
			this.creating.set(key, run);
			const clear = () => {
				if (this.creating.get(key) === run) this.creating.delete(key);
			};
			run.then(clear, clear);
		}
		return run;
	}

	/** 已经在跑的实例里，有没有拿着这份会话文件的。 */
	#findBySessionFile(key) {
		for (const session of this.sessions.values()) {
			if (session.sessionFile && canonicalPath(session.sessionFile) === key) return session;
		}
		return null;
	}

	async #spawnSession({ cwd, model, sessionPath, extraArgs = [] }) {
		// 创建 / 回收 / 等待三处都用**同一个规范键**（复审 §5.3：别名路径曾绕过 drain）
		const key = sessionPath ? canonicalPath(sessionPath) : null;
		// 同一条会话刚被释放（空闲回收）又要重开：等上一代引擎真退出再起新的
		const draining = key ? this.draining.get(key) : undefined;
		if (draining) await draining;
		// 等 drain 的这段时间里可能已经有人把实例建好了（并发恢复）
		if (key) {
			const existing = this.#findBySessionFile(key);
			if (existing) return { sessionId: existing.id, cwd: existing.cwd, sessionFile: existing.sessionFile, reused: true };
		}
		const provisional = randomUUID();
		const args = [
			...this.baseArgs,
			...(sessionPath ? ["--session", sessionPath] : []),
			...(model ? ["--model", model] : []),
			...extraArgs,
		];
		// 告诉引擎：这把会话锁由 runtime 写（serve/acp 的 SessionRuntime 有自己的锁 + 单写者队列），
		// 引擎里的 sessions 扩展看到这个就不再自己写锁/开控制口了
		const client = new RpcClient({
			entry: this.entry,
			args,
			cwd,
			env: { LUX_SESSION_LOCK_OWNER: "runtime" },
		});

		const session = {
			/** 先给临时 id；拿到 get_state 的 sessionId 后会被换掉 */
			id: provisional,
			cwd,
			client,
			/** 单写者链：下一个 prompt 等上一个结束 */
			chain: Promise.resolve(),
			busy: false,
			/** 对外状态机的当前值（idle / running / completed / failed） */
			status: SESSION_STATUS.IDLE,
			/** 当前 turn 的 span id（span.start / span.end 靠它对上） */
			spanId: null,
			/** 同一次 turn 里等待 turn_done 的回调 */
			onSettled: null,
			/** 还没回话的审批：requestId → { timer, rule, title, message, at, channel } */
			pendingPermissions: new Map(),
			/** 订阅着的连接各自声明的审批渠道：owner → "acp" | "http"（P0-02 混合连接归属） */
			permissionChannels: new Map(),
			/**
			 * 这一轮**还没落盘**的文本 / 思考（复审 §5.3「服务端快照 · P0-03」）。
			 * 快照读的是磁盘投影，正在流的那条还不在文件里 —— 不补上这段，
			 * 客户端按边界跳过旧事件就会漏掉首段。
			 */
			inflight: { text: "", thinking: "" },
			/** 会话标题（引擎 get_state 的 sessionName / set_title 之后更新）；没有就是 undefined */
			title: undefined,
			/** 最近一次有动静的时间（Island 上显示「时间」用） */
			updatedAt: Date.now(),
			/** 最近一次真实动作（tool_start / prompt）；没动过就是 null */
			lastAction: null,
			/** 本 turn 已经报过的模型错误（引擎重试会重复报同一条） */
			lastErrorMessage: null,
			/** 这条会话的事件序号：每发一条对外事件 +1（P0-03，HTTP/SSE 用） */
			seq: 0,
			/**
			 * 可见流游标：只有 ACP 会转发的那几种事件才 +1 —— 客户端的流里不该有断层。
			 * 内部 seq 中间夹着的 session_status / turn_start 之类 ACP 根本收不到。
			 */
			streamSeq: 0,
			/**
			 * 这一次装载的代号（每个 session 实例一个）：空闲释放后重新 load 同一条会话
			 * 是**新实例**，代号跟着换 —— 客户端据此知道「游标又从头开始了」，
			 * 而 runtime 级的 epoch 在同一次进程里不会变（复审 §5.1 指出的 17 → 1）。
			 */
			epoch: randomUUID(),
			/** 看着这条会话的人（ACP 连接 / SSE 订阅者）；空集 + 空闲 → 会被释放 */
			viewers: new Set(),
			/** 空闲释放的定时器 */
			idleTimer: null,
			/** 本次会话已经放行过的规则 id（allow_always） */
			allowedRules: new Set(),
			/**
			 * 幂等：客户端带来的 clientMessageId → 那次 prompt 的 promise。
			 * 断线重连的客户端常会把同一个请求再发一次 —— 不去重就会把同一个 prompt
			 * 送进引擎两遍，工具被执行两次。
			 */
			promptIds: new Map(),
			/** 最近的事件（环形缓冲），`GET /sessions/:id/events?since=` 靠它补历史 */
			recentEvents: [],
		};

		client.on("event", (record) => {
			const event = normalizeEngineEvent(record);
			if (!event) return;
			// 在途文本：text_delta 是流出来的，落盘要等这一轮结束
			if (event.type === "text_delta") session.inflight.text += event.text ?? "";
			else if (event.type === "thinking_delta") session.inflight.thinking += event.text ?? "";
			else if (event.type === "turn_done" || event.type === "turn_start") {
				// 一轮结束（或新的一轮开始）：磁盘里已经有了，在途清空
				session.inflight.text = "";
				session.inflight.thinking = "";
			}
			// 最近一次真实动作：Island 用它显示「在干什么」，不猜
			if (event.type === "tool_start") {
				session.lastAction = { kind: "tool", name: event.name ?? "tool", at: Date.now() };
			}
			// 模型失败引擎会自动重试：同一 turn 里同样的错误只报一次，别灌 4 条一样的
			if (event.type === "session_error") {
				if (session.lastErrorMessage === event.message) return;
				session.lastErrorMessage = event.message;
			}

			if (event.type === "permission_request") {
				// 这条规则本次会话已经放行过了：不打扰用户，直接回「同意」
				if (event.rule && session.allowedRules.has(event.rule)) {
					if (!client.closed) {
						client.notify("extension_ui_response", { id: event.requestId, confirmed: true });
					}
					this.#emit(session, {
						type: "permission_result",
						requestId: event.requestId,
						confirmed: true,
						timedOut: false,
						auto: true,
						rule: event.rule,
					});
					return;
				}
				// 先登记再发事件：消费者拿到事件就可以立刻回话。
				const timer = setTimeout(() => {
					this.#answerPermission(session, event.requestId, false, true);
				}, PERMISSION_TIMEOUT_MS);
				timer.unref?.();
				session.pendingPermissions.set(event.requestId, {
					timer,
					rule: event.rule,
					title: event.title ?? null,
					message: event.message ?? null,
					at: Date.now(),
				});
			} else if (event.type === "ui_unsupported") {
				client.notify("extension_ui_response", { id: event.requestId, cancelled: true });
				return;
			}

			if (event.type === "turn_done") {
				const settle = session.onSettled;
				session.onSettled = null;
				session.busy = false;
				// 对外统一成 snake_case（对外契约），camelCase 留着给现有消费者
				event.stop_reason = event.stopReason;
				if (session.spanId) event.spanId = session.spanId;
				settle?.(event.stopReason);
			}
			this.#emit(session, event);
			if (event.type === "turn_done") {
				this.#setStatus(session, SESSION_STATUS.IDLE, { stopReason: event.stopReason });
			}
		});
		client.on("stderr", (text) => this.#emit(session, { type: "stderr", text }));
		client.on("exit", ({ code, signal }) => {
			// 这条会话还是 map 里那一个吗？空闲释放后同一条会话可能已经被重新 load
			// （同 id、新实例、新引擎）—— 旧引擎的 exit 不能删新实例，也不能放掉它的锁。
			const owned = this.sessions.get(session.id) === session;
			for (const { timer } of session.pendingPermissions.values()) clearTimeout(timer);
			session.pendingPermissions.clear();
			const settle = session.onSettled;
			session.onSettled = null;
			settle?.(signal ? "cancelled" : "end_turn");
			if (!owned) return; // 新一代接管了：不发 turn_done / status / exit，别打扰它
			if (session.idleTimer) {
				clearTimeout(session.idleTimer);
				session.idleTimer = null;
			}
			releaseSessionLock(session.sessionFile);
			const stopReason = signal ? "cancelled" : "end_turn";
			this.#emit(session, {
				type: "turn_done",
				stopReason,
				stop_reason: stopReason,
				...(session.spanId ? { spanId: session.spanId } : {}),
			});
			// 进程收摊：正常退出算 completed，被打死/非 0 算 failed
			this.#setStatus(session, code === 0 ? SESSION_STATUS.COMPLETED : SESSION_STATUS.FAILED, {
				reason: signal ? `signal:${signal}` : `exit:${code}`,
			});
			// 先发完终态再摘（#emit 会核对实例身份）
			this.sessions.delete(session.id);
			this.emit("exit", { sessionId: session.id, code, signal });
		});

		this.sessions.set(session.id, session);

		// 把引擎自己的 sessionId 拿过来当我们的 id（与磁盘上的会话、session/list 对得上）
		// 给超时：引擎卡死/起不来时别把 session/new 一起拖死
		try {
			const state = await client.request("get_state", {}, { timeoutMs: 15_000 });
			const engineId = typeof state?.sessionId === "string" ? state.sessionId : "";
			if (engineId && engineId !== session.id) {
				this.sessions.delete(session.id);
				session.id = engineId;
				this.sessions.set(session.id, session);
			}
			session.sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : undefined;
			session.title = typeof state?.sessionName === "string" ? state.sessionName : undefined;
		} catch (error) {
			// 引擎没回 get_state 分两种：
			//  - 假引擎 / 还没来得及答 → 保留临时 id，不影响后续
			//  - 进程已经死了（起不来、cwd 不存在…）→ 没有可用会话，别留僵尸
			if (client.closed) {
				this.sessions.delete(session.id);
				if (session.sessionFile) releaseSessionLock(session.sessionFile);
				throw new Error(
					`引擎没能起来：${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		// 会话占用声明：别的进程占着就不许开（引擎没有锁，这一层只能我们挡）
		if (session.sessionFile) {
			const claimed = claimSessionLock(
				session.sessionFile,
				{ sessionId: session.id, cwd },
				{ allowPids: [session.client.child?.pid].filter((pid) => typeof pid === "number") },
			);
			if (!claimed.ok) {
				this.sessions.delete(session.id);
				session.client.close();
				throw new SessionBusyError(session.sessionFile, claimed.owner);
			}
		}

		// 初始快照：订阅者不用等第一个事件就知道「现在是 idle」
		this.#setStatus(session, SESSION_STATUS.IDLE, { reason: "created", force: true });

		return { sessionId: session.id, cwd, sessionFile: session.sessionFile };
	}

	/** 这个会话当前状态（不在本进程里跑的会话返回 null）。 */
	sessionStatus(sessionId) {
		const session = this.sessions.get(sessionId);
		return session ? session.status : null;
	}

	/**
	 * 内存里的活动摘要（`GET /activity` 用）：最近一次动作 + 还没回的审批。
	 * 不给就是「这条会话不在本进程里跑」。
	 */
	activity(sessionId) {
		const session = this.sessions.get(sessionId);
		return session ? this.#activityOf(session) : null;
	}

	/**
	 * 所有**在跑**的会话（= 本进程里的实例）的摘要 —— `GET /activity` 的数据源。
	 * 只看内存，**不扫会话目录**：这是给 1s 轮询用的（P1-02）。
	 * 历史会话（不在本进程里的）不在这里 —— 它们也自然不计入 Island 的「运行中」。
	 */
	activities() {
		return [...this.sessions.values()].map((session) => this.#activityOf(session));
	}

	#activityOf(session) {
		return {
			sessionId: session.id,
			// T13：活动摘要要带标题与更新时间（PRD R4「活动项包含标题、状态、最近可验证动作与时间」）
			title: session.title ?? null,
			updatedAt: session.updatedAt ?? null,
			cwd: session.cwd,
			status: session.status,
			running: session.status === SESSION_STATUS.RUNNING,
			lastAction: session.lastAction ?? null,
			pending: [...session.pendingPermissions.entries()].map(([requestId, p]) => ({
				requestId,
				title: p.title ?? null,
				message: p.message ?? null,
				rule: p.rule ?? null,
				at: p.at ?? null,
				expiresAt: typeof p.at === "number" ? p.at + PERMISSION_TIMEOUT_MS : null,
			})),
		};
	}

	/** 这个会话是不是正在本进程里跑着。 */
	hasSession(sessionId) {
		return this.sessions.has(sessionId);
	}

	/**
	 * 给正在跑的会话改名（引擎的 `set_session_name`，它会写 `session_info` 条目）。
	 * 不在跑的会话要改名 —— 走 session-store 的 appendSessionInfo。
	 */
	async setSessionName(sessionId, title) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		await session.client.request("set_session_name", { name: title });
		session.title = title;
		return true;
	}

	/**
	 * 这个会话能用的模型 + 当前那个。
	 *
	 * ACP 的 `session/new` 要在返回里带 `models`（`availableModels` / `currentModelId`），
	 * 客户端（桌面端）的模型选择器才有选项 —— 不带就是「Models: 0」。
	 * 引擎两句话就能答：`get_available_models` 给全量、`get_state` 给当前。
	 */
	async models(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		const [data, state] = await Promise.all([
			session.client.request("get_available_models", {}, { timeoutMs: 15_000 }),
			// 拿不到当前模型不影响列表 —— 客户端会用第一条当默认
			session.client.request("get_state", {}, { timeoutMs: 15_000 }).catch(() => null),
		]);
		return {
			models: Array.isArray(data?.models) ? data.models : [],
			current: state?.model ?? null,
		};
	}

	/**
	 * 换模型。引擎的 `set_model` 要 provider + modelId 两个参数（不是 "provider/id" 一个）。
	 */
	async setModel(sessionId, provider, modelId) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		const data = await session.client.request("set_model", { provider, modelId }, { timeoutMs: 15_000 });
		return data ?? null;
	}

	/** 读历史消息（`session/load` 重放用）。 */
	/**
	 * 这条会话的当前上下文消息（`session/load` 重放用）。
	 *
	 * 有会话文件就读文件投影（`SessionManager.buildSessionProjection()`，分页 + 不走 RPC）；
	 * 没有文件（内存会话 / 文件还没落盘）才退回引擎的 `get_messages`。
	 * `limit` 只取最后 N 条；返回 `{ messages, total }`，total 是投影里的总条数。
	 */
	/**
	 * 读会话历史快照，**同时**带回这一份快照覆盖到的序号边界。
	 * 边界必须和读快照同一时点：以前调用方重放完再取 seq，中间到的事件会被算进边界
	 * 但不在快照里 —— 客户端以为覆盖到了，其实漏了（P0-03）。
	 */
	async messages(sessionId, { limit } = {}) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		if (session.sessionFile) {
			// worker 线程里读（大会话几百毫秒起步，同步读会把整个 serve 挡住）。
			// 边界要和快照同一时点：先记游标再读，读完发现期间来过事件就重读一次。
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const before = { epoch: session.epoch, seq: session.streamSeq };
				const { messages, total } = await readProjectedMessagesAsync(session.sessionFile, { limit });
				if (session.streamSeq !== before.seq) continue; // 读的过程中来过事件 → 重读
				const all = withInflight(messages, session.inflight);
				return {
					messages: all,
					total: total + (all.length - messages.length),
					boundary: { ...before, eventSeq: session.seq },
				};
			}
			// 三次都没读到稳定的快照（一直在来事件）：**明说**需要重新同步，
			// 不给一个和内容对不上的边界（复审：第四次读到序号 3 却回边界 2）
			const { messages, total } = await readProjectedMessagesAsync(session.sessionFile, { limit });
			const all = withInflight(messages, session.inflight);
			return {
				messages: all,
				total: total + (all.length - messages.length),
				boundary: null,
				needsResync: true,
			};
		}
		const data = await session.client.request("get_messages", {});
		const all = Array.isArray(data?.messages) ? data.messages : [];
		const messages = typeof limit === "number" && limit > 0 ? all.slice(-limit) : all;
		return {
			messages,
			total: all.length,
			boundary: { epoch: session.epoch, seq: session.streamSeq, eventSeq: session.seq },
		};
	}

	/**
	 * 历史翻页（纯 ACP 客户端也能往前翻 —— 以前只有 HTTP `GET /sessions/:id/messages`）。
	 * `before` 是「截至第几条」（索引，不含），不给就是最新一页。
	 */
	async historyPage(sessionId, { limit = 100, before } = {}) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		const pageLimit = Math.min(500, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 100));
		let all;
		let total;
		if (session.sessionFile) {
			const res = await readProjectedMessagesAsync(session.sessionFile);
			all = res.messages;
			total = res.total;
		} else {
			const data = await session.client.request("get_messages", {});
			all = Array.isArray(data?.messages) ? data.messages : [];
			total = all.length;
		}
		const rawBefore = Number.isFinite(before) ? Math.floor(before) : total;
		const end = Math.max(0, Math.min(total, rawBefore));
		const start = Math.max(0, end - pageLimit);
		return {
			messages: all.slice(start, end),
			total,
			returned: end - start,
			before: start,
			nextBefore: start > 0 ? start : null,
		};
	}

	/**
	 * 发一个 prompt。**排队**：同一 session 串行。
	 * @returns {Promise<{stopReason: string, spanId: string}>} stopReason（"end_turn" | "cancelled"）+ 这一轮的 spanId
	 */
	prompt(sessionId, text, { clientMessageId } = {}) {
		const session = this.sessions.get(sessionId);
		if (!session) return Promise.reject(new Error(`没有这个会话：${sessionId}`));

		// 幂等：同一个 clientMessageId 再发一次 → 返回同一个 promise，不再送进引擎
		const key = typeof clientMessageId === "string" && clientMessageId ? clientMessageId : null;
		if (key && session.promptIds.has(key)) return session.promptIds.get(key);

		const run = async () => {
			session.busy = true;
			session.lastAction = { kind: "prompt", name: "prompt", at: Date.now() };
			session.lastErrorMessage = null;
			// 一个 turn 一个 span：以前对外只有 turn_done（＝只有 span.end），
			// 外部消费者没法算这一轮花了多久、也没法和 tool_use/message 对上号。
			session.spanId = randomUUID();
			this.#setStatus(session, SESSION_STATUS.RUNNING);
			this.#emit(session, { type: "turn_start", spanId: session.spanId });
			const settled = new Promise((resolve) => {
				session.onSettled = resolve;
			});
			const spanId = session.spanId;
			try {
				await session.client.request("prompt", { message: text });
			} catch (error) {
				session.onSettled = null;
				session.busy = false;
				this.#setStatus(session, SESSION_STATUS.FAILED, {
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
			// 回执带上这一轮的 spanId：排队的第二条靠它认领自己那一轮的事件
			// （两个客户端排队时，光有 stopReason 分不清哪批输出是自己的）
			const stopReason = await settled;
			return { stopReason, spanId };
		};

		// 把这一步接到链尾：前面的跑完才轮到它
		const result = session.chain.then(run, run);
		session.chain = result.then(
			() => undefined,
			() => undefined,
		);
		if (key) {
			session.promptIds.set(key, result);
			// 只留最近 200 个 id（长会话里一直发同一个 id 的情况很少，但别无限涨）
			while (session.promptIds.size > MAX_PROMPT_IDS) {
				const oldest = session.promptIds.keys().next().value;
				session.promptIds.delete(oldest);
			}
		}
		return result;
	}

	/** 这个 clientMessageId 是不是已经收过了（给传输层回 deduped 用） */
	hasPrompt(sessionId, clientMessageId) {
		const session = this.sessions.get(sessionId);
		if (!session || typeof clientMessageId !== "string" || !clientMessageId) return false;
		return session.promptIds.has(clientMessageId);
	}

	/** 中止当前 turn（ACP 的 session/cancel）。 */
	async cancel(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		try {
			await session.client.request("abort", {});
		} catch {
			// 引擎已经在收尾时 abort 会失败，忽略——settled 会照常到
		}
	}

	/**
	 * 回答一条审批（两个传输层都调它）。
	 * `always: true` 表示「本次会话都允许」：记住这条规则，之后同规则的请求直接放行。
	 * @returns {boolean} 是否真有一条待审批（重复回答/超时后再答返回 false）
	 */
	/** 连接声明自己这条会话走什么审批渠道（"acp" = 走 session/request_permission，其它走 HTTP）。 */
	setPermissionChannel(sessionId, owner, mode) {
		this.sessions.get(sessionId)?.permissionChannels.set(owner, mode);
	}

	/** 连接走了/退订：把它的渠道摘掉（摘完请求就能被 HTTP 或别的连接接管）。 */
	clearPermissionChannel(sessionId, owner) {
		this.sessions.get(sessionId)?.permissionChannels.delete(owner);
	}

	/**
	 * 这条审批请求归谁答（P0-02 混合连接归属）。
	 * 只要有连接声明了 http 渠道，就归 http —— Web 刷新后还能接管；
	 * 否则归第一个订阅着的 ACP 连接；没人在线时归 http（留待应答或 120s 超时兜底）。
	 * 第一次问的时候把归属钉在这条请求上，之后不因为连接变化而漂移。
	 */
	permissionOwner(sessionId, requestId) {
		const session = this.sessions.get(sessionId);
		if (!session) return null;
		let owner = null;
		for (const [id, mode] of session.permissionChannels) {
			if (mode === "http") {
				owner = "http";
				break;
			}
			if (owner === null) owner = id;
		}
		if (owner === null) owner = "http";
		const pending = requestId ? session.pendingPermissions.get(requestId) : undefined;
		if (pending) {
			if (pending.channel === undefined) pending.channel = owner;
			return pending.channel;
		}
		return owner;
	}

	respondPermission(sessionId, requestId, confirmed, { always = false, via } = {}) {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		const pending = session.pendingPermissions.get(requestId);
		// 归属校验（P0-02）：只有被认定的那个渠道能答；旁观连接回 deny 也不能结束请求。
		if (pending && via !== undefined) {
			const owner = this.permissionOwner(sessionId, requestId);
			if (owner !== via && !(via === "http" && !session.permissionChannels.has(owner))) return false;
		}
		const handled = this.#answerPermission(session, requestId, confirmed === true, false);
		if (handled && confirmed === true && always && pending?.rule) {
			session.allowedRules.add(pending.rule);
		}
		return handled;
	}

	#answerPermission(session, requestId, confirmed, timedOut) {
		const pending = session.pendingPermissions.get(requestId);
		if (!pending) return false;
		clearTimeout(pending.timer);
		session.pendingPermissions.delete(requestId);
		if (!session.client.closed) {
			session.client.notify("extension_ui_response", { id: requestId, confirmed });
		}
		this.#emit(session, {
			type: "permission_result",
			requestId,
			confirmed,
			timedOut,
			...(pending.rule ? { rule: pending.rule } : {}),
		});
		return true;
	}

	/** 有人开始看这条会话（ACP 连接 load/resume/new、HTTP SSE 订阅）—— 取消空闲释放。 */
	addViewer(sessionId, owner) {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		session.viewers.add(owner);
		if (session.idleTimer) {
			clearTimeout(session.idleTimer);
			session.idleTimer = null;
		}
	}

	/** 看的人走了：没人看了就安排空闲释放（不立刻释放 —— 刷新要能重连回来）。 */
	removeViewer(sessionId, owner) {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		session.viewers.delete(owner);
		if (session.viewers.size === 0) this.#scheduleIdleDispose(session);
	}

	#scheduleIdleDispose(session) {
		if (session.idleTimer) return;
		const timer = setTimeout(() => {
			session.idleTimer = null;
			if (!this.sessions.has(session.id)) return;
			// 有人在看 / 正在跑 turn / 有待审批 → 先不释放，稍后再看
			if (session.viewers.size > 0 || session.busy || session.pendingPermissions.size > 0) {
				if (session.viewers.size === 0) this.#scheduleIdleDispose(session);
				return;
			}
			this.disposeSession(session.id);
			this.emit("released", { sessionId: session.id });
		}, SESSION_IDLE_MS);
		timer.unref?.();
		session.idleTimer = timer;
	}

	disposeSession(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		if (session.idleTimer) clearTimeout(session.idleTimer);
		for (const { timer } of session.pendingPermissions.values()) clearTimeout(timer);
		session.pendingPermissions.clear();
		this.sessions.delete(sessionId);
		releaseSessionLock(session.sessionFile);
		// 记下「这条会话还在收摊」：紧跟着重开要等引擎真的退出，别让两个引擎同时写一个文件。
		// 键用规范路径 —— 别名（符号链接）重开也要认得出来。
		const file = session.sessionFile ? canonicalPath(session.sessionFile) : null;
		if (file) {
			const drain = new Promise((resolve) => {
				const timer = setTimeout(resolve, 2_000);
				timer.unref?.();
				session.client.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
			});
			this.draining.set(file, drain);
			void drain.then(() => {
				if (this.draining.get(file) === drain) this.draining.delete(file);
			});
		}
		session.client.close();
	}

	/**
	 * 停会话并等引擎进程真的退出。
	 * 删除会话文件前必须等 —— 引擎收到 SIGTERM 还会写几条收尾条目，
	 * 不先删就先删了会被它重新写出一个文件来。
	 */
	async disposeSessionAndWait(sessionId, timeoutMs = 2_000) {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		const exited = new Promise((resolve) => {
			const timer = setTimeout(resolve, timeoutMs);
			timer.unref?.();
			session.client.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
		this.disposeSession(sessionId);
		await exited;
		return true;
	}

	dispose() {
		for (const id of [...this.sessions.keys()]) this.disposeSession(id);
	}
}
