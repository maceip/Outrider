# Silvector Architecture — Shared Core, Frontier Deployment & Seller SDK

Silvector is an **Agentic Commerce Control Plane built exclusively for marketplace sellers**. It gives sellers real-time visibility into AI shopping agents (`ChatGPT-User`, `ClaudeBot`, `Perplexity`, MCP shopping clients, and custom buying agents), protects seller margin floors, and enforces cryptographic Ed25519 checkout passes.

## Shared-Core Monorepo Design

Both product deployments compile directly against **one shared Rust core (`core/` — `silvector-core`)** and **one canonical protocol schema (`core/schema/ips-protocol.json`)**, separated cleanly under `deployments/`:

```text
                       ┌───────────────────────────────────────────────┐
                       │         core/  (`silvector-core`)             │
                       │  • Deterministic AI agent fingerprinting      │
                       │  • Priority IPS rule & margin-floor evaluator │
                       │  • Canonical SQLite schema & query engine     │
                       │  • Shared JSON schema (`ips-protocol.json`)   │
                       └───────────────────────┬───────────────────────┘
                                               │
                     ┌─────────────────────────┴─────────────────────────┐
                     │                                                   │
                     ▼                                                   ▼
  deployments/frontier/                                 deployments/sdk/
  Full Rust Runtime + Visualization Engine              Drop-In Seller App & Agentic Workflow SDK
  ├── runtime/ (`silvector` binary)                     ├── collector/ (`silvector-collector` binary)
  │   • HTTP/HTTPS/WS/MCP network proxy                 │   • Standalone lightweight collector
  │   • TLS ClientHello JA4 fingerprinting              │   • Zero MITM proxy or TLS CA certs needed
  │   • Ed25519 capability pass authority               ├── typescript/ (`@silvector/seller-sdk`)
  │   • Live `/__proxyfor__/sdk/*` API                  │   • Express / Next.js middleware
  └── console/ (Live Visualization Engine)              │   • MCP tool guard (`wrapMcpTool`)
      • Wireshark/IPS live flow stream                  │   • Agentic workflow `fetch` wrapper
      • Packet & agent fingerprint dissector            ├── python/ (`silvector-seller`)
      • Live policy rule builder & toggle table         │   • FastAPI / Starlette ASGI middleware
      • Connected SDK apps & workflows monitor          │   • `@client.guard_tool` decorator
                                                        └── examples/live-marketplace-seller/
                                                            • Real TCP storefront & agent traffic runner
```

## Two Deployment Models

### 1. Frontier Deployment (`deployments/frontier/`)
- **What it is:** The full native Rust runtime (`silvector`) + embedded real-time IPS Visualization Engine (`console/`).
- **When to deploy:** Sellers or security/platform teams who want zero-code VPC/network perimeter inspection across HTTP, HTTPS, WebSocket, and MCP traffic with TLS JA4 fingerprinting and inline wire enforcement (`ALLOW`, `ALERT`, `BLOCK 403`, `PASS_REQUIRED 402`).
- **Also accepts SDK traffic:** Frontier natively exposes `/__proxyfor__/sdk/evaluate` and `/__proxyfor__/sdk/ingest` so sellers can mix network-proxy coverage and app-level SDK coverage in one console.

### 2. Drop-In Seller SDK (`deployments/sdk/`)
- **What it is:** Zero-dependency TypeScript (`@silvector/seller-sdk`) and Python (`silvector-seller`) libraries plus an optional standalone Rust collector (`deployments/sdk/collector` — `silvector-collector`) backed by `silvector-core`.
- **When to deploy:** Marketplace sellers integrating Silvector directly into storefront APIs, MCP tool servers, or seller-built shopping/pricing agents with zero VPC routing or certificate installation.
- **Rollout progression:**
  1. **Observe (`mode: "observe"`):** Fail-open async telemetry (`/__proxyfor__/sdk/ingest`) — 5-minute install, zero latency impact.
  2. **Enforce (`mode: "enforce"`):** Synchronous policy check (`/__proxyfor__/sdk/evaluate`) — blocks below-floor discounts (`403`) or requires a signed `X-Silvector-Pass` (`402`).
  3. **Frontier Expansion:** Deploy `deployments/frontier/` at the VPC edge for complete wire + TLS visibility across legacy services.
