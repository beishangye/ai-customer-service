"""运行配置：优先读环境变量，未设置时回落到线上 demo 环境。

为什么 publishable key 可以写进代码：它只标识"这是哪个应用"，
本身不带任何权限。真正的拦截在服务端——Origin 必须等于发布域名，
且 4 张表全部开启 RLS 且不建策略，匿名角色查表只能拿到空集。
"""

from __future__ import annotations

import os
from dataclasses import dataclass

DEFAULT_ENDPOINT = "https://ai-customer-service-57536.app.workbuddy.host"
DEFAULT_PUBLISHABLE_KEY = "wbpk_7czmsGsgyo08f5Ouc9zsvF_YjMZRRtr2gtvAI1M9tVoh6eLUbHCS6J6"


class ConfigError(RuntimeError):
    """配置缺失或不合法。"""


@dataclass(frozen=True)
class Settings:
    endpoint: str = DEFAULT_ENDPOINT
    publishable_key: str = DEFAULT_PUBLISHABLE_KEY
    timeout: float = 20.0

    @property
    def origin(self) -> str:
        """服务端会校验 Origin，必须与 endpoint 同源。"""
        return self.endpoint.rstrip("/")

    @classmethod
    def from_env(cls) -> "Settings":
        endpoint = (os.getenv("CS_MCP_ENDPOINT") or DEFAULT_ENDPOINT).strip().rstrip("/")
        key = (os.getenv("CS_MCP_KEY") or DEFAULT_PUBLISHABLE_KEY).strip()
        raw_timeout = os.getenv("CS_MCP_TIMEOUT") or "20"
        try:
            timeout = float(raw_timeout)
        except ValueError as exc:
            raise ConfigError(f"CS_MCP_TIMEOUT 不是合法数字：{raw_timeout}") from exc

        settings = cls(endpoint=endpoint, publishable_key=key, timeout=timeout)
        settings.validate()
        return settings

    def validate(self) -> None:
        if not self.endpoint.startswith("https://"):
            raise ConfigError("CS_MCP_ENDPOINT 必须是 https:// 开头的地址")
        if not self.publishable_key.startswith("wbpk_"):
            raise ConfigError("CS_MCP_KEY 看起来不是 publishable key（应以 wbpk_ 开头）")
        if not 1 <= self.timeout <= 120:
            raise ConfigError("CS_MCP_TIMEOUT 取值应在 1-120 秒之间")
