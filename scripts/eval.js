'use strict';

/**
 * 离线评测：跑真实的检索 + 模型链路，输出意图准确率、知识库命中率、
 * 误/漏转人工率、事实命中率、工具调用正确率与延迟分位。
 *
 *   node scripts/eval.js                 # 全量 50 条
 *   node scripts/eval.js --limit 10      # 只跑前 10 条
 *   node scripts/eval.js --only E25,E27  # 只跑指定用例
 *   node scripts/eval.js --model deepseek-v4-flash
 *   node scripts/eval.js --json          # 只输出 JSON
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const Core = require('../assets/agent-core.js');

const ROOT = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval', 'config.json'), 'utf8'));
const casesFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval', 'cases.json'), 'utf8'));

const args = { concurrency: config.concurrency || 3, limit: 0, only: null, model: config.model, json: false, verbose: false };
for (let i = 2; i < process.argv.length; i += 1) {
  const k = process.argv[i];
  if (k === '--json') args.json = true;
  else if (k === '--verbose') args.verbose = true;
  else if (k === '--limit') args.limit = Number(process.argv[++i]) || 0;
  else if (k === '--only') args.only = String(process.argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (k === '--model') args.model = String(process.argv[++i] || config.model);
  else if (k === '--concurrency') args.concurrency = Number(process.argv[++i]) || args.concurrency;
}

function httpPostOnce(pathname, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, config.endpoint);
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: Object.assign(
          {
            'Content-Type': 'application/json',
            'x-wb-webapp-access-key': config.publishableKey,
            Origin: config.origin,
          },
          extraHeaders || {},
          { 'Content-Length': payload.length }
        ),
        timeout: 90000,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/* 网关偶发 502，重试两次；只对 5xx / 网络错误重试，业务错误不重试 */
async function httpPost(pathname, body, extraHeaders, attempt) {
  const n = attempt || 0;
  let res;
  try {
    res = await httpPostOnce(pathname, body, extraHeaders);
  } catch (err) {
    if (n >= 2) throw err;
    await new Promise((r) => setTimeout(r, 800 * (n + 1)));
    return httpPost(pathname, body, extraHeaders, n + 1);
  }
  if (res.status >= 500 && n < 2) {
    await new Promise((r) => setTimeout(r, 800 * (n + 1)));
    return httpPost(pathname, body, extraHeaders, n + 1);
  }
  return res;
}

function parseSSE(raw) {
  const chunks = [];
  raw.split('\n').forEach((line) => {
    if (!line.startsWith('data: ')) return;
    const payload = line.slice(6).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      chunks.push(JSON.parse(payload));
    } catch (e) { /* 忽略非 JSON 帧 */ }
  });
  return chunks;
}

function sseStream(payload) {
  const body = Object.assign({}, payload);
  delete body.signal;
  return {
    [Symbol.asyncIterator]() {
      let cached = null;
      let idx = 0;
      return {
        async next() {
          if (!cached) {
            const res = await httpPost('/.cloud/llm/chat/completions', body, {
              Accept: 'text/event-stream',
              'X-Conversation-ID': 'eval-' + Date.now().toString(36),
            });
            if (res.status !== 200) {
              throw new Error('模型调用失败 HTTP ' + res.status + ' ' + res.body.slice(0, 200));
            }
            cached = parseSSE(res.body);
          }
          if (idx >= cached.length) return { done: true, value: undefined };
          return { done: false, value: cached[idx++] };
        },
      };
    },
  };
}

async function rpc(name, params) {
  const res = await httpPost('/.cloud/database/rest/rpc/' + name, params, { Accept: 'application/json' });
  if (res.status !== 200) throw new Error('RPC ' + name + ' 失败 HTTP ' + res.status + ' ' + res.body.slice(0, 160));
  return JSON.parse(res.body);
}

