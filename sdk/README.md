# Silvector Marketplace Seller SDK (Shape 2)

Drop-in instrumentation for **marketplace sellers** exposing catalog/quote/checkout APIs, MCP tool servers, or seller-built shopping agents.

Unlike **Shape 1 (VPC Network Proxy IPS)** — which sits on the network path with zero code changes — **Shape 2 (Seller SDK)** drops into seller application code in 3 lines with zero TLS certificate or VPC routing setup, while streaming 100% real agent traffic, quote prices, fingerprints, and pass verifications into the **same Silvector IPS Console**.

## Packages

| Package | Directory | Target Runtimes | Dependencies |
| :--- | :--- | :--- | :--- |
| `@silvector/seller-sdk` | [`sdk/typescript/`](./typescript/) | Node.js 20+, Express, Next.js App Router, MCP servers, TypeScript shopping agents | Zero external runtime deps |
| `silvector-seller` | [`sdk/python/`](./python/) | Python 3.10+, FastAPI / Starlette ASGI, Python MCP servers, LangChain / agent tool wrappers | Zero external runtime deps |
| Live Real-Traffic Harness | [`sdk/examples/live-marketplace-seller/`](./examples/live-marketplace-seller/) | Local real TCP storefront (`:4100`) + real agent traffic generator across both Shape 1 & Shape 2 | Uses local `@silvector/seller-sdk` |

## 3 Drop-in Surfaces for Marketplace Sellers

### 1. Storefront / Catalog / Checkout HTTP Middleware
```ts
import { createSilvectorSellerMiddleware } from "@silvector/seller-sdk";

app.use(
  "/api",
  createSilvectorSellerMiddleware({
    collectorUrl: "http://127.0.0.1:8081",
    sellerId: "northwind-marketplace",
    mode: "enforce", // "observe" for zero-risk rollout, "enforce" to block/gate inline
  }),
);
```

### 2. Seller MCP Tool Guard (`wrapMcpTool` / `@client.guard_tool`)
```ts
import { SilvectorSellerClient, wrapMcpTool } from "@silvector/seller-sdk";

const silvector = new SilvectorSellerClient({
  collectorUrl: "http://127.0.0.1:8081",
  sellerId: "northwind-marketplace",
  mode: "enforce",
});

export const getQuote = wrapMcpTool(silvector, "get_quote", async (args) => {
  return { sku: args.sku, price_cents: 18500 }; // checked against live IPS margin floor before returning
});
```

### 3. Seller-Built Shopping Agent `fetch` Wrapper
```ts
import { SilvectorSellerClient, wrapShoppingAgentFetch } from "@silvector/seller-sdk";

const silvector = new SilvectorSellerClient({
  collectorUrl: "http://127.0.0.1:8081",
  sellerId: "northwind-marketplace",
  mode: "observe",
});

const agentFetch = wrapShoppingAgentFetch(silvector, {
  agentId: "northwind-concierge-agent",
});
// Every outbound catalog/pricing HTTP request made by your agent now appears live in Silvector IPS.
```

## Live Real-Traffic Verification

```sh
# 1. Build TypeScript SDK
cd sdk/typescript && npm run build && cd ../..

# 2. Run a live marketplace seller storefront + fire real Shape 1 (Proxy) & Shape 2 (SDK) traffic
SILVECTOR_URL=http://127.0.0.1:8081 node sdk/examples/live-marketplace-seller/run-live-traffic.mjs
```
