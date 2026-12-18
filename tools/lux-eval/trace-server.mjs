#!/usr/bin/env node
/**
 * trace 动态服务：**每次请求现读 traces 目录** —— 新 trace 落盘，页面几秒后就看到，
 * 不用重新生成 HTML。
 *
 *   node trace-server.mjs                              # 127.0.0.1:4173
 *   node trace-server.mjs --port 4173 --token abc123
 *   node trace-server.mjs --root ~/IdeaProjects/lux-eval/traces --root ~/.lux/agent/traces
 *   node trace-server.mjs --allow-tailnet              # 允许 tailscale serve 过来的 tailnet 身份
 *
 * 接口：
 *   GET  /                  页面（前端 fetch 数据；时间线 + A/B 对齐对比，每 5s 轮询列表）
 *   GET  /api/traces        列表（只读 trace.json，便宜）
 *   GET  /api/traces/:id    详情（trace.json + session.jsonl → steps/parts）
 *   POST /trace             上传 trace：NDJSON，首行 manifest（type:"trace"）+ 后面是会话原文
 *   GET  /api/health        健康检查
 *
 * 鉴权（默认就要）：直连 loopback（没有 x-forwarded-for / tailscale-user-login 头）直接放行；
 * 其它一律要 token（`?token=` 或 `Authorization: Bearer`）。`--allow-tailnet` 时，
 * tailscale serve 带过来的 `Tailscale-User-Login` 头也认（说明是你 tailnet 的人）。
 * 没给 --token 时启动随机生成一个并打印出来。
 *
 * 外网看：`tailscale serve --bg 4173` → https://<host>.<tailnet>.ts.net/?token=...
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTrace } from "./trace-store.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
	const out = {
		port: 4173,
		host: "127.0.0.1",
		roots: [join(here, "traces"), join(homedir(), ".lux", "agent", "traces")],
		uploadRoot: join(here, "traces"),
		token: process.env.LUX_TRACE_TOKEN ?? "",
		allowTailnet: false,
		maxChars: 2000,
		maxEntries: 3000,
	};
	const roots = [];
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--port") out.port = Number(argv[++i]) || out.port;
		else if (a === "--host") out.host = argv[++i];
		else if (a === "--root") roots.push(argv[++i]);
		else if (a === "--upload-root") out.uploadRoot = argv[++i];
		else if (a === "--token") out.token = argv[++i];
		else if (a === "--allow-tailnet") out.allowTailnet = true;
		else if (a === "--max-chars") out.maxChars = Number(argv[++i]) || out.maxChars;
		else if (a === "--max-entries") out.maxEntries = Number(argv[++i]) || out.maxEntries;
	}
	if (roots.length) { out.roots = roots; out.uploadRoot = roots[0]; }
	return out;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.token) opts.token = randomBytes(12).toString("hex");

const isLoopback = (addr) => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";

/** 直连 loopback = 本机自己敲的；带代理头（tailscale serve 会加）就不算直连。 */
function isDirectLoopback(req) {
	if (!isLoopback(req.socket.remoteAddress ?? "")) return false;
	if (req.headers["x-forwarded-for"]) return false;
	if (req.headers["tailscale-user-login"]) return false;
	return true;
}

function hasToken(url, req) {
	const fromQuery = url.searchParams.get("token");
	if (fromQuery && fromQuery === opts.token) return true;
	const auth = String(req.headers.authorization ?? "");
	if (auth.startsWith("Bearer ") && auth.slice(7).trim() === opts.token) return true;
	return false;
}

function authorized(url, req) {
	if (isDirectLoopback(req)) return true;
	if (hasToken(url, req)) return true;
	if (opts.allowTailnet && req.headers["tailscale-user-login"]) return true;
	return false;
}

