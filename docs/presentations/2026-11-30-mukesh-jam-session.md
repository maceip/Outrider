# Silvector — Jam Session with Mukesh (Nov 30, 2026 · 3:00 PM)

Interactive HTML slides: [`2026-11-30-mukesh-jam-session.html`](./2026-11-30-mukesh-jam-session.html)

## Slide 1 — Silvector: Agentic Commerce Control Plane
- Built exclusively for **marketplace sellers** facing AI shopping agents.
- **Goal today:** Align on repo shape, two-shape product rollout (VPC IPS + Seller SDK), live real-traffic demo, and GTM materials.

## Slide 2 — The Marketplace Seller Blind Spot
- AI shopping agents (`ChatGPT-User`, `ClaudeBot`, `Perplexity`, MCP shoppers, custom bots) now discover, negotiate, and buy directly against seller endpoints.
- Sellers have no visibility into who the agent is, no margin-floor guardrail before quotes leave the store, and no cryptographic checkout gating.

## Slide 3 — Two Concrete Product Shapes
- **Shape 1 · VPC / Network Proxy IPS ("The Silvector MCP Gateway"):** Native Rust HTTP(S)/MCP network proxy with real wire capture, TLS JA4 fingerprinting, and inline `ALLOW / ALERT / BLOCK / PASS_REQUIRED` enforcement. Zero code changes.
- **Shape 2 · Marketplace Seller SDK (`@silvector/seller-sdk` + `silvector-seller`):** 3-line drop-in SDK for seller APIs, MCP tool servers, and seller-built shopping agents. Zero VPC or TLS cert setup; streams real traffic and enforces floors directly against the same IPS console.

## Slide 4 — Easier Rollout Wedge
1. **Start with Shape 2 SDK (`observe` mode):** 5-minute install, fail-open, immediate agent-traffic telemetry.
2. **Turn on Protection (`enforce` mode):** Margin-floor rules + Ed25519 signed checkout passes.
3. **Expand to Shape 1 VPC IPS:** Full network-perimeter Wireshark/IPS coverage across every seller service.

## Slide 5 — Clean Repo & Brand Asset System
- `proxyfor/` — Native Rust IPS core, TLS/HTTP fingerprinting, SQLite ledger, Ed25519 passes, SDK collector API.
- `dashboard/` — Live Wireshark/IPS Control Plane UI (real traffic only; zero scripted demos).
- `sdk/` — TypeScript & Python Marketplace Seller SDKs + real TCP storefront harness.
- `docs/` + `docs/presentations/` — Architecture specs and partner decks.
- `assets/brand/` — Horizontal/stacked logo+wordmark lockups, ad tiles (`1080x1080`), OG card (`1200x630`), banners, icons, 3D video loops.

## Slide 6 — Live Real-Traffic Demo (No Scripted Smoke & Mirrors)
- Start native Rust IPS: `./target/debug/silvector --web --no-demo -l 127.0.0.1:8081`
- Add a real IPS rule in **Rules** (e.g., `+ $200 Floor Rule` or `+ Pass Gate Rule`).
- Run real TCP traffic across both shapes: `SILVECTOR_URL=http://127.0.0.1:8081 node sdk/examples/live-marketplace-seller/run-live-traffic.mjs`
- Watch real HTTP proxy flows (`Shape 1`) and real SDK storefront & shopping-agent flows (`Shape 2`) stream live, get blocked with `403`, or pass with Ed25519 verification!

## Slide 7 — Jam Session Agenda (Decisions for Today)
1. **First 10 Marketplace Sellers:** Which verticals & storefront stacks (Shopify/headless Next.js/FastAPI/MCP) do we target first?
2. **SDK Distribution Wedge:** Open-source `@silvector/seller-sdk` + free local IPS binary as top-of-funnel?
3. **Packaging & Pricing:** Visibility free vs. margin-floor enforcement & VPC IPS appliance per-seat / GMV tier?
4. **Collateral Next:** What follow-up assets do we cut next from `assets/brand/` for outreach and landing pages?