function pct(a, b) {
  return b === 0 ? null : Math.round((a / b) * 1000) / 10;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

async function runCase(c) {
  const out = { id: c.id, q: c.q, intent: null, faqHit: null, handoff: null, fact: null, tool: null, ms: 0, error: null, expectHandoff: c.handoff };
  const started = Date.now();
  try {
    const faqs = (await rpc('cs_search_faqs', { p_query: c.q, p_limit: 4 })) || [];
    const hits = faqs.filter((f) => f.score > 0);

    const result = await Core.runTurn({
      stream: sseStream,
      rpc,
      model: args.model,
      question: c.q,
      history: [],
      faqs,
      temperature: 0.2,
      withTools: true,
    });

    out.intent = result.intent;
    out.handoff = result.handoff;
    out.answer = result.answer;
    out.tools = result.toolCalls.map((t) => t.name);
    out.ttfb = result.timings.ttfbMs;

    if (c.intent) out.intentOk = result.intent === c.intent;
    if (c.faq) out.faqHit = hits.some((f) => f.question === c.faq);
    if (c.handoff === 'yes') out.handoffOk = result.handoff === true;
    if (c.handoff === 'no') out.handoffOk = result.handoff === false;
    if (c.must && c.must.length) out.fact = c.must.every((s) => String(result.answer || '').indexOf(s) >= 0);
    const expectTools = Array.isArray(c.tool) ? c.tool : c.tool ? [c.tool] : null;
    if (expectTools) out.tool = result.toolCalls.some((t) => expectTools.indexOf(t.name) >= 0);
  } catch (err) {
    out.error = err.message;
  }
  out.ms = Date.now() - started;
  return out;
}

async function main() {
  let cases = casesFile.cases;
  if (args.only) cases = cases.filter((c) => args.only.indexOf(c.id) >= 0);
  if (args.limit) cases = cases.slice(0, args.limit);

  if (!args.json) {
    console.log('模型：' + args.model + ' ｜ 用例：' + cases.length + ' 条 ｜ 并发：' + args.concurrency);
    console.log('');
  }

  const results = new Array(cases.length);
  let next = 0;
  let done = 0;

  async function worker() {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= cases.length) return;
      results[i] = await runCase(cases[i]);
      done += 1;
      if (!args.json) {
        const r = results[i];
        const mark = r.error ? '✗' : (r.intentOk === false || r.faqHit === false || r.handoffOk === false || r.fact === false || r.tool === false) ? '·' : '✓';
        process.stdout.write(
          '[' + String(done).padStart(2, ' ') + '/' + cases.length + '] ' + r.id + ' ' + mark +
          ' intent=' + (r.intent || '-') + (r.intentOk === false ? '(期望' + cases[i].intent + ')' : '') +
          ' faq=' + (r.faqHit === null ? '-' : r.faqHit ? '✓' : '✗') +
          ' handoff=' + (r.handoff === null ? '-' : r.handoff ? 'yes' : 'no') + (r.handoffOk === false ? '!' : '') +
          ' ' + r.ms + 'ms' + (r.error ? ' ERR:' + r.error.slice(0, 60) : '') + '\n'
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(args.concurrency, cases.length) }, worker));

  const scored = {
    intent: 0, intentOk: 0,
    faq: 0, faqOk: 0,
    handoffNo: 0, falseHandoff: 0,
    handoffYes: 0, missedHandoff: 0,
    fact: 0, factOk: 0,
    tool: 0, toolOk: 0,
    errors: 0,
  };
  const latencies = [];
  const ttfbs = [];

  results.forEach((r) => {
    if (r.error) scored.errors += 1;
    latencies.push(r.ms);
    if (r.ttfb) ttfbs.push(r.ttfb);
    if (r.intentOk !== undefined) { scored.intent += 1; if (r.intentOk) scored.intentOk += 1; }
    if (r.faqHit !== null && r.faqHit !== undefined) { scored.faq += 1; if (r.faqHit) scored.faqOk += 1; }
    if (r.expectHandoff === 'no') {
      scored.handoffNo += 1;
      if (r.handoff === true) scored.falseHandoff += 1;
    }
    if (r.expectHandoff === 'yes') {
      scored.handoffYes += 1;
      if (r.handoff !== true) scored.missedHandoff += 1;
    }
    if (r.fact !== null && r.fact !== undefined) { scored.fact += 1; if (r.fact) scored.factOk += 1; }
    if (r.tool !== null && r.tool !== undefined) { scored.tool += 1; if (r.tool) scored.toolOk += 1; }
  });

  latencies.sort((a, b) => a - b);
  ttfbs.sort((a, b) => a - b);
  const summary = {
    model: args.model,
    cases: results.length,
    intentAccuracy: pct(scored.intentOk, scored.intent),
    intentSample: scored.intent,
    faqHitRate: pct(scored.faqOk, scored.faq),
    faqSample: scored.faq,
    falseHandoffRate: pct(scored.falseHandoff, scored.handoffNo),
    handoffNoSample: scored.handoffNo,
    missedHandoffRate: pct(scored.missedHandoff, scored.handoffYes),
    handoffYesSample: scored.handoffYes,
    factAccuracy: pct(scored.factOk, scored.fact),
    factSample: scored.fact,
    toolAccuracy: pct(scored.toolOk, scored.tool),
    toolSample: scored.tool,
    errors: scored.errors,
    p50ms: percentile(latencies, 50),
    p95ms: percentile(latencies, 95),
    ttfbP50: percentile(ttfbs, 50),
    ttfbP95: percentile(ttfbs, 95),
    at: new Date().toISOString(),
  };

  const dir = path.join(ROOT, 'eval', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'report-' + summary.at.replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ summary, results }, null, 2));

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log('');
    console.log('=== 汇总（' + args.model + '） ===');
    console.log('意图准确率    ' + summary.intentAccuracy + '%  (' + scored.intentOk + '/' + scored.intent + ')');
    console.log('知识库命中率  ' + summary.faqHitRate + '%  (' + scored.faqOk + '/' + scored.faq + ')');
    console.log('事实命中率    ' + summary.factAccuracy + '%  (' + scored.factOk + '/' + scored.fact + ')');
    console.log('误转人工率    ' + summary.falseHandoffRate + '%  (' + scored.falseHandoff + '/' + scored.handoffNo + ')');
    console.log('漏转人工率    ' + summary.missedHandoffRate + '%  (' + scored.missedHandoff + '/' + scored.handoffYes + ')');
    console.log('工具正确率    ' + summary.toolAccuracy + '%  (' + scored.toolOk + '/' + scored.tool + ')');
    console.log('耗时          端到端 P50 ' + summary.p50ms + 'ms · P95 ' + summary.p95ms + 'ms ｜ 首字 P50 ' + summary.ttfbP50 + 'ms · P95 ' + summary.ttfbP95 + 'ms');
    if (scored.errors) console.log('异常          ' + scored.errors + ' 条');
    console.log('报告          ' + path.relative(ROOT, file));
  }

  const failedGate = summary.errors > 0 ||
    (summary.intentAccuracy !== null && summary.intentAccuracy < 80) ||
    (summary.faqHitRate !== null && summary.faqHitRate < 75) ||
    (summary.factAccuracy !== null && summary.factAccuracy < 70);

  if (failedGate && !args.json) {
    console.log('\n未通过门槛：意图 ≥80%、命中 ≥75%、事实 ≥70%、无异常');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('评测失败：' + err.message);
  process.exit(1);
});
