# Commerce Sandbox Module (`modules/commerce-sandbox/`)

Genuine **WordPress + MariaDB + open-source WooCommerce** seller stack paired with an **Automated Playwright Buyer Agent Browser** and a **Dual-Mode Sell-Side Commerce Gateway (ACP, A2A, UCP & Store API)** whose traffic is observed and enforced by **Outrider / Silvector**.

## Components

1. **`woocommerce-seller/` (`docker-compose.yml`, `provision-woo.sh`, `manage.mjs`)**
   - Full WordPress + MariaDB 11 + open-source WooCommerce + Storefront theme running on `http://127.0.0.1:4200` (configured completely automatically via `wp-cli`).
   - Seeds 4 Store API / catalog products (`PRO-ANC-900`, `DESK-MIC-X`, `USB-DAC-24`, `FLD-REC-32`), enabled payment gateways (`cod`, `bacs`, `cheque`), shipping zones (`flat_rate`, `free_shipping`), and real discount coupons (`VIP20`, `AGENT40`).
   - Zero custom Silvector plugins inside WordPress: Outrider observes and enforces directly on the network wire.
2. **`buyer-agent-browser/agent-browser.mjs`**
   - Launches Chrome/Chromium routed through Outrider (`127.0.0.1:8081`), queries `/wp-json/wc/store/v1/products`, clicks genuine `Add to cart` DOM buttons (`/?wc-ajax=add_to_cart`), optionally applies a real WooCommerce coupon (`/wp-json/wc/store/v1/cart/apply-coupon`), fills WooCommerce Blocks Checkout (`#email`, `#shipping-*`), and clicks **Place Order** (`POST /wp-json/wc/store/v1/checkout`).
3. **`sell-side-gateway/` (`server.mjs`, `db.mjs`, `woo-adapter.mjs`, `acp.mjs`, `a2a.mjs`, `ucp.mjs`)**
   - Zero-dependency Node 24 (`node:http`, `node:sqlite`, `node:crypto`, `fetch`) protocol gateway instrumented inline with `@silvector/seller-sdk` (`createSilvectorSellerMiddleware` in `enforce` mode, fail-closed when collector is unreachable).
   - **Seller 1 (`hearth-studio`, `--woo-url http://127.0.0.1:4200`, default `:4210`):** Backed by live WordPress/WooCommerce Store API (explicit `wp_woocommerce_session_*` cookie jar + `Nonce` + `Cart-Token` session forwarding) and local `node:sqlite` protocol session persistence (`WAL` mode). Fails closed with HTTP `502` if WooCommerce is unreachable.
   - **Seller 2 (`meridian-audio`, standalone `node:sqlite`, default `:4211`):** Zero-Docker standalone seller seeding differentiated SKUs (`PRO-ANC-900` $239, `DESK-MIC-X` $285, `USB-DAC-24` $169, `FLD-REC-32` $339) and coupons (`MERIDIAN15` 15%, `DEEP35` 35%) with WooCommerce Store API-compatible routes (`/wp-json/wc/store/v1/*`).
   - **Protocols exposed by both sellers:**
     - **ACP:** `GET /.well-known/acp.json`, `POST/GET /checkout_sessions` (and `/acp/checkout_sessions`), `POST /checkout_sessions/:id`, `POST /checkout_sessions/:id/complete` (scoped Shared Payment Token & `Idempotency-Key` enforcement), `POST /checkout_sessions/:id/cancel`.
     - **A2A:** `GET /.well-known/agent-card.json` / `/.well-known/agent.json`, `POST /a2a` JSON-RPC 2.0 (`message/send`, SSE `message/stream`, `tasks/get`, `tasks/cancel`) with stateful counter-offer negotiation.
     - **UCP:** `GET /.well-known/ucp`, `POST /ucp/v1/checkout-sessions`, `GET/PUT /ucp/v1/checkout-sessions/:id`, `POST /ucp/v1/checkout-sessions/:id/complete` (`dev.ucp.ap2_mandate` `CheckoutMandate` + `PaymentMandate` verification), `POST /ucp/v1/checkout-sessions/:id/cancel`.
     - **Operational / Store API:** `GET /health`, `GET /api/catalog`, `GET /api/orders`, `/wp-json/wc/store/v1/*`.
4. **`run-sandbox.mjs`** — Brings up/waits for WooCommerce (`:4200`) and executes real buyer browser passes through Outrider (`:8081`).

## Usage

```sh
# 1. Start Outrider / Silvector Frontier Proxy (:8081)
./target/release/silvector --web --no-demo --no-open -l 127.0.0.1:8081

# 2. Boot & auto-provision real WooCommerce (:4200) and run a full buyer pass
node modules/commerce-sandbox/run-sandbox.mjs --once

# Continuous live loop (add --headed to watch Chrome shop WooCommerce live)
node modules/commerce-sandbox/run-sandbox.mjs --loop

# 3. Start Seller 1 (WooCommerce-backed) and Seller 2 (SQLite-backed) Protocol Gateways
node modules/commerce-sandbox/sell-side-gateway/server.mjs \
  --seller hearth-studio --woo-url http://127.0.0.1:4200 --silvector-url http://127.0.0.1:8081 --port 4210

node modules/commerce-sandbox/sell-side-gateway/server.mjs \
  --seller meridian-audio --silvector-url http://127.0.0.1:8081 --port 4211
```
