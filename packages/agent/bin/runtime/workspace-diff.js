/**
 * T12 · 只读工作区变更列表与 Diff（`GET /workspace/diff`）。
 *
 * 只读、只跑 git 的查询子命令（`execFile`，不经过 shell）。覆盖：
 * 暂存 / 未暂存 / 未跟踪 / 删除 / 二进制 / 大文件 / 非 Git 目录。
 * **不猜归属**：`git status` 里的改动本来是用户自己的也可能是 Agent 的 —— 这里只如实列出来。
 */

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** 单次 git 输出的上限（字节）；超了就截断并标记，别把 serve 拖死。 */
const MAX_BUFFER = 8 * 1024 * 1024;
/** 一次 diff 响应最多给这么多字节。 */
const DEFAULT_MAX_BYTES = 256 * 1024;

function git(args, cwd) {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			args,
			{ cwd, maxBuffer: MAX_BUFFER, timeout: 10_000 },
			(error, stdout, stderr) => {
				if (error) {
					resolvePromise({ ok: false, message: String(stderr || error.message).trim(), stdout: String(stdout) });
					return;
				}
				resolvePromise({ ok: true, stdout: String(stdout) });
			},
		);
	});
}

/** `git status --porcelain=v1 -z` 的单条改成能读的：("M ", ...) → { index, worktree } */
function describeStatus(index, worktree) {
	const pick = (code) =>
		code === " " ? null : { M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", "?": "untracked", "!": "ignored" }[code] ?? code;
	return { index: pick(index), worktree: pick(worktree) };
}

/**
 * @param {{ cwd: string, path?: string, maxBytes?: number }} options
 * @returns {Promise<object>} 变更列表；给了 `path` 就再带上那一个文件的 unified diff
 */
export async function workspaceDiff({ cwd, path: targetPath, maxBytes = DEFAULT_MAX_BYTES }) {
	let dir;
	try {
		dir = realpathSync(cwd);
	} catch {
		return { error: `工作目录不存在：${cwd}` };
	}

	const top = await git(["rev-parse", "--show-toplevel"], dir);
	if (!top.ok) {
		// 非 Git 目录：不是错误，就是没有变更可看
		return { isGit: false, cwd: dir, files: [], note: "这个目录不是 git 仓库" };
	}
	const root = realpathSync(top.stdout.trim());

	const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], root);
	if (!status.ok) return { error: `git status 失败：${status.message}` };

	const files = [];
	const parts = status.stdout.split("\0").filter(Boolean);
	for (let i = 0; i < parts.length; i += 1) {
		const entry = parts[i];
		if (entry.length < 4) continue;
		const index = entry[0];
		const worktree = entry[1];
		const filePath = entry.slice(3);
		// rename/copy：`-z` 下原路径在这条后面单独一项
		if (index === "R" || index === "C") i += 1;
		files.push({ path: filePath, ...describeStatus(index, worktree) });
	}

	if (!targetPath) return { isGit: true, cwd: dir, root, files };

	// 单个文件的 diff：越界（../）一律拒
	const wanted = resolve(root, targetPath);
	if (!wanted.startsWith(`${root}/`) && wanted !== root) return { error: `路径不在工作区里：${targetPath}` };

	const entry = files.find((file) => file.path === targetPath);
	if (!entry) return { isGit: true, cwd: dir, root, files, path: targetPath, diff: null, note: "这个文件没有变更" };

	// 未跟踪的文件 git diff 看不到 —— 拿 `--no-index` 跟 /dev/null 比
	const untracked = entry.worktree === "untracked" || entry.index === "untracked";
	const diff = untracked
		? await git(["diff", "--no-index", "--", "/dev/null", wanted], root)
		: await git(["diff", "--no-color", "--", targetPath], root);

	const text = diff.stdout ?? "";
	const binary = /^Binary files |^GIT binary patch/m.test(text);
	if (binary) {
		return { isGit: true, cwd: dir, root, files, path: targetPath, binary: true, diff: null };
	}
	const truncated = text.length > maxBytes;
	return {
		isGit: true,
		cwd: dir,
		root,
		files,
		path: targetPath,
		diff: truncated ? text.slice(0, maxBytes) : text,
		...(truncated ? { truncated: true } : {}),
	};
}
