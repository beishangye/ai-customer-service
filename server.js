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
