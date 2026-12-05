# Agent-to-Agent Commerce Protocol Landscape, Intermediation Impact, and Top-3 Selection

**Project:** Outrider / Silvector Agentic Commerce Showcase  
**Scope:** Requirements `R1` & `R2` — Full-ecosystem protocol survey, Outrider/Silvector intermediation impact assessment, explicit 100-point weighted selection rubric, Top-3 protocol justification, and multi-agent buyer-seller showcase topologies.  
**Status:** Verified against live specifications and `/Users/mac/Outrider` runtime architecture.

---

## 1. Executive Summary

Agentic commerce shifts electronic purchasing from human-driven browser sessions into autonomous, multi-step machine negotiations across discovery, quoting, discounting, authorization, and settlement. This transition creates an acute **intermediation gap** for merchants and network operators: traditional bot-mitigation WAFs only distinguish "human vs. scraper," whereas merchant protection now requires inspecting **agent identity**, **structured quote/discount totals**, **margin floors**, and **cryptographic authorization** across heterogeneous wire protocols.

This report evaluates **nine major protocols and standards** shaping agentic commerce:
1. **ACP** — Agentic Commerce Protocol (OpenAI, Stripe, Meta)
2. **A2A** — Agent2Agent Protocol (Google, Linux Foundation Agentic AI Foundation)
3. **UCP** — Universal Commerce Protocol (Google, Shopify, Etsy, Target, Walmart)
4. **AP2** — Agent Payments Protocol (Google, FIDO Alliance)
5. **x402 (v2)** — HTTP 402 Stablecoin & Payment Protocol (Coinbase, Cloudflare, Linux Foundation `x402 Foundation`)
6. **Visa Intelligent Commerce (VIC) & Trusted Agent Protocol (TAP)** (Visa, Cloudflare)
7. **Mastercard Agent Pay & AP4M** (Mastercard)
8. **MCP Commerce** — Model Context Protocol Commerce & Shop MCP / WebMCP (Anthropic / MCP Foundation, Shopify, Stripe)
9. **NLWeb** — Natural Language Web (Microsoft)

Applying an explicit **100-point weighted selection rubric** grounded in Outrider's three intermediation planes—**Frontier Forward Proxy** (`deployments/frontier/runtime/src/server.rs`), **Seller SDK Middleware** (`@silvector/seller-sdk`), and **MCP Gateway** (`CommerceGateway` on `/mcp`)—the top three protocols selected for full runnable multi-agent buyer-seller showcase implementation are:
- **#1: ACP (91.55 / 100)** — Highest checkout completeness and explicit integer minor-unit `totals` / `discount` / Shared Payment Token (SPT) amount-locking for margin-floor enforcement.
- **#2: A2A (87.90 / 100)** — Unmatched multi-agent negotiation expressiveness (`AgentCard`, JSON-RPC `message/send`, SSE `message/stream`, stateful `INPUT_REQUIRED` counter-offers) where sellers keep pricing policies opaque behind Outrider.
- **#3: UCP (86.70 / 100)** — Standardized `/.well-known/ucp` capability intersection across multi-transport bindings (`rest`, `mcp`, `a2a`), `dev.ucp.shopping.discount`, and cryptographic `dev.ucp.ap2_mandate` authorization.

---

## 2. Protocol Ecosystem Survey

### 2.1 Comparative Protocol Matrix

