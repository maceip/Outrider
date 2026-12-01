# Silvector — Product & Architecture Overview

Interactive HTML deck: [`silvector-overview.html`](./silvector-overview.html)

1. **Silvector: Agentic Commerce Control Plane** — Visibility, margin-floor protection, and cryptographic checkout passes built exclusively for marketplace sellers.
2. **The Seller Blind Spot** — AI shopping agents (`ChatGPT-User`, `ClaudeBot`, `Perplexity`, MCP clients) probe catalogs, hunt discount floors, and attempt checkout without seller visibility or authorization.
3. **One Shared Core (`core/`)** — Single Rust engine (`silvector-core`) + canonical schema (`ips-protocol.json`) powering agent fingerprinting, priority IPS rules, margin-floor checks, and SQLite persistence.
4. **Deployment 1: Frontier Runtime (`deployments/frontier/`)** — Full native Rust HTTP(S)/MCP network proxy + embedded live IPS Visualization Engine (real wire capture, packet/agent dissector, 1-click wire blocking).
5. **Deployment 2: Marketplace Seller SDK (`deployments/sdk/`)** — Drop-in `@silvector/seller-sdk` (TS) & `silvector-seller` (Python) for storefront APIs, MCP tools, and agentic workflows + standalone `silvector-collector` pulling directly from `core/`.
6. **Live Policy Enforcement** — Real SQLite-backed `ALLOW`, `ALERT`, `BLOCK (403)`, and `PASS_REQUIRED (402)` rules enforced identically across wire traffic and SDK calls.
7. **Clean Repository Structure** — Strict separation between `core/`, `deployments/frontier/`, `deployments/sdk/`, `docs/`, and `assets/`.
8. **Rollout & Quickstart** — Land in 5 minutes via fail-open SDK `observe` mode, flip to `enforce`, and expand to Frontier VPC perimeter coverage.
