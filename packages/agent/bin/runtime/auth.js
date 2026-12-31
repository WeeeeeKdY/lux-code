/**
 * lux serve 的授权（P0-05 / TECH §6 / T19）。
 *
 * 现状以前是「零鉴权、只绑 127.0.0.1」—— 不够：任何网页都能对 127.0.0.1:8790 发
 * simple request（text/plain 的 POST 不触发预检），`readBody` 照样 JSON.parse。
 *
 * 这里的三条：
 *   1) 凭证由 **serve 自己签发**（CLI 不自己生成 —— 复用已有 serve 时就不会对不上）：
 *      `POST /auth/bootstrap`（只给本机进程，浏览器带 Origin 的一律拒）→ 一次性启动码
 *      `POST /auth/exchange {code}` → 会话 token（启动码随即作废，不能重复兑换）
 *   2) 浏览器请求（带 Origin / Sec-Fetch-*）必须同源，且读写都要 token；Host 必须是我们自己 —— 防 DNS rebinding。
 *   3) 非浏览器请求（CLI / ACP / TUI / 探针，没有 Origin 头）照旧放行 —— 它们本来就在本机。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";

/** 启动码能活多久：够浏览器打开页面就行。 */
const BOOTSTRAP_TTL_MS = 60_000;
/** 会话 token 活多久。 */
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
/** 最多记这么多个启动码 / token（别无限涨）。 */
const MAX_BOOTSTRAPS = 16;
const MAX_TOKENS = 64;

const newSecret = () => randomBytes(24).toString("hex");

function same(a, b) {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

/**
 * @param {{ host: string, port: number }} options
 */
export function createAuth({ host, port, token }) {
	/**
	 * serve 自己的凭证（**本机通道**）：写进 `serve.json`（0600），CLI / ACP / TUI 读它。
	 * 复用已有 serve 时大家读的是同一份 —— 不再有「CLI 自己生成、跟服务对不上」。
	 * 测试和嵌入场景可以用 `LUX_SERVE_TOKEN` 固定它。
	 */
	const staticToken = token ?? process.env.LUX_SERVE_TOKEN ?? newSecret();
	/** code → 过期时间 */
	const bootstraps = new Map();
	/** token → 过期时间（浏览器兑换出来的） */
	const tokens = new Map();

	const expired = (at) => typeof at === "number" && at <= Date.now();
	const prune = () => {
		for (const [key, at] of bootstraps) if (expired(at)) bootstraps.delete(key);
		for (const [key, at] of tokens) if (expired(at)) tokens.delete(key);
	};

	const allowedHosts = new Set(
		[`${host}:${port}`, `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].map((value) => value.toLowerCase()),
	);
	const allowedOrigins = new Set(
		[...allowedHosts].flatMap((value) => [`http://${value}`, `https://${value}`]),
	);

	return {
		/** 本机客户端的凭证（写进 serve.json 给 CLI / ACP / TUI 用）。 */
		token: staticToken,

		/** 签一个一次性启动码（给 CLI 打开浏览器用的）。 */
		mintBootstrap() {
			prune();
			while (bootstraps.size >= MAX_BOOTSTRAPS) bootstraps.delete(bootstraps.keys().next().value);
			const code = newSecret();
			const expiresAt = Date.now() + BOOTSTRAP_TTL_MS;
			bootstraps.set(code, expiresAt);
			return { code, expiresAt };
		},

		/** 兑换会话 token：启动码一次性，换过就没了。 */
		exchange(code) {
			prune();
			if (typeof code !== "string" || !code) return null;
			let hit = null;
			for (const [key, expiresAt] of bootstraps) {
				if (same(key, code)) {
					hit = key;
					break;
				}
			}
			if (hit === null) return null;
			bootstraps.delete(hit);
			while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value);
			const token = newSecret();
			const expiresAt = Date.now() + TOKEN_TTL_MS;
			tokens.set(token, expiresAt);
			return { token, expiresAt };
		},

		/** 会话 token 还在有效期里吗。 */
		validToken(token) {
			prune();
			if (typeof token !== "string" || !token) return false;
			if (same(staticToken, token)) return true;
			for (const [key, expiresAt] of tokens) {
				if (!expired(expiresAt) && same(key, token)) return true;
			}
			return false;
		},

		/**
		 * 这个请求能放行吗。
		 * @returns {null | { status: number, error: string }} null = 放行
		 */
		check(req, url, { publicAsset = false } = {}) {
			const requestHost = String(req.headers?.host ?? "").toLowerCase();
			if (requestHost && !allowedHosts.has(requestHost)) {
				return { status: 403, error: `Host 不在白名单里：${requestHost}` };
			}
			const origin = req.headers?.origin;
			const fetchSite = req.headers?.["sec-fetch-site"];
			if (fetchSite === "cross-site") return { status: 403, error: "跨站请求" };

			// 来源校验：带 Origin 就必须同源。注意**不能**拿「没有 Origin」当本机进程的凭证 ——
			// 浏览器同源 GET/HEAD 本来就不带 Origin（复审 §5.2「P0-05 授权范围」）。
			if (origin && !allowedOrigins.has(String(origin).toLowerCase())) {
				return { status: 403, error: `Origin 不是同源：${origin}` };
			}
			// 静态资源（页面空壳、JS、CSS）不是数据：Host/Origin 校验做完就放行。
			// 数据接口（/sessions、/activity…）照样要凭证 —— 这里只放文件本身。
			if (publicAsset) return null;
			// 身份认证：除了探活与换 token 这两个口子，**一律**要有效凭证。
			// 浏览器用启动码换出来的 token；本机客户端用 serve.json 里那份（同一份凭证，不是免检）。
			const path = url.pathname;
			if (path === "/health" || path.startsWith("/auth/")) return null;
			const bearer = String(req.headers?.authorization ?? "").replace(/^Bearer\s+/i, "");
			const token = bearer || url.searchParams.get("token") || "";
			if (!this.validToken(token)) {
				return { status: 401, error: "需要授权：本机客户端读 serve.json 的 token，浏览器用启动码换 token" };
			}
			return null;
		},
	};
}
