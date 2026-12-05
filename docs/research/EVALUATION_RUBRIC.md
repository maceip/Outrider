# Objective Verification & Evaluation Rubric

**Project:** Outrider / Silvector Agentic Commerce Showcase  
**Scope:** Requirements `R1` (Simulated Sell-Side Build-Out & Protocol Research), `R2` (Multi-Agent Buyer-Seller Commerce Flows for Top 3 Protocols), `R3` (Generative UI / Server-Pushed MCP Widgets & Research), and Constitutional Anti-Fabrication / Zero-Regression Invariants.  
**Grading Principle:** **Zero Self-Certification.** No deliverable passes on author attestation, static inspection alone, or mocked/fallback responses. Every criterion below binds to a canonical automated command and a concrete, inspectable runtime artifact (HTTP status code, WooCommerce MariaDB `order_id`, SQLite table row, `ips_events` entry, JSON-RPC / SSE frame, `postMessage` trace, or sandboxed iframe DOM state).

---

## 1. Canonical Verification Commands

All automated checks are executed from `/Users/mac/Outrider` unless noted otherwise:

| Suite ID | Command | Scope Covered |
| :--- | :--- | :--- |
| **CMD-CORE** | `cargo test -p silvector-core` | Deterministic agent classification, IPS priority rule evaluation, SQLite schema/persistence |
| **CMD-SDK** | `./node_modules/.bin/tsc -p deployments/sdk/typescript/tsconfig.json` | `@silvector/seller-sdk` TypeScript build & typecheck |
| **CMD-CONSOLE** | `npm --prefix deployments/frontier/console run typecheck && npm --prefix deployments/frontier/console run build` | Console TypeScript check & static Next.js export embedded into `silvector` |
| **CMD-RUST** | `DYLD_LIBRARY_PATH=/Users/mac/Outrider/native/macos cargo test -p proxyfor` | Frontier runtime unit & integration tests, including `mcp_ui_widgets`, `mcp_commerce_e2e`, `inspector`, `web` |
| **CMD-SHOWCASE** | `node modules/commerce-sandbox/multi-agent-commerce/run-showcase.mjs --protocol all --json` | Live CLI multi-agent buyer-seller showcase across ACP, A2A, and UCP |
| **CMD-E2E** | `npx playwright test` | All 5 browser/end-to-end Playwright specs (`ips_live_console`, `inspector_and_omni`, `commerce_sandbox`, `commerce_protocols_e2e`, `mcp_generative_ui`) |

---

## 2. R1 — Simulated Sell-Side Build-Out & Agent-to-Agent Protocol Research

### 2.1 Protocol Research Rubric (`docs/research/agent-commerce-protocols.md`)

| Criterion ID | Requirement | Verification Check | Concrete Observable Artifact | Pass Condition |
| :--- | :--- | :--- | :--- | :--- |
| **R1-DOC-1** | Survey covers ACP, A2A, UCP, and emerging commerce/payment protocols | Inspect `docs/research/agent-commerce-protocols.md` Sections 1–2 | Comparative matrix & per-protocol analysis covering **9 protocols** (ACP, A2A, UCP, AP2, x402 v2, Visa VIC/TAP, Mastercard Agent Pay/AP4M, MCP Commerce, NLWeb) | All 9 protocols present with transport, discovery URI, commerce primitives, and payment/trust primitive |
| **R1-DOC-2** | Intermediation impact & disintermediation risk analysis grounded in Outrider architecture | Inspect Section 3 of `docs/research/agent-commerce-protocols.md` | Per-protocol matrix evaluating Shape 1 (Proxy), Shape 2 (Seller SDK), Shape 3 (MCP Gateway), JA4-style TLS fingerprinting, margin-floor inspection, and disintermediation risks | Every protocol explicitly mapped onto Outrider's three intermediation planes with disintermediation risks |
| **R1-DOC-3** | Explicit weighted selection criteria justifying Top-3 protocols | Inspect Section 4 of `docs/research/agent-commerce-protocols.md` | 100-point weighted rubric (`30%` Intermediation Control, `25%` Multi-Agent Negotiation, `20%` Protocol Completeness, `15%` Payment/Mandate Security, `10%` Outrider Fit) + ranked scores | Explicit numeric scoring selecting **#1 ACP**, **#2 A2A**, **#3 UCP** |

