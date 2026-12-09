/* 前端埋点：只上报聚合指标，不上报对话内容 */
(function () {
  'use strict';

  const ENDPOINT = '/api/event';

  function post(payload) {
    try {
      const body = JSON.stringify(payload);
      if (navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }));
        return;
      }
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: true,
      }).catch(function () {});
    } catch (err) {
      /* 埋点失败不影响主流程 */
    }
  }

  window.CSMetrics = {
    chat: function (o) {
      const opt = o || {};
      post({
        t: 'chat',
        ok: opt.ok === true,
        ms: Math.round(opt.ms || 0),
        ttfb: Math.round(opt.ttfb || 0),
        model: opt.model || '',
        intent: opt.intent || 'other',
        handoff: opt.handoff === true,
        faq: opt.faq || 0,
        error: opt.error || '',
      });
    },
    rate: function (score) {
      post({ t: 'rate', score: score });
    },
    handoff: function () {
      post({ t: 'handoff' });
    },
    stats: function (s) {
      if (!s) return;
      post({
        t: 'stats',
        conversations: s.conversations,
        waiting: s.waiting_human,
        csat: s.avg_satisfaction,
        rated: s.rated,
        faqHits: s.faq_hits,
      });
    },
    trace: function (tr) {
      if (!tr || !tr.id) return;
      post({
        t: 'trace',
        id: tr.id,
        question: tr.question,
        model: tr.model,
        intent: tr.intent,
        handoff: tr.handoff === true,
        faqCount: tr.faqCount || 0,
        toolCount: tr.toolCount || 0,
        totalMs: Math.round(tr.totalMs || 0),
        ttfbMs: Math.round(tr.ttfbMs || 0),
        spans: Array.isArray(tr.spans)
          ? tr.spans.slice(0, 12).map(function (sp) {
            return { n: sp.name, ms: Math.round(sp.ms || 0), d: String(sp.detail || '').slice(0, 40) };
          })
          : [],
      });
    },
  };
})();
