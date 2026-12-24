#!/usr/bin/env node
// 渠道进度实时面板：读取 verification / channel-matrix / channel-task-progress，
// 文档变化时通过 SSE 通知页面，页面无需刷新即可看到最新状态。
// 用法：
//   node scripts/channel-progress.mjs [--port 8795] [--host 127.0.0.1]
//   node scripts/channel-progress.mjs --once [--out output/channel-progress.html]
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DOCS = join(ROOT, 'docs');
const FILES = {
  verification: join(DOCS, 'verification.md'),
  matrix: join(DOCS, 'channel-matrix.md'),
  panel: join(DOCS, 'channel-task-progress.md'),
  runtime: join(DOCS, 'runtime-tests.md'),
};

function parseArgs(argv) {
  const options = { port: 8795, host: '127.0.0.1', once: false, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--once') options.once = true;
    else if (arg === '--port') {
      options.port = Number(argv[index + 1]);
      index += 1;
    } else if (arg === '--host') {
      options.host = argv[index + 1];
      index += 1;
    } else if (arg === '--out') {
      options.out = argv[index + 1];
      index += 1;
    }
  }
  return options;
}

function read(path) {
  return readFileSync(path, 'utf8');
}

function sliceSection(text, start, end) {
  const startIndex = text.indexOf(start);
  if (startIndex < 0) throw new Error(`文档缺少章节：${start}`);
  const rest = text.slice(startIndex + start.length);
  const endIndex = rest.indexOf(end);
  return endIndex >= 0 ? rest.slice(0, endIndex) : rest;
}

