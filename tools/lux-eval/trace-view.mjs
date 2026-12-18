#!/usr/bin/env node
/**
 * trace 查看器：把 `~/.lux/agent/traces/**` 生成**一个 HTML 文件**，双击就能看。
 *
 *   node trace-view.mjs                     # 读 ~/.lux/agent/traces，写 trace-report.html
 *   node trace-view.mjs --root <dir> --out <file> --limit 30 --max-chars 2000
 *
 * 页面里：
 *   - 左边：trace 列表（时间 / 模型 / cwd / 步数 / 工具调用 / 耗时），点一个看详情
 *   - 右边：时间线 —— assistant（文本 + 工具调用参数）、tool、result（输出，报错标红），
 *           每步带耗时 / 字符数；每一步可以展开看内容
 *   - 顶部：两个下拉选 A/B 对比 —— 按步对齐，第一处不一致（kind/tool 不同、或一侧报错）
 *           高亮出来。就是「同一道题，A 做对 B 做错，看第一步分叉」。
 *
 * 只做静态文件（无服务器、无依赖）。数据整包内嵌在 HTML 里，所以能直接发给别人看。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clip, indexEntries, renderParts, loadTrace, findTraceFiles, safeReaddir, isDir } from "./trace-store.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
	const out = {
		root: join(homedir(), ".lux", "agent", "traces"),
		out: join(here, "trace-report.html"),
		limit: 30,
		maxChars: 2000,
		maxEntries: 3000,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--root") out.root = argv[++i];
		else if (a === "--out") out.out = argv[++i];
		else if (a === "--limit") out.limit = Number(argv[++i]) || out.limit;
		else if (a === "--max-chars") out.maxChars = Number(argv[++i]) || out.maxChars;
		else if (a === "--max-entries") out.maxEntries = Number(argv[++i]) || out.maxEntries;
	}
	return out;
}


function main() {
	const opts = parseArgs(process.argv.slice(2));
	const files = findTraceFiles(opts.root);
	const traces = [];
	const skipped = [];
	for (const f of files) {
		let t;
		try { t = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
		if ((t.entries ?? 0) > opts.maxEntries) { skipped.push({ id: t.traceId ?? t.sessionId, entries: t.entries, file: f }); continue; }
		try { traces.push(loadTrace(f, opts.maxChars)); } catch { /* 跳过坏的 */ }
	}
	traces.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
	const shown = traces.slice(0, opts.limit);

	const html = renderHtml({ traces: shown, skipped, total: traces.length, root: opts.root });
	writeFileSync(opts.out, html);
	console.log(`traces: ${files.length} 个，进报告 ${shown.length} 个，跳过 ${skipped.length} 个（太大）`);
	console.log(`已写入 ${opts.out}`);
}

