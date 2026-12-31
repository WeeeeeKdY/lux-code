#!/usr/bin/env node
/**
 * lux 的启动器。
 *
 * 它只干一件事：让本机装着的扩展被引擎认知，然后把控制权交给引擎。
 * 引擎本身在 ../dist（随包发布），身份由 package.json 的 piConfig 决定 ——
 * 所以用户装完之后只有一个 `lux` 命令，没有 `pi`。
 *
 * 为什么扩展要在启动时注册，而不是把 .ts 拷到 ~/.lux/agent/extensions/：
 * 拷过去之后扩展就脱离了 node_modules，它 import 的第三方包（比如记忆系统要的
 * @huggingface/transformers）解析不到，会静默失效 —— 实测过，就是这个下场。
 * 注册成「包」之后，依赖从扩展包自己的 node_modules 解析，才是对的。
 *
 * 扩展不在本包里，在 lux-extensions 里（A-2 拆包）。为什么拆：引擎运行时依赖那 4 个
 * host 模块，而扩展被要求把它们写成 peerDependencies: "*"（否则会装出重复副本、绕过
 * 扩展加载器）。同一个 package.json 既当宿主又当扩展，必然冲突，引擎每次启动都会警告。
 *
 * 任何失败都不拦启动：注册不了也要让人能用，但要在 stderr 说一声，别装作没事。
 */
// 必须在其它 import 之前：先确认 vendored 引擎在，否则后面会甩一串 ERR_MODULE_NOT_FOUND
import "./ensure-dist.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createJiti } from "jiti";
import { OPTIONAL_PACKAGES, resolveExtensionsPackage, resolvePackage } from "./extensions-package.js";
import { agentDir, ensureRegistered } from "./extension-registration.js";

/**
 * 首次运行要不要开 lux-init 向导？
 *
 * 上游 pi 的首次启动向导是 `shouldRunFirstTimeSetup()` 里判的，而它的第一个条件是
 * `!isOfficialDistribution(...)` —— 我们是 lux-code / lux，不算官方发行版，于是**永远**
 * 走不到那个向导；`lux-init` 又只是个单独的命令，启动时不调它。结果新同事装完直接
 * `lux` 就是「没有模型、扩展全量加载」，没人告诉他可以选。
 *
 * 所以这里补一个：全新安装（agent dir 里还没有 settings.json）+ 直接敲 `lux`（无参数）
 * + 交互终端 → 先跑一遍向导（接模型 / 选装 12 个扩展 / 建 AGENTS.md），再进 TUI。
 * 带参数（--version、-p、acp…）或管道里跑都不触发。
 */
async function maybeRunFirstRunSetup(extRoot) {
	if (process.argv.length > 2) return;
	if (!process.stdin.isTTY || !process.stdout.isTTY) return;
	if (existsSync(join(agentDir(), "settings.json"))) return;
	const entry = join(extRoot, "src", "init.ts");
	if (!existsSync(entry)) return;
	console.log("看起来是第一次用 lux —— 先跑一遍初始化（接模型 / 选装扩展 / 建 AGENTS.md）\n");
	try {
		const jiti = createJiti(import.meta.url);
		await jiti.import(entry);
	} catch (error) {
		// 向导本身出问题不该拦着启动：它已经把自己的错误打出来了
		console.error(`[lux] 初始化向导出错（不影响启动）：${error instanceof Error ? error.message : String(error)}`);
	}
	console.log("");
}

// `lux web`：起 / 复用 serve、申领一次性启动码、开浏览器 —— 不牵扯引擎，走自己的处理器
if (process.argv[2] === "web") {
	await import("./lux-web.js");
	process.exit(0);
}

const found = resolveExtensionsPackage();
if ("error" in found) {
	console.error(`[lux] 找不到扩展包 lux-extensions：${found.error.message}`);
	console.error("[lux] 引擎照常启动，但记忆/守卫/统计这些扩展不会有。重新 npm install 一次能修好。");
} else {
	await maybeRunFirstRunSetup(found.root);
	ensureRegistered(found.root);
}

// 可选的扩展包（TUI 皮肤 lux-tui）：装了就用，没装/没注册成功都无所谓 —— 不能因为
// 皮肤缺席就把启动拦下来。
for (const name of OPTIONAL_PACKAGES) {
	const extra = resolvePackage(name);
	if ("error" in extra) continue; // 没装这个包：安静跳过
	try {
		ensureRegistered(extra.root);
	} catch {
		/* 皮肤注册失败不影响主流程 */
	}
}

await import("../dist/bundle/cli.js");
