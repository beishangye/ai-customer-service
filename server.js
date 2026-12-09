'use strict';

/**
 * 零依赖 HTTP 服务
 * 1) 托管静态页面（index / admin / assets）
 * 2) 暴露 Prometheus 指标：/metrics
 * 3) 接收前端埋点：/api/event
 * 4) 健康检查：/healthz
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const START_TS = Date.now();
const VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

/* 只对外暴露这三个页面与 assets 下的静态资源，其余一律 404 */
const PUBLIC_FILES = new Set(['/', '/index.html', '/admin.html']);
const PUBLIC_ASSET_EXT = new Set(['.css', '.js', '.svg', '.png', '.jpg', '.jpeg', '.ico', '.webp', '.woff2']);

function isPublicPath(pathname) {
  if (PUBLIC_FILES.has(pathname)) return true;
  if (pathname.startsWith('/assets/')) {
    if (pathname.indexOf('..') !== -1) return false;
    return PUBLIC_ASSET_EXT.has(path.extname(pathname).toLowerCase());
  }
  return false;
}

/* ------------------------------------------------------------------
   指标注册表
   ------------------------------------------------------------------ */

const CHAT_BUCKETS = [0.5, 1, 2, 3, 5, 8, 12, 20, 30];
const HTTP_BUCKETS = [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5];

function createHistogram(boundaries) {
  return { boundaries: boundaries, counts: boundaries.map(() => 0), inf: 0, sum: 0, count: 0 };
}

function observeHistogram(hist, seconds) {
  hist.sum += seconds;
  hist.count += 1;
  for (let i = 0; i < hist.boundaries.length; i += 1) {
    if (seconds <= hist.boundaries[i]) {
      hist.counts[i] += 1;
      return;
    }
  }
  hist.inf += 1;
}

function emitHistogram(out, name, help, hist) {
  out.push('# HELP ' + name + ' ' + help);
  out.push('# TYPE ' + name + ' histogram');
  let cumulative = 0;
  for (let i = 0; i < hist.boundaries.length; i += 1) {
    cumulative += hist.counts[i];
    out.push(name + '_bucket{le="' + hist.boundaries[i] + '"} ' + cumulative);
  }
  out.push(name + '_bucket{le="+Inf"} ' + (cumulative + hist.inf));
  out.push(name + '_sum ' + hist.sum.toFixed(3));
  out.push(name + '_count ' + hist.count);
}

const chatHist = createHistogram(CHAT_BUCKETS);
const httpHist = createHistogram(HTTP_BUCKETS);

const chatByResult = new Map();
const intentCount = new Map();
const httpCount = new Map();
const rateDist = new Map([[1, 0], [2, 0], [3, 0], [4, 0], [5, 0]]);

const gauges = {
  conversations: 0,
  waiting_human: 0,
  csat_avg: 0,
  satisfaction_count: 0,
  faq_hits: 0,
};

let handoffCount = 0;

function inc(map, key, n) {
  map.set(key, (map.get(key) || 0) + (n === undefined ? 1 : n));
}

function safeLabel(value, fallback) {
  const s = String(value == null ? '' : value).trim();
  return /^[a-zA-Z0-9._-]{1,40}$/.test(s) ? s : fallback || 'unknown';
}

function observeChatDuration(seconds) {
  observeHistogram(chatHist, seconds);
}

function routeOf(pathname) {
  if (pathname === '/' || pathname === '/index.html') return '/';
  if (pathname === '/admin.html') return '/admin.html';
  if (pathname === '/metrics') return '/metrics';
  if (pathname === '/healthz' || pathname === '/api/health') return '/api/health';
  if (pathname === '/api/event') return '/api/event';
  if (pathname === '/trace' || pathname.startsWith('/trace/')) return '/trace/*';
  if (pathname.startsWith('/api/trace/')) return '/api/trace/*';
  if (pathname.startsWith('/assets/')) return '/assets/*';
  return 'other';
}

function recordHttp(route, method, status, seconds) {
  inc(httpCount, route + '|' + method + '|' + status);
  observeHistogram(httpHist, seconds);
}

/* ------------------------------------------------------------------
   Prometheus 文本格式输出
   ------------------------------------------------------------------ */

