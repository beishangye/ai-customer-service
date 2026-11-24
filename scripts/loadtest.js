'use strict';

/**
 * 零依赖压测工具
 *
 * 静态页/埋点接口：
 *   node scripts/loadtest.js --url https://x.host --path / --n 1000 --c 50
 *
 * 云端 RPC（真实数据库读路径）：
 *   node scripts/loadtest.js --url https://x.host --rpc cs_search_faqs \
 *     --key wbpk_xxx --n 200 --c 10
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

function parseArgs(argv) {
  const args = { path: '/', n: 200, c: 10, timeout: 30000 };
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    if (name === 'json') {
      args.json = true;
      continue;
    }
    args[name] = value;
    i += 1;
  }
  args.n = Number(args.n) || 200;
  args.c = Number(args.c) || 10;
  args.timeout = Number(args.timeout) || 30000;
  return args;
}

const args = parseArgs(process.argv);
const base = args.url || 'http://127.0.0.1:3000';
const target = new URL(args.rpc ? '/.cloud/database/rest/rpc/' + args.rpc : args.path, base);
const lib = target.protocol === 'https:' ? https : http;
const origin = target.origin;

const agent = new lib.Agent({ keepAlive: true, maxSockets: args.c, maxFreeSockets: args.c });

const headers = { Accept: args.rpc ? 'application/json' : '*/*' };
if (args.rpc) {
  headers['Content-Type'] = 'application/json';
  if (args.key) headers['x-wb-webapp-access-key'] = args.key;
  headers.Origin = origin;
}

const body = args.rpc
  ? JSON.stringify({ p_query: '退款多久能到账', p_limit: 3 })
  : null;

function once() {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: args.rpc ? 'POST' : 'GET',
        headers: Object.assign({ 'Content-Length': body ? Buffer.byteLength(body) : 0 }, headers),
        agent,
      },
      (res) => {
        let bytes = 0;
        res.on('data', (chunk) => { bytes += chunk.length; });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            ms: Number(process.hrtime.bigint() - started) / 1e6,
            bytes,
            ok: res.statusCode >= 200 && res.statusCode < 400,
          });
        });
      }
    );
    req.setTimeout(args.timeout, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => {
      resolve({
        status: 0,
        ms: Number(process.hrtime.bigint() - started) / 1e6,
        bytes: 0,
        ok: false,
        error: err.message,
      });
    });
    if (body) req.write(body);
    req.end();
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function main() {
  console.log('目标前缀  ' + origin);
  console.log('请求地址  ' + target.pathname);
  console.log('并发 / 总数  ' + args.c + ' / ' + args.n);
  console.log('');

  let next = 0;
  const results = [];
  const startedAt = Date.now();

  async function worker() {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= args.n) return;
      results.push(await once());
    }
  }

  await Promise.all(Array.from({ length: args.c }, worker));

  const elapsed = (Date.now() - startedAt) / 1000;
  const ok = results.filter((r) => r.ok);
  const failed = results.length - ok.length;
  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
  const statusCount = {};
  for (const r of results) statusCount[r.status] = (statusCount[r.status] || 0) + 1;

  const summary = {
    target: origin + target.pathname,
    concurrency: args.c,
    total: results.length,
    ok: ok.length,
    failed,
    errorRate: Number(((failed / results.length) * 100).toFixed(2)),
    rps: Number((results.length / elapsed).toFixed(1)),
    p50: Math.round(percentile(latencies, 50)),
    p90: Math.round(percentile(latencies, 90)),
    p95: Math.round(percentile(latencies, 95)),
    p99: Math.round(percentile(latencies, 99)),
    avg: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    min: Math.round(latencies[0]),
    max: Math.round(latencies[latencies.length - 1]),
    durationSeconds: Number(elapsed.toFixed(2)),
    status: statusCount,
  };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log('成功 / 失败  ' + ok.length + ' / ' + failed + '（错误率 ' + summary.errorRate + '%）');
  console.log('RPS         ' + summary.rps + ' req/s');
  console.log('耗时        P50 ' + summary.p50 + 'ms · P90 ' + summary.p90 + 'ms · P95 ' + summary.p95 + 'ms · P99 ' + summary.p99 + 'ms');
  console.log('平均 / 极值  ' + summary.avg + 'ms / ' + summary.min + '–' + summary.max + 'ms');
  console.log('状态码       ' + Object.keys(statusCount).map((k) => k + ':' + statusCount[k]).join('  '));
  console.log('总耗时       ' + summary.durationSeconds + 's');
}

main().catch((err) => {
  console.error('loadtest failed:', err.message);
  process.exit(1);
});
