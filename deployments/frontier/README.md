# Silvector Frontier Deployment (`deployments/frontier/`)

The **Frontier Deployment** is the full local/VPC Rust runtime paired with its embedded live IPS Visualization Engine.

## Structure

- [`runtime/`](./runtime/) — Native Rust HTTP(S)/WebSocket/MCP forward & reverse proxy, TLS `ClientHello` JA4 fingerprinting, passive & active agent probing, Ed25519 capability pass authority, `/__proxyfor__/sdk/*` ingestion API, and embedded static UI server (`silvector` binary). Imports [`silvector-core`](../../core/) directly.
- [`console/`](./console/) — Live Wireshark/IPS Visualization Engine (Next.js + HeroUI Pro) built into `console/out/` and compiled directly into the Rust runtime binary.

## Build & Run

```sh
# 1. Build the Visualization Engine static export
cd deployments/frontier/console && npm run build && cd ../../..

# 2. Build the Rust Frontier runtime (embeds console/out and links core/)
cargo build -p proxyfor --bin silvector

# 3. Launch live on 127.0.0.1:8081 (zero synthetic rows)
./target/debug/silvector --web --no-demo --no-open -l 127.0.0.1:8081

# 4. Open Visualization Engine
open http://localhost:8081/__proxyfor__/
```
