/**
 * 找到 lux-extensions 的包根 + 里面某个源文件。
 *
 * 为什么要单独一个模块：引擎在 bin/lux.js 里要拿包根去注册，bin/lux-init.js 要拿源文件去跑，
 * 两处都得指向「同一个、已经从 npm 解析好的」位置，不能各写一份相对路径 —— 装到全局以后
 * 相对路径和源码树的形状是不一样的。
 *
 * 解析不到返回 undefined，由调用方决定怎么喊 —— 这里不替它决定，也不吞掉原因。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 按包名解析包根（npm 装出来的目录形状）。@returns {{ root: string } | { error: Error }} */
export function resolvePackage(name) {
	try {
		return { root: dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`))) };
	} catch (error) {
		return { error };
	}
}

/**
 * 必须有的扩展包：记忆 / 守卫 / 统计它们都在这里。
 * @returns {{ root: string } | { error: Error }}
 */
export function resolveExtensionsPackage() {
	return resolvePackage("lux-extensions");
}

/** 可选包：TUI 皮肤（lux-tui）。没装就没有皮肤，其余照常。 */
export const OPTIONAL_PACKAGES = ["lux-tui"];

export function extensionsEntry(root, ...segments) {
	return join(root, ...segments);
}
