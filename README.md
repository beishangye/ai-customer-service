# 智能客服 Agent · Serverless 实践

一个已上线的智能客服系统：多轮对话、知识库检索、意图识别、**工具调用循环**、自动转人工、满意度统计与管理后台。
前端是纯静态页面，业务逻辑在 PostgreSQL 函数里，模型走云端 LLM 网关；本仓库另外包含
**离线评测集、链路追踪、Prometheus 指标、Grafana 看板、CI 质量门禁与压测脚本**。

- 线上地址：https://ai-customer-service-57536.app.workbuddy.host/?sharecode=ECMHV35VLZ
- 管理后台：先打开上面的链接，再点左下角「管理后台」，访问码由部署者持有
- 链路回放：`/trace`（每次问答的检索 / 模型 / 工具 / 落库耗时）

---

## 1. 架构

```
浏览器（原生 HTML/CSS/JS，无构建）
  ├─ index.html   对话页
  └─ admin.html   管理后台
        │  HTTPS + publishable key + Origin 校验
        ▼
零依赖 Node 服务 server.js
  ├─ 静态资源托管（白名单：/ /index.html /admin.html /assets/*）
  ├─ GET  /metrics      Prometheus 文本格式指标
  ├─ POST /api/event    前端埋点（问答 / 评分 / 业务指标 / trace）
  ├─ GET  /trace        链路回放页（列表 + 瀑布图）
  └─ GET  /api/health   健康检查
        │
        ▼
WorkBuddy 云服务（一个应用 = 一个环境）
  ├─ PostgreSQL：6 张表 + 17 个 SECURITY DEFINER 函数（表级 RLS 全拒绝）
  └─ LLM 网关：OpenAI 兼容协议，SSE 流式，支持 tool calling
        │
        ▼
上游大模型（按模型路由，应用侧不持有 API Key）
```

另有一个可选的 Python 入口 `mcp-server/`：用官方 MCP SDK 把同样的三个只读工具暴露为标准 MCP 工具
（`stdio` / `streamable-http`），任意 MCP 客户端都能接入——详见 [mcp-server/README.md](mcp-server/README.md)。

## 2. Agent 能力设计

一次问答走哪条路径，由模型自己判断，而不是写死的 if/else：

| 场景 | 路径 |
|---|---|
| 政策、流程类问题 | 知识库检索 → 模型按检索结果作答 |
| 给了订单号 / 问物流 / 问能不能退 | 模型调用工具（`lookup_order` / `lookup_logistics` / `check_return_eligibility`），最多 3 轮，拿到事实再作答 |
| 需要人工 / 工具查不到 / 投诉 | 输出 `handoff: true`，转人工队列 |

三个关键实现：

1. **首行 JSON 协议**：模型第一行输出 `{"intent":"refund","handoff":false,"faq_ids":[2]}`，第二行起才是正文。
   前端按第一个换行切分，解析失败自动降级为关键词意图分类，不会白屏。
2. **工具循环**（`assets/agent-core.js` 的 `runTurn`）：按 OpenAI tool-call 协议累积 delta，执行工具后把
   结果作为 `role: "tool"` 消息回灌，最多 3 轮；每轮都可流式输出，正文只在最后一轮渲染。
3. **工具是只读的**：三个工具都只查不改。写操作（发起退款）刻意没做——它需要人工确认与幂等，属于下一阶段。

### Python MCP 服务（`mcp-server/`）

同一套工具还有一份 Python 实现，走标准 Model Context Protocol，可被任意 MCP 客户端接入：

| 项 | 实现 |
|---|---|
| 工具 | `lookup_order` / `lookup_logistics` / `check_return_eligibility`，参数同为 `order_no` |
| 传输 | `stdio`（默认，客户端拉起）/ `streamable-http`（`--http 8765`，端点 `/mcp`） |
| 数据源 | 复用 `cs_lookup_order` RPC，不直连数据库、不持有数据库凭证 |
| 错误分层 | 输入非法 / 云端故障 → `isError: true`；订单不存在 → `ok: false` 正常返回 |
| 验证 | `python -m cs_mcp --selftest`（5 订单 × 3 工具）、43 项 pytest、真实 stdio 握手 |

