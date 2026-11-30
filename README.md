# Silvector — Agentic Commerce Control Plane for Marketplace Sellers

![Silvector](assets/brand/lockups/silvector-lockup-horizontal-dark-bg.png)

**Visibility, margin-floor protection, and cryptographic checkout passes for marketplace sellers facing AI shopping agents.**

Silvector runs as **two complementary shapes** backed by one unified Rust IPS engine and live Wireshark-style Control Plane:

1. **Shape 1 — VPC / Network Proxy IPS (`proxyfor/`):** Drop-in HTTP(S), WebSocket, and MCP proxy appliance. Zero code changes; real wire capture, TLS JA4 + passive agent fingerprinting, and inline `ALLOW / ALERT / BLOCK / PASS_REQUIRED` enforcement.
2. **Shape 2 — Marketplace Seller SDK (`sdk/`):** Zero-dependency TypeScript (`@silvector/seller-sdk`) and Python (`silvector-seller`) drop-in packages for seller storefront APIs, MCP tool servers, and seller-built shopping agents. Zero VPC or TLS cert friction; streams real agent traffic and enforces rules directly into the same IPS console.

---

## Repository Structure

| Path | Contents |
| :--- | :--- |
| [`proxyfor/`](./proxyfor/) | Native Rust IPS proxy, TLS/HTTP fingerprinting, SQLite policy engine, Ed25519 pass authority, and `/__proxyfor__/sdk/*` collector |
| [`dashboard/`](./dashboard/) | Live Wireshark/IPS Control Plane UI embedded into the Rust binary (`dashboard/out`) |
| [`sdk/`](./sdk/) | TypeScript & Python Marketplace Seller SDKs + live real-traffic TCP storefront harness |
| [`docs/`](./docs/) | Product architecture ([`PRODUCT_ARCHITECTURE.md`](./docs/PRODUCT_ARCHITECTURE.md)), plans, reviews, and validation |
| [`docs/presentations/`](./docs/presentations/) | Executive decks & jam-session presentations (interactive HTML + Markdown) |
| [`assets/`](./assets/) | Brand lockups (logo + wordmark), square ad icons, social OG cards, banners, icons, stills, and 3D emblem videos |

---

## Run Live Real-Traffic IPS (Shape 1 + Shape 2)

```sh
# 1. Start the local Rust IPS proxy & SDK collector
cargo build -p proxyfor --bin silvector
./target/debug/silvector --web --no-demo -l 127.0.0.1:8081

# 2. Open the Live IPS Console
open http://localhost:8081/__proxyfor__/

# 3. Fire 100% real TCP traffic across both Shape 1 (Proxy) & Shape 2 (Seller SDK)
SILVECTOR_URL=http://127.0.0.1:8081 node sdk/examples/live-marketplace-seller/run-live-traffic.mjs
```
