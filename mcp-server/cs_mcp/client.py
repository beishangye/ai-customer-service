"""云端 RPC 客户端：只用标准库 urllib，不引第三方 HTTP 库。

业务逻辑与传输层分开，是为了让 tests/ 能在没有任何网络和 SDK 的情况下
跑完整判定逻辑；MCP 只是这层之上的一个"协议外壳"。
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any

from .config import Settings

RETRY_STATUS = {429, 500, 502, 503, 504}
MAX_ATTEMPTS = 3


class CloudError(RuntimeError):
    """云端不可用、返回错误或返回了非 JSON 内容。"""

    def __init__(self, message: str, *, status: int | None = None, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


def _error_body(exc: urllib.error.HTTPError) -> str:
    try:
        raw = exc.read().decode("utf-8", "replace")
    except Exception:
        return str(exc.reason or "")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return raw[:300]
    if isinstance(parsed, dict):
        for key in ("message", "hint", "details", "error"):
            value = parsed.get(key)
            if value:
                return str(value)
    return raw[:300]


def _error_code(detail: str) -> str | None:
    token = detail.strip().split(" ")[0] if detail.strip() else ""
    if token and token.isupper() and token.replace("_", "").isalpha():
        return token
    return None


class CloudClient:
    """调用 PostgREST 风格的 RPC 函数：POST /.cloud/database/rest/rpc/<fn>。"""

    def __init__(self, settings: Settings, *, backoff: float = 0.4, opener=None) -> None:
        self.settings = settings
        self.backoff = backoff
        # opener 只在测试里注入（用 ProxyHandler({}) 绕开环境代理），生产用默认
        self._opener = opener or urllib.request.build_opener()

    def rpc(self, fn: str, payload: dict[str, Any] | None = None) -> Any:
        url = f"{self.settings.endpoint}/.cloud/database/rest/rpc/{fn}"
        body = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
        headers = {
            "Origin": self.settings.origin,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "x-wb-webapp-access-key": self.settings.publishable_key,
            "User-Agent": "cs-mcp/0.1",
        }

        for attempt in range(1, MAX_ATTEMPTS + 1):
            request = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with self._opener.open(request, timeout=self.settings.timeout) as response:
                    raw = response.read().decode("utf-8", "replace")
                    return json.loads(raw) if raw.strip() else None
            except urllib.error.HTTPError as exc:
                detail = _error_body(exc)
                if exc.code in RETRY_STATUS and attempt < MAX_ATTEMPTS:
                    time.sleep(self.backoff * attempt)
                    continue
                raise CloudError(
                    f"HTTP {exc.code}：{detail}",
                    status=exc.code,
                    code=_error_code(detail),
                ) from exc
            except urllib.error.URLError as exc:
                if attempt < MAX_ATTEMPTS:
                    time.sleep(self.backoff * attempt)
                    continue
                raise CloudError(f"无法连接云端：{exc.reason}") from exc
            except json.JSONDecodeError as exc:
                raise CloudError("云端返回了非 JSON 内容，可能被网关或代理拦截") from exc

        raise CloudError("请求重试后仍然失败")  # pragma: no cover - 循环内已抛
