#!/usr/bin/env node
/**
 * Fires 100% REAL TCP/HTTP traffic through BOTH Silvector shapes:
 *   Shape 1 (VPC / Network Proxy IPS): raw HTTP requests routed through Silvector's forward proxy
 *   Shape 2 (Marketplace Seller SDK): real shopping-agent calls hitting a live SDK-instrumented storefront
 */
import http from "node:http";
import { SilvectorSellerClient, wrapShoppingAgentFetch } from "../../typescript/dist/index.js";
import { startSellerStorefront } from "./seller-server.mjs";

const SILVECTOR_URL = process.env.SILVECTOR_URL ?? "http://127.0.0.1:8081";
const parsedSilvector = new URL(SILVECTOR_URL);

function sendViaHttpProxy(targetUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: parsedSilvector.hostname,
        port: Number(parsedSilvector.port || 80),
        method: "GET",
        path: targetUrl,
        headers: {
          host: new URL(targetUrl).host,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            ipsHeader: res.headers["x-silvector-ips"] ?? null,
            body: Buffer.concat(chunks).toString("utf8").slice(0, 180),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function main() {
  const storefront = await startSellerStorefront(0);
  try {
    console.log(`[live-traffic] Storefront listening on ${storefront.url}`);
    console.log(`[live-traffic] Silvector collector & proxy: ${SILVECTOR_URL}`);

    // Shape 1: Real traffic routed through the Silvector HTTP network proxy
    const proxy1 = await sendViaHttpProxy(`${storefront.url}/api/catalog`, {
      "user-agent": "ChatGPT-User/1.0 (+https://openai.com/bot)",
    });
    console.log("[Shape 1 · Proxy] ChatGPT-User -> /api/catalog:", proxy1.status, proxy1.ipsHeader);

    const proxy2 = await sendViaHttpProxy(`${storefront.url}/api/quote?sku=PRO-ANC-900&offer_cents=24900`, {
      "user-agent": "PerplexityBot/1.0",
    });
    console.log("[Shape 1 · Proxy] PerplexityBot -> /api/quote ($249):", proxy2.status, proxy2.ipsHeader);

    // Shape 2: Direct calls hitting the SDK-instrumented marketplace seller storefront (no proxy needed!)
    const directLow = await fetch(`${storefront.url}/api/checkout?sku=PRO-ANC-900&offer_cents=14900`, {
      headers: { "user-agent": "ClaudeBot/1.0" },
    });
    console.log(
      "[Shape 2 · Seller SDK] ClaudeBot -> /api/checkout ($149):",
      directLow.status,
      directLow.headers.get("x-silvector-ips"),
    );

    const directHigh = await fetch(`${storefront.url}/api/checkout?sku=PRO-ANC-900&offer_cents=24900`, {
      headers: { "user-agent": "ChatGPT-User/1.0" },
    });
    console.log(
      "[Shape 2 · Seller SDK] ChatGPT-User -> /api/checkout ($249):",
      directHigh.status,
      directHigh.headers.get("x-silvector-ips"),
    );

    // Shape 2b: Seller-built shopping agent wrapping outbound fetch
    const observeClient = new SilvectorSellerClient({
      collectorUrl: SILVECTOR_URL,
      sellerId: "meridian-marketplace.shop",
      mode: "observe",
    });
    const agentFetch = wrapShoppingAgentFetch(observeClient, {
      agentId: "meridian-pricing-agent",
    });
    const agentRes = await agentFetch(`${storefront.url}/api/catalog`);
    console.log("[Shape 2 · Seller Agent Fetch] meridian-pricing-agent -> /api/catalog:", agentRes.status);

    await new Promise((r) => setTimeout(r, 120));
    console.log(`[live-traffic] Done! Inspect real captured flows at ${SILVECTOR_URL}/__proxyfor__/`);
  } finally {
    await new Promise((r) => storefront.server.close(() => r()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
