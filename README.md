# 智能客服 Agent · Serverless 实践

一个已上线的智能客服系统：多轮对话、FAQ 知识库检索、意图识别、转人工、满意度统计与管理后台。
前端是纯静态页面，业务逻辑在 PostgreSQL 函数里，模型走云端 LLM 网关；本仓库额外包含
**Prometheus 指标、Grafana 看板、告警规则、CI 质量门禁与压测脚本**。

- 线上地址：https://ai-customer-service-57536.app.workbuddy.host/?sharecode=ECMHV35VLZ
- 管理后台：先打开上面的链接，再点左下角「管理后台」，访问码 `XH-SUPPORT-2026`

---

## 1. 架构

```
浏览器（原生 HTML/CSS/JS，无构建）
  ├─ index.html   对话页
  └─ admin.html   管理后台
        │  HTTPS + publishable key + Origin 校验
        ▼
零依赖 Node 服务 server.js（本仓库）
  ├─ 静态资源托管（白名单：/ /index.html /admin.html /assets/*）
  ├─ GET  /metrics      Prometheus 文本格式指标
  ├─ POST /api/event    前端埋点入口（限流 120 次/分钟/IP）
  └─ GET  /api/health   健康检查
        │
        ▼
WorkBuddy 云服务（一个应用 = 一个环境）
  ├─ PostgreSQL：4 张表 + 16 个 SECURITY DEFINER 函数（表级 RLS 全拒绝）
  └─ LLM 网关：OpenAI 兼容协议，SSE 流式，14 个可选模型
        │
        ▼
上游大模型（按模型路由，应用侧不持有 API Key）
```

## 2. 目录

```
.
├─ index.html                对话页
├─ admin.html                管理后台
├─ server.js                 零依赖 HTTP 服务（静态 + 指标 + 埋点）
├─ package.json              仅声明 scripts，无第三方依赖
├─ assets/
│  ├─ app.css                设计系统与两套布局
│  ├─ cloud.js               云 SDK 初始化与 RPC 封装
│  ├─ telemetry.js           前端埋点（只上报聚合指标，不上报对话内容）
│  ├─ chat.js                对话：SSE 解析、意图、检索、转人工、轮询
│  └─ admin.js               后台：统计、列表、抽屉、FAQ 增删改
├─ observability/
│  ├─ docker-compose.yml     Prometheus + Grafana 一键启动
│  ├─ prometheus.yml         抓取配置（需带 sharecode 参数）
│  ├─ alerts.yml             5 条告警规则
│  └─ grafana/               数据源、看板 provisioning + 看板 JSON
├─ scripts/
│  ├─ check-dom.js           HTML 与 JS 的 id 引用一致性检查
│  └─ loadtest.js            零依赖压测工具（静态 / RPC 两种模式）
└─ .github/workflows/ci.yml  语法检查 → 引用检查 → 起服务冒烟 → 压测冒烟
```

## 3. 本地运行

```bash
node server.js            # 默认 3000，可用 PORT 覆盖
open http://127.0.0.1:3000

node scripts/check-dom.js # 引用一致性检查
node scripts/loadtest.js --url http://127.0.0.1:3000 --n 300 --c 20
```

## 4. 指标目录

| 指标 | 类型 | 说明 |
|---|---|---|
| `cs_up` / `cs_uptime_seconds` | gauge | 进程存活与运行时长 |
| `cs_chat_requests_total{result,model}` | counter | 单轮问答次数，`result` 为 ok / error / aborted |
| `cs_chat_duration_seconds` | histogram | 端到端耗时，桶 0.5/1/2/3/5/8/12/20/30s |
| `cs_chat_intent_total{intent}` | counter | 意图分布：refund / order / tech / other |
| `cs_handoff_total` | counter | 转人工次数 |
| `cs_satisfaction_score_total{score}` | counter | 满意度评分分布 1-5 |
| `cs_conversations` | gauge | 会话总数（后台刷新时上报） |
| `cs_waiting_human` | gauge | 人工队列长度 |
| `cs_csat_avg` / `cs_rated_conversations` | gauge | 平均满意度与评价数 |
| `cs_faq_hits` | gauge | FAQ 累计命中 |
| `http_requests_total{route,method,status}` | counter | 路由与状态码分布（路由已归一化，避免高基数） |
| `http_request_duration_seconds` | histogram | HTTP 处理耗时 |

埋点约定：前端只在**每轮问答结束**时上报一次聚合数据（耗时、模型、意图、是否转人工、命中条数），
**不上报对话正文**，也不上报用户标识。

## 5. 监控栈

```bash
cd observability
docker compose up -d
```