function renderMetrics() {
  const out = [];
  const push = (line) => out.push(line);

  push('# HELP cs_up 应用存活标记，1 表示进程可响应抓取');
  push('# TYPE cs_up gauge');
  push('cs_up 1');

  push('# HELP cs_build_info 构建信息');
  push('# TYPE cs_build_info gauge');
  push('cs_build_info{version="' + VERSION + '",runtime="node"} 1');

  push('# HELP cs_uptime_seconds 进程已运行秒数');
  push('# TYPE cs_uptime_seconds gauge');
  push('cs_uptime_seconds ' + ((Date.now() - START_TS) / 1000).toFixed(1));

  push('# HELP cs_chat_requests_total 单轮问答次数，按结果与模型分组');
  push('# TYPE cs_chat_requests_total counter');
  if (chatByResult.size === 0) {
    push('cs_chat_requests_total{result="ok",model="none"} 0');
  } else {
    for (const [key, value] of chatByResult) {
      const parts = key.split('|');
      push('cs_chat_requests_total{result="' + parts[0] + '",model="' + parts[1] + '"} ' + value);
    }
  }

  emitHistogram(out, 'cs_chat_duration_seconds', '单轮问答端到端耗时（含模型生成与落库）', chatHist);

  push('# HELP cs_chat_intent_total 意图识别结果分布');
  push('# TYPE cs_chat_intent_total counter');
  if (intentCount.size === 0) {
    push('cs_chat_intent_total{intent="none"} 0');
  } else {
    for (const [intent, value] of intentCount) {
      push('cs_chat_intent_total{intent="' + intent + '"} ' + value);
    }
  }

  push('# HELP cs_handoff_total 转人工次数');
  push('# TYPE cs_handoff_total counter');
  push('cs_handoff_total ' + handoffCount);

  push('# HELP cs_satisfaction_score_total 满意度评分次数，按分值分组');
  push('# TYPE cs_satisfaction_score_total counter');
  for (const [score, value] of rateDist) {
    push('cs_satisfaction_score_total{score="' + score + '"} ' + value);
  }

  push('# HELP cs_conversations 会话总数（由管理后台刷新时上报）');
  push('# TYPE cs_conversations gauge');
  push('cs_conversations ' + gauges.conversations);

  push('# HELP cs_waiting_human 等待人工接入的会话数');
  push('# TYPE cs_waiting_human gauge');
  push('cs_waiting_human ' + gauges.waiting_human);

  push('# HELP cs_csat_avg 平均满意度（1-5）');
  push('# TYPE cs_csat_avg gauge');
  push('cs_csat_avg ' + gauges.csat_avg);

  push('# HELP cs_rated_conversations 已评价会话数');
  push('# TYPE cs_rated_conversations gauge');
  push('cs_rated_conversations ' + gauges.satisfaction_count);

  push('# HELP cs_faq_hits FAQ 条目累计命中次数');
  push('# TYPE cs_faq_hits gauge');
  push('cs_faq_hits ' + gauges.faq_hits);

  push('# HELP http_requests_total HTTP 请求数，按路由、方法、状态码分组');
  push('# TYPE http_requests_total counter');
  if (httpCount.size === 0) {
    push('http_requests_total{route="/",method="GET",status="200"} 0');
  } else {
    for (const [key, value] of httpCount) {
      const parts = key.split('|');
      push('http_requests_total{route="' + parts[0] + '",method="' + parts[1] + '",status="' + parts[2] + '"} ' + value);
    }
  }

  emitHistogram(out, 'http_request_duration_seconds', 'HTTP 请求处理耗时', httpHist);

  push('# HELP process_resident_memory_bytes 进程常驻内存');
  push('# TYPE process_resident_memory_bytes gauge');
  push('process_resident_memory_bytes ' + process.memoryUsage().rss);

  push('# HELP nodejs_heap_used_bytes V8 堆已用字节');
  push('# TYPE nodejs_heap_used_bytes gauge');
  push('nodejs_heap_used_bytes ' + process.memoryUsage().heapUsed);

  return out.join('\n') + '\n';
}

/* ------------------------------------------------------------------
   链路追踪（进程内环形缓冲，重启清空）
   ------------------------------------------------------------------ */

const TRACE_LIMIT = 200;
const traces = new Map();

const INTENT_CN = { refund: '退款售后', order: '订单物流', tech: '技术支持', other: '其他' };