function splitRow(line) {
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

function clean(value) {
  return String(value ?? '').replace(/\*\*/g, '').replace(/`/g, '').trim();
}

function idOf(cells) {
  const match = clean(cells[1] ?? '').match(/^([a-z][a-z0-9_]*)$/);
  return match?.[1] ?? null;
}

function levelOf(cells) {
  return cells.map(clean).find((value) => /^L[0-4]$/.test(value)) ?? null;
}

function dataRows(block) {
  return block.split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/.test(line))
    .map(splitRow);
}

function parseVerification() {
  const block = sliceSection(read(FILES.verification), '## 逐渠道', '## 统计');
  const rows = new Map();
  for (const cells of dataRows(block)) {
    const id = idOf(cells);
    if (!id) continue;
    rows.set(id, {
      id,
      name: clean(cells[2] ?? id),
      way: clean(cells[3] ?? ''),
      status: clean(cells[4] ?? ''),
      level: levelOf(cells) ?? 'L0',
      evidence: clean(cells[6] ?? ''),
    });
  }
  return rows;
}

function parseMatrix() {
  const block = sliceSection(read(FILES.matrix), '| # | id | 平台', '## 统计');
  const rows = new Map();
  for (const cells of dataRows(block)) {
    const id = idOf(cells);
    if (!id) continue;
    rows.set(id, {
      platform: clean(cells[2] ?? ''),
      way: clean(cells[3] ?? ''),
      status: clean(cells[4] ?? ''),
      risk: clean(cells[5] ?? ''),
      source: clean(cells[6] ?? ''),
      note: clean(cells[7] ?? ''),
    });
  }
  return rows;
}

function parsePanel() {
  const block = sliceSection(read(FILES.panel), '## 1. 逐渠道面板', '## 2. 阻塞清单');
  const rows = new Map();
  for (const cells of dataRows(block)) {
    const id = idOf(cells);
    if (!id) continue;
    rows.set(id, {
      method: clean(cells[2] ?? ''),
      source: clean(cells[3] ?? ''),
      progress: clean(cells[4] ?? ''),
      status: clean(cells[5] ?? ''),
      problem: clean(cells[6] ?? ''),
      next: clean(cells[7] ?? ''),
      evidence: clean(cells[8] ?? ''),
    });
  }
  return rows;
}

// 本轮真实收发测试结果（docs/runtime-tests.md），由测试过程实时更新。
function parseRuntime() {
  let text = '';
  try {
    text = read(FILES.runtime);
  } catch {
    return new Map();
  }
  const block = sliceSection(text, '## 本轮测试', '## 说明');
  const rows = new Map();
  for (const cells of dataRows(block)) {
    const id = idOf(cells);
    if (!id) continue;
    rows.set(id, {
      inbound: clean(cells[2] ?? ''),
      outbound: clean(cells[3] ?? ''),
      at: clean(cells[4] ?? ''),
      note: clean(cells[5] ?? ''),
    });
  }
  return rows;
}

function statusKeyOf(status, level) {
  if (status.startsWith('✅')) return 'real';
  if (status.startsWith('🟢')) return 'generic';
  if (status.startsWith('🟡')) return 'ready';
  if (status.startsWith('⏳')) return 'planned';
  if (status.startsWith('⛔')) return 'unavailable';
  if (level === 'L4') return 'real';
  if (level === 'L0') return 'planned';
  return 'ready';
}

function buildReport() {
  const generatedAt = new Date().toISOString();
  try {
    const verification = parseVerification();
    const matrix = parseMatrix();
    const panel = parsePanel();
    const runtime = parseRuntime();
    const channels = [];

    for (const [id, entry] of verification) {
      const matrixRow = matrix.get(id) ?? {};
      const panelRow = panel.get(id) ?? {};
      const progressMatch = String(panelRow.progress ?? '').match(/(\d)\/6/);
      const stage = progressMatch ? Number(progressMatch[1]) : (entry.level === 'L4' ? 6 : 1);
      // 面板写的是“完成 6/6”，阶段门是 G0~G5；6/6 对应 G5。
      const gate = Math.max(0, Math.min(5, stage - 1));
      const statusKey = statusKeyOf(String(panelRow.status ?? ''), entry.level);
      channels.push({
        id,
        name: entry.name,
        platform: matrixRow.platform ?? entry.name,
        way: matrixRow.way || entry.way,
        method: panelRow.method ?? '',
        source: panelRow.source || matrixRow.source || '',
        risk: matrixRow.risk ?? '',
        level: entry.level,
        progress: panelRow.progress ?? `${'■'.repeat(stage)}${'□'.repeat(6 - stage)} ${stage}/6`,
        stage,
        gate,
        statusKey,
        statusLabel: panelRow.status ?? entry.status,
        problem: panelRow.problem ?? '',
        next: panelRow.next ?? '',
        evidence: panelRow.evidence || entry.evidence || '',
        note: matrixRow.note ?? '',
        runtime: runtime.get(id) ?? null,
      });
    }

    const summary = {
      total: channels.length,
      real: channels.filter((channel) => channel.statusKey === 'real').length,
      generic: channels.filter((channel) => channel.statusKey === 'generic').length,
      ready: channels.filter((channel) => channel.statusKey === 'ready').length,
      planned: channels.filter((channel) => channel.statusKey === 'planned').length,
      unavailable: channels.filter((channel) => channel.statusKey === 'unavailable').length,
      codeReady: channels.filter((channel) => ['L1', 'L2', 'L3'].includes(channel.level)).length,
    };

    const stageCounts = { G0: 0, G1: 0, G2: 0, G3: 0, G4: 0, G5: 0 };
    for (const channel of channels) stageCounts[`G${channel.gate}`] += 1;

    return { ok: true, generatedAt, summary, stageCounts, channels };
  } catch (error) {
    return { ok: false, generatedAt, error: error.message, summary: { total: 0, real: 0, generic: 0, ready: 0, planned: 0, unavailable: 0, codeReady: 0 }, stageCounts: {}, channels: [] };
  }
}

const HTML_TEMPLATE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AllBot 渠道任务进度</title>
<style>
:root{color-scheme:light;--bg:#f4f6f9;--panel:#fff;--line:#dde3ec;--text:#172033;--muted:#68758b;--blue:#2563eb;--green:#0f9f6e;--teal:#0f8f9f;--amber:#b7791f;--red:#b42318;--slate:#64748b;--shadow:0 10px 30px rgba(23,32,51,.07)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,"Segoe UI","Microsoft YaHei",sans-serif}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;padding:26px 32px 18px}
h1{margin:0;font-size:24px;letter-spacing:-.02em}
.meta{color:var(--muted);font-size:12px;text-align:right}
.live{display:inline-flex;align-items:center;gap:6px;margin-left:12px;color:var(--green);font-weight:600}
.dot{width:8px;height:8px;border-radius:50%;background:var(--green);box-shadow:0 0 0 4px rgba(15,159,110,.12)}
main{padding:0 32px 40px}
.cards{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px 16px;box-shadow:var(--shadow)}
.card .label{color:var(--muted);font-size:12px}
.card .value{font-size:26px;font-weight:700;margin-top:2px;letter-spacing:-.03em}
.card.real .value{color:var(--green)}.card.ready .value{color:var(--amber)}.card.planned .value{color:var(--slate)}.card.unavailable .value{color:var(--red)}
.stages{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin:0 0 16px}
.stage{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px 12px;box-shadow:var(--shadow)}
.stage .name{font-size:12px;color:var(--muted)}
.stage .count{font-size:20px;font-weight:700}
.toolbar{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0 0 10px;flex-wrap:wrap}
.filters{display:flex;gap:6px;flex-wrap:wrap}
.chip{border:1px solid var(--line);background:var(--panel);color:var(--muted);border-radius:999px;padding:5px 10px;cursor:pointer;font-size:12px}
.chip.active{background:var(--blue);border-color:var(--blue);color:#fff}
input{width:min(280px,100%);border:1px solid var(--line);border-radius:9px;padding:8px 10px;background:var(--panel);color:inherit}
.table-wrap{background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:auto;box-shadow:var(--shadow)}
table{width:100%;border-collapse:collapse;min-width:980px}
th,td{text-align:left;padding:11px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);background:#f8fafc;position:sticky;top:0}
tr:last-child td{border-bottom:0}
tr:hover td{background:#fbfcfe}
.channel{font-weight:650}.id{font:12px ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--muted);margin-top:2px}
.muted{color:var(--muted);font-size:12px}
.bar{height:7px;background:#edf1f6;border-radius:99px;overflow:hidden;margin-top:6px;min-width:110px}
.bar span{display:block;height:100%;border-radius:99px;background:var(--blue)}
.status{font-weight:600;white-space:nowrap}.status.real{color:var(--green)}.status.generic{color:var(--teal)}.status.ready{color:var(--amber)}.status.planned{color:var(--slate)}.status.unavailable{color:var(--red)}
.problem{max-width:320px;color:#475569}.next{max-width:300px;color:#475569}
.evidence{max-width:220px;color:var(--muted);font-size:12px}
.error{margin:0 0 16px;padding:12px 14px;border:1px solid #fecaca;background:#fef2f2;color:#991b1b;border-radius:12px}
@media(max-width:1000px){header{padding:20px 16px 14px}main{padding:0 16px 30px}.cards{grid-template-columns:repeat(2,1fr)}.stages{grid-template-columns:repeat(3,1fr)}}
</style>
</head>
<body>
<header>
  <div><h1>AllBot 渠道任务进度</h1><div class="muted">数据来自 verification.md / channel-matrix.md / channel-task-progress.md</div></div>
  <div class="meta">最后生成 <span id="updated">—</span><span class="live"><span class="dot"></span>实时</span></div>
</header>
<main>
  <div id="error" class="error" hidden></div>
  <section id="summary" class="cards"></section>
  <section id="stages" class="stages"></section>
  <section class="toolbar">
    <div class="filters" id="filters"></div>
    <input id="search" placeholder="搜索渠道、来源、问题…" autocomplete="off">
  </section>
  <div class="table-wrap">
    <table>
      <thead><tr><th>渠道</th><th>接入方式</th><th>进度</th><th>状态</th><th>本轮收发</th><th>当前问题 / 阻塞</th><th>下一步</th><th>证据</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </div>
</main>
<script>
window.__REPORT__ = __REPORT_JSON__;
var state = { filter: 'all', query: '' };
function text(tag, cls, value) { var node = document.createElement(tag); if (cls) node.className = cls; if (value !== undefined) node.textContent = value; return node; }
function formatTime(iso) { try { return new Date(iso).toLocaleString('zh-CN'); } catch (e) { return iso; } }
function statusLabel(key) { return { real: '真机可用', generic: 'L3 收口', ready: '待真机', planned: 'planned', unavailable: 'unavailable' }[key] || key; }
function renderSummary(data) {
  var box = document.getElementById('summary');
  box.replaceChildren();
  var items = [
    ['总渠道', data.summary.total, ''],
    ['L4 真机', data.summary.real, 'real'],
    ['代码就绪', data.summary.codeReady, 'ready'],
    ['planned', data.summary.planned, 'planned'],
    ['unavailable', data.summary.unavailable, 'unavailable']
  ];
  items.forEach(function(item) {
    var card = text('div', 'card ' + item[2]);
    card.appendChild(text('div', 'label', item[0]));
    card.appendChild(text('div', 'value', String(item[1])));
    box.appendChild(card);
  });
}
function renderStages(data) {
  var box = document.getElementById('stages');
  box.replaceChildren();
  ['G0', 'G1', 'G2', 'G3', 'G4', 'G5'].forEach(function(stage) {
    var card = text('div', 'stage');
    card.appendChild(text('div', 'name', stage + ' ' + ({ G0: '登记', G1: '取证', G2: '契约', G3: '实现', G4: 'E2E', G5: '真机' }[stage])));
    card.appendChild(text('div', 'count', String((data.stageCounts || {})[stage] || 0)));
    box.appendChild(card);
  });
}
function renderFilters(data) {
  var box = document.getElementById('filters');
  box.replaceChildren();
  var defs = [
    ['all', '全部', data.summary.total],
    ['real', 'L4 真机', data.summary.real],
    ['ready', '代码就绪', data.summary.codeReady],
    ['planned', 'planned', data.summary.planned],
    ['unavailable', 'unavailable', data.summary.unavailable]
  ];
  defs.forEach(function(def) {
    var button = text('button', 'chip' + (state.filter === def[0] ? ' active' : ''), def[1] + ' ' + def[2]);
    button.type = 'button';
    button.addEventListener('click', function() { state.filter = def[0]; render(window.__REPORT__); });
    box.appendChild(button);
  });
}
function renderRows(data) {
  var body = document.getElementById('rows');
  body.replaceChildren();
  var query = state.query.toLowerCase();
  var rows = data.channels.filter(function(channel) {
    if (state.filter === 'real' && channel.statusKey !== 'real') return false;
    if (state.filter === 'ready' && !['ready', 'generic'].includes(channel.statusKey)) return false;
    if (state.filter === 'planned' && channel.statusKey !== 'planned') return false;
    if (state.filter === 'unavailable' && channel.statusKey !== 'unavailable') return false;
    if (!query) return true;
    return [channel.id, channel.name, channel.source, channel.problem, channel.next].join(' ').toLowerCase().includes(query);
  });
  rows.forEach(function(channel) {
    var tr = document.createElement('tr');
    var channelCell = document.createElement('td');
    channelCell.appendChild(text('div', 'channel', channel.name));
    channelCell.appendChild(text('div', 'id', channel.id));
    tr.appendChild(channelCell);
    tr.appendChild(text('td', 'muted', channel.method || channel.way));
    var progressCell = document.createElement('td');
    progressCell.appendChild(text('div', 'muted', channel.stage + '/6'));
    var bar = text('div', 'bar');
    var fill = text('span');
    fill.style.width = Math.max(0, Math.min(100, Math.round(channel.stage / 6 * 100))) + '%';
    bar.appendChild(fill);
    progressCell.appendChild(bar);
    tr.appendChild(progressCell);
    tr.appendChild(text('td', 'status ' + channel.statusKey, channel.statusLabel));
    var runtimeCell = text('td', 'runtime');
    if (channel.runtime) {
      runtimeCell.textContent = '收 ' + (channel.runtime.inbound || '—') + ' · 发 ' + (channel.runtime.outbound || '—');
      runtimeCell.title = [channel.runtime.at, channel.runtime.note].filter(Boolean).join(' · ');
    } else {
      runtimeCell.textContent = '未测';
      runtimeCell.className = 'runtime muted';
    }
    tr.appendChild(runtimeCell);
    tr.appendChild(text('td', 'problem', channel.problem || '—'));
    tr.appendChild(text('td', 'next', channel.next || '—'));
    tr.appendChild(text('td', 'evidence', channel.evidence || '—'));
    body.appendChild(tr);
  });
}
function render(data) {
  window.__REPORT__ = data;
  var errorBox = document.getElementById('error');
  if (!data.ok) {
    errorBox.hidden = false;
    errorBox.textContent = '读取文档失败：' + (data.error || '未知错误');
  } else {
    errorBox.hidden = true;
  }
  document.getElementById('updated').textContent = formatTime(data.generatedAt);
  renderSummary(data);
  renderStages(data);
  renderFilters(data);
  renderRows(data);
}
document.getElementById('search').addEventListener('input', function(event) {
  state.query = event.target.value.trim();
  renderRows(window.__REPORT__);
});
render(window.__REPORT__);
function refresh() { fetch('/api/report', { cache: 'no-store' }).then(function(response) { return response.json(); }).then(render).catch(function() {}); }
if (window.EventSource) {
  var source = new EventSource('/api/events');
  source.addEventListener('update', refresh);
}
setInterval(refresh, 10000);
</script>
</body>
</html>`;

function renderHtml(report) {
  const json = JSON.stringify(report).replace(/</g, '\\u003c');
  return HTML_TEMPLATE.replace('__REPORT_JSON__', json);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

function startServer(options) {
  const clients = new Set();
  let debounce = null;

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/report') return sendJson(res, 200, buildReport());
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 1000\n\n');
      res.write('event: ready\ndata: {}\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      res.on('error', () => clients.delete(res));
      return undefined;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return sendHtml(res, renderHtml(buildReport()));
    }
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      try {
        client.write(': ping\n\n');
      } catch {
        clients.delete(client);
      }
    }
  }, 20000);
  heartbeat.unref?.();

  const watcher = watch(DOCS, { recursive: true }, () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      for (const client of clients) {
        try {
          client.write('event: update\ndata: {}\n\n');
        } catch {
          clients.delete(client);
        }
      }
    }, 200);
  });

  server.on('error', (error) => {
    console.error(`渠道进度面板启动失败：${error.message}`);
    process.exitCode = 1;
  });

  server.listen(options.port, options.host, () => {
    console.log(`渠道进度面板：http://${options.host}:${options.port}/`);
    console.log(`监听文档变化：${DOCS}`);
  });

  const close = () => {
    clearInterval(heartbeat);
    clearTimeout(debounce);
    watcher.close();
    for (const client of clients) client.end();
    server.close();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

const options = parseArgs(process.argv.slice(2));
if (options.once) {
  const out = options.out ?? join(ROOT, 'output', 'channel-progress.html');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderHtml(buildReport()), 'utf8');
  console.log(out);
} else {
  startServer(options);
}
