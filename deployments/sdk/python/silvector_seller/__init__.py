"""Silvector Marketplace Seller SDK (zero external dependencies)."""
from __future__ import annotations

import functools
import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, TypeVar

T = TypeVar("T")


@dataclass(frozen=True)
class SilvectorDecision:
    event_id: int
    verdict: str  # ALLOW | ALERT | BLOCK | PASS_REQUIRED
    allow: bool
    pass_verified: bool
    matched_rule_id: str | None
    matched_rule_name: str | None
    agent_family: str
    reason: str


class SilvectorPolicyError(PermissionError):
    """Raised in enforce mode when an Silvector IPS rule blocks or requires a pass."""

    def __init__(self, decision: SilvectorDecision) -> None:
        super().__init__(decision.reason)
        self.decision = decision
        self.http_status = 402 if decision.verdict == "PASS_REQUIRED" else 403


class SilvectorSellerClient:
    """Drop-in client connecting marketplace seller APIs, MCP tools, and shopping agents to Silvector."""

    def __init__(
        self,
        collector_url: str,
        seller_id: str,
        *,
        api_key: str | None = None,
        mode: str = "observe",
        timeout_sec: float = 1.5,
        fail_open: bool = True,
    ) -> None:
        self.collector_url = collector_url.rstrip("/")
        self.seller_id = seller_id
        self.api_key = api_key
        self.mode = mode
        self.timeout_sec = timeout_sec
        self.fail_open = fail_open

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["X-Silvector-Key"] = self.api_key
        return headers

    def _post_json(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        req = urllib.request.Request(
            f"{self.collector_url}{path}",
            data=json.dumps(body).encode("utf-8"),
            headers=self._headers(),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def health(self) -> dict[str, Any]:
        req = urllib.request.Request(f"{self.collector_url}/__proxyfor__/sdk/health", method="GET")
        with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _normalize(self, event: dict[str, Any]) -> dict[str, Any]:
        return {
            "seller_id": self.seller_id,
            "protocol": str(event.get("protocol", "SDK_HTTP")).upper(),
            "method": str(event.get("method", "POST")).upper(),
            "host": event.get("host") or self.seller_id,
            "path": event.get("path") or "/",
            "agent_id": event.get("agent_id"),
            "user_agent": event.get("user_agent", ""),
            "price_cents": event.get("price_cents"),
            "pass_token": event.get("pass_token"),
            "status_code": event.get("status_code"),
            "latency_ms": event.get("latency_ms"),
            "headers": event.get("headers") or {},
            "payload": event.get("payload") or {},
        }

    def evaluate(self, event: dict[str, Any]) -> SilvectorDecision:
        try:
            raw = self._post_json("/__proxyfor__/sdk/evaluate", self._normalize(event))
            return SilvectorDecision(
                event_id=int(raw.get("event_id", 0)),
                verdict=str(raw.get("verdict", "ALLOW")),
                allow=bool(raw.get("allow", True)),
                pass_verified=bool(raw.get("pass_verified", False)),
                matched_rule_id=raw.get("matched_rule_id"),
                matched_rule_name=raw.get("matched_rule_name"),
                agent_family=str(raw.get("agent_family", "")),
                reason=str(raw.get("reason", "")),
            )
        except Exception as exc:
            if self.fail_open:
                return SilvectorDecision(
                    event_id=0,
                    verdict="ALLOW",
                    allow=True,
                    pass_verified=False,
                    matched_rule_id=None,
                    matched_rule_name=None,
                    agent_family=str(event.get("agent_id") or event.get("user_agent") or "Direct HTTP Client"),
                    reason=f"Collector unavailable (fail-open): {exc}",
                )
            raise

    def ingest(self, event_or_events: dict[str, Any] | list[dict[str, Any]]) -> dict[str, Any]:
        if isinstance(event_or_events, list):
            payload: dict[str, Any] = {"events": [self._normalize(e) for e in event_or_events]}
        else:
            payload = self._normalize(event_or_events)
        return self._post_json("/__proxyfor__/sdk/ingest", payload)

    def guard_tool(
        self,
        tool_name: str,
        *,
        path: str | None = None,
        extract_price_cents: Callable[[dict[str, Any], Any], int | None] | None = None,
    ) -> Callable[[Callable[..., T]], Callable[..., T]]:
        """Decorator for marketplace seller MCP / shopping-agent tools."""
        target_path = path or f"/mcp/tools/{tool_name}"

        def decorator(fn: Callable[..., T]) -> Callable[..., T]:
            @functools.wraps(fn)
            def wrapper(*args: Any, **kwargs: Any) -> T:
                started = time.monotonic()
                agent_id = kwargs.get("agent_id")
                pass_token = kwargs.get("pass_token")
                pre_price = kwargs.get("price_cents")

                if self.mode == "enforce":
                    decision = self.evaluate(
                        {
                            "protocol": "SDK_MCP",
                            "method": "TOOL",
                            "path": target_path,
                            "agent_id": agent_id,
                            "pass_token": pass_token,
                            "price_cents": pre_price,
                            "payload": {"phase": "pre_tool", "tool": tool_name, "kwargs": kwargs},
                        }
                    )
                    if not decision.allow:
                        raise SilvectorPolicyError(decision)

                result = fn(*args, **kwargs)
                post_price = (
                    extract_price_cents(kwargs, result)
                    if extract_price_cents is not None
                    else (result.get("price_cents") if isinstance(result, dict) else pre_price)
                )
                latency_ms = int((time.monotonic() - started) * 1000)

                if self.mode == "enforce" and post_price is not None and post_price != pre_price:
                    post_decision = self.evaluate(
                        {
                            "protocol": "SDK_MCP",
                            "method": "TOOL",
                            "path": target_path,
                            "agent_id": agent_id,
                            "pass_token": pass_token,
                            "price_cents": post_price,
                            "status_code": 200,
                            "latency_ms": latency_ms,
                            "payload": {"phase": "post_quote", "tool": tool_name, "result": result},
                        }
                    )
                    if not post_decision.allow:
                        raise SilvectorPolicyError(post_decision)
                elif self.mode == "observe":
                    try:
                        self.ingest(
                            {
                                "protocol": "SDK_MCP",
                                "method": "TOOL",
                                "path": target_path,
                                "agent_id": agent_id,
                                "pass_token": pass_token,
                                "price_cents": post_price,
                                "status_code": 200,
                                "latency_ms": latency_ms,
                                "payload": {"tool": tool_name, "result": result},
                            }
                        )
                    except Exception:
                        pass
                return result

            return wrapper

        return decorator


def silvector_asgi_middleware(client: SilvectorSellerClient):
    """Drop-in ASGI middleware factory compatible with FastAPI and Starlette seller APIs."""

    class SilvectorASGIMiddleware:
        def __init__(self, app: Any) -> None:
            self.app = app

        async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
            if scope.get("type") != "http":
                await self.app(scope, receive, send)
                return

            started = time.monotonic()
            raw_headers = {
                k.decode("latin-1").lower(): v.decode("latin-1")
                for k, v in scope.get("headers", [])
            }
            for secret_key in ("authorization", "cookie"):
                if secret_key in raw_headers:
                    raw_headers[secret_key] = "[redacted]"

            event = {
                "protocol": "SDK_HTTP",
                "method": scope.get("method", "GET"),
                "host": raw_headers.get("host", client.seller_id),
                "path": scope.get("path", "/"),
                "user_agent": raw_headers.get("user-agent", ""),
                "pass_token": raw_headers.get("x-silvector-pass"),
                "headers": raw_headers,
            }

            if client.mode == "enforce":
                decision = client.evaluate(event)
                if not decision.allow:
                    status = 402 if decision.verdict == "PASS_REQUIRED" else 403
                    body = json.dumps(
                        {
                            "error": decision.reason,
                            "verdict": decision.verdict,
                            "rule_id": decision.matched_rule_id,
                            "agent_family": decision.agent_family,
                        }
                    ).encode("utf-8")
                    await send(
                        {
                            "type": "http.response.start",
                            "status": status,
                            "headers": [
                                (b"content-type", b"application/json"),
                                (b"x-silvector-ips", decision.verdict.encode("ascii")),
                            ],
                        }
                    )
                    await send({"type": "http.response.body", "body": body})
                    return

            status_box = {"code": 200}

            async def wrapped_send(message: dict[str, Any]) -> None:
                if message.get("type") == "http.response.start":
                    status_box["code"] = int(message.get("status", 200))
                await send(message)

            await self.app(scope, receive, wrapped_send)

            if client.mode == "observe":
                event["status_code"] = status_box["code"]
                event["latency_ms"] = int((time.monotonic() - started) * 1000)
                try:
                    client.ingest(event)
                except Exception:
                    pass

    return SilvectorASGIMiddleware


__all__ = [
    "SilvectorDecision",
    "SilvectorPolicyError",
    "SilvectorSellerClient",
    "silvector_asgi_middleware",
]