| Protocol / Standard | Primary Stewards | Discovery & Transport | Core Commerce Primitives | Trust / Payment Primitive |
| :--- | :--- | :--- | :--- | :--- |
| **ACP** (Agentic Commerce Protocol) | OpenAI, Stripe, Meta | `/.well-known/acp.json`; HTTPS REST (`API-Version`, `Idempotency-Key`) | `POST /checkout_sessions`, `GET/POST /checkout_sessions/{id}`, `.../complete`, `.../cancel`, integer minor-unit `totals` | **Shared Payment Tokens (`spt_...`)** scoped to merchant, exact total, currency, TTL |
| **A2A** (Agent2Agent Protocol) | Google, Linux Foundation (AAIF) | `/.well-known/agent-card.json` / `/.well-known/agent.json`; JSON-RPC 2.0 + SSE + gRPC + HTTP+JSON | `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`; `Task` (`SUBMITTED`, `WORKING`, `INPUT_REQUIRED`, `COMPLETED`), `Message`, `Part`, `Artifact` | Signed Agent Cards (RFC 7515 JWS + RFC 8785 JCS); `securitySchemes` (`bearer`, `oauth2`, custom headers e.g. `X-Silvector-Pass`) |
| **UCP** (Universal Commerce Protocol) | Google, Shopify, Etsy, Target, Walmart | `/.well-known/ucp` (profile `2026-01-11`); transport-agnostic (`rest`, `mcp`, `a2a` bindings) | `dev.ucp.shopping.checkout` (`Create/Update/Complete/CancelCheckoutSession`), `dev.ucp.shopping.discount`, fulfillment | Payment handler registry + `dev.ucp.ap2_mandate` (`dev.ucp.shopping.ap2_mandate`) cryptographic mandate extension |
| **AP2** (Agent Payments Protocol) | Google, FIDO Alliance | Embedded payloads in UCP, A2A, or REST checkout flows | `CheckoutMandate` (`mandate.checkout.open.1` / `.1`), `PaymentMandate` (`mandate.payment.open.1` / `.1`) | Verifiable Digital Credentials encoded as **SD-JWT+kb** (ES256 / FIDO trusted-surface user confirmation) |
| **x402 (v2)** | Coinbase, Cloudflare, Linux Foundation (`x402 Foundation`) | HTTP `402 Payment Required` on any URL; CAIP-2 network identifiers | Base64 headers: `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE` | Wallet-based identities + EIP-3009 / USDC stablecoin signed authorization settled via facilitator |
| **Visa Intelligent Commerce / TAP** | Visa, Cloudflare | Standard HTTP(S) requests + Visa Agent Registry Service (VARS) | Trusted Agent Protocol merchant verification + Visa Token Management Service | **IETF RFC 9421** HTTP Message Signatures + consumer-scoped card tokens |
| **Mastercard Agent Pay / AP4M** | Mastercard | Network tokenization APIs + M2M endpoints | Macro retail checkout + high-velocity machine-to-machine micro-transactions | Mastercard Agentic Tokens + **Verifiable Intent** credentials |
| **MCP Commerce** | Anthropic / MCP Foundation, Shopify, Stripe | `/mcp` Streamable HTTP or stdio; `WebMCP` in browser checkout | `tools/list`, `tools/call`, `resources/read`, Shop MCP (`mcp.shop.com`), Outrider MRTR `input_required` | OAuth 2.0 / Gateway capability receipts (`outrider/receipt` Ed25519) |
| **NLWeb** | Microsoft | `/ask`, `/mcp`, Schema.org JSON-LD | Conversational product/knowledge discovery returning Schema.org `Product` / `ItemList` | Relies on downstream MCP or external checkout protocol |

---

### 2.2 Detailed Protocol Analysis

#### 1. ACP — Agentic Commerce Protocol (OpenAI, Stripe, Meta)
ACP defines a stateful REST contract keeping the merchant as the authoritative system of record for inventory, tax, shipping, and discounting while allowing AI shopping agents (such as ChatGPT Instant Checkout) to drive carts end-to-end:
- **Discovery & Versioning:** Merchants advertise capabilities and endpoint URIs at `/.well-known/acp.json`. Every request carries an explicit `API-Version` snapshot header (e.g., `2026-04-17`) and an `Idempotency-Key` header on mutations so retries never duplicate orders or charges.
- **Session State Machine:** Agents create a session via `POST /checkout_sessions` with `line_items` and `currency`, inspect or mutate buyer/shipping/coupon state via `GET` / `POST /checkout_sessions/{id}`, and transition through `not_ready_for_payment` -> `ready_for_payment` -> `completed` (or `canceled` / `expired` / `authentication_required`).
- **Authoritative `totals` Array:** All monetary values use integer minor currency units (cents for USD) in a structured `totals` breakdown (`subtotal`, `discount`, `shipping`, `tax`, `total`), eliminating floating-point drift and providing an unambiguous numeric target for margin-floor enforcement.
- **Delegated Payment (`payment_handlers` & SPTs):** Rather than exposing raw PANs to agents or LLM contexts, ACP advertises `payment.handlers` (e.g., `dev.acp.tokenized.card`) and accepts a single-use **Shared Payment Token (`spt_...`)** bound strictly to `(merchant_id, amount_cents, currency, expires_at)` at `POST /checkout_sessions/{id}/complete`.

