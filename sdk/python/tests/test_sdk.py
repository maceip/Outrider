import http.server
import json
import threading
import unittest

from silvector_seller import SilvectorPolicyError, SilvectorSellerClient


class _MockCollectorHandler(http.server.BaseHTTPRequestHandler):
    events: list[dict] = []

    def log_message(self, format: str, *args) -> None:
        return

    def do_GET(self) -> None:
        if self.path == "/__proxyfor__/sdk/health":
            payload = {"ok": True, "service": "silvector-seller-sdk-collector", "version": "0.5.21"}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode("utf-8"))
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        self.__class__.events.append(body)

        price = body.get("price_cents")
        if self.path == "/__proxyfor__/sdk/evaluate" and isinstance(price, int) and price < 20000:
            resp = {
                "event_id": len(self.__class__.events),
                "verdict": "BLOCK",
                "allow": False,
                "pass_verified": False,
                "matched_rule_id": "rule-floor",
                "matched_rule_name": "Margin floor",
                "agent_family": body.get("agent_id") or "Python HTTP Agent",
                "reason": "Below seller margin floor",
            }
        else:
            resp = {
                "event_id": len(self.__class__.events),
                "verdict": "ALLOW",
                "allow": True,
                "pass_verified": False,
                "matched_rule_id": None,
                "matched_rule_name": None,
                "agent_family": body.get("agent_id") or "Python HTTP Agent",
                "reason": "Allowed",
            }

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(resp).encode("utf-8"))


class TestPythonSellerSdk(unittest.TestCase):
    def test_evaluate_and_guard_tool(self) -> None:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockCollectorHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = SilvectorSellerClient(
                collector_url=f"http://127.0.0.1:{port}",
                seller_id="py-marketplace-seller",
                mode="enforce",
            )
            self.assertTrue(client.health()["ok"])

            @client.guard_tool("get_quote")
            def get_quote(sku: str, discount: bool = False, agent_id: str = "Claude-Shopper"):
                return {"sku": sku, "price_cents": 15000 if discount else 25000}

            ok_result = get_quote(sku="camera-pro", discount=False)
            self.assertEqual(ok_result["price_cents"], 25000)

            with self.assertRaises(SilvectorPolicyError) as ctx:
                get_quote(sku="camera-pro", discount=True)
            self.assertEqual(ctx.exception.http_status, 403)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