/* span 名允许 : 和 #（如 tool:lookup_order、model#2），但长度与字符仍受限 */
function safeSpanName(value) {
  const s = String(value == null ? '' : value).trim();
  return /^[a-zA-Z0-9._:#-]{1,40}$/.test(s) ? s : 'span';
}

function saveTrace(payload) {
  const rawId = String((payload && payload.id) || '');
  const id = rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (!id) return false;

  const spans = Array.isArray(payload.spans)
    ? payload.spans.slice(0, 12).map((s) => ({
      n: safeSpanName(s.n),
      ms: Math.round(clampNumber(s.ms, 0, 120000)),
      d: String(s.d == null ? '' : s.d).slice(0, 40),
    }))
    : [];

  traces.set(id, {
    id,
    question: String(payload.question || '').slice(0, 30),
    model: safeLabel(payload.model, 'unknown'),
    intent: ['refund', 'order', 'tech', 'other'].indexOf(payload.intent) >= 0 ? payload.intent : 'other',
    handoff: payload.handoff === true,
    faqCount: Math.round(clampNumber(payload.faqCount, 0, 20)),
    toolCount: Math.round(clampNumber(payload.toolCount, 0, 10)),
    totalMs: Math.round(clampNumber(payload.totalMs, 0, 120000)),
    ttfbMs: Math.round(clampNumber(payload.ttfbMs, 0, 120000)),
    spans,
    receivedAt: Date.now(),
  });

  if (traces.size > TRACE_LIMIT) {
    const oldest = traces.keys().next().value;
    traces.delete(oldest);
  }
  return true;
}

function traceTime(ts) {
  return new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

const TRACE_CSS = [
  '*{box-sizing:border-box}',
  'body{margin:0;background:#f5f7fb;color:#0f172a;font:14px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}',
  '.wrap{max-width:880px;margin:0 auto;padding:30px 20px 60px}',
  'h1{font-size:19px;margin:0 0 4px}',
  '.sub{color:#64748b;font-size:12.5px;margin-bottom:18px}',
  '.sub a{color:#2f5cf6;text-decoration:none}',
  '.card{background:#fff;border:1px solid #e4e9f2;border-radius:14px;padding:16px 18px;margin-bottom:14px}',
  'table{width:100%;border-collapse:collapse;font-size:13px}',
  'th{text-align:left;color:#64748b;font-weight:600;font-size:11.5px;padding:8px 10px;border-bottom:1px solid #eef2f8;background:#f8fafc;white-space:nowrap}',
  'td{padding:9px 10px;border-bottom:1px solid #f1f5f9}',
  'tr:last-child td{border-bottom:none}',
  'a{color:#2f5cf6;text-decoration:none}a:hover{text-decoration:underline}',
  '.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}',
  '.kv{display:flex;flex-wrap:wrap;gap:16px;font-size:12.5px;color:#475569}',
  '.kv b{color:#0f172a;font-weight:600}',
  '.wf-row{display:grid;grid-template-columns:150px 1fr 76px;gap:10px;align-items:center;margin:7px 0;font-size:12.5px}',
  '.wf-n{color:#334155;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.wf-track{height:12px;background:#eef2f8;border-radius:6px;overflow:hidden}',
  '.wf-bar{display:block;height:100%;border-radius:6px;background:#4f7dff}',
  '.wf-bar.tool{background:#0f9d76}.wf-bar.persist{background:#f0a020}.wf-bar.retrieval{background:#7c5cff}',
  '.wf-ms{text-align:right;color:#64748b;font-variant-numeric:tabular-nums}',
  '.empty{padding:38px;text-align:center;color:#94a3b8;font-size:13px}',
  '.chip{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;background:#eef2f8;color:#475569;white-space:nowrap}',
  'td.nowrap{white-space:nowrap}',
].join('');

function tracePage(title, body) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<title>' + title + '</title><style>' + TRACE_CSS + '</style></head><body>' +
    '<div class="wrap">' + body + '</div></body></html>';
}

function renderTraceIndex() {
  const list = Array.from(traces.values()).sort((a, b) => b.receivedAt - a.receivedAt).slice(0, 40);
  const rows = list.length
    ? list.map((t) =>
      '<tr>' +
      '<td class="mono nowrap">' + traceTime(t.receivedAt) + '</td>' +
      '<td class="nowrap"><a class="mono" href="/trace/' + t.id + '">' + t.id + '</a></td>' +
      '<td>' + String(t.question || '').replace(/[<>&]/g, '') + '</td>' +
      '<td><span class="chip">' + (INTENT_CN[t.intent] || t.intent) + '</span></td>' +
      '<td class="mono nowrap">' + t.spans.length + '</td>' +
      '<td class="mono nowrap">' + t.totalMs + ' ms</td>' +
      '<td class="mono nowrap">' + t.ttfbMs + ' ms</td>' +
      '</tr>'
    ).join('')
    : '<tr><td colspan="7"><div class="empty">还没有链路数据。在对话页问一句带订单号的问题，再回来刷新。</div></td></tr>';

  return tracePage('链路回放 · 智能客服',
    '<h1>链路回放</h1>' +
    '<div class="sub">每次问答的检索 / 模型 / 工具 / 落库耗时，保留最近 ' + TRACE_LIMIT + ' 条，进程重启清空 · <a href="/">返回对话页</a></div>' +
    '<div class="card"><table><thead><tr>' +
    '<th>时间</th><th>Trace ID</th><th>问题片段</th><th>意图</th><th>阶段</th><th>总耗时</th><th>首字</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table></div>');
}

function renderTraceDetail(t) {
  const total = Math.max(t.spans.reduce((sum, s) => sum + s.ms, 0), 1);
  const bars = t.spans.map((s) => {
    const pct = Math.max(2, Math.min(100, Math.round((s.ms / total) * 100)));
    const cls = s.n.indexOf('tool') === 0 ? 'tool' : s.n.indexOf('persist') === 0 ? 'persist' : s.n.indexOf('retrieval') === 0 ? 'retrieval' : '';
    return '<div class="wf-row">' +
      '<span class="wf-n" title="' + s.d + '">' + s.n + '</span>' +
      '<span class="wf-track"><i class="wf-bar ' + cls + '" style="width:' + pct + '%"></i></span>' +
      '<span class="wf-ms">' + s.ms + ' ms</span></div>';
  }).join('');

  return tracePage('链路 · ' + t.id,
    '<h1>链路 ' + t.id + '</h1>' +
    '<div class="sub">' + traceTime(t.receivedAt) + ' · <a href="/trace">全部链路</a> · <a href="/">对话页</a></div>' +
    '<div class="card"><div class="kv">' +
    '<span>问题：<b>' + String(t.question || '—') + '</b></span>' +
    '<span>意图：<b>' + (INTENT_CN[t.intent] || t.intent) + '</b></span>' +
    '<span>转人工：<b>' + (t.handoff ? '是' : '否') + '</b></span>' +
    '<span>知识库：<b>' + t.faqCount + ' 条</b></span>' +
    '<span>工具：<b>' + t.toolCount + ' 次</b></span>' +
    '<span>总耗时：<b>' + t.totalMs + ' ms</b></span>' +
    '<span>首字：<b>' + t.ttfbMs + ' ms</b></span>' +
    '</div></div>' +
    '<div class="card">' + (bars || '<div class="empty">没有 span</div>') + '</div>');
}

/* ------------------------------------------------------------------
   埋点接收
   ------------------------------------------------------------------ */

const rateLimiter = new Map();

function allow(ip) {
  const now = Date.now();
  const entry = rateLimiter.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimiter.set(ip, { count: 1, resetAt: now + 60000 });
    if (rateLimiter.size > 2000) rateLimiter.clear();
    return true;
  }
  entry.count += 1;
  return entry.count <= 120;
}

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function handleEvent(payload) {
  const t = payload && payload.t;

  if (t === 'chat') {
    const ok = payload.ok === true;
    const aborted = !ok && String(payload.error || '') === 'aborted';
    const result = ok ? 'ok' : aborted ? 'aborted' : 'error';
    const model = safeLabel(payload.model, 'unknown');
    inc(chatByResult, result + '|' + model);
    const ms = clampNumber(payload.ms, 0, 300000);
    observeChatDuration(ms / 1000);
    if (ok) {
      const intent = ['refund', 'order', 'tech', 'other'].indexOf(payload.intent) >= 0 ? payload.intent : 'other';
      inc(intentCount, intent);
      if (payload.handoff === true) handoffCount += 1;
    } else if (!aborted) {
      inc(intentCount, 'failed');
    }
    return true;
  }

  if (t === 'rate') {
    const score = Math.round(clampNumber(payload.score, 1, 5));
    rateDist.set(score, (rateDist.get(score) || 0) + 1);
    return true;
  }

  if (t === 'handoff') {
    handoffCount += 1;
    return true;
  }

  if (t === 'stats') {
    gauges.conversations = clampNumber(payload.conversations, 0, 1e9);
    gauges.waiting_human = clampNumber(payload.waiting, 0, 1e9);
    gauges.csat_avg = Math.round(clampNumber(payload.csat, 0, 5) * 100) / 100;
    gauges.satisfaction_count = clampNumber(payload.rated, 0, 1e9);
    gauges.faq_hits = clampNumber(payload.faqHits, 0, 1e12);
    return true;
  }

  if (t === 'trace') {
    return saveTrace(payload);
  }

  return false;
}

