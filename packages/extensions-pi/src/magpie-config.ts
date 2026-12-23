/**
 * magpie 网关的连接配置：`<agentDir>/magpie.json`。
 *
 * 以前只有环境变量（`MAGPIE_BASE_URL` / `MAGPIE_API_KEY`）一个入口 —— 等于只有能在
 * 启动引擎**之前**设好环境变量的人才配得上。现在跟 `guard.json` / `memory.json` 一个
 * 路数：改一个 JSON 文件就行，或者用 `/magpie` 命令改。
 *
 * 优先级（高 → 低）：环境变量 → `magpie.json` → 默认值。
 *   - `baseUrl` 默认 `http://127.0.0.1:3425/v1`（magpie 网关的本地地址）
 *   - `apiKey`  本地网关不校验，给个占位就行
 *   - `models`  写了就只暴露这些模型（`auto/*` 这种带 `*` 的按前缀匹配）；不写 = 全暴露
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir } from "./agent-dir.ts";

export const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
export const DEFAULT_API_KEY = "magpie";

export interface MagpieConfig {
	baseUrl: string;
	apiKey: string;
	/** 只暴露这些模型（精确 id，或 `前缀*`）；空 = 全部 */
	models: string[];
}

export function magpieConfigPath(dir = agentDir()): string {
	return join(dir, "magpie.json");
}

function pickString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

function pickList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const list = value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
	return list;
}

/** 归一化：坏值退回默认，不抛（一个笔误不该让 provider 整个挂掉）。 */
export function normalizeMagpieConfig(
	raw: { baseUrl?: unknown; apiKey?: unknown; models?: unknown } = {},
	env: Record<string, string | undefined> = process.env,
): MagpieConfig {
	return {
		baseUrl: pickString(env.MAGPIE_BASE_URL) ?? pickString(raw.baseUrl) ?? DEFAULT_BASE_URL,
		apiKey: pickString(env.MAGPIE_API_KEY) ?? pickString(raw.apiKey) ?? DEFAULT_API_KEY,
		models: pickList(raw.models) ?? [],
	};
}

export function loadMagpieConfig(dir = agentDir()): MagpieConfig {
	let raw: Record<string, unknown> = {};
	const path = magpieConfigPath(dir);
	try {
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf-8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				raw = parsed as Record<string, unknown>;
			}
		}
	} catch {
		/* 配置写坏了当没配：默认值照样能连本机网关 */
	}
	return normalizeMagpieConfig(raw);
}

/** 合并式回写（只改给出的字段；其它保留盘上原值）。 */
export function writeMagpieConfig(patch: Partial<MagpieConfig>, dir = agentDir()): MagpieConfig {
	const path = magpieConfigPath(dir);
	let current: Record<string, unknown> = {};
	try {
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf-8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				current = parsed as Record<string, unknown>;
			}
		}
	} catch {
		current = {};
	}
	const next = {
		...current,
		...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
		...(patch.apiKey !== undefined ? { apiKey: patch.apiKey } : {}),
		...(patch.models !== undefined ? { models: patch.models } : {}),
	};
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
	return loadMagpieConfig(dir);
}

/** 一个模式是否命中模型 id：`auto/*` 按前缀，其余精确匹配。 */
function matchesPattern(id: string, pattern: string): boolean {
	if (pattern.endsWith("*")) return id.startsWith(pattern.slice(0, -1));
	return id === pattern;
}

/**
 * 按 `models` 白名单过滤（空名单 = 全要）。
 *
 * 为什么要有：magpie 网关上一个路由组能挂几十个模型，模型选择器里全塞进去没法挑。
 */
export function filterMagpieModels<T extends { id: string }>(models: T[], patterns: readonly string[]): T[] {
	if (patterns.length === 0) return models;
	return models.filter((model) => patterns.some((pattern) => matchesPattern(model.id, pattern)));
}