#### 2. A2A — Agent2Agent Protocol (Google, Linux Foundation)
Introduced by Google in April 2025 and transferred to the Linux Foundation's Agentic AI Foundation (AAIF), A2A is the standard horizontal protocol for **opaque autonomous agents** collaborating across trust boundaries:
- **Agent Card Discovery (`/.well-known/agent-card.json` / `/.well-known/agent.json`):** Declares `name`, `description`, `protocolVersion` (`1.0`), `supportedInterfaces` (`JSONRPC`, `gRPC`, `HTTP+JSON`), `capabilities` (`streaming`, `pushNotifications`), `skills`, and `securitySchemes`. Version 1.0+ supports **Signed Agent Cards** using RFC 7515 (JWS) and RFC 8785 (JSON Canonicalization Scheme) to prevent capability spoofing.
- **Stateful Negotiation Lifecycle:** Unlike rigid checkout APIs, A2A models multi-turn bargaining natively via `message/send` (synchronous JSON-RPC 2.0) and `message/stream` (SSE real-time task state progression). A `Task` progresses across `TASK_STATE_SUBMITTED` -> `TASK_STATE_WORKING` -> `TASK_STATE_INPUT_REQUIRED` (where a seller emits a counter-offer `Message`/`Part` awaiting buyer acceptance) -> `TASK_STATE_COMPLETED` (emitting a formal `Artifact` containing the quote or persisted `order_id`), with `tasks/get` and `tasks/cancel` for lifecycle control.
- **Opacity Principle:** A2A explicitly keeps each agent's internal prompts, cost basis, and margin floors private. This makes it ideal for seller-side margin protection—provided an intermediation layer inspects the boundary `Parts` before final acceptance settles.

#### 3. UCP — Universal Commerce Protocol (Google, Shopify, Etsy, Target, Walmart)
Co-developed by Google and major retail ecosystems, UCP standardizes retail capability negotiation across multiple underlying transports:
- **Profile & Capability Intersection (`/.well-known/ucp`):** Merchants publish a UCP profile (e.g., `ucp.version: "2026-01-11"`) declaring `services["dev.ucp.shopping"]` with transport bindings (`rest.endpoint`, `a2a.agentCard`, `mcp.endpoint`), capabilities (`dev.ucp.shopping.checkout`, `dev.ucp.shopping.discount`, fulfillment), and `payment_handlers`. Buyer platforms advertise their own profile so both sides compute an exact capability intersection before transacting.
- **Checkout & Extensions:** Mirrors RESTful checkout lifecycle (`CreateCheckoutSession`, `UpdateCheckoutSession`, `CompleteCheckoutSession`, `CancelCheckoutSession`) while separating core cart structure from modular extensions such as `dev.ucp.shopping.discount` (coupon/promo codes) and `dev.ucp.ap2_mandate` (cryptographic checkout/payment authorization).

#### 4. AP2 — Agent Payments Protocol (Google, FIDO Alliance)
Contributed to the FIDO Alliance in 2026, AP2 is not a full shopping/discovery protocol by itself; rather, it is the **cryptographic authorization layer** embedded inside UCP, A2A, or REST flows:
- **v0.2+ Mandate Model:** Consolidates earlier intent/cart concepts into `CheckoutMandate` (open constraint mandate `mandate.checkout.open.1` or cart-bound `mandate.checkout.1`) and `PaymentMandate` (`mandate.payment.open.1` or transaction-bound `mandate.payment.1`).
- **SD-JWT+kb & Trusted Surfaces:** Encodes verifiable credentials using Selective Disclosure JWTs with key binding (`SD-JWT+kb`) and ES256/FIDO hardware-backed signatures captured outside the LLM's untrusted prompt context, proving non-repudiable user spending limits and merchant cart integrity.