/* ------------------------------------------------------------------
   HTTP
   ------------------------------------------------------------------ */

function send(res, status, body, headers) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, Object.assign({
    'Content-Length': payload.length,
    'X-Content-Type-Options': 'nosniff',
  }, headers || {}));
  res.end(payload);
}

function notFound(res) {
  send(res, 404, '<!doctype html><meta charset="utf-8"><title>404</title><p style="font:14px/1.7 system-ui;padding:40px">页面不存在。<a href="/">返回对话页</a></p>', {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

function serveStatic(pathname, req, res) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  let resolved;
  try {
    resolved = path.resolve(ROOT, '.' + rel);
  } catch (err) {
    send(res, 400, 'Bad Request', { 'Content-Type': 'text/plain; charset=utf-8' });
    return;
  }
  if (resolved !== ROOT && !resolved.startsWith(ROOT + path.sep)) {
    send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
    return;
  }

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      notFound(res);
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(resolved);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const started = process.hrtime.bigint();
  let pathname = '/';
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch (err) {
    pathname = '/';
  }
  const route = routeOf(pathname);

  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    recordHttp(route, req.method, res.statusCode, seconds);
  });

  if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/api/health')) {
    send(res, 200, JSON.stringify({ status: 'ok', uptime: Math.round((Date.now() - START_TS) / 1000), version: VERSION }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/metrics') {
    send(res, 200, renderMetrics(), {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/trace') {
    send(res, 200, renderTraceIndex(), {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return;
  }

  if (req.method === 'GET' && pathname.indexOf('/trace/') === 0) {
    const id = pathname.slice('/trace/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
    const trace = traces.get(id);
    if (!trace) {
      notFound(res);
      return;
    }
    send(res, 200, renderTraceDetail(trace), {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return;
  }

  if (req.method === 'GET' && pathname.indexOf('/api/trace/') === 0) {
    const id = pathname.slice('/api/trace/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
    const trace = traces.get(id);
    send(res, trace ? 200 : 404, JSON.stringify(trace || { error: 'not_found' }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return;
  }

  if (pathname === '/api/event') {
    if (req.method !== 'POST') {
      send(res, 405, JSON.stringify({ ok: false, error: 'method_not_allowed' }), { 'Content-Type': 'application/json' });
      return;
    }
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    if (!allow(ip)) {
      send(res, 429, JSON.stringify({ ok: false, error: 'rate_limited' }), { 'Content-Type': 'application/json' });
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4096) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      let ok = false;
      try {
        ok = handleEvent(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        ok = false;
      }
      send(res, ok ? 204 : 400, ok ? '' : JSON.stringify({ ok: false, error: 'invalid_event' }), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/favicon.ico') {
      send(res, 204, '');
      return;
    }
    if (!isPublicPath(pathname)) {
      notFound(res);
      return;
    }
    serveStatic(pathname, req, res);
    return;
  }

  send(res, 405, JSON.stringify({ ok: false, error: 'method_not_allowed' }), {
    'Content-Type': 'application/json; charset=utf-8',
  });
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, HOST, () => {
  console.log('[cs-app] listening on http://' + HOST + ':' + PORT);
  console.log('[cs-app] metrics at /metrics, health at /healthz');
});

function shutdown(signal) {
  console.log('[cs-app] ' + signal + ' received, closing server');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