两条链路共用同一套退货判定规则（`tests/test_tools.py` 有规则表锁契约），避免网页与 MCP 给出不同答案。

## 3. 离线评测

`eval/cases.json` 共 **50 条**用例：12 个知识库主题的原问法 + 12 条换说法（考检索鲁棒性）+ 8 条订单场景（考工具）
+ 18 条意图与转人工边界（闲聊、投诉、超纲问题）。

```bash
node scripts/eval.js                 # 全量
node scripts/eval.js --limit 10      # 只跑前 10 条
node scripts/eval.js --only E25,E27  # 指定用例
node scripts/eval.js --model xxx     # 换模型对比
```

评测跑的是**真实链路**（真实检索 + 真实模型 + 真实工具），不是 mock；结果写入 `eval/reports/`。

### 结果

| 指标 | 首轮 | 修正后 | 样本 |
|---|---|---|---|
| 意图准确率 | 92.0% | **100%** | 50 |
| 知识库命中率 | 90.3% | **100%** | 31 |
| 事实命中率 | 85.3% | **100%** | 34 |
| 误转人工率 | 0% | **0%** | 44 |
| 漏转人工率 | 20% | **0%** | 4 |
| 工具调用正确率 | 75% | **100%** | 8 |
| 首字延迟 P50 / P95 | — | 4.8s / 12.7s | 50 |

首轮到 100% 之间做了三件事，值得记录：

1. **先修评测口径**：工具断言原来要求"必须调用指定工具"，但模型改调 `lookup_order` 也是正确路径；
   转人工计数原来按预测值统计，导致误转率永远为 0。口径错了，数字就没意义。
2. **补知识库关键词**：`专票`、`定制`、`刻字`、`不想要` 等词缺失，导致「能不能开专票」「定制能退吗」召回失败。
3. **澄清意图边界**：把"保修"归到 refund、把"账号登录 / 密码"归到 tech，模型才有稳定判据。

## 4. 可观测性

### 指标（`/metrics`）

| 指标 | 类型 | 说明 |
|---|---|---|
| `cs_up` / `cs_uptime_seconds` | gauge | 进程存活与运行时长 |
| `cs_chat_requests_total{result,model}` | counter | 单轮问答次数，result 为 ok / error / aborted |
| `cs_chat_duration_seconds` | histogram | 端到端耗时，桶 0.5/1/2/3/5/8/12/20/30s |
| `cs_chat_intent_total{intent}` | counter | 意图分布 |
| `cs_handoff_total` | counter | 转人工次数 |
| `cs_satisfaction_score_total{score}` | counter | 满意度分布 |
| `cs_conversations` / `cs_waiting_human` | gauge | 会话总数 / 人工队列长度 |
| `cs_csat_avg` / `cs_rated_conversations` | gauge | 平均满意度 / 评价数 |
| `cs_faq_hits` | gauge | FAQ 累计命中 |
| `http_requests_total{route,method,status}` | counter | 路由与状态码（已归一化，避免高基数） |
| `http_request_duration_seconds` | histogram | HTTP 处理耗时 |

### 链路追踪（`/trace`）

每次问答上报一条 trace，拆成可对账的分段：

```
intake     0ms     关键词兜底意图
retrieval  153ms   召回 2 条：怎么查询订单和物流？/ 退款政策是怎样的？
model#1    1252ms  决定调用工具
tool:lookup_order                 306ms  星海扫地机器人 X1 标准版 · 已签收
tool:lookup_logistics             303ms  已签收（本人签收）
tool:check_return_eligibility     248ms  可退货 · 还剩 4 天
model#2    1323ms  生成正文
persist    222ms   落库
```

用途很直接：用户投诉答错了，先看 trace 判断是**检索没召回**、**模型没调工具**、还是**工具返回异常**，
而不是对着日志猜。`/trace/<id>` 是瀑布图，`/api/trace/<id>` 是 JSON。

## 5. 监控栈

```bash
cd observability
docker compose up -d
```

> 下面两个地址只有在**本机容器跑起来之后**才存在。没装 Docker 或没执行上面的命令时，浏览器会直接报"无法连接"。
> 线上应用的 `/metrics` 一直可用，只是默认没有采集者。

