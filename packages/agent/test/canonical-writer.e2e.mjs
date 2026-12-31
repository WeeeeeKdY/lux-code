/**
 * 单写者的**规范路径**一致性（复审 §5.3「PR 14 补测」）：
 *
 *   node test/canonical-writer.e2e.mjs
 *
 * 创建去重用的是 realpath，但 draining 表以前用原路径 —— 「原路径关闭、别名重开」时
 * drain 不命中：~92 ms 就返回了，旧引擎还在跑。这里验别名路径也要等旧引擎真退。
 */

import path from "node:path";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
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

const PROJECT_CWD = "/private/tmp/lux-canonical";
mkdirSync(PROJECT_CWD, { recursive: true });

const agentDir = mkdtempSync(path.join(tmpdir(), "lux-canonical-"));
const sessionDir = path.join(agentDir, "sessions", `--${PROJECT_CWD.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
mkdirSync(sessionDir, { recursive: true });

const SESSION_ID = "cw-1";
const realFile = path.join(sessionDir, `2026-12-31T00-00-00-000Z_${SESSION_ID}.jsonl`);
writeFileSync(
	realFile,
	[
		JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-12-31T00:00:00.000Z", cwd: PROJECT_CWD }),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-31T00:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "上一次的问题" }] },
		}),
	].join("\n"),
);

// 同一个文件的两个名字：真的 & 符号链接（别名）
const aliasDir = path.join(mkdtempSync(path.join(tmpdir(), "lux-alias-")));
const aliasFile = path.join(aliasDir, "alias.jsonl");
symlinkSync(realFile, aliasFile);
const realResolved = realpathSync(realFile);
const aliasResolved = realpathSync(aliasFile);

// 引擎收摊慢一点，好让「别名重开」能看出有没有等
process.env.FAKE_RPC_EXIT_MS = "400";
process.env.LUX_CODING_AGENT_DIR = agentDir;

const { SessionRuntime } = await import("../bin/runtime/session-runtime.js");
const runtime = new SessionRuntime({ entry: fakeEngine, baseArgs: [] });

/** 这个会话的引擎子进程还活着吗 */
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

try {
	check("真路径与别名指向同一个文件", () => {
		if (realResolved !== aliasResolved) throw new Error(`${realResolved} ≠ ${aliasResolved}`);
	});

	// 用真路径建
	const first = await runtime.createSession({ cwd: PROJECT_CWD, sessionPath: realFile });
	const firstPid = runtime.sessions.get(first.sessionId)?.client?.child?.pid;
	check("第一次用真路径建起来了", () => {
		if (typeof firstPid !== "number") throw new Error("没拿到引擎 pid");
	});

	// 回收它（引擎 400 ms 才退）
	runtime.disposeSession(first.sessionId);

	// 立刻用**别名**重开：应该等旧引擎退出（drain 命中同一规范键）
	const started = Date.now();
	const second = await runtime.createSession({ cwd: PROJECT_CWD, sessionPath: aliasFile });
	const elapsed = Date.now() - started;
	check("用别名重开也要等旧引擎退出（≥ 300 ms 才算等上了）", () => {
		if (elapsed < 300) throw new Error(`只花了 ${elapsed} ms —— drain 没命中`);
	});
	check("旧引擎确实退了", () => {
		if (alive(firstPid)) throw new Error(`旧引擎 ${firstPid} 还活着`);
	});
	check("新实例只有一个、并且换了新 pid", () => {
		const secondPid = runtime.sessions.get(second.sessionId)?.client?.child?.pid;
		if (typeof secondPid !== "number") throw new Error("没拿到新引擎 pid");
		if (secondPid === firstPid) throw new Error("还是同一个引擎");
		if (runtime.sessions.size !== 1) throw new Error(`runtime 里有 ${runtime.sessions.size} 个实例`);
	});
	// 已经有一个在跑：再拿真路径建一次应当直接复用，不会再起引擎
	const again = await runtime.createSession({ cwd: PROJECT_CWD, sessionPath: realFile });
	check("同一路径再建（真路径 ↔ 别名）复用同一个实例", () => {
		if (again.sessionId !== second.sessionId) throw new Error(`没复用：${again.sessionId}`);
		if (runtime.sessions.size !== 1) throw new Error(`实例数 ${runtime.sessions.size}`);
	});

	runtime.disposeSession(second.sessionId);
	await sleep(600);
} catch (error) {
	failed += 1;
	console.error(`\n❌ ${error?.stack ?? error}`);
} finally {
	for (const session of runtime.sessions.values()) session.client.close();
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ 规范路径单写者通过");
