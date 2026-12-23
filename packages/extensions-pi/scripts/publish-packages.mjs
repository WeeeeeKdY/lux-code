#!/usr/bin/env node
// 把 extensions-pi 里的每个扩展打成一个独立的 npm 包。
//
// 源码仍然是单点（extensions/ + src/），这里只做「拼装」：算出某个扩展真正需要的
// 那些文件（传递 import + 运行时同目录资源），按原样的相对路径拷贝到 dist/<包名>/，
// 再写一份 package.json。因为路径保持原样，扩展里的 `../src/xxx.ts` 不用改任何一行。
//
//   node scripts/publish-packages.mjs build            # 只拼装到 dist/
//   node scripts/publish-packages.mjs pack             # 拼装 + npm pack --dry-run 看内容
//   node scripts/publish-packages.mjs publish [--dry-run] [--otp 123456]
//   选项：--only pi-codegraph,pi-todo   --scope @yourname   --out dist
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(HERE, ".."); // packages/extensions-pi
const REPO_ROOT = resolve(PKG_DIR, "..", "..");

const args = process.argv.slice(2);
const command = args[0] ?? "build";
const flag = (name, def) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const manifest = JSON.parse(readFileSync(join(PKG_DIR, "publish", "manifest.json"), "utf8"));
const scope = flag("scope", manifest.scope);
const outDir = resolve(PKG_DIR, flag("out", "dist"));
const only = flag("only", "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);

const fullName = (pkg) => (scope ? `${scope}/${pkg.name}` : pkg.name);

// ---- 文件解析 ----------------------------------------------------------------

const rel = (p) => relative(PKG_DIR, p).split("\\").join("/");

/** 解析一条 import 说明符到本包内的文件，找不到返回 undefined。 */
function resolveLocal(fromFile, spec) {
	if (!spec.startsWith(".")) return undefined;
	const base = resolve(dirname(fromFile), spec);
	for (const cand of [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, join(base, "index.ts")]) {
		if (existsSync(cand) && !cand.endsWith("/")) return cand;
	}
	return undefined;
}

function specifiers(file) {
	const src = readFileSync(file, "utf8");
	const out = [];
	for (const re of [/from\s+["']([^"']+)["']/g, /import\s*\(\s*["']([^"']+)["']/g, /import\s+["']([^"']+)["']/g]) {
		for (const m of src.matchAll(re)) out.push(m[1]);
	}
	return out;
}

/** 一个扩展入口 + 它的传递依赖。 */
function collectFiles(entry) {
	const seen = new Set();
	const stack = [resolve(PKG_DIR, entry)];
	while (stack.length) {
		const file = stack.pop();
		if (seen.has(file) || !existsSync(file)) continue;
		seen.add(file);
		if (!/\.(ts|mjs|js)$/.test(file)) continue;
		for (const spec of specifiers(file)) {
			const target = resolveLocal(file, spec);
			if (target) stack.push(target);
		}
	}
	return seen;
}

/**
 * 运行时按 `new URL("./x.html", import.meta.url)` 读的同目录资源不会被 import 扫到，
 * 这里按「同目录、同基名、扩展名不同」把它们捞回来（skills-policy.html / *.mjs）。
 */
function siblingsOf(file) {
	const dir = dirname(file);
	const base = file.slice(0, file.length - extname(file).length);
	const found = [];
	for (const ext of [".html", ".mjs", ".json", ".txt", ".md", ".py", ".sh"]) {
		if (existsSync(base + ext)) found.push(base + ext);
	}
	return found;
}

// ---- 拼装 --------------------------------------------------------------------

function buildPackage(pkg) {
	const name = fullName(pkg);
	const stage = join(outDir, pkg.name);
	rmSync(stage, { recursive: true, force: true });
	mkdirSync(stage, { recursive: true });

	const files = new Set();
	for (const f of collectFiles(pkg.entry)) {
		files.add(f);
		for (const s of siblingsOf(f)) files.add(s);
	}
	for (const a of pkg.assets ?? []) files.add(resolve(PKG_DIR, a));

	for (const file of files) {
		const dest = join(stage, rel(file));
		mkdirSync(dirname(dest), { recursive: true });
		cpSync(file, dest);
	}

	// skills 是整目录
	for (const skill of pkg.skills ?? []) {
		const src = resolve(PKG_DIR, skill);
		if (existsSync(src)) cpSync(src, join(stage, skill), { recursive: true });
	}

	cpSync(join(PKG_DIR, "publish", pkg.name, "README.md"), join(stage, "README.md"));
	if (existsSync(join(REPO_ROOT, "LICENSE"))) cpSync(join(REPO_ROOT, "LICENSE"), join(stage, "LICENSE"));

	const pi = { extensions: [`./${pkg.entry}`] };
	if (pkg.skills?.length) pi.skills = pkg.skills.map((s) => `./${s}`);

	const manifestOut = {
		name,
		version: pkg.version ?? manifest.version,
		description: pkg.description,
		keywords: ["pi-package", "pi-extension", "pi", ...(pkg.keywords ?? [])],
		license: manifest.license,
		author: manifest.author,
		type: "module",
		engines: { node: ">=22.19" },
		pi,
		files: ["extensions", "src", "skills", "README.md", "LICENSE"].filter((d) => existsSync(join(stage, d))),
		...(pkg.dependencies ? { dependencies: pkg.dependencies } : {}),
		...(pkg.optionalDependencies ? { optionalDependencies: pkg.optionalDependencies } : {}),
		...(pkg.peerDependencies ? { peerDependencies: pkg.peerDependencies } : {}),
		repository: manifest.repository,
		homepage: `${manifest.repository.url.replace(/\.git$/, "").replace("git+", "")}/tree/main/${manifest.repository.directory}#readme`,
	};
	writeFileSync(join(stage, "package.json"), `${JSON.stringify(manifestOut, null, 2)}\n`);

	const total = [...files].length;
	console.log(`  ${name.padEnd(28)} ${String(total).padStart(2)} 个源文件 → ${rel(stage)}`);
	return stage;
}

// ---- 执行 --------------------------------------------------------------------

const selected = manifest.packages.filter((p) => !only.length || only.includes(p.name));
if (!selected.length) {
	console.error(`--only 没匹配到任何包：${only.join(", ")}`);
	process.exit(1);
}

console.log(`scope: ${scope || "(无)"}   输出: ${rel(outDir)}\n`);
const stages = selected.map(buildPackage);

if (command === "pack") {
	for (const stage of stages) {
		console.log(`\n=== ${rel(stage)}`);
		execFileSync("npm", ["pack", "--dry-run"], { cwd: stage, stdio: "inherit" });
	}
} else if (command === "publish") {
	const dry = has("dry-run");
	const otp = flag("otp", "");
	const failed = [];
	for (const stage of stages) {
		const argv = ["publish", "--access", "public"];
		if (dry) argv.push("--dry-run");
		if (otp) argv.push(`--otp=${otp}`);
		console.log(`\n=== ${rel(stage)} : npm ${argv.map((a) => (a.startsWith("--otp=") ? "--otp=<code>" : a)).join(" ")}`);
		try {
			execFileSync("npm", argv, { cwd: stage, stdio: "inherit" });
		} catch {
			// 一个包失败（OTP 过期、名字被占、权限）不该让剩下的停下
			failed.push(manifest.packages.find((p) => rel(stage).endsWith(p.name))?.name ?? rel(stage));
		}
	}
	if (failed.length) {
		console.error(`\n❌ ${failed.length}/${stages.length} 失败：${failed.join(", ")}`);
		console.error(`重试：node scripts/publish-packages.mjs publish --only ${failed.join(",")} --otp <code>`);
		process.exit(1);
	}
	console.log(`\n✅ ${stages.length} 个包已发布`);
} else if (command !== "build") {
	console.error(`未知命令：${command}（可用 build / pack / publish）`);
	process.exit(1);
}