### 2.2 Simulated Sell-Side Gateway Rubric (`modules/commerce-sandbox/sell-side-gateway/`)

| Criterion ID | Requirement | Verification Command | Concrete Observable Artifact | Pass Condition |
| :--- | :--- | :--- | :--- | :--- |
| **R1-SELL-1** | Live WooCommerce Storefront + MariaDB healthy at `:4200` | `curl -sf http://127.0.0.1:4200/wp-json/wc/store/v1/products` | HTTP `200` JSON array with seeded SKUs (`PRO-ANC-900`, `DESK-MIC-X`, `USB-DAC-24`, `FLD-REC-32`) | HTTP `200`, non-empty product catalog with `PRO-ANC-900` priced at `24900` cents |
| **R1-SELL-2** | Dual Sell-Side Gateway modes (`hearth-studio` WooCommerce + `meridian-audio` SQLite) boot and expose `/health`, `/api/catalog`, `/api/orders`, and Store API routes | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) & **CMD-RUST** (`mcp_ui_widgets`) | `GET /health` HTTP `200` (`mode: "woocommerce" \| "sqlite"`, `upstream_ok: true`, `products_count >= 4`) | Both modes healthy; `GET /api/orders` reads persisted rows from SQLite / WooCommerce |
| **R1-SELL-3** | ACP endpoints (`/.well-known/acp.json`, `POST /checkout_sessions`, `POST /checkout_sessions/:id`, `.../complete`, `.../cancel`) enforce idempotency and scoped SPTs | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) & **CMD-SHOWCASE** | HTTP `201` session with integer minor-unit `totals`, HTTP `200` `status: "completed"` with `order.order_id > 0` | Valid SPT completes real order; `Idempotency-Key` deduplication verified in `idempotency_keys` |
| **R1-SELL-4** | A2A endpoints (`/.well-known/agent-card.json`, `POST /a2a` `message/send`, `message/stream` SSE, `tasks/get`, `tasks/cancel`) support stateful counter-offer negotiation | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) & **CMD-SHOWCASE** | `INPUT_REQUIRED` counter-offer `>= floor_cents`; SSE `text/event-stream` emitting `WORKING` -> `INPUT_REQUIRED` (`final: true`); `COMPLETED` with `order_confirmation` artifact | Persisted task in `a2a_tasks`; `order_id > 0` created only upon `accept_quote` |
| **R1-SELL-5** | UCP endpoints (`/.well-known/ucp`, `POST /ucp/v1/checkout-sessions`, `PUT .../:id`, `POST .../:id/complete`) enforce capability intersection & AP2 mandates | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) & **CMD-SHOWCASE** | `/.well-known/ucp` advertising `dev.ucp.shopping.checkout`, `dev.ucp.shopping.discount`, `dev.ucp.ap2_mandate`; `PUT` discount update; `POST .../complete` with `CheckoutMandate` + `PaymentMandate` | Real persisted order (`order_id > 0`) created in WooCommerce & SQLite |

---

## 3. R2 — Multi-Agent Buyer-Seller Commerce Flows (Top 3 Protocols)

