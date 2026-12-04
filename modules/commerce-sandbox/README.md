# Commerce Sandbox Module (`modules/commerce-sandbox/`)

Genuine **WordPress + MariaDB + open-source WooCommerce** seller stack paired with an **Automated Playwright Buyer Agent Browser** whose HTTP traffic routes strictly through **Outrider / Silvector Frontier Proxy** (`--proxy-server` + `--proxy-bypass-list=<-loopback>`).

## Components

1. **`woocommerce-seller/` (`docker-compose.yml`, `provision-woo.sh`, `manage.mjs`)**
   - Full WordPress + MariaDB 11 + open-source WooCommerce + Storefront theme running on `http://127.0.0.1:4200` (configured completely automatically via `wp-cli`).
   - Seeds 4 Store API / catalog products (`PRO-ANC-900`, `DESK-MIC-X`, `USB-DAC-24`, `FLD-REC-32`), enabled payment gateways (`cod`, `bacs`, `cheque`), shipping zones (`flat_rate`, `free_shipping`), and real discount coupons (`VIP20`, `AGENT40`).
   - Zero custom Silvector plugins inside WordPress: Outrider observes and enforces directly on the network wire.
2. **`buyer-agent-browser/agent-browser.mjs`**
   - Launches Chrome/Chromium routed through Outrider (`127.0.0.1:8081`), queries `/wp-json/wc/store/v1/products`, clicks genuine `Add to cart` DOM buttons (`/?wc-ajax=add_to_cart`), optionally applies a real WooCommerce coupon (`/wp-json/wc/store/v1/cart/apply-coupon`), fills WooCommerce Blocks Checkout (`#email`, `#shipping-*`), and clicks **Place Order** (`POST /wp-json/wc/store/v1/checkout`).
3. **`run-sandbox.mjs`** — Brings up/waits for WooCommerce (`:4200`) and executes real buyer browser passes through Outrider (`:8081`).

## Usage

```sh
# 1. Start Outrider / Silvector Frontier Proxy (:8081)
./target/release/silvector --web --no-demo --no-open -l 127.0.0.1:8081

# 2. Boot & auto-provision real WooCommerce (:4200) and run a full buyer pass
node modules/commerce-sandbox/run-sandbox.mjs --once

# Continuous live loop (add --headed to watch Chrome shop WooCommerce live)
node modules/commerce-sandbox/run-sandbox.mjs --loop
```