function renderHtml({ traces, skipped, total, root }) {
	const data = JSON.stringify({ traces, skipped, total, root }).replace(/</g, "\\u003c");
	return `<!doctype html>
<html lang="zh"><meta charset="utf-8"><title>lux trace 查看器</title>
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
</style>
<div id="wrap"><div id="side"></div><div id="main"></div></div>
<script id="data" type="application/json">${data}</script>
<script>
const D = JSON.parse(document.getElementById('data').textContent);
const $ = (t, c) => { const e = document.createElement(t); if (c) e.className = c; return e; };
const fmtMs = (m) => m == null ? '-' : (m >= 1000 ? (m/1000).toFixed(1) + 's' : m + 'ms');
const short = (p) => (p || '').split('/').filter(Boolean).slice(-2).join('/');
let cur = null, cmpA = '', cmpB = '';

function sideList() {
  const s = document.getElementById('side'); s.innerHTML = '';
  for (const t of D.traces) {
    const d = $('div', 't' + (cur === t.id ? ' on' : ''));
    d.innerHTML = '<div class="l1">' + (t.startedAt || '').slice(5, 16).replace('T', ' ') + ' · ' + (t.model || '?') + '</div>' +
      '<div class="l2">' + short(t.cwd) + ' · ' + t.steps.length + ' 步 · ' + t.toolCalls + ' 工具 · ' + fmtMs(t.wallMs) + '</div>';
    d.onclick = () => { cur = t.id; cmpA = t.id; render(); };
    s.appendChild(d);
  }
}

function stepCard(s) {
  const d = $('div', 'step ' + s.kind + (s.isError ? ' err' : ''));
  const bits = ['<b>' + s.kind + (s.tool ? ' · ' + s.tool : '') + '</b>'];
  if (s.durationMs != null) bits.push(fmtMs(s.durationMs));
  if (s.chars != null) bits.push(s.chars + ' chars');
  if (s.isError) bits.push('<b style="color:#ef5350">ERROR</b>');
  if (s.stopReason) bits.push(s.stopReason);
  d.innerHTML = '<div class="hd">' + bits.join(' · ') + '</div>';
  const body = $('div'); body.style.display = 'none';
  for (const p of s.parts || []) {
    if (p.kind === 'text') { const e = $('pre'); e.textContent = p.text || ''; body.appendChild(e); }
    else if (p.kind === 'thinking') { const e = $('pre', 'think'); e.textContent = p.text || ''; body.appendChild(e); }
    else if (p.kind === 'toolCall') { const e = $('pre'); e.textContent = p.name + ' ' + (typeof p.args === 'string' ? p.args : JSON.stringify(p.args, null, 2)); body.appendChild(e); }
    else { const e = $('pre'); e.textContent = p.text || ''; body.appendChild(e); }
  }
  if (!(s.parts || []).length) { const e = $('pre'); e.textContent = '(没有内容)'; body.appendChild(e); }
  d.appendChild(body);
  d.onclick = () => { body.style.display = body.style.display === 'none' ? 'block' : 'none'; };
  return d;
}

function detail(t) {
  const m = document.getElementById('main'); m.innerHTML = '';
  const cards = $('div', 'cards');
  const add = (k, v) => { const c = $('div', 'card'); c.innerHTML = '<b>' + v + '</b><span>' + k + '</span>'; cards.appendChild(c); };
  add('步数', t.steps.length); add('工具调用', t.toolCalls); add('报错', t.toolErrors);
  add('总耗时', fmtMs(t.wallMs)); add('模型耗时', fmtMs(t.modelMs)); add('工具耗时', fmtMs(t.toolMs));
  add('out token', t.usage?.output ?? 0); add('cost', '$' + (t.usage?.cost ?? 0).toFixed(4));
  m.appendChild(cards);
  const h = $('div'); h.textContent = t.id + '  ·  ' + t.cwd + '  ·  ' + (t.provider || '') + '/' + (t.model || ''); h.style.color = '#8b93a1';
  m.appendChild(h);
  m.appendChild($('h3')).textContent = '时间线';
  for (const s of t.steps) m.appendChild(stepCard(s));
}

function compare() {
  const m = document.getElementById('main'); m.innerHTML = '';
  const pick = $('div');
  const mk = (tag, val, set) => { const s = document.createElement('select'); s.innerHTML = '<option value="">— 选一个 —</option>' + D.traces.map(t => '<option value="' + t.id + '">' + t.id.slice(0, 8) + ' ' + t.model + ' ' + (t.startedAt||'').slice(5,16) + '</option>').join(''); s.value = val; s.onchange = () => { set(s.value); render(); }; pick.appendChild(document.createTextNode(tag + ' ')); pick.appendChild(s); };
  mk('A', cmpA, v => { cmpA = v; }); mk('B', cmpB, v => { cmpB = v; });
  m.appendChild(pick);
  const a = D.traces.find(t => t.id === cmpA), b = D.traces.find(t => t.id === cmpB);
  if (!a || !b) { const p = $('p'); p.textContent = '上面选 A / B 两条 trace 做对齐比较'; m.appendChild(p); return; }
  const box = $('div', 'cmp');
  const col = (t, other) => {
    const c = $('div');
    const hd = $('div'); hd.innerHTML = '<b>' + t.id.slice(0,8) + '</b> · ' + t.model + ' · ' + t.steps.length + ' 步 · ' + fmtMs(t.wallMs); c.appendChild(hd);
    const n = Math.max(t.steps.length, other.steps.length);
    for (let i = 0; i < n; i++) {
      const s = t.steps[i], o = other.steps[i];
      const diff = !s || !o || s.kind !== o.kind || (s.tool || '') !== (o.tool || '') || Boolean(s.isError) !== Boolean(o.isError);
      const r = $('div', 'row' + (diff ? ' diff' : '') + (s ? '' : ' empty'));
      r.textContent = s ? (i + ' ' + s.kind + (s.tool ? '·' + s.tool : '') + ' ' + fmtMs(s.durationMs) + (s.isError ? ' ERR' : '')) : '(无)';
      if (s) r.onclick = () => { m.innerHTML = ''; m.appendChild(stepCard(s)); };
      c.appendChild(r);
    }
    return c;
  };
  box.appendChild(col(a, b)); box.appendChild(col(b, a));
  m.appendChild(box);
}

function render() {
  sideList();
  const pick = $('div'); pick.style.marginBottom = '8px';
  const mk = (tag, val, set) => { const s = document.createElement('select'); s.innerHTML = '<option value="">— 选一个 —</option>' + D.traces.map(t => '<option value="' + t.id + '">' + t.id.slice(0,8) + ' ' + (t.startedAt||'').slice(5,16) + '</option>').join(''); s.value = val; s.onchange = () => { set(s.value); render(); }; pick.appendChild(document.createTextNode(' ' + tag + ' ')); pick.appendChild(s); };
  mk('对比 A', cmpA, v => { cmpA = v; }); mk('对比 B', cmpB, v => { cmpB = v; });
  if (cmpA && cmpB && cmpA !== cmpB) { compare(); return; }
  const t = D.traces.find(x => x.id === cur);
  if (t) { detail(t); } else { const m = document.getElementById('main'); m.innerHTML = ''; m.appendChild(pick); const p = $('p'); p.textContent = '左边选一条 trace，或上下选 A/B 做对比。共 ' + D.total + ' 条，跳过 ' + D.skipped.length + ' 条（太大）。'; m.appendChild(p); return; }
  document.getElementById('main').insertBefore(pick, document.getElementById('main').firstChild);
}
render();
</script>
</html>`;
}

main();
