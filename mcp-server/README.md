# 订单查询 MCP 服务（Python）

把客服系统里的三个只读工具，用 **Python + 官方 MCP SDK** 重新暴露为标准 MCP 工具，
任意 MCP 客户端（Claude Desktop、Cursor、WorkBuddy、自研 Agent）都能直接接入，
不必知道底层是哪个数据库、哪套 RPC。

- 传输：`stdio`（默认，客户端拉起子进程）/ `streamable-http`（便于 curl 与远程调试）
- 数据源：复用线上 `cs_lookup_order` RPC，**不直连数据库、不持有数据库密码**
- 依赖：业务层只用标准库，`mcp` 只负责协议壳

## 快速开始

```bash
cd mcp-server
python -m venv .venv
# Windows
.venv/Scripts/python.exe -m pip install -e ".[dev]"
# macOS / Linux
# source .venv/bin/activate && pip install -e ".[dev]"
```

四条验证命令，从轻到重：

```bash
python -m cs_mcp --selftest        # 直连云端跑 5 个订单 × 3 个工具
python -m pytest                   # 43 项测试（含真实 MCP 握手）
python scripts/stdio_smoke.py      # 用官方 stdio 客户端拉起服务并调用
python -m cs_mcp --http 8765       # 以 streamable-http 运行，端点 /mcp
```

`--selftest` 的真实输出（节选）：

```
=== XH20261205018（预期：已签收 4 天，可退）===
  check_return_eligibility   {"eligible": true, "reason": "签收后第 4 天，还剩 4 天", "days_left": 4}
=== XH20261120011（预期：定制刻字，不可无理由退）===
  check_return_eligibility   {"eligible": false, "reason": "定制刻字商品不支持无理由退货"}
```

## 接入任意 MCP 客户端

把路径换成你机器上的绝对路径即可（`env` 里给 `PYTHONPATH`，就不依赖 cwd）：

```json
{
  "mcpServers": {
    "cs-order-tools": {
      "command": "C:/path/to/mcp-server/.venv/Scripts/python.exe",
      "args": ["-m", "cs_mcp"],
      "env": { "PYTHONPATH": "C:/path/to/mcp-server" }
    }
  }
}
```

macOS / Linux 把 `command` 换成 `.venv/bin/python`。

配置里也可以覆盖云端地址（默认指向线上 demo 环境）：

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CS_MCP_ENDPOINT` | 线上 demo 域名 | 必须是 `https://` |
| `CS_MCP_KEY` | 线上 publishable key | 只标识应用，本身无权限 |
| `CS_MCP_TIMEOUT` | `20` | 单次 RPC 超时（秒），1–120 |

## 三个工具

| 工具 | 返回 | 典型问法 |
|---|---|---|
| `lookup_order` | 状态、商品、金额、是否定制、下单/发货/签收时间 | "帮我看下 XH20261205018" |
| `lookup_logistics` | 最近 5 个物流节点（时间 + 描述） | "到哪了""什么时候能到" |
| `check_return_eligibility` | `eligible` / `reason` / `days_left` | "还能退吗""来不来得及" |

三个工具都只接一个参数 `order_no`，大小写与空格会自动规整（`xh2026 1205018` → `XH20261205018`）。

## 设计取舍

**1. 为什么还要过一层云端 RPC，不直连 Postgres**
MCP 服务不持有数据库凭证，权限仍由「表级 RLS 全拒绝 + `SECURITY DEFINER` 函数收口」这一套统一管。
代价是多一次 HTTP 跳转（实测 ~200ms），换来的是**多一个入口不等于多一个后门**。

**2. 错误分三层，不混在一起**

| 情况 | 处理 | 客户端看到 |
|---|---|---|
| 订单号格式错 | 抛 `ToolError` | `isError: true`，提示格式要求 |
| 云端不可用 | 抛 `ToolError`（内部已重试 3 次、指数退避） | `isError: true`，"请稍后重试或转人工" |
| 订单不存在 | 正常返回 `ok: false, found: false` | `isError: false`，模型可继续追问订单号 |

订单不存在是**业务结果**，不是协议故障——如果把它也标成 error，模型往往会直接放弃回答。

**3. 判定规则与前端逐条对齐**
`check_return_eligibility` 的判定顺序（定制 → 未发货 → 退款中/已退款 → 未签收 → 超期）与
`assets/agent-core.js` 的 `eligibilityOf` 完全一致，`tests/test_tools.py` 里有一张规则表专门锁这个契约。
同一个订单在网页里和 MCP 里给出不同答案，是最难查的一类线上问题。

**4. 为什么不用 httpx / requests**
`client.py` 只用标准库 `urllib`：业务逻辑与传输层分离后，`tests/test_tools.py` 的 30 项
可以在**完全不联网、不装 SDK** 的情况下跑完判定逻辑；`mcp` 只出现在协议层。

## 测试覆盖

| 文件 | 覆盖 | 数量 |
|---|---|---|
| `tests/test_tools.py` | 订单号规整、9 条退货规则、字段投影、未找到 | 30 |
| `tests/test_client.py` | 请求头与路径、502 重试、三次失败、4xx 不重试、配置校验 | 8 |
| `tests/test_mcp.py` | `initialize` / `tools/list` / `tools/call`、错误映射 | 5 |
| 合计 | | **43** |

`test_client.py` 起了一个本地 `ThreadingHTTPServer` 当假云端，所以重试与错误映射是真跑 HTTP，不是 mock 函数调用。

## 局限（别在面试里说过头）

- **只读**：没有发起退款等写操作，那需要幂等键 + 人工确认，属于下一阶段
- **stdio 无鉴权**：本机进程信任模型，能起进程就能用；若把 `--http` 暴露到公网，必须自己加 token 网关
- **不做缓存**：每次都打云端 RPC，高频调用应加 30 秒 TTL 缓存
- **判定依赖云端 `days_left`**：剩余天数由数据库按 `now()` 计算，客户端不做时间推算，避免时钟漂移