#### 5. x402 (v2) (Coinbase, Cloudflare, Linux Foundation)
x402 revives HTTP status `402 Payment Required` for permissionless, stateless machine payments:
- **Wire Loop:** An unauthenticated `GET`/`POST` returns `402` with a Base64-encoded `PAYMENT-REQUIRED` header specifying price, recipient, and CAIP-2 chain/asset (e.g., USDC on Base or Solana). The client signs an EIP-3009 / wallet transfer payload, retries with `PAYMENT-SIGNATURE`, and receives the resource plus a `PAYMENT-RESPONSE` settlement receipt via an on-chain facilitator.
- **v2 Additions:** Wallet-based reusable session identities, CAIP-2 chain identifiers, and Cloudflare Edge / MCP monetization hooks. Strong for pay-per-call API/data monetization, but weak for multi-item physical retail carts, tax/shipping calculation, and coupon negotiation.

#### 6. Visa Intelligent Commerce (VIC) & Trusted Agent Protocol (TAP)
Developed by Visa with Cloudflare, TAP addresses **agent authentication and bot differentiation**:
- **RFC 9421 HTTP Message Signatures:** Agents sign HTTP requests using keys registered in the **Visa Agent Registry Service (VARS)**. Merchants/CDNs verify the signature, agent identity, and consumer intent signal before granting access or provisioning Visa Token Management Service credentials.
- **Scope:** Primarily an authentication, trust-registry, and card-tokenization layer rather than an open cart-negotiation or multi-seller comparison grammar.

#### 7. Mastercard Agent Pay & AP4M
Mastercard's **Agent Pay** (for consumer retail checkout) and **Agent Pay for Machines (AP4M)** (for high-velocity machine-to-machine micro-transactions) pair network tokenization with **Verifiable Intent** credentials (aligned with FIDO/AP2). Like Visa VIC, it governs payment credential trust rather than open multi-turn quote negotiation or merchant-side margin-floor evaluation.

#### 8. MCP Commerce (Anthropic / MCP Foundation, Shopify Shop MCP, Stripe WebMCP)
MCP standardizes tool invocation (`tools/list`, `tools/call`, `resources/read`) over Streamable HTTP or stdio:
- **Ecosystem Footprint:** Shopify's `Shop MCP` exposes catalog/cart/Shop Pay tools across merchants, while Stripe's `WebMCP` embeds structured tool calls inside browser checkout views. Outrider's `CommerceGateway` (`/mcp`) adds **MRTR (`input_required`)** active capability probing and **Ed25519 capability receipts (`outrider/receipt`)**.
- **Role:** Best understood as an **execution and UI-delivery transport** (see `docs/research/generative-ui-mcp-widgets.md`) that carries UCP/ACP commerce actions rather than a standalone cross-merchant discovery and settlement standard.

#### 9. NLWeb (Microsoft)
NLWeb equips publisher sites with a conversational `/ask` endpoint backed by Schema.org JSON-LD (`Product`, `Offer`, `ItemList`) and automatically exposes an `/mcp` interface. It excels at **natural-language catalog discovery** but delegates cart state, coupon logic, negotiation, and payment authorization entirely to downstream protocols.

---

## 3. Outrider / Silvector Intermediation Impact Assessment

