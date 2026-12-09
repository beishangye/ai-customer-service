/* ============================================================
   客户端对话逻辑：FAQ 检索 + 大模型流式应答 + 意图识别 + 转人工
   ============================================================ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const CS = window.CSCloud || {};
  const cloud = CS.cloud;
  const rpc = CS.rpc;

  const KEY_SESSION = 'xh_cs_session_key';
  const INTENT_LABEL = { refund: '退款售后', order: '订单物流', tech: '技术支持', other: '其他 / 咨询' };
  const STATUS_META = {
    ai: { text: 'AI 服务中', cls: 'chip-ok', kv: 'AI 自动应答', hint: '平均响应 2 秒' },
    waiting_human: { text: '等待人工接入', cls: 'chip-warn', kv: '排队等待人工', hint: '已进入人工队列' },
    human: { text: '人工客服处理中', cls: 'chip-brand', kv: '人工客服在线', hint: '人工客服已接入' },
    closed: { text: '会话已结束', cls: 'chip-ghost', kv: '会话已结束', hint: '可开启新对话' },
  };

  const state = {
    sessionKey: '',
    messages: [],
    renderedIds: new Set(),
    lastId: 0,
    status: 'ai',
    intent: 'other',
    rating: 0,
    rated: false,
    generating: false,
    abort: null,
    pollTimer: null,
    models: [],
    modelId: '',
    faqHitIds: new Set(),
    rateDismissed: false,
  };

  const el = {};

  /* ---------------- 基础工具 ---------------- */
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderRich(text) {
    const safe = escapeHtml(text || '').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    const lines = safe.split('\n');
    const out = [];
    let listType = null;
    const flush = () => {
      if (listType) { out.push('</' + listType + '>'); listType = null; }
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) { flush(); continue; }
      const mOl = line.match(/^(\d+)[.、)]\s*(.+)$/);
      const mUl = line.match(/^[-•*]\s+(.+)$/);
      if (mOl || mUl) {
        const type = mOl ? 'ol' : 'ul';
        if (listType !== type) { flush(); out.push('<' + type + '>'); listType = type; }
        out.push('<li>' + (mOl ? mOl[2] : mUl[1]) + '</li>');
      } else {
        flush();
        out.push('<p>' + line + '</p>');
      }
    }
    flush();
    return out.join('');
  }

  function timeText(iso) {
    const d = iso ? new Date(iso) : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function toast(message, kind) {
    const wrap = $('toastWrap');
    const node = document.createElement('div');
    node.className = 'toast' + (kind ? ' ' + kind : '');
    node.textContent = message;
    wrap.appendChild(node);
    setTimeout(() => {
      node.style.transition = 'opacity .25s, transform .25s';
      node.style.opacity = '0';
      node.style.transform = 'translateY(-6px)';
      setTimeout(() => node.remove(), 260);
    }, 2600);
  }

  function guessIntent(text) {
    if (window.AgentCore) return window.AgentCore.guessIntent(text);
    return 'other';
  }

  /* ---------------- 渲染 ---------------- */
  function starSvg(on) {
    return '<svg viewBox="0 0 24 24" class="' + (on ? 'star-on' : 'star-off') + '" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3.2l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.7l6.1-.9L12 3.2Z"/></svg>';
  }

  function buildStars(container, value, onPick) {
    container.innerHTML = '';
    for (let i = 1; i <= 5; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'star-btn';
      b.setAttribute('aria-label', i + ' 分');
      b.innerHTML = starSvg(i <= value);
      b.addEventListener('mouseenter', () => paint(i));
      b.addEventListener('mouseleave', () => paint(value));
      b.addEventListener('click', () => onPick(i));
      container.appendChild(b);
    }
    function paint(n) {
      Array.from(container.children).forEach((c, idx) => { c.innerHTML = starSvg(idx + 1 <= n); });
    }
  }

  function buildMsgEl(m) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + m.role;

    if (m.role === 'system') {
      wrap.innerHTML = '<div class="bubble">' + escapeHtml(m.content) + '</div>';
      return wrap;
    }

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = m.role === 'user' ? '我' : m.role === 'agent' ? '人' : '星';

    const body = document.createElement('div');
    body.className = 'msg-body';

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const who = m.role === 'agent' ? '人工客服' : '小星';
    let metaHtml = m.role === 'user'
      ? '<span>' + timeText(m.created_at) + '</span>'
      : '<b>' + who + '</b><span>' + timeText(m.created_at) + '</span>';
    if (m.role !== 'user' && m.intent && INTENT_LABEL[m.intent]) {
      metaHtml += '<span class="chip chip-ghost">' + INTENT_LABEL[m.intent] + '</span>';
    }
    if (m.role === 'assistant' && m.source === 'faq') {
      metaHtml += '<span class="chip chip-brand">知识库</span>';
    }
    meta.innerHTML = metaHtml;

    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.innerHTML = renderRich(m.content);

    body.appendChild(meta);
    body.appendChild(bubble);

    if (m.faqTitles && m.faqTitles.length) {
      const tools = document.createElement('div');
      tools.className = 'msg-tools';
      m.faqTitles.slice(0, 3).forEach((t) => {
        const pill = document.createElement('span');
        pill.className = 'faq-pill';
        pill.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 5.5h16v11H8l-4 3.5z"/></svg><span>' + escapeHtml(t) + '</span>';
        tools.appendChild(pill);
      });
      body.appendChild(tools);
    }

    wrap.appendChild(avatar);
    wrap.appendChild(body);
    return wrap;
  }

  function appendMessage(m) {
    state.messages.push(m);
    if (m.id != null) {
      state.renderedIds.add(m.id);
      state.lastId = Math.max(state.lastId, Number(m.id));
    }
    el.welcome.style.display = 'none';
    el.messages.appendChild(buildMsgEl(m));
    scrollBottom();
  }

  function scrollBottom(smooth) {
    const box = el.chatBody;
    box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }

  function syncUi() {
    const meta = STATUS_META[state.status] || STATUS_META.ai;
    el.headStatus.className = 'chip ' + meta.cls;
    el.headStatus.innerHTML = '<span class="dot' + (state.status === 'waiting_human' ? ' dot-pulse' : '') + '"></span> ' + meta.text;
    el.headHint.textContent = meta.hint;
    el.kvStatus.textContent = meta.kv;

    el.kvCount.textContent = String(state.messages.filter((m) => m.role !== 'system').length);
    el.kvRate.textContent = state.rating ? state.rating + ' / 5' : state.rated ? '已评价' : '未评价';

    const started = state.messages.some((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'agent');
    el.intentChip.textContent = started ? INTENT_LABEL[state.intent] : '待识别';
    Array.from(el.intentRow.children).forEach((node) => {
      const active = started && node.dataset.intent === state.intent;
      node.classList.toggle('active', active);
      const pct = node.querySelector('.pct');
      if (pct) pct.textContent = active ? '当前' : '';
    });

    el.faqCount.textContent = state.faqHitIds.size + ' 条';
    el.btnHandoff.disabled = state.status !== 'ai';

    if (state.status === 'waiting_human' || state.status === 'human') {
      el.btnHandoff.textContent = state.status === 'waiting_human' ? '排队中…' : '人工处理中';
      el.btnHandoff.disabled = true;
    } else {
      el.btnHandoff.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 14v-2a8 8 0 0 1 16 0v2"/><path d="M4 14h2.5a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-5ZM20 14h-2.5a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1H19a1 1 0 0 0 1-1v-5Z"/></svg> 转人工';
    }

    renderHandoff();
    renderRateStrip();

    const locked = state.status === 'closed';
    el.composerInput.disabled = locked;
    el.sendBtn.disabled = locked;
    if (locked) el.composerInput.placeholder = '会话已结束，点击右上角「新对话」重新开始';
  }

  function renderHandoff() {
    const slot = $('handoffSlot');
    if (state.status === 'waiting_human') {
      slot.innerHTML =
        '<div class="handoff"><div class="hi">' +
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 14v-2a8 8 0 0 1 16 0v2"/><path d="M4 14h2.5a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-5ZM20 14h-2.5a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1H19a1 1 0 0 0 1-1v-5Z"/></svg>' +
        '</div><div><b>已为你转接人工客服</b><p>你已在人工队列中，客服接入后会在这里直接回复，请保持页面开启，也可以继续补充信息。</p>' +
        '<div class="live"><span class="dot dot-pulse"></span> 正在等待客服接入…</div></div></div>';
    } else if (state.status === 'human') {
      slot.innerHTML =
        '<div class="handoff"><div class="hi">' +
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M20 6 9 17l-5-5"/></svg>' +
        '</div><div><b>人工客服已接入</b><p>接下来的对话由人工客服「小海」为你服务，回复会显示在上方对话中。</p></div></div>';
    } else if (state.status === 'closed') {
      slot.innerHTML =
        '<div class="handoff" style="background:#f8fafc;border-color:#e4e9f2"><div class="hi" style="background:#eef2f8;color:#64748b">✓</div><div><b style="color:#334155">本次会话已结束</b><p style="color:#64748b">感谢你的咨询，点击右上角「新对话」可以重新开始。</p></div></div>';
    } else {
      slot.innerHTML = '';
    }
  }

  let rateStripBuilt = false;
  function renderRateStrip() {
    const show = !state.rated && !state.rateDismissed && state.status !== 'closed' &&
      state.messages.some((m) => m.role === 'assistant');
    el.rateStrip.classList.toggle('hidden', !show);
    if (!show || rateStripBuilt) return;
    rateStripBuilt = true;
    buildStars(el.rateStars, state.rating, async (n) => {
      try {
        await rpc('cs_rate', { p_session_key: state.sessionKey, p_rating: n, p_feedback: null });
        state.rating = n;
        state.rated = true;
        if (window.CSMetrics) window.CSMetrics.rate(n);
        el.rateLabel.textContent = '感谢你的评价：' + n + ' 分';
        el.rateStrip.classList.add('hidden');
        syncUi();
        toast('评价已记录，谢谢反馈', 'ok');
      } catch (err) {
        toast(err.message || '评价失败', 'err');
      }
    });
  }

  function updateFaqPanel(faqs) {
    const hit = (faqs || []).filter((f) => f.score > 0);
    hit.forEach((f) => state.faqHitIds.add(f.id));
    if (!hit.length) {
      el.faqHits.innerHTML = '<div class="hint">本轮未命中知识库条目，将由模型结合上下文回答</div>';
      el.faqCount.textContent = state.faqHitIds.size + ' 条';
      return;
    }
    el.faqHits.innerHTML = hit.slice(0, 4).map((f, i) =>
      '<div class="faq-hit"><span class="n">' + (i + 1) + '</span><span>' + escapeHtml(f.question) + '</span></div>'
    ).join('');
    el.faqCount.textContent = state.faqHitIds.size + ' 条';
  }

  /* ---------------- 初始化 ---------------- */
  function collectEls() {
    el.chatBody = $('chatBody');
    el.messages = $('messages');
    el.welcome = $('welcome');
    el.headStatus = $('headStatus');
    el.headHint = $('headHint');
    el.kvStatus = $('kvStatus');
    el.kvCount = $('kvCount');
    el.kvRate = $('kvRate');
    el.intentChip = $('intentChip');
    el.intentRow = $('intentRow');
    el.faqHits = $('faqHits');
    el.faqCount = $('faqCount');
    el.rateStrip = $('rateStrip');
    el.rateStars = $('rateStars');
    el.rateLabel = $('rateLabel');
    el.composerForm = $('composerForm');
    el.composerInput = $('composerInput');
    el.sendBtn = $('sendBtn');
    el.btnHandoff = $('btnHandoff');
    el.btnNew = $('btnNew');
    el.modelSelect = $('modelSelect');
    el.kvModel = $('kvModel');
    el.sessionShort = $('sessionShort');
  }

  function ensureSessionKey() {
    let key = localStorage.getItem(KEY_SESSION);
    if (!key || key.length < 12) {
      key = 'cs' + uid() + Math.random().toString(36).slice(2, 6);
      localStorage.setItem(KEY_SESSION, key);
    }
    return key;
  }

  async function boot() {
    collectEls();
    if (!cloud) {
      el.messages.innerHTML = '<div class="empty">云服务 SDK 加载失败，请检查网络后刷新页面。</div>';
      return;
    }

    state.sessionKey = ensureSessionKey();
    el.sessionShort.textContent = state.sessionKey.slice(-6).toUpperCase();
    bindEvents();

    try {
      const view = await rpc('cs_sync', { p_session_key: state.sessionKey, p_after_id: 0 });
      if (view) applyView(view);
      renderAll();
      syncUi();
      if (state.status !== 'ai' && state.status !== 'closed') startPolling();
    } catch (err) {
      toast(err.message || '会话初始化失败', 'err');
    }

    loadModels();
  }

  function renderAll() {
    el.messages.innerHTML = '';
    state.messages.forEach((m) => el.messages.appendChild(buildMsgEl(m)));
    el.welcome.style.display = state.messages.length ? 'none' : '';
    scrollBottom();
  }

  function applyView(view) {
    if (!view) return;
    if (view.status) state.status = view.status;
    if (view.intent) state.intent = view.intent;
    if (view.satisfaction != null && view.satisfaction > 0) {
      state.rating = Number(view.satisfaction);
      state.rated = true;
    }
    (view.messages || []).forEach((m) => {
      const idNum = Number(m.id);
      if (state.renderedIds.has(idNum)) return;
      const titles = m.meta && Array.isArray(m.meta.faq_titles) ? m.meta.faq_titles : [];
      if (titles.length) titles.forEach((t, i) => { if (m.faq_ids && m.faq_ids[i]) state.faqHitIds.add(Number(m.faq_ids[i])); });
      appendMessage({
        id: idNum,
        role: m.role,
        content: m.content,
        intent: m.intent,
        source: m.source,
        created_at: m.created_at,
        faqTitles: titles,
      });
    });
    syncUi();
  }

  async function loadModels() {
    try {
      const list = await cloud.llm.models.list();
      state.models = (list || []).filter((m) => m.disabled !== true && m.enabled !== false);
      if (!state.models.length) {
        el.kvModel.textContent = '无可用模型';
        el.modelSelect.innerHTML = '<option>暂无可选模型</option>';
        toast('当前没有可用的大模型，请联系管理员', 'err');
        return;
      }
      const preferred = ['deepseek-v4-flash', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'fast-model', 'balanced-model'];
      const picked = state.models.find((m) => preferred.indexOf(m.id) >= 0) ||
        state.models.find((m) => m.id !== 'auto') ||
        state.models[0];
      state.modelId = picked.id;
      el.modelSelect.innerHTML = state.models.map((m) =>
        '<option value="' + escapeHtml(m.id) + '">' + escapeHtml(m.name || m.id) + '</option>'
      ).join('');
      el.modelSelect.value = state.modelId;
      el.modelSelect.disabled = false;
      el.kvModel.textContent = (picked.name || picked.id).slice(0, 18);
    } catch (err) {
      el.kvModel.textContent = '加载失败';
      toast('模型列表加载失败：' + (err.message || ''), 'err');
    }
  }

  /* ---------------- 会话流程 ---------------- */
  function buildHistory(limit) {
    return state.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'agent')
      .slice(-limit)
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content).slice(0, 800) }));
  }

  function newTrace(text, localIntent) {
    return {
      id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      question: String(text || '').slice(0, 30),
      model: state.modelId,
      spans: [{ name: 'intake', ms: 0, detail: '关键词兜底：' + (INTENT_LABEL[localIntent] || '其他') }],
    };
  }

  function reportTrace(trace, extra) {
    if (!trace || !window.CSMetrics || !window.CSMetrics.trace) return;
    const spans = trace.spans.concat(extra.timeline || []);
    spans.push({ name: 'persist', ms: extra.persistMs, detail: '落库' });
    window.CSMetrics.trace({
      id: trace.id,
      question: trace.question,
      model: trace.model,
      intent: extra.intent,
      handoff: extra.handoff,
      faqCount: extra.faqCount,
      toolCount: (extra.tools || []).length,
      totalMs: extra.totalMs,
      ttfbMs: extra.ttfbMs,
      spans: spans,
    });
  }

  async function handleUserText(text) {
    const history = buildHistory(8);
    const localIntent = window.AgentCore.guessIntent(text);
    const trace = newTrace(text, localIntent);

    appendMessage({ id: null, role: 'user', content: text, created_at: new Date().toISOString() });
    setBusy(true);

    try {
      const id = await rpc('cs_send', {
        p_session_key: state.sessionKey,
        p_role: 'user',
        p_content: text,
        p_intent: localIntent,
        p_source: 'user',
        p_faq_ids: null,
        p_meta: {},
      });
      if (id) {
        state.lastId = Math.max(state.lastId, Number(id));
        state.renderedIds.add(Number(id));
      }

      if (state.status !== 'ai') {
        appendMessage({ id: null, role: 'system', content: '已发送给人工客服，请稍候。', created_at: new Date().toISOString() });
        setBusy(false);
        return;
      }

      if (/转人工|人工客服|真人客服|找人工|人工服务|客服在吗/.test(text)) {
        await doHandoff(text);
        setBusy(false);
        return;
      }

      const t1 = performance.now();
      const faqs = (await rpc('cs_search_faqs', { p_query: text, p_limit: 4 })) || [];
      const hits = faqs.filter(function (f) { return f.score > 0; });
      trace.spans.push({
        name: 'retrieval',
        ms: Math.round(performance.now() - t1),
        detail: hits.length ? '召回 ' + hits.length + ' 条：' + hits.slice(0, 2).map(function (f) { return f.question; }).join(' / ') : '未召回',
      });
      updateFaqPanel(faqs);
      await streamAnswer(text, faqs, history, localIntent, trace);
    } catch (err) {
      appendMessage({ id: null, role: 'system', content: '消息发送失败：' + (err.message || '未知错误'), created_at: new Date().toISOString() });
    } finally {
      setBusy(false);
    }
  }

  async function doHandoff(reason) {
    try {
      await rpc('cs_send', {
        p_session_key: state.sessionKey,
        p_role: 'assistant',
        p_content: '好的，正在为你转接人工客服，请稍候。人工在线时间为每天 9:00-21:00，非工作时间的留言会在客服上线后优先回复。',
        p_intent: 'other',
        p_source: 'ai',
        p_faq_ids: null,
        p_meta: {},
      });
      await rpc('cs_handoff', { p_session_key: state.sessionKey, p_reason: (reason || '').slice(0, 120) });
      const view = await rpc('cs_sync', { p_session_key: state.sessionKey, p_after_id: state.lastId });
      if (view) applyView(view);
      state.status = 'waiting_human';
      syncUi();
      startPolling();
      if (window.CSMetrics) window.CSMetrics.handoff();
      toast('已进入人工队列', 'ok');
    } catch (err) {
      toast(err.message || '转人工失败', 'err');
    }
  }

  function addToolChip(bodyEl, bubble, tc) {
    let box = bodyEl.querySelector('.tool-steps');
    if (!box) {
      box = document.createElement('div');
      box.className = 'tool-steps';
      bodyEl.insertBefore(box, bubble);
    }
    const chip = document.createElement('span');
    chip.className = 'tool-chip' + (tc.ok ? '' : ' tool-chip-fail');
    chip.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l5 5L20 6"/></svg>' +
      '<span>' + escapeHtml(tc.label) + ' · ' + escapeHtml(tc.summary) + '</span>';
    box.appendChild(chip);
    scrollBottom();
  }

  async function streamAnswer(userText, faqs, history, localIntent, trace) {
    const conversationId = 'cs' + state.sessionKey.replace(/[^a-zA-Z0-9]/g, '').slice(-32);

    const wrap = document.createElement('div');
    wrap.className = 'msg assistant';
    wrap.innerHTML = '<div class="msg-avatar">星</div><div class="msg-body">' +
      '<div class="msg-meta"><b>小星</b><span>正在输入</span></div>' +
      '<div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div></div>';
    el.welcome.style.display = 'none';
    el.messages.appendChild(wrap);
    scrollBottom();
    const bubble = wrap.querySelector('.bubble');
    const metaRow = wrap.querySelector('.msg-meta');
    const bodyEl = wrap.querySelector('.msg-body');

    const controller = new AbortController();
    state.abort = controller;
    const startedAt = performance.now();

    try {
      const result = await window.AgentCore.runTurn({
        stream: function (p) { return cloud.llm.chat.completions.create(p); },
        rpc: rpc,
        model: state.modelId,
        question: userText,
        history: history,
        faqs: faqs,
        conversationId: conversationId,
        signal: controller.signal,
        temperature: 0.45,
        onDelta: function (piece, full) {
          bubble.innerHTML = renderRich(full);
          scrollBottom();
        },
        onTool: function (tc) { addToolChip(bodyEl, bubble, tc); },
      });

      let answer = (result.answer || '').trim();
      if (!answer) {
        answer = result.header
          ? '收到。为了给出准确答复，我需要再确认一下你的具体情况，可以补充订单号或设备型号吗？'
          : '抱歉，这次没有生成有效回复，请重试或转人工客服。';
      }

      const intent = result.intent || localIntent;
      const usedIds = result.faqIds && result.faqIds.length
        ? result.faqIds
        : faqs.filter(function (f) { return f.score >= 6; }).slice(0, 2).map(function (f) { return f.id; });
      const titles = usedIds
        .map(function (id) {
          const f = faqs.find(function (x) { return Number(x.id) === Number(id); });
          return f && f.question;
        })
        .filter(Boolean)
        .slice(0, 3);

      bubble.innerHTML = renderRich(answer);
      metaRow.innerHTML = '<b>小星</b><span>' + timeText() + '</span>' +
        '<span class="chip chip-ghost">' + (INTENT_LABEL[intent] || '其他') + '</span>' +
        (usedIds.length ? '<span class="chip chip-brand">知识库</span>' : '') +
        (result.toolCalls && result.toolCalls.length ? '<span class="chip chip-ghost">工具 ×' + result.toolCalls.length + '</span>' : '');

      if (titles.length) {
        const tools = document.createElement('div');
        tools.className = 'msg-tools';
        tools.innerHTML = titles.map(function (t) {
          return '<span class="faq-pill"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 5.5h16v11H8l-4 3.5z"/></svg><span>' + escapeHtml(t) + '</span></span>';
        }).join('');
        bodyEl.appendChild(tools);
      }

      const persistStart = performance.now();
      const msgId = await rpc('cs_send', {
        p_session_key: state.sessionKey,
        p_role: 'assistant',
        p_content: answer,
        p_intent: intent,
        p_source: usedIds.length ? 'faq' : 'ai',
        p_faq_ids: usedIds.length ? usedIds.map(Number) : null,
        p_meta: {
          faq_titles: titles,
          model: state.modelId,
          steps: result.steps,
          tools: (result.toolCalls || []).map(function (t) { return { n: t.name, ok: t.ok, ms: t.ms }; }),
        },
      });
      const persistMs = Math.round(performance.now() - persistStart);

      state.messages.push({
        id: msgId != null ? Number(msgId) : null,
        role: 'assistant',
        content: answer,
        intent: intent,
        source: usedIds.length ? 'faq' : 'ai',
        created_at: new Date().toISOString(),
        faqTitles: titles,
      });
      if (msgId != null) {
        state.lastId = Math.max(state.lastId, Number(msgId));
        state.renderedIds.add(Number(msgId));
      }
      state.intent = intent;
      state.rateDismissed = false;
      syncUi();

      if (result.handoff) {
        await rpc('cs_handoff', { p_session_key: state.sessionKey, p_reason: result.toolCalls.length ? '工具查询结果需人工跟进' : '模型判定需人工跟进' });
        const view = await rpc('cs_sync', { p_session_key: state.sessionKey, p_after_id: state.lastId });
        if (view) applyView(view);
        state.status = 'waiting_human';
        syncUi();
        startPolling();
      }

      reportChat({
        ok: true,
        ms: performance.now() - startedAt,
        ttfb: result.timings.ttfbMs,
        intent: intent,
        handoff: result.handoff,
        faq: usedIds.length,
      });
      reportTrace(trace, {
        intent: intent,
        handoff: result.handoff,
        faqCount: usedIds.length,
        tools: result.toolCalls,
        timeline: result.timeline,
        persistMs: persistMs,
        totalMs: Math.round(performance.now() - startedAt),
        ttfbMs: result.timings.ttfbMs,
      });
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(err.message || ''));
      reportChat({
        ok: false,
        ms: performance.now() - startedAt,
        ttfb: 0,
        error: aborted ? 'aborted' : (err && err.code) || 'error',
      });
      if (aborted) {
        bubble.innerHTML = renderRich((bubble.innerText || '') + '\n\n（已停止生成）');
      } else {
        bubble.innerHTML = '<p>回答生成失败：' + escapeHtml(err.message || '网络异常') + '</p>';
        const retry = document.createElement('button');
        retry.className = 'btn btn-soft btn-sm';
        retry.type = 'button';
        retry.textContent = '重试';
        retry.style.marginTop = '8px';
        retry.addEventListener('click', function () {
          wrap.remove();
          streamAnswer(userText, faqs, history, localIntent, trace);
        });
        bubble.appendChild(retry);
      }
    } finally {
      state.abort = null;
    }
  }
  function reportChat(payload) {
    if (!window.CSMetrics) return;
    window.CSMetrics.chat(Object.assign({ model: state.modelId }, payload));
  }

  function setBusy(busy) {
    state.generating = busy;
    el.sendBtn.classList.toggle('stop', busy);
    el.sendBtn.disabled = false;
    el.sendBtn.innerHTML = busy
      ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
    if (!busy) {
      el.sendBtn.disabled = !el.composerInput.value.trim() || state.status === 'closed';
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(async () => {
      if (state.generating || document.hidden) return;
      try {
        const view = await rpc('cs_sync', { p_session_key: state.sessionKey, p_after_id: state.lastId });
        if (view) {
          applyView(view);
          if (view.status === 'closed') stopPolling();
        }
      } catch (e) { /* 轮询失败静默重试 */ }
    }, 4000);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  async function newConversation() {
    stopPolling();
    state.sessionKey = 'cs' + uid() + Math.random().toString(36).slice(2, 6);
    localStorage.setItem(KEY_SESSION, state.sessionKey);
    el.sessionShort.textContent = state.sessionKey.slice(-6).toUpperCase();

    state.messages = [];
    state.renderedIds = new Set();
    state.lastId = 0;
    state.status = 'ai';
    state.intent = 'other';
    state.rating = 0;
    state.rated = false;
    state.faqHitIds = new Set();
    state.rateDismissed = false;
    rateStripBuilt = false;
    el.messages.innerHTML = '';
    el.welcome.style.display = '';
    $('handoffSlot').innerHTML = '';
    el.rateLabel.textContent = '这次服务体验如何？';
    el.faqHits.innerHTML = '<div class="hint">提问后展示命中的标准问答</div>';
    el.faqCount.textContent = '0 条';

    syncUi();
    scrollBottom();
    toast('已开启新对话', 'ok');
  }

  /* ---------------- 事件 ---------------- */
  function autoGrow() {
    const t = el.composerInput;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 132) + 'px';
  }

  function bindEvents() {
    el.composerForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (state.generating) {
        if (state.abort) state.abort.abort();
        return;
      }
      const text = el.composerInput.value.trim();
      if (!text) return;
      el.composerInput.value = '';
      autoGrow();
      handleUserText(text);
    });

    el.composerInput.addEventListener('input', () => {
      autoGrow();
      if (!state.generating) el.sendBtn.disabled = !el.composerInput.value.trim() || state.status === 'closed';
    });

    el.composerInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        el.composerForm.dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });

    $('quickGrid').addEventListener('click', (e) => {
      const btn = e.target.closest('.quick');
      if (!btn) return;
      const q = btn.dataset.q;
      if (!q) return;
      el.composerInput.value = q;
      autoGrow();
      el.composerInput.focus();
      handleUserText(q);
      el.composerInput.value = '';
      autoGrow();
    });

    el.btnHandoff.addEventListener('click', async () => {
      if (state.status !== 'ai') return;
      el.btnHandoff.disabled = true;
      await doHandoff("用户点击转人工按钮");
      setBusy(false);
    });

    el.btnNew.addEventListener('click', newConversation);

    $('rateLater').addEventListener('click', () => {
      state.rateDismissed = true;
      renderRateStrip();
    });

    el.modelSelect.addEventListener('change', () => {
      state.modelId = el.modelSelect.value;
      const m = state.models.find((x) => x.id === state.modelId);
      el.kvModel.textContent = ((m && (m.name || m.id)) || state.modelId).slice(0, 18);
      toast('已切换模型：' + ((m && (m.name || m.id)) || state.modelId), 'ok');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
