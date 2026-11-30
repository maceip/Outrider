# Silvector Product & Rollout Architecture (Marketplace Sellers Only)

**Thesis:** Marketplace sellers are rapidly receiving traffic from autonomous AI shopping agents (`ChatGPT-User`, `ClaudeBot`, `Perplexity`, MCP shopping clients, and custom purchasing bots), yet sellers have zero native visibility into which agents are querying their catalog, negotiating discounts, or executing checkouts.

Silvector gives **marketplace sellers** one unified, local-first **Agentic Commerce Control Plane** delivered in **two complementary product shapes** that feed the exact same IPS console, fingerprinting engine, and Ed25519 capability pass ledger.

---

## Shape 1 — VPC / Network Proxy IPS Appliance (Zero Code Changes)

- **What it is:** A lean native Rust forward/reverse HTTP(S), WebSocket, and MCP proxy (`proxyfor` / `outrider`) dropped into a seller's VPC, staging network, or operator workstation.
- **Who it is for:** Enterprise marketplace sellers, security/infra teams, and legacy commerce stacks that want Wireshark + IPS-grade visibility and inline enforcement without modifying storefront code.
- **What it captures & enforces on the wire:**
  - Real HTTP/HTTPS/MCP/WS packet capture with full header/body inspection, HAR export, and cURL reproduction.
  - Real passive TLS `ClientHello` (JA4-style) fingerprinting + HTTP header/agent family classification + active MCP capability probing.
  - Real SQLite-persisted IPS policy rules (`ALLOW`, `ALERT`, `BLOCK` → HTTP `403`, `REQUIRE_PASS` → HTTP `402` unless a valid Ed25519 `X-Silvector-Pass` receipt is presented).

---

## Shape 2 — Marketplace Seller SDK (3-Line Drop-In, Fastest Rollout)

- **What it is:** Zero-dependency **TypeScript (`@silvector/seller-sdk`)** and **Python (`silvector-seller`)** packages that marketplace sellers drop directly into their commerce APIs, MCP tool servers, or seller-built shopping/concierge agents.
- **Who it is for:** Fast-moving marketplace sellers and engineering teams who want immediate agent visibility and quote/margin protection **without** installing CA certificates or re-routing VPC network traffic.
- **Three Drop-In Integration Surfaces:**
  1. **Storefront / Checkout HTTP Middleware** (`createSilvectorSellerMiddleware`, `withSilvectorRoute`, `outrider_asgi_middleware`): captures every inbound agent call, extracts quote/order prices, enforces live rules inline (`mode: "enforce"`) or streams async fail-open telemetry (`mode: "observe"`).
  2. **Seller MCP Tool Guard** (`wrapMcpTool`, `@client.guard_tool`): wraps catalog, quoting, and checkout MCP tools to evaluate quotes against margin floors before returning offers to buyer agents.
  3. **Seller Shopping Agent `fetch` Wrapper** (`wrapShoppingAgentFetch`): instruments any shopping/pricing/concierge agent a vendor builds so Silvector has complete visibility across outbound & inbound agent calls.

---

## Shared Control Plane & Unified Data Flow

```text
  Shape 1 (VPC / Network Proxy IPS)            Shape 2 (Marketplace Seller SDK)
  [AI Shopping Agents] -> [Silvector Proxy]     [Seller API / MCP / Shopping Agent + SDK]
              |                                              |
              | Wire HTTP/HTTPS/MCP + TLS JA4                | POST /__proxyfor__/sdk/evaluate|ingest
              v                                              v
        +-----------------------------------------------------------+
        |         Silvector Rust IPS Engine & SQLite Ledger          |
        |  • Agent Fingerprinting   • Live IPS Rules (Floor / Pass) |
        |  • Ed25519 Pass Ledger    • Real-Time SSE Broadcast       |
        +-----------------------------------------------------------+
                                     |
                                     v
             Silvector Live IPS Console (Wireshark-style Split UI)
```

---

## Easier Rollout Strategy (Land & Expand)

| Stage | Shape | Friction | Seller Value Delivered |
| :--- | :--- | :--- | :--- |
| **1. Observe (5 min)** | Shape 2 Seller SDK (`mode: "observe"`) | 3 lines of code, fail-open, zero VPC/TLS changes | Immediate visibility into every AI shopping agent hitting catalog, quotes, and checkout |
| **2. Enforce (Day 2)** | Shape 2 Seller SDK (`mode: "enforce"`) | Flip one config flag + add IPS rules in console | Block below-floor discounts, alert on scraping, require Ed25519 passes on checkout |
| **3. Network Perimeter** | Shape 1 VPC Proxy IPS | Deploy Rust binary/container in seller VPC | Full wire-level TLS JA4 fingerprinting + coverage for legacy services without SDKs |