- Prometheus：http://localhost:9090（Targets 里 `cs-app` 应为 UP）
- Grafana：http://localhost:3001（admin / admin），看板「智能客服 · 运行概览」自动加载

抓取公网域名需要带分享码参数：

```yaml
params:
  sharecode: ["ECMHV35VLZ"]
```

告警规则（`observability/alerts.yml`）：服务掉线、P95 > 12s、失败率 > 5%、人工积压、30 分钟无对话。

## 6. 压测结果

工具：`scripts/loadtest.js`（单进程、keep-alive、本机直连公网域名）。测试时间 2026-11。

| 场景 | 并发 | 请求数 | RPS | P50 | P95 | 错误率 |
|---|---|---|---|---|---|---|
| 静态首页 | 50 | 600 | 359.7 | 85 ms | 432 ms | 0% |
| 静态首页 | 100 | 1000 | 394.9 | 88 ms | 693 ms | 0% |
| 静态首页 | 200 | 1500 | **523.6** | 92 ms | 1207 ms | **0%** |
| FAQ 检索 RPC | 10 | 200 | 66.1 | 129 ms | 346 ms | 0% |

结论：200 并发内无错误，但 P95 从 432ms 涨到 1207ms——瓶颈是**排队**而不是拒绝，SLO 要看 P95，而不是等错误率飙红。

## 7. CI

`.github/workflows/ci.yml` 每次 push / PR：

1. `node --check` 全部 JS
2. `scripts/check-dom.js` 校验 HTML id 与 JS 引用一致
3. `scripts/selftest.js` 核心逻辑单测（18 项：意图兜底、首行 JSON 解析含代码块与非法输入、退货资格、工具入参校验）
4. 起服务断言路由、`/metrics`、源码 404
5. 埋点→指标联动、非法事件返回 400
6. 低并发压测冒烟
7. Python MCP 服务：`pip install -e ".[dev]"` + `pytest`（43 项，含真实 MCP 握手与本地假云端重试测试）

> 发布说明：线上由平台托管，平台未提供公开部署 API，CI 只做质量门禁。**评测不放进 CI**——
> 它要真实调用模型、消耗额度且结果有波动，改为手动执行并归档报告。

## 8. 已知限制

1. **评测集是自己写的**：题目按知识库内容出，属同分布评测，线上陌生问法会更低；需持续补充真实 badcase。
2. **单次 100% 不代表稳定**：LLM 有波动，同一套题重跑会在个别用例上翻转（事实命中曾出现 33/34）。
3. **首字延迟偏高（P50 4.8s）**：默认模型是推理模型，先思考再出字；改进方向是换非推理模型或流式展示思考过程。
4. **计数器与 trace 存在进程内存**：重新发布即清零，最多保留 200 条 trace。
5. **`/metrics` 与 `/trace` 公网可读**：只有聚合数字与 30 字以内的提问片段，无完整对话；生产应加鉴权。
6. **工具只读**：退款、改地址等写操作未实现，需要人工确认与幂等设计。
7. **MCP 服务 stdio 无鉴权**：本机进程信任模型，能起进程就能用；`--http` 若暴露公网必须自加 token 网关。

## 9. 简历用总结

> · 独立完成多轮对话、知识库检索、意图识别、转人工与管理后台；原生 JS 无构建，业务逻辑落在 16 个数据库函数
> · 实现 3 个只读工具的 tool-calling 循环（查订单 / 查物流 / 判退货资格），模型自主决定调用顺序，最多 3 轮
> · 建 50 条离线评测集跑真实链路，按结果修口径、补知识库关键词、澄清意图边界，意图 92%→100%、召回 90.3%→100%
> · 权限「表级 RLS 全拒绝 + SECURITY DEFINER 收口」；12 类 Prometheus 指标 + 每次问答的链路追踪，按 trace id 回放
> · 压测 200 并发 523 RPS、0 错误，定位瓶颈为排队而非拒绝（P95 432→1207ms）
> · 用 Python + 官方 MCP SDK 实现订单工具 MCP server（stdio / streamable-http），43 项 pytest 覆盖协议握手、错误分层与重试