Outrider enforces merchant-side commerce governance across three architectural shapes in `/Users/mac/Outrider`:
1. **Shape 1 — Frontier Forward Proxy (`deployments/frontier/runtime/src/server.rs`):** Observes raw TLS `ClientHello` records (`fingerprint/client_hello.rs` computing a documented **JA4-style** local fingerprint—explicitly distinct from official FoxIO JA4 hashes), HTTP headers (`User-Agent`, `API-Version`, `Idempotency-Key`, `x-silvector-pass`), and JSON request payloads (`<= 65,536` bytes buffered for price extraction without breaking streaming or CONNECT tunnels).
2. **Shape 2 — Seller SDK Middleware (`deployments/sdk/typescript/` & `silvector-collector`):** Captures application-boundary telemetry (`/__proxyfor__/sdk/evaluate` and `/__proxyfor__/sdk/ingest`) via `createSilvectorSellerMiddleware` and `wrapShoppingAgentFetch` without requiring MITM TLS interception.
3. **Shape 3 — MCP Gateway (`CommerceGateway` on `/mcp`):** Evaluates `silvector-core` IPS rules (`commerce::ips::evaluate_and_record`) and redeems single-use/quota-tracked Ed25519 capability receipts (`commerce::receipt::ReceiptAuthority`).

Both Shape 1 and Shape 2 evaluate requests through the canonical `silvector-core` policy engine (`core/src/policy.rs`: `classify_agent`, `IpsRule` priority matching, `min_price_cents` floors, and verdicts `ALLOW`, `ALERT`, `BLOCK` -> HTTP `403`, or `PASS_REQUIRED` -> HTTP `402`).

### 3.1 Per-Protocol Intermediation & Disintermediation Matrix

| Protocol | Wire Visibility (Proxy & SDK) | Fingerprinting Surface | Margin-Floor & Coupon-Stacking Inspection | Capability Pass / Receipt Fit | Disintermediation Risk |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **ACP** | **High.** Clear REST JSON on `/checkout_sessions*` (`totals`, `line_items`, `coupon_code`, `payment_token.amount_cents`). | TLS JA4-style + `User-Agent` (`ChatGPT-User`, etc.) + `API-Version` + `Idempotency-Key` cadence. | **Direct.** `totals.total` / `amount_cents` extracted deterministically before `complete`; blocks `AGENT40` / stacked discounts below `min_price_cents`. | **High.** `X-Silvector-Pass` header or SDK context gates discounted checkouts (`402 PASS_REQUIRED` -> `ALLOW`). | **Low–Medium.** Only if a PSP executes SPT capture out-of-band without re-checking merchant order endpoint. |
| **A2A** | **High.** JSON-RPC 2.0 `POST /a2a` (`params.message.parts[*].bid_cents`) + SSE `message/stream`. | TLS JA4-style + JSON-RPC `agent-card` provenance + `User-Agent` / `X-Agent-Id` + multi-turn cadence. | **Direct.** Outrider inspects incoming buyer `bid_cents`, seller counter-offers, and `accept_quote` settlement amounts against `min_price_cents`. | **High.** `securitySchemes` natively accommodates custom `X-Silvector-Pass` headers for gated negotiated prices. | **Medium.** Opaque agent-to-agent negotiation policies hide reasoning; Outrider must sit on `/a2a` ingress or seller SDK. |
| **UCP** | **High.** REST `/ucp/v1/checkout-sessions*` or MCP/A2A bindings; explicit `dev.ucp.shopping.discount` & `ap2_mandate.max_amount_cents`. | TLS JA4-style + UCP client profile headers + transport binding metadata. | **Direct.** `UpdateCheckoutSession` & `CompleteCheckoutSession` expose authoritative totals & mandate ceilings before settlement. | **High.** Complements `ap2_mandate` (user intent) with merchant-side Ed25519 capability receipts (`X-Silvector-Pass`). | **Low–Medium.** Multi-transport (`mcp`/`a2a`) requires unified enforcement in `silvector-core` across all three bindings. |
| **AP2** | **Medium.** Mandates are embedded payloads (`SD-JWT+kb`) inside UCP/A2A/REST. | Relies on carrier protocol (UCP/A2A) + FIDO key attestation metadata. | **Indirect.** Proves *buyer ceiling*, not *seller margin floor*; seller/Outrider must still validate cart price vs `min_price_cents`. | **Medium.** Complementary: AP2 proves buyer authority; Outrider receipt proves merchant entitlement. | **Medium.** If merchant trusts `PaymentMandate` blindly without inspecting applied coupons, margin erosion occurs. |
| **x402 (v2)** | **Medium.** HTTP `402` + Base64 `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` headers. | Wallet address + EIP-3009 signature metadata + TLS JA4-style. | **Weak.** Designed for static per-URL pricing; lacks cart/coupon/multi-SKU negotiation semantics. | **Redundant / Friction.** Both x402 and Outrider use HTTP `402`; header disambiguation (`PAYMENT-REQUIRED` vs `X-Silvector-Pass`) is needed. | **High.** On-chain facilitator settlement can bypass merchant fulfillment checks unless order creation validates IPS & settlement atomically. |
| **Visa VIC / TAP** | **Medium.** HTTP requests with RFC 9421 `Signature` / `Signature-Input` headers. | Strong cryptographic agent identity via VARS public keys + TLS JA4-style. | **None natively.** TAP authenticates the agent but carries no standardized cart/coupon/margin schema. | **Low.** Closed Visa registry trust vs open merchant-issued Ed25519 passes. | **High.** Network-vaulted card credentials can lock merchants into Visa's trust plane without merchant-defined discount rules. |
| **Mastercard AP4M** | **Low–Medium.** Proprietary tokenization APIs & Verifiable Intent envelopes. | Network token metadata + API client telemetry. | **None natively.** Focuses on settlement velocity and spend limits rather than merchant margin floors. | **Low.** Closed network credentialing. | **High.** Closed network rails reduce merchant proxy visibility unless wrapped at the seller gateway. |
| **MCP Commerce** | **High (on `/mcp`).** Full JSON-RPC `tools/call` framing recorded in SQLite `traffic` + IPS. | Active MRTR (`input_required`) probes + passive cadence + TLS JA4-style. | **Direct.** Outrider `CommerceGateway` extracts `price_cents` in `outrider_commerce_quote` / `outrider_commerce_checkout`. | **Native.** First-class `_meta["outrider/receipt"]` & `Authorization: Bearer` Ed25519 redemption. | **Low** inside Outrider `/mcp`; **High** if a client connects directly to third-party Shop MCP bypassing Outrider federation. |
| **NLWeb** | **Medium.** JSON-LD over `/ask` or `/mcp`. | Standard HTTP / MCP client fingerprinting. | **None.** Read-only catalog discovery; no checkout or pricing mutation state machine. | **Low.** Discovery queries rarely require gated capability passes. | **Medium.** Can funnel traffic to off-site aggregators if seller offers lack margin-aware quoting. |

