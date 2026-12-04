# Silvector — Agentic Commerce Control Plane for Marketplace Sellers

![Silvector](assets/brand/lockups/silvector-lockup-horizontal-dark-bg.png)

**Real-time visibility, margin-floor enforcement, and cryptographic checkout passes for marketplace sellers facing AI shopping agents.**

Silvector separates its two deployment shapes cleanly in the repository while compiling both against **one shared Rust core (`core/`)**:

1. **Frontier Deployment (`deployments/frontier/`):** Full native Rust HTTP(S)/WS/MCP network proxy (`silvector`) + embedded live IPS Visualization Engine (`console/`). Zero storefront code changes; real wire capture, TLS JA4 fingerprinting, and inline `ALLOW / ALERT / BLOCK / PASS_REQUIRED` enforcement.
2. **Marketplace Seller SDK (`deployments/sdk/`):** Drop-in TypeScript (`@silvector/seller-sdk`) and Python (`silvector-seller`) instrumentation for seller APIs, MCP tools, and agentic shopping workflows, backed by either a standalone Rust SDK Collector (`silvector-collector`) or a Frontier node—both powered by `silvector-core`.

---

## Repository Structure

| Path | Role |
| :--- | :--- |
| [`core/`](./core/) | Shared Rust crate (`silvector-core`) + canonical `schema/ips-protocol.json` — single source of truth for agent fingerprinting, IPS rules, margin floors, and SQLite persistence |
| [`deployments/frontier/`](./deployments/frontier/) | **Frontier Deployment:** `runtime/` (full Rust MCP/HTTP(S) gateway) + `console/` (embedded live IPS Visualization Engine) |
| [`deployments/sdk/`](./deployments/sdk/) | **SDK Deployment:** `collector/` (standalone `silvector-collector` Rust binary pulling from `core/`), `typescript/` (`@silvector/seller-sdk`), `python/` (`silvector-seller`), and `examples/` |
| [`modules/commerce-sandbox/`](./modules/commerce-sandbox/) | **Standalone Commerce Sandbox:** Genuine WordPress + MariaDB + open-source WooCommerce Docker stack (`:4200`) + Automated Playwright Buyer Browser routed through Outrider proxy (`:8081`) |
| [`docs/`](./docs/) | [`ARCHITECTURE.md`](./docs/ARCHITECTURE.md) and interactive presentations under [`docs/presentations/`](./docs/presentations/silvector-overview.html) |
| [`assets/`](./assets/) | Silvector brand lockups, square ad tiles (`1080×1080`), OG cards, banners, icons, stills, and 3D emblem loops |
| [`tests/`](./tests/) | End-to-end Playwright suite verifying Frontier Runtime, standalone SDK Collector, Visualization Engine, and presentation navigation |

---

## Quick Start

```sh
# 1. Build shared core, Frontier Runtime, and standalone SDK Collector
cargo build --workspace

# 2. Launch Frontier Runtime + Visualization Engine (zero synthetic rows)
./target/debug/silvector --web --no-demo --no-open -l 127.0.0.1:8081
open http://localhost:8081/__proxyfor__/

# 3. Fire real TCP traffic across both Frontier Proxy and Seller SDK
./node_modules/.bin/tsc -p deployments/sdk/typescript/tsconfig.json
SILVECTOR_URL=http://127.0.0.1:8081 node deployments/sdk/examples/live-marketplace-seller/run-live-traffic.mjs
```