| Criterion ID | Requirement | Verification Command | Concrete Observable Artifact | Pass Condition |
| :--- | :--- | :--- | :--- | :--- |
| **R2-ARCH-1** | Multi-agent buyer-seller showcase architecture & topologies researched | Inspect `docs/research/agent-commerce-protocols.md` Section 5 | Topology diagrams, role separation (`BuyerAgent` vs `SellerAgent` cluster), negotiation & cryptographic handoff analysis | Explicitly covers >=1 buyer agent interacting with >=2 seller agents across quote comparison & negotiation |
| **R2-ACP-1** | ACP multi-seller quote comparison, below-floor IPS block, and dual-backend checkout | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) + **CMD-SHOWCASE** (`--protocol acp`) | `AGENT40` ($149.40) -> HTTP `403` (`X-Silvector-IPS: BLOCK`); `MERIDIAN15` ($203.15) wins comparison -> Seller 2 SQLite `order_id > 0`; Seller 1 list ($249.00) -> WooCommerce `woo_order_id > 0` | Both `seller1.findOrder(wooOrderId)` and `seller2.findOrder(winnerOrderId)` return persisted orders; `ips_events` contains `BLOCK` at `14940` cents and `ALLOW` on `/complete` |
| **R2-A2A-1** | A2A multi-turn bidding, SSE streaming, `402 PASS_REQUIRED` challenge, and Ed25519 retry | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) + **CMD-SHOWCASE** (`--protocol a2a`) | `$165` bid -> both sellers return `INPUT_REQUIRED` counter-offers `>= 20000`; `message/stream` yields `>= 2` SSE frames; unauthorized `accept_quote` -> HTTP `402` (`PASS_REQUIRED`); retry with `X-Silvector-Pass` -> HTTP `200` `COMPLETED` + `order_id > 0` | `ips_events` records `PASS_REQUIRED` followed by `ALLOW` with `pass_verified: true`; persisted order exists in winning seller DB |
| **R2-UCP-1** | UCP capability intersection, discount IPS enforcement, and AP2 mandate settlement | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) + **CMD-SHOWCASE** (`--protocol ucp`) | `AGENT40` ($149.40) and `DEEP35` ($155.35) -> HTTP `403` (`BLOCK`); `MERIDIAN15` + `VIP20` + signed AP2 mandates -> HTTP `200` `completed` on both sellers | Persisted orders verified in **both** Seller 1 WooCommerce (`woo_order_id > 0`) and Seller 2 SQLite (`order_id > 0`); `ips_events` records both `BLOCK` events |
| **R2-UI-1** | Outrider Live IPS Console displays real multi-protocol telemetry | **CMD-E2E** (`commerce_protocols_e2e.spec.ts`) | Playwright assertions on `/__proxyfor__/` (`ips-desktop-workbench`) | Live IPS grid renders `ALLOW`, `BLOCK`, and `PASS REQ` badges across `/checkout_sessions`, `/a2a`, and `/ucp/` paths with `$149.40`, `$155.35`, `$203.15`, and `$249.00` quotes |

---

## 4. R3 — Generative UI / MCP Server-Pushed Widgets & Research

### 4.1 Generative UI Research Rubric (`docs/research/generative-ui-mcp-widgets.md`)

| Criterion ID | Requirement | Verification Check | Concrete Observable Artifact | Pass Condition |
| :--- | :--- | :--- | :--- | :--- |
| **R3-DOC-1** | Documents MCP Apps (`SEP-1865`), OpenAI Apps SDK (`window.openai` / Skybridge), and client capabilities | Inspect `docs/research/generative-ui-mcp-widgets.md` Sections 1–4 | Client capability matrix (ChatGPT Desktop/Web, Claude Desktop/Web, VS Code, Goose, Outrider Inspector, headless clients) & explicit feasibility determination | Clearly proves Outrider's `rmcp` + `CommerceGateway` can push dual-compatible widgets natively |
| **R3-DOC-2** | Documents security, sandboxing, and Outrider IPS / receipt intermediation over widget calls | Inspect `docs/research/generative-ui-mcp-widgets.md` Sections 5–6 | Architecture mapping `sandbox="allow-scripts"`, CSP metadata, and `tools/call` routing through `ips::evaluate_and_record` | All 4 `CommerceGateway` engineering requirements and sandbox boundaries explicitly documented |

### 4.2 MCP Server-Pushed Generative UI & Sandboxed Host Rubric