/** 扫所有 root 的 trace.json，读出 manifest（不读 session.jsonl —— 列表要便宜）。 */
function listTraces() {
	const out = [];
	const seen = new Set();
	for (const root of opts.roots) {
		let days = [];
		try { days = readdirSync(root).sort().reverse(); } catch { continue; }
		for (const day of days) {
			let ids = [];
			try { ids = readdirSync(join(root, day)); } catch { continue; }
			for (const id of ids) {
				const f = join(root, day, id, "trace.json");
				if (!existsSync(f)) continue;
				let t;
				try { t = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
				const traceId = t.traceId ?? t.sessionId ?? id;
				if (seen.has(traceId)) continue;
				seen.add(traceId);
				out.push({
					id: traceId,
					sessionId: t.sessionId,
					model: t.model,
					provider: t.provider,
					cwd: t.cwd,
					startedAt: t.startedAt,
					updatedAt: t.updatedAt,
					entries: t.entries,
					toolCalls: t.toolCalls,
					toolErrors: t.toolErrors,
					usage: t.usage,
					wallMs: t.wallMs,
					skipped: (t.entries ?? 0) > opts.maxEntries,
					file: f,
				});
			}
		}
	}
	out.sort((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")));
	return out;
}

function findTrace(id) {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
	for (const root of opts.roots) {
		let days = [];
		try { days = readdirSync(root); } catch { continue; }
		for (const day of days) {
			const f = join(root, day, id, "trace.json");
			if (existsSync(f)) return f;
		}
	}
	return null;
}

/** 收上传：NDJSON，首行 manifest（type:"trace"），后面是会话原文。 */
function handleUpload(body) {
	const lines = body.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0) return { status: 400, json: { error: "empty body" } };
	let manifest;
	try { manifest = JSON.parse(lines[0]); } catch { return { status: 400, json: { error: "first line is not JSON" } }; }
	if (manifest?.type !== "trace" || !manifest?.sessionId) {
		return { status: 400, json: { error: "first line must be a trace manifest with a sessionId" } };
	}
	const id = String(manifest.sessionId);
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return { status: 400, json: { error: "bad sessionId" } };

	const fromFile = String(manifest.sessionFile ?? "").split("/").pop()?.match(/^(\d{4}-\d{2}-\d{2})T/)?.[1];
	const day = fromFile ?? String(manifest.startedAt ?? "").slice(0, 10) ?? new Date().toISOString().slice(0, 10);
	const dir = join(opts.uploadRoot, day, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "trace.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	writeFileSync(join(dir, "session.jsonl"), `${lines.slice(1).join("\n")}\n`);
	return { status: 201, json: { ok: true, id, dir } };
}

function send(res, status, body, type = "application/json; charset=utf-8") {
	res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
	res.end(body);
}

const server = createServer((req, res) => {
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
	const path = url.pathname;

	if (path === "/api/health") return send(res, 200, JSON.stringify({ ok: true, roots: opts.roots, traces: listTraces().length }));
	if (!authorized(url, req)) {
		return send(res, 401, JSON.stringify({ error: "unauthorized: 需要 ?token= 或 Authorization: Bearer" }));
	}

	if (path === "/") return send(res, 200, PAGE, "text/html; charset=utf-8");

	if (path === "/api/traces") {
		const list = listTraces().map(({ file, ...rest }) => rest);
		return send(res, 200, JSON.stringify({ traces: list }));
	}

	const m = /^\/api\/traces\/([A-Za-z0-9._-]+)$/.exec(path);
	if (m) {
		const f = findTrace(m[1]);
		if (!f) return send(res, 404, JSON.stringify({ error: "no such trace" }));
		try {
			return send(res, 200, JSON.stringify(loadTrace(f, opts.maxChars)));
		} catch (error) {
			return send(res, 500, JSON.stringify({ error: String(error?.message ?? error) }));
		}
	}

	if (path === "/trace" && req.method === "POST") {
		let body = "";
		req.on("data", (c) => { body += c.toString("utf8"); if (body.length > 64 * 1024 * 1024) req.destroy(); });
		req.on("end", () => {
			const r = handleUpload(body);
			send(res, r.status, JSON.stringify(r.json));
		});
		return;
	}

	return send(res, 404, JSON.stringify({ error: "not found" }));
});

const PAGE = `<!doctype html>
<html lang="zh"><meta charset="utf-8"><title>lux trace</title>
<style>
:root{--bg:#0f1115;--panel:#171a21;--line:#2a2f3a;--fg:#e6e8ec;--dim:#8b93a1;--acc:#e8a33d;--ok:#4caf50;--err:#ef5350;--tool:#7e9cff}
*{box-sizing:border-box}body{margin:0;font:13px/1.5 -apple-system,"PingFang SC",sans-serif;background:var(--bg);color:var(--fg)}
#wrap{display:flex;height:100vh}
#side{width:330px;overflow:auto;border-right:1px solid var(--line);padding:8px}
#main{flex:1;overflow:auto;padding:12px 16px}
.t{padding:6px 8px;border-radius:6px;cursor:pointer;border:1px solid transparent}
.t:hover{background:var(--panel)}.t.on{background:var(--panel);border-color:var(--acc)}
.t .l1{font-weight:600}.t .l2{color:var(--dim);font-size:12px}
.cards{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0 14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 10px}
.card b{display:block;font-size:15px}.card span{color:var(--dim);font-size:11px}
.step{border-left:3px solid var(--line);margin:0 0 8px;padding:4px 10px;background:var(--panel);border-radius:0 6px 6px 0;cursor:pointer}
.step.assistant{border-color:var(--tool)}.step.tool{border-color:var(--acc)}.step.result{border-color:var(--ok)}.step.result.err{border-color:var(--err)}
.step .hd{display:flex;gap:10px;color:var(--dim);font-size:12px}
.step .hd b{color:var(--fg)}
pre{white-space:pre-wrap;word-break:break-word;background:#0b0d12;border:1px solid var(--line);border-radius:6px;padding:8px;max-height:340px;overflow:auto;margin:6px 0}
.think{color:var(--dim);font-style:italic}
.cmp{display:flex;gap:12px}.cmp>div{flex:1;min-width:0}
.row{border-left:3px solid var(--line);padding:3px 8px;margin:3px 0;background:var(--panel);border-radius:0 4px 4px 0;font-size:12px;cursor:pointer}
.row.diff{outline:1px solid var(--err);background:#2a1618}
.row.empty{opacity:.35}
select{background:var(--panel);color:var(--fg);border:1px solid var(--line);border-radius:4px;padding:3px}
h3{margin:14px 0 6px;font-size:13px;color:var(--dim);font-weight:600}
button{background:var(--panel);color:var(--fg);border:1px solid var(--line);border-radius:4px;padding:3px 8px;cursor:pointer}
</style>
<div id="wrap"><div id="side"></div><div id="main"></div></div>
<script>
var qs = new URLSearchParams(location.search).get('token') || '';
var TOKEN = qs || (function(){ try { return localStorage.getItem('luxTraceToken') || ''; } catch(e) { return ''; } })();
if (qs) { try { localStorage.setItem('luxTraceToken', qs); } catch(e) {} }
function api(p){ var sep = p.indexOf('?') >= 0 ? '&' : '?'; return fetch(p + (TOKEN ? sep + 'token=' + encodeURIComponent(TOKEN) : ''), { headers: TOKEN ? { authorization: 'Bearer ' + TOKEN } : {} }).then(function(r){ if(r.status === 401) throw new Error('401 需要 token：地址后面加 ?token=<启动时打印的 token>（带一次就会记住）'); if(!r.ok) throw new Error(r.status + ' ' + r.statusText); return r.json(); }); }
function $(t,c){ var e = document.createElement(t); if(c) e.className = c; return e; }
function fmtMs(m){ return m == null ? '-' : (m >= 1000 ? (m/1000).toFixed(1) + 's' : m + 'ms'); }
function short(p){ return (p||'').split('/').filter(Boolean).slice(-2).join('/'); }
var list = [], cur = null, detail = null, cmpA = '', cmpB = '', detailA = null, detailB = null;

function sideList(){
  var s = document.getElementById('side'); s.innerHTML = '';
  var h = $('div'); h.innerHTML = '<b>trace ' + list.length + '</b> <button onclick="refresh()">刷新</button>'; h.style.margin='4px 4px 8px';
  s.appendChild(h);
  list.forEach(function(t){
    var d = $('div', 't' + (cur === t.id ? ' on' : ''));
    d.innerHTML = '<div class="l1">' + (t.startedAt||'').slice(5,16).replace('T',' ') + ' · ' + (t.model||'?') + '</div><div class="l2">' + short(t.cwd) + ' · ' + (t.entries||0) + ' 条 · ' + (t.toolCalls||0) + ' 工具 · ' + fmtMs(t.wallMs) + (t.skipped ? ' · 太大' : '') + '</div>';
    d.onclick = function(){ cur = t.id; loadDetail(); };
    s.appendChild(d);
  });
}

function stepCard(s){
  var d = $('div', 'step ' + s.kind + (s.isError ? ' err' : ''));
  var bits = ['<b>' + s.kind + (s.tool ? ' · ' + s.tool : '') + '</b>'];
  if (s.durationMs != null) bits.push(fmtMs(s.durationMs));
  if (s.chars != null) bits.push(s.chars + ' chars');
  if (s.isError) bits.push('<b style="color:#ef5350">ERROR</b>');
  if (s.stopReason) bits.push(s.stopReason);
  d.innerHTML = '<div class="hd">' + bits.join(' · ') + '</div>';
  var body = $('div'); body.style.display = 'none';
  (s.parts||[]).forEach(function(p){
    var e = $('pre', p.kind === 'thinking' ? 'think' : '');
    e.textContent = p.kind === 'toolCall' ? (p.name + ' ' + (typeof p.args === 'string' ? p.args : JSON.stringify(p.args, null, 2))) : (p.text || '');
    body.appendChild(e);
  });
  if (!(s.parts||[]).length) { var e = $('pre'); e.textContent = '(没有内容)'; body.appendChild(e); }
  d.appendChild(body);
  d.onclick = function(){ body.style.display = body.style.display === 'none' ? 'block' : 'none'; };
  return d;
}

function pickBar(){
  var pick = $('div'); pick.style.marginBottom = '8px';
  var mk = function(tag, val, set){ var s = document.createElement('select'); s.innerHTML = '<option value="">— '</option>' + list.map(function(t){ return '<option value="' + t.id + '">' + t.id.slice(0,8) + ' ' + (t.model||'') + ' ' + (t.startedAt||'').slice(5,16) + '</option>'; }).join(''); s.value = val; s.onchange = function(){ set(s.value); }; pick.appendChild(document.createTextNode(' ' + tag + ' ')); pick.appendChild(s); return s; };
  var a = mk('对比 A', cmpA, function(v){ cmpA = v; loadCompare(); });
  var b = mk('对比 B', cmpB, function(v){ cmpB = v; loadCompare(); });
  return pick;
}

function loadDetail(){
  if (!cur) return;
  api('/api/traces/' + encodeURIComponent(cur)).then(function(d){ detail = d; render(); }).catch(function(e){ detail = null; render(); });
}
function loadCompare(){
  var want = [];
  if (cmpA && !detailA) want.push(api('/api/traces/' + encodeURIComponent(cmpA)).then(function(d){ detailA = d; }));
  if (cmpB && !detailB) want.push(api('/api/traces/' + encodeURIComponent(cmpB)).then(function(d){ detailB = d; }));
  Promise.all(want).then(function(){ render(); }, function(){ render(); });
}

function renderDetail(){
  var m = document.getElementById('main'); m.innerHTML = '';
  m.appendChild(pickBar());
  if (!detail) { var p = $('p'); p.textContent = cur ? '加载中…' : '左边选一条 trace。'; m.appendChild(p); return; }
  var t = detail, cards = $('div', 'cards');
  var add = function(k,v){ var c = $('div','card'); c.innerHTML = '<b>' + v + '</b><span>' + k + '</span>'; cards.appendChild(c); };
  add('步数', t.steps.length); add('工具调用', t.toolCalls); add('报错', t.toolErrors);
  add('总耗时', fmtMs(t.wallMs)); add('模型耗时', fmtMs(t.modelMs)); add('工具耗时', fmtMs(t.toolMs));
  add('out token', (t.usage||{}).output || 0); add('cost', '$' + ((t.usage||{}).cost || 0).toFixed(4));
  m.appendChild(cards);
  var h = $('div'); h.textContent = t.id + '  ·  ' + t.cwd + '  ·  ' + (t.provider||'') + '/' + (t.model||''); h.style.color = '#8b93a1';
  m.appendChild(h);
  var h3 = $('h3'); h3.textContent = '时间线'; m.appendChild(h3);
  t.steps.forEach(function(s){ m.appendChild(stepCard(s)); });
}

function renderCompare(){
  var m = document.getElementById('main'); m.innerHTML = '';
  m.appendChild(pickBar());
  if (!detailA || !detailB) { var p = $('p'); p.textContent = '上面选 A 和 B 两条 trace 做对齐比较'; m.appendChild(p); return; }
  var box = $('div', 'cmp');
  function col(t, other){
    var c = $('div');
    var hd = $('div'); hd.innerHTML = '<b>' + t.id.slice(0,8) + '</b> · ' + t.model + ' · ' + t.steps.length + ' 步 · ' + fmtMs(t.wallMs); c.appendChild(hd);
    var n = Math.max(t.steps.length, other.steps.length);
    for (var i = 0; i < n; i++){
      var s = t.steps[i], o = other.steps[i];
      var diff = !s || !o || s.kind !== o.kind || (s.tool||'') !== (o.tool||'') || Boolean(s.isError) !== Boolean(o.isError);
      var r = $('div', 'row' + (diff ? ' diff' : '') + (s ? '' : ' empty'));
      r.textContent = s ? (i + ' ' + s.kind + (s.tool ? '·' + s.tool : '') + ' ' + fmtMs(s.durationMs) + (s.isError ? ' ERR' : '')) : '(无)';
      if (s) (function(ss){ r.onclick = function(){ m.innerHTML = ''; m.appendChild(stepCard(ss)); }; })(s);
      c.appendChild(r);
    }
    return c;
  }
  box.appendChild(col(detailA, detailB)); box.appendChild(col(detailB, detailA));
  m.appendChild(box);
}

function render(){
  sideList();
  if (cmpA && cmpB && cmpA !== cmpB) renderCompare(); else renderDetail();
}

function refresh(){
  api('/api/traces').then(function(d){
    list = d.traces || [];
    if (!cur && list.length) cur = list[0].id;
    if (cur) {
      var meta = list.filter(function(x){ return x.id === cur; })[0];
      if (!detail || (meta && detail.updatedAtSecond !== meta.updatedAt)) { /* 细节：下面按 updatedAt 对比 */ }
    }
    var sel = list.filter(function(x){ return x.id === cur; })[0];
    if (sel && (!detail || detail.__at !== sel.updatedAt || detail.__entries !== sel.entries)) {
      api('/api/traces/' + encodeURIComponent(cur)).then(function(dd){ detail = dd; detail.__at = sel.updatedAt; detail.__entries = sel.entries; render(); }, function(){ render(); });
    } else {
      render();
    }
  }).catch(function(err){ var m = document.getElementById('main'); if (m && !list.length) { m.innerHTML = ''; var p = document.createElement('p'); p.textContent = String(err && err.message || err); m.appendChild(p); } });
}

refresh();
setInterval(refresh, 5000);
</script></html>`;

server.listen(opts.port, opts.host, () => {
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : opts.port;
	console.log(`trace 服务已启动: http://${opts.host}:${port}/`);
	console.log(`  根目录: ${opts.roots.join(", ")}`);
	if (opts.token) console.log(`  token: ${opts.token}    外网/非 loopback 访问要带 ?token=<token>`);
	console.log(`  上传: LUX_TRACE_ENDPOINT=http://${opts.host}:${port}/trace  LUX_TRACE_TOKEN=${opts.token}`);
	console.log(`  外网(私有): tailscale serve --bg ${port}   → https://<host>.<tailnet>.ts.net/?token=<token>`);
});
