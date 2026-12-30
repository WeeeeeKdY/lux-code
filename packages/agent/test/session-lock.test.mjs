/**
 * 会话占用声明（session-lock.js）单测：不启引擎，只测文件层的判定。
 *
 *   node test/session-lock.test.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activeLock,
	claimSessionLock,
	isProcessAlive,
	lockPath,
	readLock,
	releaseSessionLock,
} from "../bin/runtime/session-lock.js";

let failed = 0;
function it(name, fn) {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  ✗ ${name}\n      ${error.message}`);
	}
}

const dir = mkdtempSync(join(tmpdir(), "lux-session-lock-"));
const sessionFile = join(dir, "2026-12-16T00-00-00-000Z_abc.jsonl");
writeFileSync(sessionFile, '{"type":"session","id":"abc"}\n');

try {
	it("没锁时 activeLock 是 null", () => {
		assert.equal(activeLock(sessionFile), null);
		assert.equal(readLock(sessionFile), null);
	});

	it("自己抢到锁 → 写 pid；activeLock 认得出来", () => {
		const claimed = claimSessionLock(sessionFile, { sessionId: "abc" });
		assert.equal(claimed.ok, true);
		assert.equal(existsSync(lockPath(sessionFile)), true);
		const lock = activeLock(sessionFile);
		assert.equal(lock.pid, process.pid);
		assert.equal(lock.sessionId, "abc");
		assert.equal(isProcessAlive(process.pid), true);
	});

	it("同一个进程再抢一次不报错（幂等）", () => {
		assert.equal(claimSessionLock(sessionFile).ok, true);
	});

	it("别的活者进程占着 → 抢不到，返回 owner", () => {
		releaseSessionLock(sessionFile);
		// pid 1 是活的，而且不是我们
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 1, startedAt: "2026-12-16T00:00:00.000Z" }));
		const claimed = claimSessionLock(sessionFile);
		assert.equal(claimed.ok, false);
		assert.equal(claimed.owner.pid, 1);
		assert.equal(readFileSync(lockPath(sessionFile), "utf-8").includes('"pid":1'), true);
	});

	it("allowPids 里列出的持有者（自己起的引擎子进程）也算自己的", () => {
		releaseSessionLock(sessionFile);
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 1 }));
		const denied = claimSessionLock(sessionFile);
		assert.equal(denied.ok, false, "不在 allowPids 里 → 还是被挡");
		const allowed = claimSessionLock(sessionFile, {}, { allowPids: [1] });
		assert.equal(allowed.ok, true, "在自己起的引擎 pid 里 → 放行");
		rmSync(lockPath(sessionFile), { force: true });
	});

	it("持有者的 pid 已经死了 → 陈旧锁，直接接管", () => {
		// 999999 在系统 pid 上限内但几乎不可能存在
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 999999 }));
		assert.equal(activeLock(sessionFile), null);
		const claimed = claimSessionLock(sessionFile);
		assert.equal(claimed.ok, true);
		assert.equal(activeLock(sessionFile).pid, process.pid);
	});

	it("坏锁文件（不是 JSON）当成没锁", () => {
		writeFileSync(lockPath(sessionFile), "not json");
		assert.equal(readLock(sessionFile), null);
		assert.equal(activeLock(sessionFile), null);
		assert.equal(claimSessionLock(sessionFile).ok, true);
	});

	it("释放只删自己那份", () => {
		releaseSessionLock(sessionFile);
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 1 }));
		assert.equal(releaseSessionLock(sessionFile), false, "别人的锁不该被删");
		assert.equal(existsSync(lockPath(sessionFile)), true);
		rmSync(lockPath(sessionFile), { force: true });
	});

	it("没有 sessionFile（临时会话）时不做事", () => {
		assert.equal(claimSessionLock(undefined).ok, true);
		assert.equal(releaseSessionLock(undefined), false);
	});
} finally {
	rmSync(dir, { recursive: true, force: true });
}

// ── 跨进程：N 个子进程同时抢同一个会话，只能有一个成功 ───────────────────────
// 老实现是「先 activeLock 再 writeFile」——两个进程可能都读到「没人」然后各写一份。
// 现在是 `flag: "wx"` 原子创建，只有一个能拿到。
{
	const raceDir = mkdtempSync(join(tmpdir(), "lux-session-lock-race-"));
	const raceFile = join(raceDir, "race.jsonl");
	writeFileSync(raceFile, '{"type":"session"}\n');
	const moduleUrl = new URL("../bin/runtime/session-lock.js", import.meta.url).href;
	// 对齐起跑线：8 个子进程忙等到同一个时刻才 claim —— 不然 node 启动有快有慢，
	// 「先查再写」的窗口几乎撞不上，测不出非原子（实测：8 进程直接跑，旧实现也能过）。
	const startAt = Date.now() + 1500;
	const script =
		`import { claimSessionLock } from ${JSON.stringify(moduleUrl)};\n` +
		`const startAt = Number(process.argv[2]);\n` +
		`while (Date.now() < startAt) {}\n` +
		`const r = claimSessionLock(process.argv[1]);\n` +
		`process.stdout.write(r.ok ? "ok" : "busy");\n` +
		// 抢到的那个得先活着：它一退出 pid 就死了，别人会把它当「陈旧锁」接管掉
		`setTimeout(() => {}, 1500);`;
	const spawnOne = () =>
		new Promise((resolve) => {
			const child = spawn(process.execPath, ["--input-type=module", "-e", script, raceFile, String(startAt)], {
				stdio: ["ignore", "pipe", "inherit"],
			});
			let out = "";
			child.stdout.on("data", (d) => (out += d));
			child.on("close", () => resolve(out.trim()));
		});

	const results = await Promise.all(Array.from({ length: 8 }, spawnOne));
	it("8 个进程同时抢 → 恰好 1 个成功（原子锁）", () => {
		const ok = results.filter((r) => r === "ok").length;
		assert.equal(ok, 1, `ok=${ok} results=[${results.join(",")}]`);
	});
	it("抢到的那个把自己的 pid 写进了锁文件", () => {
		const lock = readLock(raceFile);
		assert.ok(lock && typeof lock.pid === "number" && lock.pid > 0, `lock=${JSON.stringify(lock)}`);
	});
	rmSync(raceDir, { recursive: true, force: true });
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ session-lock 全部通过");
