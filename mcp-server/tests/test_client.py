from __future__ import annotations

import json
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from cs_mcp.client import CloudClient, CloudError
from cs_mcp.config import ConfigError, Settings


class _Handler(BaseHTTPRequestHandler):
    """可控的假云端：按 statuses 依次返回状态码，并记录收到的请求。"""

    protocol_version = "HTTP/1.1"
    daemon_threads = True
    statuses: list[int] = []
    received: list[dict] = []
    reply: dict = {"found": True, "order_no": "XH20261205018"}

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        type(self).received.append(
            {
                "path": self.path,
                "origin": self.headers.get("Origin"),
                "key": self.headers.get("x-wb-webapp-access-key"),
                "body": json.loads(raw or b"{}"),
            }
        )
        code = type(self).statuses.pop(0) if type(self).statuses else 200
        payload = type(self).reply if code == 200 else {"message": "FORBIDDEN", "code": "P0001"}
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:  # 静默，避免污染测试输出
        pass


@pytest.fixture
def server():
    _Handler.statuses = []
    _Handler.received = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    httpd.daemon_threads = True
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=2)


def _client(httpd, **kwargs) -> CloudClient:
    settings = Settings(
        endpoint=f"http://127.0.0.1:{httpd.server_port}",
        publishable_key="wbpk_test_key",
        timeout=5.0,
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return CloudClient(settings, backoff=0, opener=opener, **kwargs)


def test_posts_rpc_with_auth_headers(server):
    data = _client(server).rpc("cs_lookup_order", {"p_order_no": "XH20261205018"})

    assert data["found"] is True
    request = _Handler.received[0]
    assert request["path"] == "/.cloud/database/rest/rpc/cs_lookup_order"
    assert request["origin"] == f"http://127.0.0.1:{server.server_port}"
    assert request["key"] == "wbpk_test_key"
    assert request["body"] == {"p_order_no": "XH20261205018"}


def test_retries_once_on_502(server):
    _Handler.statuses = [502]
    data = _client(server).rpc("cs_lookup_order", {})

    assert data["found"] is True
    assert len(_Handler.received) == 2


def test_raises_after_three_attempts(server):
    _Handler.statuses = [502, 502, 502]
    with pytest.raises(CloudError) as exc:
        _client(server).rpc("cs_lookup_order", {})

    assert exc.value.status == 502
    assert len(_Handler.received) == 3


def test_client_error_is_not_retried(server):
    _Handler.statuses = [400]
    with pytest.raises(CloudError) as exc:
        _client(server).rpc("cs_lookup_order", {})

    assert exc.value.status == 400
    assert exc.value.code == "FORBIDDEN"
    assert len(_Handler.received) == 1


class TestSettings:
    def test_rejects_non_https_endpoint(self):
        with pytest.raises(ConfigError):
            Settings(endpoint="http://example.com", publishable_key="wbpk_a").validate()

    def test_rejects_wrong_key_prefix(self):
        with pytest.raises(ConfigError):
            Settings(endpoint="https://example.com", publishable_key="sk-abc").validate()

    def test_rejects_bad_timeout_from_env(self, monkeypatch):
        monkeypatch.setenv("CS_MCP_TIMEOUT", "abc")
        with pytest.raises(ConfigError):
            Settings.from_env()

    def test_defaults_are_usable(self, monkeypatch):
        for name in ("CS_MCP_ENDPOINT", "CS_MCP_KEY", "CS_MCP_TIMEOUT"):
            monkeypatch.delenv(name, raising=False)
        settings = Settings.from_env()
        assert settings.endpoint.startswith("https://")
        assert settings.origin == settings.endpoint
