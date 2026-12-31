#!/usr/bin/env node
/**
 * 假引擎：只说 RPC 协议（--mode rpc），不调 LLM。
 * 给 `lux-acp` / `lux-serve` 的 e2e 用，验证的是传输层翻译，不是模型。
 *
 *   prompt        → 回 response，然后流式吐 text_delta ×2 + 一次 tool 调用 + agent_settled
 *   abort         → 回 response，然后 agent_settled{aborted:true}
 *   get_state     → { sessionId, sessionFile, sessionName, messageCount, model }
 *   get_messages  → { messages: [...] }（固定的三条，给 session/load 重放用）
 *   get_available_models → { models: [...] }（两条，跨两个 provider）
 *   set_model     → { ...selected }（provider + modelId 找不到就报错）
 *
 * FAKE_RPC_CONFIRM=1 时，turn 开头先发一条 extension_ui_request（method=confirm）等回话，
 * 拿到 `extension_ui_response` 才继续 —— 模拟 guard 的 ctx.ui.confirm。用户拒了就不跑工具。
 */

import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const logFile = process.env.FAKE_RPC_LOG;
function log(entry) {
	if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

/** 带 --session <文件> 时按文件名推 sessionId（`<ts>_<id>.jsonl`），与真引擎一致；否则用环境变量里的。 */
function sessionIdFromArgv(argv) {
	const index = argv.indexOf("--session");
	if (index < 0) return null;
	const base = String(argv[index + 1] ?? "").split("/").pop() ?? "";
	const match = /^.+_([^_]+)\.jsonl$/.exec(base);
	return match ? match[1] : null;
}

const SESSION_ID = sessionIdFromArgv(process.argv.slice(2)) ?? process.env.FAKE_RPC_SESSION_ID ?? "fake-session-1";
/** 带 --session <文件> 时，get_state 的 sessionFile 就是它（真实落点，锁会写在旁边）。 */
function sessionFileFromArgv(argv) {
	const index = argv.indexOf("--session");
	return index >= 0 ? String(argv[index + 1] ?? "") : null;
}
const SESSION_FILE = sessionFileFromArgv(process.argv.slice(2));
let sessionName = process.env.FAKE_RPC_SESSION_NAME ?? "\u5047\u4f1a\u8bdd";

function reply(id, command, data) {
	if (id === undefined) return;
	process.stdout.write(
		`${JSON.stringify({ id, type: "response", command, success: true, data: data ?? {} })}\n`,
	);
}

function emit(record) {
	process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** requestId → resolve(confirmed) */
const pendingConfirms = new Map();

/** 会话里攒下来的消息（供 get_messages 返回） */
const messages = [];
/** abort 到达时置位（慢流里用它提前结束 turn） */
let abortedEarly = false;
const slowMs = Number(process.env.FAKE_RPC_SLOW_MS ?? 0);

/** 假模型表：两个 provider，验证 ACP 那边要用 provider/id 编码。 */
const MODELS = [
	{ id: "alpha-1", provider: "fake", name: "Fake Alpha 1", contextWindow: 200_000 },
	{ id: "beta-2", provider: "other", name: "Other Beta 2", contextWindow: 128_000 },
];
let currentModel = MODELS[0];

function askConfirm(title, message) {
	const id = `ui-${randomUUID()}`;
	return new Promise((resolve) => {
		pendingConfirms.set(id, resolve);
		emit({ type: "extension_ui_request", id, method: "confirm", title, message });
	});
}

async function streamTurn(promptText) {
	await new Promise((resolve) => setTimeout(resolve, 10));
	emit({ type: "agent_start" });
	emit({ type: "turn_start" });
	messages.push({ role: "user", content: [{ type: "text", text: promptText }] });

	// 读模型失败：像真引擎那样记一条 assistant( stopReason=error ) 然后照常收尾
	if (promptText.includes("FAIL")) {
		const failure = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "500: stub failure",
		};
		messages.push(failure);
		emit({ type: "message_end", message: failure });
		emit({ type: "turn_end" });
		emit({ type: "agent_settled", aborted: false });
		return;
	}

	const confirmRuns = Number(process.env.FAKE_RPC_CONFIRM ?? 0);
	if (confirmRuns > 0) {
		// 2 次 = 同一条规则（标题里带 rule）连着要两次审批，测「本次会话都允许」
		const runs = confirmRuns >= 2 ? 2 : 1;
		const title = confirmRuns >= 2 ? "需要确认（write-outside）" : "需要确认";
		for (let i = 0; i < runs; i += 1) {
			const confirmed = await askConfirm(title, "rm -rf /tmp/x 看起来危险");
			log({ type: "__fake_confirm", index: i, confirmed });
			if (!confirmed) {
				// 被拒：不跑工具，直接收尾（guard 的语境里这也是「拦下来」）
				emit({ type: "turn_end" });
				emit({ type: "agent_settled", aborted: false });
				return;
			}
		}
	}

	// slowMs（FAKE_RPC_SLOW_MS）：每个 delta 之间等这么久（测「跑一半取消」）
	abortedEarly = false;
	emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello " } });
	if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));
	if (abortedEarly) {
		emit({ type: "turn_end" });
		emit({ type: "agent_settled", aborted: true });
		return;
	}
	emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world" } });
	emit({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo hi" } });
	emit({
		type: "tool_execution_end",
		toolCallId: "call_1",
		toolName: "bash",
		result: { content: [{ type: "text", text: "hi" }] },
		isError: false,
		durationMs: 3,
	});
	messages.push({
		role: "assistant",
		content: [
			{ type: "text", text: "Hello world" },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo hi" } },
		],
	});
	messages.push({
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "bash",
		content: [{ type: "text", text: "hi" }],
		isError: false,
	});
	emit({ type: "turn_end" });
	emit({ type: "agent_settled", aborted: false });
}

log({ type: "__fake_argv", argv: process.argv.slice(2) });

/** session/load 重放测试用的固定历史（含 user / assistant text+thinking+toolCall / toolResult）。 */
const FIXED_HISTORY = [
	{ role: "user", content: [{ type: "text", text: "上次问的问题" }] },
	{
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "先看看 trace 怎么写的" },
			{ type: "text", text: "上次的答案" },
			{ type: "toolCall", id: "call_9", name: "read", arguments: { path: "a.ts" } },
		],
	},
	{
		role: "toolResult",
		toolCallId: "call_9",
		toolName: "read",
		content: [{ type: "text", text: "文件内容" }],
		isError: false,
	},
	{ role: "system", content: "系统提示词（重放时不该出现）" },
];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	if (!line.trim()) return;
	let record;
	try {
		record = JSON.parse(line);
	} catch {
		return;
	}
	log(record);

	// UI 回话：不是命令，是上面 askConfirm 等的那个结果
	if (record.type === "extension_ui_response") {
		const resolve = pendingConfirms.get(record.id);
		if (resolve) {
			pendingConfirms.delete(record.id);
			resolve(record.confirmed === true);
		}
		return;
	}

	if (record.type === "prompt") {
		reply(record.id, "prompt", { disposition: "started" });
		void streamTurn(String(record.message ?? ""));
		return;
	}
	if (record.type === "get_state") {
		reply(record.id, "get_state", {
			sessionId: SESSION_ID,
			sessionFile: SESSION_FILE ?? `/tmp/fake-sessions/${SESSION_ID}.jsonl`,
			sessionName,
			messageCount: messages.length,
			model: currentModel,
		});
		return;
	}
	if (record.type === "get_available_models") {
		reply(record.id, "get_available_models", { models: MODELS });
		return;
	}
	if (record.type === "set_model") {
		const found = MODELS.find((m) => m.provider === record.provider && m.id === record.modelId);
		if (!found) {
			if (record.id !== undefined) {
				process.stdout.write(
					`${JSON.stringify({
						id: record.id,
						type: "response",
						command: "set_model",
						success: false,
						error: `Model not found: ${record.provider}/${record.modelId}`,
					})}\n`,
				);
			}
			return;
		}
		currentModel = found;
		reply(record.id, "set_model", found);
		return;
	}
	if (record.type === "set_session_name") {
		sessionName = String(record.name ?? "");
		reply(record.id, "set_session_name", {});
		return;
	}
	if (record.type === "get_messages") {
		// FAKE_RPC_HISTORY=1：不管真发过什么，都给一段固定历史（session/load 重放测试用）
		const history = process.env.FAKE_RPC_HISTORY === "1" ? FIXED_HISTORY : messages;
		reply(record.id, "get_messages", { messages: history });
		return;
	}
	if (record.type === "abort") {
		reply(record.id, "abort", {});
		if (slowMs > 0 && !abortedEarly) {
			// 慢流里被取消：交给 streamTurn 自己收尾（否则 agent_settled 会发两次）
			abortedEarly = true;
			return;
		}
		setTimeout(() => emit({ type: "agent_settled", aborted: true }), 5);
		return;
	}
	reply(record.id, record.type, {});
});

// 退出延迟：默认立刻退；FAKE_RPC_EXIT_MS>0 时收摊慢一点，
// 好让「空闲释放后立刻重开同一会话」的竞态真能发生（回归 #8）。
const exitDelayMs = Number(process.env.FAKE_RPC_EXIT_MS ?? 0);
if (exitDelayMs > 0) {
	process.on("SIGTERM", () => {
		setTimeout(() => process.exit(0), exitDelayMs);
	});
	process.on("SIGINT", () => {
		setTimeout(() => process.exit(0), exitDelayMs);
	});
}