> 注意：下面两个地址只有在**本机容器跑起来之后**才存在。没装 Docker 或没执行上面的命令时，浏览器会直接报“无法连接”，这是连接层面的拒绝，不是应用报错。另外，线上应用的 `/metrics` 本身一直可用，只是默认没有采集者在抓。

- Prometheus：http://localhost:9090 （Targets 里应能看到 `cs-app` 为 UP）
- Grafana：http://localhost:3001 （admin / admin），看板「智能客服 · 运行概览」自动加载

抓取公网域名需要在 `prometheus.yml` 里带分享码参数：

```yaml
params:
  sharecode: ["ECMHV35VLZ"]
```

告警规则（`alerts.yml`）：

| 告警 | 条件 | 级别 |
|---|---|---|
| CsAppDown | `up == 0` 持续 2 分钟 | critical |
| CsChatP95LatencyHigh | P95 > 12s 持续 5 分钟 | warning |
| CsChatErrorRateHigh | 失败率 > 5% 持续 5 分钟 | critical |
| CsHandoffBacklog | 待接入 > 3 持续 10 分钟 | warning |
| CsNoTraffic | 15 分钟无对话持续 30 分钟 | info |

## 6. 压测结果

工具：`scripts/loadtest.js`（单进程、keep-alive、本机直连公网域名）。
测试时间 2026-11-24 21:0x，客户端与目标不在同一网络，含公网往返与 TLS。

**静态首页**

| 并发 | 请求数 | RPS | P50 | P95 | P99 | 错误率 |
|---|---|---|---|---|---|---|
| 50 | 600 | 359.7 | 85 ms | 432 ms | 584 ms | 0% |
| 100 | 1000 | 394.9 | 88 ms | 693 ms | 1132 ms | 0% |
| 200 | 1500 | 523.6 | 92 ms | 1207 ms | 1731 ms | 0% |

**FAQ 检索（云端 RPC，真实数据库读路径）**

| 并发 | 请求数 | RPS | P50 | P95 | P99 | 错误率 |
|---|---|---|---|---|---|---|
| 10 | 200 | 66.1 | 129 ms | 346 ms | 402 ms | 0% |

结论：

- 静态页在 200 并发内**没有出现错误或限流**，吞吐随并发上升至 ~520 RPS；
- 但 P95 从 432 ms 涨到 1207 ms，说明瓶颈是**排队**而不是拒绝，SLO 应按 P95 而不是错误率来定；
- FAQ 检索是真正的后端路径，P50 129 ms 主要花在网关与数据库往返，单实例足够支撑中小流量客服场景。

## 7. CI

`.github/workflows/ci.yml` 每次 push / PR 执行：

1. `node --check` 全部 JS
2. `scripts/check-dom.js` 校验 HTML id 与 JS 引用一致
3. 起服务、断言 `/`、`/admin.html`、`/assets/*`、`/metrics` 均可用
4. 断言 `/server.js`、`/package.json`、随机路径均返回 404（源码不外泄）
5. 打一条埋点，断言指标真的变化；非法事件返回 400
6. 低并发压测冒烟（300 请求 / 20 并发）

> 发布说明：线上环境由平台托管，平台未提供公开的部署 API，因此 CI 只做质量门禁，
> 不做自动发布。要全自动需自建 runner 并在其中执行平台 CLI。

## 8. 已知限制

1. **计数器随进程重启归零**：业务指标存在进程内存里，重新发布后从 0 开始累计。
   要长期留存应接入 Prometheus 远程写入或把计数落到数据库。
2. **`/metrics` 公网可达**：只暴露聚合数字，不含会话内容与用户标识，但仍是公开端点。
   生产环境应加内网限制或 Basic Auth。
3. **业务 gauge 依赖后台刷新**：`cs_conversations`、`cs_csat_avg` 等由管理后台打开时上报，
   没人打开后台就不会更新；可改为服务端定时拉取。
4. **单实例**：服务无状态，但计数器与限流窗口是进程内的，多实例部署需换成共享存储。
5. **访问码鉴权**：管理员使用共享访问码，非账号体系，无法追溯具体是谁查看了会话。

## 9. 一句话总结（简历用）

> 为智能客服系统补全可观测性与交付链路：零依赖 Node 服务暴露 12 类 Prometheus 指标
> （问答成功率、P50/P95 延迟、意图与满意度分布），配套 Grafana 看板与 5 条告警规则；
> 用自研压测工具测得 200 并发下 520 RPS、0 错误、P95 1.2s，并定位瓶颈为排队而非拒绝；
> GitHub Actions 覆盖语法、引用一致性、路由与源码泄露断言，把发版前检查从手工变成流水线。
