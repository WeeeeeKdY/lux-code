/**
 * T12 · 只读工作区变更列表与 Diff（`GET /workspace/diff`）：
 *
 *   node test/workspace-diff.e2e.mjs
 *
 * 覆盖：暂存 / 未暂存 / 未跟踪 / 删除 / 二进制 / 非 Git 目录，
 * 以及**项目边界**（不在已授权工作区里的 cwd 一律 403）。
 */

import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lux-serve.js");

const TOKEN = "test-token";
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("authorization", `Bearer ${TOKEN}`);
	return realFetch(input, { ...init, headers });
};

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

// ── 造一个 git 仓库 + 各种改动 ──
const repo = mkdtempSync(path.join(tmpdir(), "lux-diff-repo-"));
const git = (...args) =>
	execFileSync("git", args, {
		cwd: repo,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "lux",
			GIT_AUTHOR_EMAIL: "lux@example.com",
			GIT_COMMITTER_NAME: "lux",
			GIT_COMMITTER_EMAIL: "lux@example.com",
		},
		encoding: "utf-8",
	});
git("init", "-q");
writeFileSync(path.join(repo, "keep.txt"), "第一行\n");
writeFileSync(path.join(repo, "gone.txt"), "要被删掉\n");
git("add", "-A");
git("commit", "-q", "-m", "init");

writeFileSync(path.join(repo, "keep.txt"), "第一行\n第二行（改了）\n"); // 未暂存的修改
writeFileSync(path.join(repo, "staged.txt"), "加进暂存区\n"); // 暂存的新增
git("add", "staged.txt");
execFileSync("rm", ["gone.txt"], { cwd: repo }); // 删除
writeFileSync(path.join(repo, "untracked.txt"), "没被跟踪的\n"); // 未跟踪
writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255, 254])); // 二进制

// ── 夹具会话（白名单靠它把 repo 认成「已授权工作区」）──
const agentDir = mkdtempSync(path.join(tmpdir(), "lux-diff-agent-"));
const sessionDir = path.join(agentDir, "sessions", `--${repo.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
mkdirSync(sessionDir, { recursive: true });
writeFileSync(
	path.join(sessionDir, `2026-12-31T00-00-00-000Z_diff-1.jsonl`),
	[
		JSON.stringify({ type: "session", version: 3, id: "diff-1", timestamp: "2026-12-31T00:00:00.000Z", cwd: repo }),
	].join("\n"),
);

const port = 19920 + (process.pid % 300);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: { ...process.env, LUX_CODING_AGENT_DIR: agentDir, LUX_SERVE_TOKEN: TOKEN },
	stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

async function waitForHealth() {
	for (let i = 0; i < 100; i += 1) {
		try {
			if ((await fetch(`${base}/health`)).ok) return true;
		} catch {
			/* 还没起来 */
		}
		await sleep(60);
	}
	return false;
}

try {
	await waitForHealth();

	const listed = await (await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(repo)}`)).json();
	check("列出变更（git 仓库）", () => {
		if (!listed.isGit) throw new Error(`isGit=${listed.isGit}`);
		if (!Array.isArray(listed.files) || listed.files.length < 4) {
			throw new Error(`files=${JSON.stringify(listed.files)}`);
		}
	});
	const byPath = (name) => (listed.files ?? []).find((file) => file.path === name);

	check("未暂存的修改认出来了", () => {
		const file = byPath("keep.txt");
		if (file?.worktree !== "modified") throw new Error(JSON.stringify(file));
	});
	check("暂存区的新增认出来了", () => {
		const file = byPath("staged.txt");
		if (file?.index !== "added") throw new Error(JSON.stringify(file));
	});
	check("删除认出来了", () => {
		const file = byPath("gone.txt");
		if (!file || (file.index !== "deleted" && file.worktree !== "deleted")) throw new Error(JSON.stringify(file));
	});
	check("未跟踪认出来了", () => {
		const file = byPath("untracked.txt");
		if (file?.worktree !== "untracked" && file?.index !== "untracked") throw new Error(JSON.stringify(file));
	});

	const modified = await (
		await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(repo)}&path=keep.txt`)
	).json();
	check("单个文件的 unified diff 有内容", () => {
		if (!String(modified.diff ?? "").includes("第二行（改了）")) {
			throw new Error(`diff=${String(modified.diff).slice(0, 120)}`);
		}
	});

	const untracked = await (
		await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(repo)}&path=untracked.txt`)
	).json();
	check("未跟踪文件也能看到 diff（走 --no-index）", () => {
		if (!String(untracked.diff ?? "").includes("没被跟踪的")) {
			throw new Error(`diff=${String(untracked.diff).slice(0, 120)}`);
		}
	});

	const binary = await (
		await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(repo)}&path=blob.bin`)
	).json();
	check("二进制文件标出来（不给乱码 diff）", () => {
		const file = (binary.files ?? []).find((f) => f.path === "blob.bin");
		if (file && !binary.binary) throw new Error(`binary=${JSON.stringify(binary.binary)}`);
	});

	// ── 项目边界 ──
	const other = mkdtempSync(path.join(tmpdir(), "lux-not-authorized-"));
	const denied = await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(other)}`);
	check("不在已授权工作区里的 cwd → 403", () => {
		if (denied.status !== 403) throw new Error(`状态 ${denied.status}`);
	});
	const noToken = await realFetch(`${base}/workspace/diff?cwd=${encodeURIComponent(repo)}`);
	check("这个接口也要凭证（不带 token → 401）", () => {
		if (noToken.status !== 401) throw new Error(`状态 ${noToken.status}`);
	});

	// 非 Git 目录：先把它变成「已授权」（造一条会话文件），再看它怎么答
	const plain = mkdtempSync(path.join(tmpdir(), "lux-plain-dir-"));
	const plainDir = path.join(agentDir, "sessions", `--${plain.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
	mkdirSync(plainDir, { recursive: true });
	writeFileSync(
		path.join(plainDir, "2026-12-31T00-00-00-000Z_plain-1.jsonl"),
		JSON.stringify({ type: "session", version: 3, id: "plain-1", timestamp: "2026-12-31T00:00:00.000Z", cwd: plain }),
	);
	const notGit = await (await fetch(`${base}/workspace/diff?cwd=${encodeURIComponent(plain)}`)).json();
	check("非 Git 目录不是错误（isGit:false + 说明）", () => {
		if (notGit.isGit !== false) throw new Error(JSON.stringify(notGit));
		if (!notGit.note) throw new Error("没有说明");
	});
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
console.log("\n✅ 工作区 Diff 通过");
