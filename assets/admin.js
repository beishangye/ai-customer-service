/* ============================================================
   管理后台：会话记录 / 人工接管 / 满意度统计 / 知识库维护
   ============================================================ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const CS = window.CSCloud || {};
  const cloud = CS.cloud;
  const rpc = CS.rpc;
  const KEY_CODE = 'xh_admin_code';

  const INTENT_LABEL = { refund: '退款售后', order: '订单物流', tech: '技术支持', other: '其他 / 咨询' };
  const STATUS_LABEL = {
    ai: { text: 'AI 服务中', cls: 'chip-ok' },
    waiting_human: { text: '等待人工', cls: 'chip-warn' },
    human: { text: '人工处理中', cls: 'chip-brand' },
    closed: { text: '已结束', cls: 'chip-ghost' },
  };

  const state = {
    code: '',
    view: 'overview',
    convs: [],
    currentId: null,
    current: null,
    faqs: [],
    timer: null,
  };

  /* ---------------- 工具 ---------------- */
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    const now = new Date();
    const diff = (now - d) / 1000;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400 && d.getDate() === now.getDate()) {
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function fullTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function starSvg(filled, size) {
    const s = size || 12;
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="' + (filled ? '#f5a623' : 'none') +
      '" stroke="' + (filled ? '#f5a623' : '#d5dceb') + '" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3.2l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.7l6.1-.9L12 3.2Z"/></svg>';
  }

  function starsHtml(n, size) {
    let out = '';
    for (let i = 1; i <= 5; i++) out += starSvg(i <= (n || 0), size);
    return out;
  }

  async function api(name, params) {
    if (!state.code) throw new Error('未登录');
    try {
      return await rpc(name, Object.assign({ p_code: state.code }, params || {}));
    } catch (err) {
      if (/访问码/.test(err.message || '')) {
        logout(true);
        throw new Error('登录状态已失效，请重新输入访问码');
      }
      throw err;
    }
  }

  /* ---------------- 登录 ---------------- */
  async function onGateSubmit(e) {
    e.preventDefault();
    const code = $('gateCode').value.trim();
    if (!code) return;
    $('gateBtn').disabled = true;
    $('gateErr').textContent = '';
    try {
      const ok = await rpc('cs_verify_admin', { p_code: code });
      if (!ok) {
        $('gateErr').textContent = '访问码不正确，请重新输入';
        return;
      }
      state.code = code;
      sessionStorage.setItem(KEY_CODE, code);
      enterApp();
    } catch (err) {
      $('gateErr').textContent = err.message || '校验失败，请稍后重试';
    } finally {
      $('gateBtn').disabled = false;
    }
  }

  function enterApp() {
    $('gate').style.display = 'none';
    $('adminApp').hidden = false;
    switchView('overview');
    loadModels();
    startAutoRefresh();
  }

  function logout(silent) {
    sessionStorage.removeItem(KEY_CODE);
    state.code = '';
    $('adminApp').hidden = true;
    $('gate').style.display = '';
    $('gateCode').value = '';
    $('gateErr').textContent = silent ? '登录状态已失效，请重新输入访问码' : '';
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    closeDrawer();
  }

  /* ---------------- 视图切换 ---------------- */
  function switchView(name) {
    state.view = name;
    document.querySelectorAll('.side-link').forEach((a) => a.classList.toggle('active', a.dataset.view === name));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    if (name === 'overview') loadOverview();
    if (name === 'conversations') loadConversations();
    if (name === 'faq') loadFaqs();
    if (name === 'settings') loadSettings();
  }

  /* ---------------- 概览 ---------------- */
  async function loadOverview() {
    try {
      const s = await api('cs_admin_stats');
      renderStats(s);
      if (window.CSMetrics) window.CSMetrics.stats(s);
      loadQueue();
    } catch (err) {
      toast(err.message || '统计数据加载失败', 'err');
    }
  }

  function renderStats(s) {
    if (!s) return;
    $('stTotal').textContent = s.conversations ?? 0;
    $('stTotalSub').textContent = '累计消息 ' + (s.messages ?? 0) + ' 条';
    $('stToday').textContent = s.today_conversations ?? 0;
    $('stCsat').innerHTML = s.avg_satisfaction != null
      ? Number(s.avg_satisfaction).toFixed(1) + '<small>/5</small>'
      : '—';
    $('stCsatSub').textContent = s.rated
      ? '基于 ' + s.rated + ' 条评价 · 满意率 ' + (s.csat_rate ?? 0) + '%'
      : '暂无用户评价';
    $('stHandoff').textContent = (s.handoff_rate ?? 0) + '%';
    $('stHandoffSub').textContent = '待接入 ' + (s.waiting_human ?? 0) + ' 个会话';

    const pending = s.waiting_human ?? 0;
    const badge = $('navPending');
    badge.hidden = pending === 0;
    badge.textContent = pending;

    // 趋势柱
    const daily = s.daily || [];
    const max = Math.max(1, ...daily.map((d) => d.count || 0));
    $('trendBars').innerHTML = daily.map((d, i) => {
      const h = Math.max(3, Math.round(((d.count || 0) / max) * 88));
      const showLabel = daily.length <= 7 || i % 2 === 0 || i === daily.length - 1;
      return '<div class="bar-col" title="' + d.day + '：' + d.count + ' 个会话">' +
        '<div class="bar-val">' + (d.count ? d.count : '') + '</div>' +
        '<div class="bar' + (d.count ? '' : ' zero') + '" style="height:' + h + 'px"></div>' +
        '<div class="bar-lab">' + (showLabel ? d.day : '') + '</div></div>';
    }).join('') || '<div class="empty">暂无数据</div>';

    // 意图分布
    const intents = s.intent_dist || {};
    const totalIntent = Object.values(intents).reduce((a, b) => a + Number(b), 0) || 1;
    $('intentDist').innerHTML = ['refund', 'order', 'tech', 'other'].map((k) => {
      const v = Number(intents[k] || 0);
      const pct = Math.round((v / totalIntent) * 100);
      return '<div class="dist-row"><span class="nm">' + INTENT_LABEL[k] + '</span>' +
        '<div class="dist-track"><div class="dist-fill" style="width:' + pct + '%"></div></div>' +
        '<span class="dist-val">' + v + ' · ' + pct + '%</span></div>';
    }).join('');

    // 满意度分布
    const rates = s.rating_dist || {};
    const totalRate = Object.values(rates).reduce((a, b) => a + Number(b), 0) || 1;
    $('rateMeta').textContent = s.rated ? '共 ' + s.rated + ' 条评价' : '';
    let rateHtml = '';
    for (let i = 5; i >= 1; i--) {
      const v = Number(rates[String(i)] || rates[i] || 0);
      const pct = Math.round((v / totalRate) * 100);
      rateHtml += '<div class="dist-row"><span class="nm">' + starsHtml(i, 11) + '</span>' +
        '<div class="dist-track"><div class="dist-fill" style="width:' + pct + '%;background:linear-gradient(90deg,#ffd28a,#f5a623)"></div></div>' +
        '<span class="dist-val">' + v + ' 条</span></div>';
    }
    $('ratingDist').innerHTML = rateHtml;

    $('setHits').textContent = (s.faq_hits ?? 0) + ' 次';
  }

  async function loadQueue() {
    try {
      const rows = await api('cs_admin_list', { p_status: 'waiting_human', p_limit: 6, p_offset: 0 });
      const list = rows || [];
      $('queueCount').textContent = list.length ? (list[0].total ?? list.length) : 0;
      $('queueList').innerHTML = list.length
        ? list.map((c) =>
          '<div class="queue-item" data-open="' + c.id + '" style="cursor:pointer">' +
          '<span class="chip chip-warn">' + (INTENT_LABEL[c.intent] || '其他') + '</span>' +
          '<div class="grow"><b>会话 #' + String(c.session_key).slice(-6).toUpperCase() + '</b><span>' + escapeHtml(c.last_message || '') + '</span></div>' +
          '<span class="hint">' + fmtTime(c.last_message_at) + '</span></div>'
        ).join('')
        : '<div class="hint" style="padding:10px 0">当前没有等待接入的会话 🎉</div>';
    } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 会话记录 ---------------- */
  async function loadConversations() {
    const body = $('convBody');
    body.innerHTML = '<tr><td colspan="7"><div class="empty">加载中…</div></td></tr>';
    try {
      const rows = await api('cs_admin_list', {
        p_status: $('convStatus').value || null,
        p_intent: $('convIntent').value || null,
        p_search: $('convSearch').value.trim() || null,
        p_limit: 100,
        p_offset: 0,
      });
      state.convs = rows || [];
      $('convCount').textContent = state.convs.length ? '共 ' + (state.convs[0].total ?? state.convs.length) + ' 个会话' : '';
      if (!state.convs.length) {
        body.innerHTML = '<tr><td colspan="7"><div class="empty">没有符合条件的会话</div></td></tr>';
        return;
      }
      body.innerHTML = state.convs.map((c) => {
        const st = STATUS_LABEL[c.status] || STATUS_LABEL.ai;
        return '<tr data-open="' + c.id + '">' +
          '<td><span class="cell-id">#' + String(c.session_key).slice(-6).toUpperCase() + '</span></td>' +
          '<td><div class="cell-msg">' + escapeHtml(c.last_message || '（无消息）') + '</div></td>' +
          '<td><span class="chip chip-ghost">' + (INTENT_LABEL[c.intent] || '其他') + '</span></td>' +
          '<td><span class="chip ' + st.cls + '">' + st.text + '</span></td>' +
          '<td class="cell-id">' + (c.message_count || 0) + '</td>' +
          '<td>' + (c.satisfaction ? '<span class="stars-sm">' + starsHtml(c.satisfaction, 12) + '</span>' : '<span class="hint">未评价</span>') + '</td>' +
          '<td class="hint">' + fmtTime(c.last_message_at) + '</td></tr>';
      }).join('');
    } catch (err) {
      body.innerHTML = '<tr><td colspan="7"><div class="empty">加载失败：' + escapeHtml(err.message) + '</div></td></tr>';
    }
  }

  async function openDrawer(id) {
    state.currentId = id;
    const conv = state.convs.find((c) => Number(c.id) === Number(id)) || {};
    state.current = conv;
    $('dTitle').textContent = '会话 #' + String(conv.session_key || id).slice(-6).toUpperCase();
    $('dSub').textContent = (INTENT_LABEL[conv.intent] || '其他') + ' · 创建于 ' + fmtTime(conv.created_at) +
      (conv.satisfaction ? ' · 满意度 ' + conv.satisfaction + '/5' : '');
    $('dBody').innerHTML = '<div class="empty">加载中…</div>';
    $('drawer').classList.add('open');
    $('drawerMask').classList.add('open');
    await loadDrawerMessages();
    $('dReply').value = '';
    $('dReply').focus();
  }

  async function loadDrawerMessages() {
    if (!state.currentId) return;
    try {
      const msgs = await api('cs_admin_messages', { p_conversation_id: state.currentId });
      if (!msgs || !msgs.length) {
        $('dBody').innerHTML = '<div class="empty">该会话还没有消息</div>';
        return;
      }
      const who = { user: '用户', assistant: '小星（AI）', agent: '人工客服', system: '系统' };
      $('dBody').innerHTML = msgs.map((m) =>
        '<div class="d-msg ' + m.role + '"><span class="who">' + (who[m.role] || m.role) + ' · ' + fullTime(m.created_at) + '</span>' +
        '<div class="txt">' + escapeHtml(m.content) + '</div></div>'
      ).join('');
      const box = $('dBody');
      box.scrollTop = box.scrollHeight;

      const conv = state.convs.find((c) => Number(c.id) === Number(state.currentId));
      if (conv) {
        const st = STATUS_LABEL[conv.status] || STATUS_LABEL.ai;
        $('dStatusHint').textContent = '当前：' + st.text;
        $('dStatusRow').querySelectorAll('button[data-set]').forEach((b) => {
          b.classList.toggle('btn-soft', b.dataset.set === conv.status);
        });
      }
    } catch (err) {
      $('dBody').innerHTML = '<div class="empty">加载失败：' + escapeHtml(err.message) + '</div>';
    }
  }

  function closeDrawer() {
    state.currentId = null;
    $('drawer').classList.remove('open');
    $('drawerMask').classList.remove('open');
  }

  /* ---------------- 知识库 ---------------- */
  async function loadFaqs() {
    const body = $('faqBody');
    body.innerHTML = '<tr><td colspan="6"><div class="empty">加载中…</div></td></tr>';
    try {
      const rows = await api('cs_admin_faqs');
      state.faqs = rows || [];
      if (!state.faqs.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty">知识库为空，点击右上角新增条目</div></td></tr>';
        return;
      }
      body.innerHTML = state.faqs.map((f) =>
        '<tr>' +
        '<td><span class="chip chip-ghost">' + escapeHtml(f.category) + '</span></td>' +
        '<td><div style="font-weight:600;color:var(--ink)">' + escapeHtml(f.question) + '</div>' +
        '<div class="hint" style="margin-top:2px;max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(f.answer) + '</div></td>' +
        '<td class="hint"><div class="kw">' + escapeHtml((f.keywords || []).join('、') || '—') + '</div></td>' +
        '<td class="cell-id">' + (f.hit_count || 0) + '</td>' +
        '<td>' + (f.enabled ? '<span class="chip chip-ok">启用</span>' : '<span class="chip chip-ghost">停用</span>') + '</td>' +
        '<td class="actions"><button class="btn btn-ghost btn-sm" data-edit="' + f.id + '" type="button">编辑</button> ' +
        '<button class="btn btn-danger-soft btn-sm" data-del="' + f.id + '" type="button">删除</button></td></tr>'
      ).join('');
      $('setFaq').textContent = state.faqs.length + ' 条';
    } catch (err) {
      body.innerHTML = '<tr><td colspan="6"><div class="empty">加载失败：' + escapeHtml(err.message) + '</div></td></tr>';
    }
  }

  function openFaqModal(faq) {
    $('faqModal').hidden = false;
    $('faqModalTitle').textContent = faq ? '编辑知识库条目' : '新增知识库条目';
    $('faqId').value = faq ? faq.id : '';
    $('faqQuestion').value = faq ? faq.question : '';
    $('faqAnswer').value = faq ? faq.answer : '';
    $('faqCategory').value = faq ? faq.category : '';
    $('faqKeywords').value = faq ? (faq.keywords || []).join(',') : '';
    $('faqPriority').value = faq ? faq.priority : 5;
    $('faqEnabled').checked = faq ? Boolean(faq.enabled) : true;
    setTimeout(() => $('faqQuestion').focus(), 30);
  }

  function closeFaqModal() {
    $('faqModal').hidden = true;
  }

  async function saveFaq() {
    const question = $('faqQuestion').value.trim();
    const answer = $('faqAnswer').value.trim();
    if (!question || !answer) {
      toast('问题与答案都不能为空', 'err');
      return;
    }
    const keywords = $('faqKeywords').value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    $('faqSave').disabled = true;
    try {
      await api('cs_admin_save_faq', {
        p_id: $('faqId').value ? Number($('faqId').value) : 0,
        p_question: question,
        p_answer: answer,
        p_category: $('faqCategory').value.trim() || '通用',
        p_keywords: keywords,
        p_priority: Number($('faqPriority').value) || 0,
        p_enabled: $('faqEnabled').checked,
      });
      closeFaqModal();
      toast('已保存，新的回答会立即生效', 'ok');
      loadFaqs();
      loadOverview();
    } catch (err) {
      toast(err.message || '保存失败', 'err');
    } finally {
      $('faqSave').disabled = false;
    }
  }

  /* ---------------- 设置 ---------------- */
  async function loadSettings() {
    try {
      const models = await cloud.llm.models.list();
      const usable = (models || []).filter((m) => m.disabled !== true);
      $('setModel').textContent = usable.length
        ? (usable[0].name || usable[0].id) + (usable.length > 1 ? ' 等 ' + usable.length + ' 个' : '')
        : '暂无可用模型';
    } catch (e) {
      $('setModel').textContent = '读取失败';
    }
  }

  async function onChangeCode(e) {
    e.preventDefault();
    const oldCode = $('oldCode').value;
    const n1 = $('newCode').value;
    const n2 = $('newCode2').value;
    if (n1 !== n2) { toast('两次输入的新访问码不一致', 'err'); return; }
    if (n1.length < 8) { toast('新访问码至少 8 位', 'err'); return; }
    try {
      const ok = await rpc('cs_admin_set_code', { p_old: oldCode, p_new: n1 });
      if (!ok) { toast('修改失败', 'err'); return; }
      state.code = n1;
      sessionStorage.setItem(KEY_CODE, n1);
      $('oldCode').value = ''; $('newCode').value = ''; $('newCode2').value = '';
      toast('访问码已更新，请妥善保管', 'ok');
    } catch (err) {
      toast(err.message || '修改失败', 'err');
    }
  }

  /* ---------------- 自动刷新 ---------------- */
  function startAutoRefresh() {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (document.hidden) return;
      if (state.view === 'overview') loadOverview();
      else if (state.view === 'conversations') {
        loadConversations();
        if (state.currentId) loadDrawerMessages();
      }
    }, 15000);
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    $('gateForm').addEventListener('submit', onGateSubmit);

    document.querySelectorAll('.side-link').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        switchView(a.dataset.view);
      });
    });

    $('btnLogout').addEventListener('click', () => logout(false));
    $('btnRefreshStats').addEventListener('click', loadOverview);
    $('btnRefreshConv').addEventListener('click', loadConversations);

    let searchTimer = null;
    $('convSearch').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadConversations, 350);
    });
    $('convStatus').addEventListener('change', loadConversations);
    $('convIntent').addEventListener('change', loadConversations);

    $('convBody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-open]');
      if (tr) openDrawer(Number(tr.dataset.open));
    });
    $('queueList').addEventListener('click', async (e) => {
      const item = e.target.closest('[data-open]');
      if (!item) return;
      switchView('conversations');
      await loadConversations();
      openDrawer(Number(item.dataset.open));
    });

    $('dClose').addEventListener('click', closeDrawer);
    $('drawerMask').addEventListener('click', closeDrawer);

    $('dSend').addEventListener('click', async () => {
      const content = $('dReply').value.trim();
      if (!content) { toast('请输入回复内容', 'err'); return; }
      $('dSend').disabled = true;
      try {
        await api('cs_admin_reply', { p_conversation_id: state.currentId, p_content: content });
        $('dReply').value = '';
        toast('已发送给用户', 'ok');
        await loadConversations();
        await loadDrawerMessages();
        loadOverview();
      } catch (err) {
        toast(err.message || '发送失败', 'err');
      } finally {
        $('dSend').disabled = false;
      }
    });

    $('dStatusRow').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-set]');
      if (!btn || !state.currentId) return;
      try {
        await api('cs_admin_set_status', { p_conversation_id: state.currentId, p_status: btn.dataset.set });
        toast('会话状态已更新', 'ok');
        await loadConversations();
        await loadDrawerMessages();
        loadOverview();
      } catch (err) {
        toast(err.message || '操作失败', 'err');
      }
    });

    $('btnAddFaq').addEventListener('click', () => openFaqModal(null));
    $('faqModalClose').addEventListener('click', closeFaqModal);
    $('faqCancel').addEventListener('click', closeFaqModal);
    $('faqSave').addEventListener('click', saveFaq);
    $('faqModal').addEventListener('click', (e) => { if (e.target === $('faqModal')) closeFaqModal(); });

    $('faqBody').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        const f = state.faqs.find((x) => Number(x.id) === Number(editBtn.dataset.edit));
        if (f) openFaqModal(f);
        return;
      }
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) {
        const f = state.faqs.find((x) => Number(x.id) === Number(delBtn.dataset.del));
        if (!f) return;
        if (!window.confirm('确定删除「' + f.question + '」？删除后该条目不再参与检索，历史数据不受影响。')) return;
        try {
          await api('cs_admin_delete_faq', { p_id: f.id });
          toast('已删除', 'ok');
          loadFaqs();
        } catch (err) {
          toast(err.message || '删除失败', 'err');
        }
      }
    });

    $('codeForm').addEventListener('submit', onChangeCode);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('faqModal').hidden) closeFaqModal();
        else closeDrawer();
      }
    });
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    bind();
    if (!cloud) {
      $('gateErr').textContent = '云服务 SDK 加载失败，请检查网络后刷新';
      $('gateBtn').disabled = true;
      return;
    }
    const saved = sessionStorage.getItem(KEY_CODE);
    if (!saved) return;
    $('gateCode').value = saved;
    try {
      const ok = await rpc('cs_verify_admin', { p_code: saved });
      if (ok) {
        state.code = saved;
        enterApp();
      } else {
        sessionStorage.removeItem(KEY_CODE);
        $('gateCode').value = '';
      }
    } catch (e) { /* 停留在登录页 */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
