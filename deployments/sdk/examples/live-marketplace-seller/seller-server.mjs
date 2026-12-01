#!/usr/bin/env node
/**
 * Real Marketplace Seller HTTP Storefront instrumented with @silvector/seller-sdk (Shape 2).
 * Listens on a real TCP port (default 127.0.0.1:4100) and enforces live Silvector IPS policies.
 */
import http from "node:http";
import { createSilvectorSellerMiddleware } from "../../typescript/dist/index.js";

const SILVECTOR_URL = process.env.SILVECTOR_URL ?? "http://127.0.0.1:8081";
const PORT = Number(process.env.SELLER_PORT ?? "4100");
const SELLER_ID = process.env.SELLER_ID ?? "meridian-marketplace.shop";

const CATALOG = [
  { sku: "PRO-ANC-900", title: "Meridian Studio ANC Headphones", list_price_cents: 24900, floor_cents: 20000, stock: 34 },
  { sku: "USB-DAC-24", title: "Reference 24-bit USB DAC", list_price_cents: 17900, floor_cents: 15500, stock: 19 },
  { sku: "DESK-MIC-X", title: "Broadcast XLR Dynamic Mic", list_price_cents: 29900, floor_cents: 25000, stock: 12 },
];

const silvectorMiddleware = createSilvectorSellerMiddleware({
  collectorUrl: SILVECTOR_URL,
  sellerId: SELLER_ID,
  mode: "enforce",
  extractPriceCents: (req) => {
    const parsed = new URL(req.url ?? "/", `http://${SELLER_ID}`);
    const raw = parsed.searchParams.get("offer_cents") ?? parsed.searchParams.get("price_cents");
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.round(n) : null;
  },
  extractPayload: (req) => {
    const parsed = new URL(req.url ?? "/", `http://${SELLER_ID}`);
    return {
      query: Object.fromEntries(parsed.searchParams.entries()),
      storefront: SELLER_ID,
    };
  },
});

export function startSellerStorefront(port = PORT) {
  const server = http.createServer((req, res) => {
    void silvectorMiddleware(req, res, () => {
      const parsed = new URL(req.url ?? "/", `http://${SELLER_ID}`);

      if (parsed.pathname === "/api/catalog") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ seller: SELLER_ID, items: CATALOG }));
        return;
      }

      if (parsed.pathname === "/api/quote") {
        const sku = parsed.searchParams.get("sku") ?? "PRO-ANC-900";
        const item = CATALOG.find((c) => c.sku === sku) ?? CATALOG[0];
        const requested = Number(parsed.searchParams.get("offer_cents") ?? item.list_price_cents);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            seller: SELLER_ID,
            sku: item.sku,
            title: item.title,
            quoted_price_cents: requested,
            currency: "USD",
          }),
        );
        return;
      }

      if (parsed.pathname === "/api/checkout") {
        const sku = parsed.searchParams.get("sku") ?? "PRO-ANC-900";
        const priceCents = Number(parsed.searchParams.get("offer_cents") ?? 24900);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            order_id: `ord_${Date.now()}`,
            seller: SELLER_ID,
            sku,
            settled_price_cents: priceCents,
            status: "confirmed",
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const actualPort = server.address().port;
      resolve({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const started = await startSellerStorefront(PORT);
  console.log(`[seller-storefront] Listening on ${started.url} -> Silvector SDK collector ${SILVECTOR_URL}`);
}