---

## 4. Explicit Weighted Selection Criteria & Top-3 Ranking

### 4.1 100-Point Weighted Rubric (`SPEC.md` §3.3)

| # | Criterion | Weight | Scoring Definition (0–100 raw scale) |
| :---: | :--- | :---: | :--- |
| **1** | **Intermediation Control & Margin-Floor Surface** | **30%** | Degree to which cart totals, line-item discounts, bids, and payment amounts appear explicitly on the wire for synchronous `silvector-core` IPS (`BLOCK` / `PASS_REQUIRED`) enforcement. |
| **2** | **Multi-Agent Negotiation & Comparison Expressiveness** | **25%** | Native support for 1+ buyer agents discovering, comparing, quoting, and conducting multi-turn counter-offers across 2+ heterogeneous seller agents. |
| **3** | **Protocol Completeness & Ecosystem Adoption** | **20%** | Coverage of the full lifecycle (discovery -> cart/quote -> discount -> payment/mandate -> order confirmation) backed by major industry stewards. |
| **4** | **Payment / Mandate Security & Replay Resistance** | **15%** | Scoped single-use tokens, idempotency keys, cryptographic mandates, and compatibility with Outrider Ed25519 capability passes. |
| **5** | **Outrider Stack & WooCommerce / MCP Integration Fit** | **10%** | Clean mapping onto live WooCommerce Store API (`/wp-json/wc/store/v1/*`), SQLite persistence, `@silvector/seller-sdk`, and `/mcp`. |

### 4.2 Transparent Scoring Matrix (All 9 Protocols)

