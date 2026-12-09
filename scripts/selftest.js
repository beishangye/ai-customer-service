'use strict';

/**
 * 核心逻辑单测（无网络、无模型），CI 里跑
 *   node scripts/selftest.js
 */

const assert = require('assert');
const Core = require('../assets/agent-core.js');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('guessIntent：退款', () => {
  assert.strictEqual(Core.guessIntent('我想退货，包装还在'), 'refund');
  assert.strictEqual(Core.guessIntent('钱什么时候退回来'), 'refund');
});
test('guessIntent：订单', () => {
  assert.strictEqual(Core.guessIntent('我的快递到哪了'), 'order');
  assert.strictEqual(Core.guessIntent('XH20261205018 发货了吗'), 'order');
});
test('guessIntent：技术支持', () => {
  assert.strictEqual(Core.guessIntent('设备连不上 WiFi'), 'tech');
  assert.strictEqual(Core.guessIntent('开不了机怎么办'), 'tech');
});
test('guessIntent：兜底', () => {
  assert.strictEqual(Core.guessIntent('你好'), 'other');
  assert.strictEqual(Core.guessIntent(''), 'other');
});
test('splitResponse：正常两段', () => {
  const r = Core.splitResponse('{"intent":"refund","handoff":false,"faq_ids":[2]}\n可以退，7 天无理由。');
  assert.strictEqual(r.header.intent, 'refund');
  assert.deepStrictEqual(r.header.faqIds, [2]);
  assert.strictEqual(r.answer, '可以退，7 天无理由。');
});
test('splitResponse：代码块包裹', () => {
  const r = Core.splitResponse('```json\n{"intent":"order","handoff":true,"faq_ids":[]}\n转人工处理。\n```');
  assert.strictEqual(r.header.intent, 'order');
  assert.strictEqual(r.header.handoff, true);
  assert.ok(r.answer.indexOf('转人工') >= 0);
});
test('splitResponse：非法 JSON 降级为纯文本', () => {
  const r = Core.splitResponse('您好，请问订单号是多少？\n我可以帮您查询。');
  assert.strictEqual(r.header, null);
  assert.ok(r.answer.indexOf('您好') === 0);
});
test('splitResponse：非法 intent 归一到 other', () => {
  const r = Core.splitResponse('{"intent":"unknown","handoff":false,"faq_ids":[]}\n正文');
  assert.strictEqual(r.header.intent, 'other');
});
test('eligibilityOf：已签收 4 天可退', () => {
  const e = Core.eligibilityOf({ status: 'delivered', delivered_at: '2026-12-06', days_left: 4, return_window_days: 7, customized: false });
  assert.strictEqual(e.eligible, true);
  assert.strictEqual(e.days_left, 4);
});
test('eligibilityOf：超期不可退', () => {
  const e = Core.eligibilityOf({ status: 'delivered', delivered_at: '2026-11-27', days_left: 0, return_window_days: 7, customized: false });
  assert.strictEqual(e.eligible, false);
});
test('eligibilityOf：定制商品不可退', () => {
  const e = Core.eligibilityOf({ status: 'delivered', delivered_at: '2026-12-01', days_left: 5, customized: true });
  assert.strictEqual(e.eligible, false);
  assert.ok(e.reason.indexOf('定制') >= 0);
});
test('eligibilityOf：运输中不可退', () => {
  const e = Core.eligibilityOf({ status: 'shipped', delivered_at: null, customized: false });
  assert.strictEqual(e.eligible, false);
});
test('buildSystemPrompt：包含工具规则与输出格式', () => {
  const p = Core.buildSystemPrompt({ faqs: [{ id: 1, question: 'Q', answer: 'A' }], withTools: true });
  assert.ok(p.indexOf('工具使用规则') >= 0);
  assert.ok(p.indexOf('{"intent"') >= 0);
  assert.ok(p.indexOf('[#1]') >= 0);
});
test('buildMessages：system 在首位，历史被截断', () => {
  const longHistory = [{ role: 'user', content: 'x'.repeat(2000) }];
  const msgs = Core.buildMessages({ faqs: [], history: longHistory, question: '你好' });
  assert.strictEqual(msgs[0].role, 'system');
  assert.strictEqual(msgs[msgs.length - 1].content, '你好');
  assert.ok(msgs[1].content.length <= 800);
});
test('TOOL_SCHEMAS：三个只读工具，声明必要字段', () => {
  assert.strictEqual(Core.TOOL_SCHEMAS.length, 3);
  Core.TOOL_SCHEMAS.forEach((t) => {
    assert.strictEqual(t.type, 'function');
    assert.ok(t.function.description.length > 10);
    assert.ok(t.function.parameters.required.indexOf('order_no') >= 0);
  });
});
test('callTool：订单号格式不合法直接拒绝', async () => {
  const r = await Core.callTool(async () => ({ found: true }), 'lookup_order', { order_no: 'abc' });
  assert.strictEqual(r.ok, false);
});
test('callTool：查不到时返回 found=false', async () => {
  const r = await Core.callTool(async () => ({ found: false }), 'lookup_order', { order_no: 'XH99999999999' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.data.found, false);
});
test('callTool：lookup_order 只回字段，不带全量轨迹', async () => {
  const fake = {
    found: true, order_no: 'XH1', status: 'delivered', items: '门锁', amount: 99,
    events: [{ desc: '签收' }], days_left: 3, customized: false,
  };
  const r = await Core.callTool(async () => fake, 'lookup_order', { order_no: 'XH123456' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.items, '门锁');
  assert.strictEqual(r.data.events, undefined);
});

(async function run() {
  let passed = 0;
  const failures = [];
  console.log('agent-core 单测');
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log('  ok   ' + t.name);
    } catch (err) {
      failures.push(t.name + ' → ' + err.message);
      console.log('  FAIL ' + t.name + ' → ' + err.message);
    }
  }
  console.log('');
  if (failures.length) {
    console.error('失败 ' + failures.length + ' / 通过 ' + passed);
    failures.forEach((f) => console.error('  - ' + f));
    process.exit(1);
  }
  console.log('全部通过：' + passed + ' 项');
})();
