# Silvector Marketplace Seller SDK Deployment (`deployments/sdk/`)

Drop-in integration for **marketplace sellers** who want live AI shopping-agent visibility, margin-floor protection, and pass gating inside their storefront APIs, MCP servers, or seller-built agentic workflows — without deploying a network MITM proxy or installing TLS certificates.

## How It Wires Into `core/`

```text
Seller Storefront / MCP Tool / Shopping Agent
   └── @silvector/seller-sdk (TS) or silvector-seller (Python)
          │  HTTP POST /__proxyfor__/sdk/evaluate  (enforce mode)
          │  HTTP POST /__proxyfor__/sdk/ingest    (observe mode)
          ▼
   ┌──────────────────────────────────────────────────────────────┐
   │  Option A: deployments/sdk/collector (`silvector-collector`) │  <── imports `core/` (`silvector-core`)
   │  Option B: deployments/frontier/runtime (`silvector`)        │  <── imports `core/` (`silvector-core`)
   └──────────────────────────────────────────────────────────────┘
          │
          ▼
   Shared SQLite Ledger (`ips_rules`, `ips_events`) + Live Console UI
```

Both collector targets compile against the **exact same `silvector-core` crate** (`core/`), guaranteeing identical agent fingerprinting, margin-floor rule matching, and event schemas.

## Packages

| Component | Path | Purpose |
| :--- | :--- | :--- |
| Standalone Rust SDK Collector | [`collector/`](./collector/) | Lightweight `silvector-collector` binary pulling directly from `core/` (`cargo run -p silvector-collector`) |
| TypeScript / Node.js SDK | [`typescript/`](./typescript/) | `@silvector/seller-sdk`: Express/Next.js middleware, `wrapMcpTool`, `wrapShoppingAgentFetch` (zero external deps) |
| Python SDK | [`python/`](./python/) | `silvector-seller`: FastAPI/Starlette ASGI middleware, `@client.guard_tool` decorator (zero external deps) |
| Real-Traffic Storefront & Agent Harness | [`examples/live-marketplace-seller/`](./examples/live-marketplace-seller/) | Live Node TCP storefront + live shopping-agent traffic runner across both Frontier Proxy and Seller SDK |

## Quick Run (Real Traffic, Zero Mocks)

```sh
# Build TypeScript SDK
./node_modules/.bin/tsc -p deployments/sdk/typescript/tsconfig.json

# Option A: Point SDK directly at Frontier Runtime (:8081)
SILVECTOR_URL=http://127.0.0.1:8081 node deployments/sdk/examples/live-marketplace-seller/run-live-traffic.mjs

# Option B: Run standalone SDK Collector (:8095) with zero proxy setup
cargo run -p silvector-collector -- --listen 127.0.0.1:8095
SILVECTOR_URL=http://127.0.0.1:8095 node deployments/sdk/examples/live-marketplace-seller/run-live-traffic.mjs
```