*Weighted Score = `0.30*C1 + 0.25*C2 + 0.20*C3 + 0.15*C4 + 0.10*C5`*

| Rank | Protocol | C1 (30%) | C2 (25%) | C3 (20%) | C4 (15%) | C5 (10%) | **Weighted Total** | Selection |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **1** | **ACP** (Agentic Commerce Protocol) | 96 | 80 | 95 | 95 | 95 | **91.55** | **Selected (#1)** |
| **2** | **A2A** (Agent2Agent Protocol) | 88 | 98 | 82 | 80 | 86 | **87.90** | **Selected (#2)** |
| **3** | **UCP** (Universal Commerce Protocol) | 92 | 82 | 88 | 90 | 75 | **86.70** | **Selected (#3)** |
| **4** | **MCP Commerce** | 90 | 68 | 75 | 85 | 98 | **81.55** | Complementary Transport |
| **5** | **AP2** (Agent Payments Protocol) | 60 | 45 | 65 | 98 | 70 | **63.95** | Embedded inside UCP (#3) |
| **6** | **x402 (v2)** | 52 | 40 | 72 | 82 | 60 | **58.30** | Out of Top 3 |
| **7** | **Visa VIC / TAP** | 40 | 35 | 75 | 90 | 45 | **53.75** | Out of Top 3 |
| **8** | **Mastercard Agent Pay / AP4M** | 35 | 35 | 70 | 88 | 40 | **50.45** | Out of Top 3 |
| **9** | **NLWeb** | 25 | 40 | 60 | 20 | 75 | **40.00** | Discovery Only |

### 4.3 Justification of the Selected Top 3

1. **#1 — OpenAI / Stripe ACP (91.55):** ACP provides the cleanest deterministic enforcement surface for Outrider. Every `checkout_sessions` mutation returns integer minor-unit `totals` (`subtotal`, `discount`, `shipping`, `tax`, `total`), explicit `Idempotency-Key` semantics, and merchant-and-amount-locked Shared Payment Tokens (`payment_token.amount_cents`). Buyers can open parallel sessions against two sellers, compare authoritative totals, trigger an IPS `BLOCK (403)` when stacking `AGENT40` below a `$200.00` floor, and settle cleanly into a real WooCommerce or SQLite order.
2. **#2 — Google / Linux Foundation A2A (87.90):** Where ACP excels at structured cart checkout, A2A excels at **autonomous multi-turn negotiation** (`C2 = 98`). Using `/.well-known/agent-card.json`, JSON-RPC `message/send`, and SSE `message/stream`, a buyer agent can submit a lowball bid (`$165.00`) concurrently to two seller agents, receive live `TASK_STATE_INPUT_REQUIRED` counter-offers above each seller's private floor, observe an IPS `402 PASS_REQUIRED` challenge on a gated offer, and complete settlement by presenting an operator-issued Ed25519 `X-Silvector-Pass`.
3. **#3 — Google / Shopify UCP (86.70):** UCP unifies retail capability intersection (`/.well-known/ucp` `2026-01-11`), multi-transport bindings (`rest`, `mcp`, `a2a`), standardized discounting (`dev.ucp.shopping.discount`), and **AP2 cryptographic mandates** (`dev.ucp.ap2_mandate`). Including UCP alongside ACP and A2A ensures the showcase covers **REST checkout**, **multi-turn agent negotiation**, and **capability-negotiated mandate authorization**—while exercising AP2 mandates directly in a runnable flow.

---

## 5. Multi-Agent Buyer-Seller Commerce Showcase Topologies (`R2`)

To demonstrate realistic agentic commerce under active Outrider intermediation, `ORIGINAL_REQUEST.md` (`R2`) requires topologies where **1+ buyer agents** communicate with **2+ differentiated seller agents** across distinct backends, performing quote comparison, multi-turn negotiation, and policy-gated settlement.

### 5.1 Reference Dual-Seller Showcase Topology

```text
+-------------------------------------------------------------------+
| Buyer Agent Pool (multi-agent-commerce/buyer-agent.mjs)           |
| Personas: OpenAI Shopping Agent | Claude Agent | Gemini Agent     |
| - Discovers sellers, compares quotes, negotiates, holds Pass      |
+---------------------------------+---------------------------------+
                                  | HTTP Forward Proxy (absolute-form URL)
                                  v
+-------------------------------------------------------------------+
| Outrider Frontier Proxy (:8081)                                   |
| - TLS JA4-style ClientHello fingerprinting (client_hello.rs)      |
| - JSON body inspection <= 65,536 B (server.rs)                    |
| - silvector-core IPS evaluation (min_price_cents, require_pass)   |
| - Ed25519 Capability Receipt verification (X-Silvector-Pass)      |
+-----------------+---------------------------------+---------------+
                  |                                 |
                  v                                 v
+---------------------------------+ +-------------------------------+
| Seller 1: Hearth & Studio (:4210)| | Seller 2: Meridian Audio(:4211)|
| - @silvector/seller-sdk enforce | | - @silvector/seller-sdk enforce|
| - WooCommerce Adapter           | | - node:sqlite Store-API clone |
| - Live WordPress + MariaDB:4200 | | - Local SQLite DB (zero Docker)|
| - PRO-ANC-900 $249 (VIP20/AGENT40)| | - PRO-ANC-900 $239 (MERIDIAN15)|
+---------------------------------+ +-------------------------------+
```

### 5.2 Key Multi-Agent Interaction Patterns

1. **Fan-Out Discovery & Normalized Quote Comparison:**
   - The buyer agent probes `/.well-known/acp.json`, `/.well-known/agent-card.json`, and `/.well-known/ucp` on both Seller 1 (`hearth-studio`) and Seller 2 (`meridian-audio`) through Outrider Frontier (`:8081`).
   - Quotes are normalized to minor-unit totals (`total_cents`, `currency`, `shipping_cents`, `discount_cents`), letting the buyer compare differentiated catalog prices (`$249.00` vs `$239.00`) and eligible promo codes (`VIP20` vs `MERIDIAN15`).
2. **Multi-Turn Negotiation & Counter-Offer Convergence (A2A):**
   - Buyer broadcasts an initial `request_quote` / lowball `bid_cents` (`16500` = `$165.00`) via JSON-RPC `message/send`.
   - Each seller agent evaluates its internal `floor_cents` independently: bids below floor (and `>= 50%` of floor) transition the persisted `a2a_tasks` state to `INPUT_REQUIRED` with a seller-computed counter-offer above floor (e.g., `$215.00` vs `$209.00`), streamed back via `message/stream` SSE.
   - Buyer compares counter-offers across sellers, selects the winning offer (`$209.00`), and sends `accept_quote`.
3. **Dual-Plane Outrider Intermediation Checkpoints:**
   - **Proxy Plane (Shape 1):** Before forwarding `POST /checkout_sessions`, `POST /a2a`, or `POST /ucp/v1/checkout-sessions/:id/complete`, Frontier buffers the `<= 65,536`-byte JSON body, extracts `price_cents` from protocol-specific fields (`totals.total`, `payment_token.amount_cents`, `params.message.parts[*].bid_cents`, `payment_mandate.max_amount_cents`), classifies the buyer (`classify_agent`), and enforces active `IpsRule` thresholds.
   - **SDK Plane (Shape 2):** Each seller gateway runs `@silvector/seller-sdk` in fail-closed `enforce` mode (`failOpen: false`), reporting authoritative server-computed totals to `/__proxyfor__/sdk/evaluate` so buyers cannot spoof client-side prices to evade margin floors.
   - **Coupon-Stacking & Pass Handoff:** Deep coupons (`AGENT40`, `DEEP35`) pushing totals under `$200.00` trigger `BLOCK` (HTTP `403`) in both proxy and SDK telemetry (`ips_events`), while `require_pass` rules challenge with `402 PASS_REQUIRED` until the buyer replays with an operator-signed Ed25519 `X-Silvector-Pass` receipt—yielding real persisted WooCommerce/SQLite `order_id` records.
