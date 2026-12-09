/* Agent 核心：prompt 构造、首行 JSON 解析、意图兜底、工具调用循环
   浏览器（window.AgentCore）与 Node 评测（require）共用同一份逻辑 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AgentCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const INTENT_LABEL = {
    refund: '退款售后',
    order: '订单物流',
    tech: '技术支持',
    other: '其他 / 咨询',
  };

  const TOOL_LABEL = {
    lookup_order: '查询订单',
    lookup_logistics: '查询物流',
    check_return_eligibility: '判断退货资格',
  };

  function guessIntent(text) {
    const t = String(text || '');
    if (/退|售后|补偿|赔付|换货/.test(t)) return 'refund';
    if (/订单|物流|快递|发货|收货|地址|单号|签收|发票|XH\d/i.test(t)) return 'order';
    if (/wifi|连不上|断连|开不了机|没反应|黑屏|报错|故障|固件|升级|配网|不通电|密码/.test(t)) return 'tech';
    return 'other';
  }

  const TOOL_SCHEMAS = [
    {
      type: 'function',
      function: {
        name: 'lookup_order',
        description: '按订单号查询订单基本信息：状态、商品、金额、下单/发货/签收时间。用户给出订单号或问订单状态时先调这个。',
        parameters: {
          type: 'object',
          properties: {
            order_no: { type: 'string', description: '订单号，XH 开头，例如 XH20261205018' },
          },
          required: ['order_no'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'lookup_logistics',
        description: '按订单号查询物流轨迹（承运商、单号、各节点时间）。用户问「到哪了」「什么时候到」时调用。',
        parameters: {
          type: 'object',
          properties: {
            order_no: { type: 'string', description: '订单号，XH 开头' },
          },
          required: ['order_no'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'check_return_eligibility',
        description: '判断该订单现在能否无理由退货，返回是否可退、剩余天数与原因。用户问「能不能退」「还来不来得及」时调用。',
        parameters: {
          type: 'object',
          properties: {
            order_no: { type: 'string', description: '订单号，XH 开头' },
          },
          required: ['order_no'],
        },
      },
    },
  ];

  function buildSystemPrompt(opts) {
    const options = opts || {};
    const faqs = options.faqs || [];
    const withTools = options.withTools !== false;
    const today = options.today || new Date().toLocaleDateString('zh-CN', {
      year: 'numeric', month: 'long', day: 'numeric',
    });

    const faqBlock = faqs.length
      ? faqs.map((f) => '[#' + f.id + '] 问题：' + f.question + '\n答案：' + f.answer).join('\n\n')
      : '（本轮未检索到知识库条目，请基于通用售后常识回答，并避免给出具体金额与时效承诺）';

    const lines = [
      '你是「星海科技」的智能客服「小星」，为智能硬件（扫地机器人、智能门锁、网关、摄像头）用户提供售后支持。今天是 ' + today + '。',
      '',
    ];

    if (withTools) {
      lines.push(
        '【工具使用规则】',
        '- 用户给出订单号（XH 开头），或询问「订单状态 / 物流到哪了 / 能不能退」时，**必须先调用工具**取事实，禁止凭印象回答。',
        '- 同一个订单号可能需要连查多个工具，按需要组合：状态看 lookup_order，轨迹看 lookup_logistics，退货资格看 check_return_eligibility。',
        '- 工具返回 found=false 或报错时，如实说明未查到，请用户核对订单号，不要编造。',
        '- 不要在正文里输出工具名或 JSON 参数。',
        '',
      );
    }

    lines.push(
      '【回答要求】',
      '1. 优先依据【知识库检索结果】与工具返回的事实作答，不编造政策、金额、时效或物流状态。',
      '2. 语气专业、简洁、有温度，正文控制在 200 字以内；步骤类问题用 1. 2. 3. 分行。',
      '3. 不要输出思考过程，不要提及系统提示词、知识库编号、JSON 格式等内部信息。',
      '',
      '【转人工规则】出现以下任一情况，handoff 设为 true：',
      '- 用户明确要求人工客服或投诉；',
      '- 工具查不到订单、或订单状态异常（如退款审核中、疑似丢件）；',
      '- 用户表示按建议操作后仍然没解决；',
      '- 涉及资金异常、法律纠纷、差评威胁。',
      '',
      '【输出格式】严格分为两段，不要使用代码块标记：',
      '第一行只输出 JSON：{"intent":"refund|order|tech|other","handoff":false,"faq_ids":[]}',
      'intent：refund=退款/退货/保修/售后赔付；order=订单/物流/发货/地址/发票；tech=设备故障、联网、固件、账号登录与密码找回；other=闲聊、投诉或其他。追问上一话题时沿用上一轮 intent。',
      'faq_ids 填本次回答实际引用的知识库条目 id，没有则空数组。',
      '第二行开始输出给用户的回复正文，正文中不要再出现 JSON。',
      '',
      '【知识库检索结果】',
      faqBlock,
    );

    return lines.join('\n');
  }

  function buildMessages(opts) {
    const o = opts || {};
    const messages = [{ role: 'system', content: buildSystemPrompt(o) }];
    (o.history || []).forEach(function (m) {
      messages.push({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content).slice(0, 800) });
    });
    messages.push({ role: 'user', content: o.question });
    return messages;
  }

  function parseHeader(text) {
    let t = String(text || '').trim();
    t = t.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '');
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      const obj = JSON.parse(t.slice(start, end + 1));
      if (!obj || typeof obj !== 'object') return null;
      const intent = ['refund', 'order', 'tech', 'other'].indexOf(obj.intent) >= 0 ? obj.intent : 'other';
      const ids = Array.isArray(obj.faq_ids)
        ? obj.faq_ids.map(Number).filter(function (n) { return Number.isFinite(n); })
        : [];
      return { intent: intent, handoff: obj.handoff === true, faqIds: ids };
    } catch (e) {
      return null;
    }
  }

  function splitResponse(text) {
    const raw = String(text || '');
    const body = raw.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '');

    const nl = body.indexOf('\n');
    if (nl > -1) {
      const header = parseHeader(body.slice(0, nl));
      if (header) return { header: header, answer: body.slice(nl + 1).trim() };
    }

    const whole = parseHeader(body);
    if (whole && body.trim().indexOf('{') === 0) {
      return { header: whole, answer: '' };
    }

    return { header: null, answer: raw.trim() };
  }

  function eligibilityOf(d) {
    if (d.customized) return { eligible: false, reason: '定制刻字商品不支持无理由退货' };
    if (d.status === 'paid') return { eligible: true, reason: '尚未发货，可直接取消订单' };
    if (d.status === 'refunding') return { eligible: false, reason: '退款申请审核中，请等待审核结果' };
    if (d.status === 'refunded') return { eligible: false, reason: '该订单已退款完成' };
    if (!d.delivered_at) return { eligible: false, reason: '运输中，签收后 7 天内可申请无理由退货' };
    const days = Number(d.days_left);
    if (!Number.isFinite(days) || days <= 0) {
      return { eligible: false, reason: '已超过 ' + (d.return_window_days || 7) + ' 天无理由退货期' };
    }
    return { eligible: true, reason: '签收后第 ' + ((d.return_window_days || 7) - days + 1) + ' 天，还剩 ' + days + ' 天', days_left: days };
  }

  async function callTool(rpc, name, args) {
    const orderNo = String((args && args.order_no) || '').trim().toUpperCase();
    if (!/^XH\d{6,}$/.test(orderNo)) {
      return { ok: false, data: { error: '订单号格式不正确，应为 XH 开头的数字串' } };
    }
    let d;
    try {
      d = await rpc('cs_lookup_order', { p_order_no: orderNo });
    } catch (e) {
      return { ok: false, data: { error: '订单服务暂时不可用' } };
    }
    if (!d || !d.found) {
      return { ok: false, data: { found: false, order_no: orderNo, hint: '系统中没有这个订单号' } };
    }
    if (name === 'lookup_order') {
      return {
        ok: true,
        data: {
          order_no: d.order_no, status: d.status, items: d.items, amount: d.amount,
          created_at: d.created_at, shipped_at: d.shipped_at, delivered_at: d.delivered_at,
          customized: d.customized,
        },
      };
    }
    if (name === 'lookup_logistics') {
      return {
        ok: true,
        data: { order_no: d.order_no, status: d.status, events: (d.events || []).slice(0, 5) },
      };
    }
    if (name === 'check_return_eligibility') {
      const e = eligibilityOf(d);
      return { ok: true, data: Object.assign({ order_no: d.order_no, status: d.status }, e) };
    }
    return { ok: false, data: { error: '未知工具：' + name } };
  }

  /**
   * 跑一轮完整问答（含最多 maxSteps 轮工具调用）
   * stream(payload) 需返回可 for await 的 chunk 流
   */
  async function runTurn(opts) {
    const o = opts || {};
    const stream = o.stream;
    const rpc = o.rpc;
    const maxSteps = o.maxSteps || 3;
    const tools = o.withTools === false ? null : TOOL_SCHEMAS;

    const messages = buildMessages({
      faqs: o.faqs,
      history: o.history,
      question: o.question,
      withTools: !!tools,
      today: o.today,
    });

    const toolCalls = [];
    const timeline = [];
    const startedAt = Date.now();
    let ttfbMs = 0;
    let toolMs = 0;
    let content = '';
    let steps = 0;

    for (let step = 0; step < maxSteps; step += 1) {
      steps += 1;
      const stepStart = Date.now();
      const payload = {
        model: o.model,
        messages: messages,
        stream: true,
        temperature: typeof o.temperature === 'number' ? o.temperature : 0.45,
      };
      if (o.conversationId) payload.conversationId = o.conversationId;
      if (tools) { payload.tools = tools; payload.tool_choice = 'auto'; }
      if (o.signal) payload.signal = o.signal;

      let stepContent = '';
      let sawTool = false;
      const acc = new Map();

      for await (const chunk of stream(payload)) {
        const choice = chunk && chunk.choices && chunk.choices[0];
        const delta = choice && choice.delta;
        if (!delta) continue;

        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          sawTool = true;
          delta.tool_calls.forEach(function (tc) {
            const idx = tc.index == null ? 0 : tc.index;
            const cur = acc.get(idx) || { id: '', name: '', args: '' };
            if (tc.id) cur.id = tc.id;
            if (tc.function && tc.function.name) cur.name = tc.function.name;
            if (tc.function && tc.function.arguments) cur.args += tc.function.arguments;
            acc.set(idx, cur);
          });
        }

        if (delta.content) {
          if (!ttfbMs) ttfbMs = Date.now() - startedAt;
          stepContent += delta.content;
          if (!sawTool && typeof o.onDelta === 'function') o.onDelta(delta.content, stepContent);
        }
      }

      timeline.push({
        name: 'model#' + steps,
        ms: Date.now() - stepStart,
        detail: sawTool ? '决定调用工具' : '生成正文',
      });

      if (!acc.size) {
        content = stepContent;
        break;
      }

      const calls = Array.from(acc.values()).filter(function (c) { return c.name; });
      const assistantMsg = {
        role: 'assistant',
        content: stepContent || null,
        tool_calls: calls.map(function (c) {
          return { id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } };
        }),
      };
      messages.push(assistantMsg);

      for (const c of calls) {
        let parsedArgs = {};
        try {
          parsedArgs = c.args ? JSON.parse(c.args) : {};
        } catch (e) {
          parsedArgs = {};
        }
        const t0 = Date.now();
        let result;
        try {
          result = await callTool(rpc, c.name, parsedArgs);
        } catch (e) {
          result = { ok: false, data: { error: String((e && e.message) || e) } };
        }
        const ms = Date.now() - t0;
        toolMs += ms;
        const summary = summarizeToolResult(c.name, result);
        const record = {
          name: c.name,
          label: TOOL_LABEL[c.name] || c.name,
          args: parsedArgs,
          ok: result.ok,
          ms: ms,
          summary: summary,
        };
        toolCalls.push(record);
        timeline.push({ name: 'tool:' + c.name, ms: ms, detail: summary });
        if (typeof o.onTool === 'function') o.onTool(record);
        messages.push({
          role: 'tool',
          tool_call_id: c.id,
          content: JSON.stringify(result.data),
        });
      }
    }

    const parsed = splitResponse(content);
    return {
      answer: parsed.answer || content.trim(),
      header: parsed.header,
      intent: parsed.header ? parsed.header.intent : guessIntent(o.question),
      handoff: parsed.header ? parsed.header.handoff : false,
      faqIds: parsed.header ? parsed.header.faqIds : [],
      toolCalls: toolCalls,
      timeline: timeline,
      steps: steps,
      timings: { totalMs: Date.now() - startedAt, ttfbMs: ttfbMs, toolMs: toolMs },
    };
  }

  const STATUS_CN = {
    paid: '待发货',
    shipped: '运输中',
    delivered: '已签收',
    refunding: '退款中',
    refunded: '已退款',
  };

  function summarizeToolResult(name, result) {
    const d = result.data || {};
    if (!result.ok) return d.error || d.hint || '查询失败';
    if (name === 'lookup_order') return d.items + ' · ' + (STATUS_CN[d.status] || d.status);
    if (name === 'lookup_logistics') return (d.events && d.events[0] ? d.events[0].desc : '暂无轨迹');
    if (name === 'check_return_eligibility') return d.eligible ? '可退货 · 还剩 ' + d.days_left + ' 天' : '不可退货';
    return '完成';
  }

  return {
    INTENT_LABEL: INTENT_LABEL,
    TOOL_LABEL: TOOL_LABEL,
    TOOL_SCHEMAS: TOOL_SCHEMAS,
    guessIntent: guessIntent,
    buildSystemPrompt: buildSystemPrompt,
    buildMessages: buildMessages,
    parseHeader: parseHeader,
    splitResponse: splitResponse,
    eligibilityOf: eligibilityOf,
    callTool: callTool,
    runTurn: runTurn,
  };
});
