import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  SilvectorPolicyError,
  SilvectorSellerClient,
  createSilvectorSellerMiddleware,
  wrapMcpTool,
  wrapShoppingAgentFetch,
} from "../dist/index.js";

function startMockCollector() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (url === "/__proxyfor__/sdk/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "silvector-seller-sdk-collector", version: "0.5.21" }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      received.push({ url, body });

      if (url === "/__proxyfor__/sdk/evaluate") {
        const price = body.price_cents;
        if (typeof price === "number" && price < 20000) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              event_id: received.length,
              verdict: "BLOCK",
              allow: false,
              pass_verified: false,
              matched_rule_id: "rule-floor",
              matched_rule_name: "Enforce $200 floor",
              agent_family: "OpenAI Shopping Agent",
              reason: "Quote below $200.00 seller margin floor",
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            event_id: received.length,
            verdict: "ALLOW",
            allow: true,
            pass_verified: false,
            matched_rule_id: null,
            matched_rule_name: null,
            agent_family: body.agent_id || "OpenAI Shopping Agent",
            reason: "No blocking rule matched",
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: 1, results: [] }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("SilvectorSellerClient middleware, MCP tool guard, and shopping agent fetch", async () => {
  const collector = await startMockCollector();
  try {
    const client = new SilvectorSellerClient({
      collectorUrl: collector.url,
      sellerId: "acme-seller",
      mode: "enforce",
    });

    const health = await client.health();
    assert.equal(health.ok, true);

    // 1. MCP tool guard blocks below-floor returned quote
    const guardedQuote = wrapMcpTool(client, "get_quote", async (args) => ({
      sku: args.sku,
      price_cents: args.discount ? 14900 : 22900,
    }));

    const okQuote = await guardedQuote({ sku: "headphones-x", discount: false, agent_id: "ChatGPT-User" });
    assert.equal(okQuote.price_cents, 22900);

    await assert.rejects(
      () => guardedQuote({ sku: "headphones-x", discount: true, agent_id: "ChatGPT-User" }),
      (err) => err instanceof SilvectorPolicyError && err.httpStatus === 403,
    );

    // 2. Node HTTP middleware enforces IPS verdict inline
    const mw = createSilvectorSellerMiddleware({
      collectorUrl: collector.url,
      sellerId: "acme-seller",
      mode: "enforce",
      extractPriceCents: (req) => {
        const u = new URL(req.url ?? "/", "http://localhost");
        const raw = u.searchParams.get("price_cents");
        return raw ? Number(raw) : null;
      },
    });

    const sellerServer = http.createServer((req, res) => {
      void mw(req, res, () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => sellerServer.listen(0, "127.0.0.1", r));
    const sellerPort = sellerServer.address().port;

    try {
      const blocked = await fetch(`http://127.0.0.1:${sellerPort}/api/checkout?price_cents=15000`, {
        headers: { "user-agent": "ChatGPT-User/1.0" },
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.headers.get("x-silvector-ips"), "BLOCK");

      const allowed = await fetch(`http://127.0.0.1:${sellerPort}/api/checkout?price_cents=24900`, {
        headers: { "user-agent": "ChatGPT-User/1.0" },
      });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get("x-silvector-ips"), "ALLOW");

      // 3. Shopping agent fetch wrapper instruments outbound requests
      const observeClient = new SilvectorSellerClient({
        collectorUrl: collector.url,
        sellerId: "acme-seller",
        mode: "observe",
      });
      const agentFetch = wrapShoppingAgentFetch(observeClient, {
        agentId: "seller-concierge-bot",
      });
      const res = await agentFetch(`http://127.0.0.1:${sellerPort}/api/catalog`);
      assert.equal(res.status, 200);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(collector.received.some((r) => r.body.protocol === "SDK_AGENT"));
    } finally {
      await new Promise((r) => sellerServer.close(() => r()));
    }
  } finally {
    await collector.close();
  }
});