| Criterion ID | Requirement | Verification Command | Concrete Observable Artifact | Pass Condition |
| :--- | :--- | :--- | :--- | :--- |
| **R3-MCP-1** | `CommerceGateway` negotiates `V_2025_11_25` `initialize` and advertises `io.modelcontextprotocol/ui` extension | **CMD-RUST** (`mcp_ui_widgets`) | `rmcp` `InitializeResult` with `protocol_version == V_2025_11_25` and `capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes == ["text/html;profile=mcp-app"]` | Handshake succeeds; extension capability verified on client `peer_info()` |
| **R3-MCP-2** | `tools/list` and `resources/read` expose dual SEP-1865 + Skybridge bindings and CSP metadata | **CMD-RUST** (`mcp_ui_widgets`) | `outrider_commerce_offer_widget` `_meta.ui.resourceUri == "ui://silvector/commerce-checkout.html"` and `_meta["openai/outputTemplate"] == "ui://silvector/commerce-checkout-skybridge.html"`; `resources/read` returns `text/html;profile=mcp-app` & `text/html+skybridge` with `_meta.ui.csp` | Both templates readable without skill-bundle receipt; HTML contains `ui/initialize`, `ui/notifications/tool-result`, `tools/call`, and `window.openai` |
| **R3-MCP-3** | Live MCP widget tools enforce $200 IPS Margin Floor and create real persisted orders only on `ALLOW` | **CMD-RUST** (`mcp_ui_widgets`) | `outrider_commerce_quote(DEEP35)` -> `is_error: true`, `ips_verdict: "BLOCK"`, `ips_event_id > 0`; `outrider_commerce_checkout(DEEP35)` -> `BLOCK`, `orders.len() == 0`; `outrider_commerce_quote` + `outrider_commerce_checkout` at `$239` -> `ALLOW`, `order_id > 0` | Blocked checkout creates 0 orders on Sell-Side Gateway; allowed checkout creates 1 persisted order matching `order_id` |
| **R3-UI-1** | Console Inspector Host mounts sandboxed `<iframe>` (`SEP-1865`), executes live `postMessage` `tools/call` against WooCommerce, and updates Live IPS | **CMD-E2E** (`mcp_generative_ui.spec.ts`) | `/__proxyfor__/inspector` mounts `[data-testid="mcp-app-iframe"]` (`ui://silvector/commerce-checkout.html`); inside iframe, `AGENT40` -> `Outrider IPS: BLOCK` (`$149.40`); list `$249.00` -> `Outrider IPS: ALLOW` -> `Order Confirmed: #<id>` | Persisted WooCommerce/gateway order verified via `/api/orders` (`woo_order_id > 0`); `/__proxyfor__/` Live IPS displays both `BLOCK` (`$149.40`) and `ALLOW` (`$249.00`) `/mcp/tools/*` events |
| **R3-UI-2** | Console Inspector Host supports `OpenAI Skybridge` (`window.openai`) mode end-to-end | **CMD-E2E** (`mcp_generative_ui.spec.ts`) | Switching to `Skybridge` mounts `ui://silvector/commerce-checkout-skybridge.html`, hydrates `[data-testid="product-select"]` via `window.openai.toolOutput`, and executes `window.openai.callTool` for `AGENT40` -> `Outrider IPS: BLOCK` | Real IPS `BLOCK` verdict rendered inside Skybridge iframe |

---

## 5. Anti-Fabrication, Fail-Closed & Regression Invariants (Constitutional Law 2)

| Invariant ID | Law / Contract Check | Verification Command | Concrete Observable Artifact | Pass Condition |
| :--- | :--- | :--- | :--- | :--- |
| **INT-1** | Unconfigured or unreachable `OUTRIDER_SELLER_URL` / `seller_url` never returns synthetic/fallback products | **CMD-RUST** (`mcp_ui_widgets`, `ui_widgets::tests`) | `outrider_commerce_offer_widget` with empty or unreachable `seller_url` (`http://127.0.0.1:9`) | `is_error == Some(true)` and `structuredContent.products == []` |
| **INT-2** | Sell-Side Gateway with `failOpen: false` fails closed when Outrider collector is unreachable or WooCommerce `:4200` is down | `server.mjs` / `woo-adapter.mjs` error paths & **CMD-E2E** | HTTP `502 Bad Gateway` (`silvector_collector_unreachable` / `woocommerce_unreachable`) | Never returns HTTP `200` with fabricated catalog or fake order IDs |
| **INT-3** | Zero regressions across existing Core, SDK, Console, Frontier Runtime, and Playwright suites | **CMD-CORE**, **CMD-SDK**, **CMD-CONSOLE**, **CMD-RUST**, **CMD-E2E** | All baseline tests (`ips_live_console.spec.ts`, `inspector_and_omni.spec.ts`, `commerce_sandbox.spec.ts`, `mcp_commerce_e2e.rs`, `inspector.rs`, `web.rs`, etc.) | Exit code `0` across all 6 canonical commands with zero skipped showcase tests |
