# Commerce Sandbox Module (`modules/commerce-sandbox/`)

Independent buyer-and-seller testbed demonstrating **Outrider / Silvector** intermediating real web browser and WooCommerce REST API traffic over the wire (`HTTP_PROXY` + Chromium `--proxy-bypass-list=<-loopback>`).

## Components

1. **`woocommerce-seller/server.mjs`** — Multi-page WooCommerce-like storefront + `/wp-json/wc/store/v1/*` Store REST API (`products`, `cart`, `cart/add-item`, `checkout`, `orders`) with session cookies (`wc_cart_id`) and checkout offer negotiation (`offer_cents`). Runs with zero Silvector proxy-awareness by default (optional `WOOCOMMERCE_WITH_SDK=1` enables inline SDK enforcement).
2. **`buyer-agent-browser/agent-browser.mjs`** — Playwright Chromium automated shopper configured with `--proxy-server` pointing at Outrider (`127.0.0.1:8081`) and `--proxy-bypass-list=<-loopback>`, browsing the catalog DOM, calling Store API JSON routes, clicking **Add to Cart**, and submitting checkout offers as OpenAI / Claude / Perplexity / Gemini agents.
3. **`run-sandbox.mjs`** — Starts the WooCommerce seller on `127.0.0.1:4200` and launches real buyer browser sessions routed through Outrider proxy.

## Usage

```sh
# Terminal 1: Start Outrider / Silvector Frontier Runtime (:8081)
./target/release/silvector --web --no-demo --no-open -l 127.0.0.1:8081

# Terminal 2: Start Seller + single buyer browser pass through proxy (:8081)
node modules/commerce-sandbox/run-sandbox.mjs --once

# Continuous live demo loop (with visible Chrome window: add --headed)
node modules/commerce-sandbox/run-sandbox.mjs --loop
```
