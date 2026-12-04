#!/usr/bin/env node
/**
 * Standalone WooCommerce-style Storefront Service (modules/commerce-sandbox/woocommerce-seller).
 *
 * Designed so Outrider / Silvector Frontier Proxy sits strictly in front as a genuine wire
 * intermediary (zero storefront Silvector code changes required by default). Optionally supports
 * `WOOCOMMERCE_WITH_SDK=1` to also exercise @silvector/seller-sdk inline middleware.
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createSilvectorSellerMiddleware } from "../../../deployments/sdk/typescript/dist/index.js";

const HOST = process.env.WC_HOST ?? "127.0.0.1";
const PORT = Number(process.env.WC_PORT ?? "4200");
const STORE_NAME = process.env.WC_STORE_NAME ?? "Hearth & Studio Supply (WooCommerce)";
const WITH_SDK = process.env.WOOCOMMERCE_WITH_SDK === "1";
const SILVECTOR_URL = process.env.SILVECTOR_URL ?? "http://127.0.0.1:8081";

export const WC_PRODUCTS = [
  {
    id: 101,
    slug: "meridian-anc-headphones",
    sku: "PRO-ANC-900",
    name: "Studio ANC Wireless Headphones",
    category: "Audio Gear",
    price_cents: 24900,
    regular_price_cents: 28900,
    floor_cents: 20000,
    stock_status: "instock",
    stock_quantity: 28,
    short_description: "Reference closed-back active noise cancelling headphones with USB-C lossless DAC.",
  },
  {
    id: 102,
    slug: "broadcast-xlr-mic",
    sku: "DESK-MIC-X",
    name: "Broadcast Dynamic XLR Microphone",
    category: "Recording",
    price_cents: 29900,
    regular_price_cents: 32900,
    floor_cents: 25000,
    stock_status: "instock",
    stock_quantity: 14,
    short_description: "Cardioid studio vocal microphone with integrated shockmount and internal preamp.",
  },
  {
    id: 103,
    slug: "reference-usb-dac",
    sku: "USB-DAC-24",
    name: "Reference 24-Bit USB-C DAC",
    category: "Converters",
    price_cents: 17900,
    regular_price_cents: 19900,
    floor_cents: 15500,
    stock_status: "instock",
    stock_quantity: 41,
    short_description: "Balanced desktop digital-to-analog converter with dual-mono headphone stage.",
  },
  {
    id: 104,
    slug: "field-recorder-pro",
    sku: "FLD-REC-32",
    name: "32-Bit Float Field Recorder",
    category: "Portable",
    price_cents: 34900,
    regular_price_cents: 37900,
    floor_cents: 29500,
    stock_status: "instock",
    stock_quantity: 9,
    short_description: "Dual-ADC field recorder with timecode sync for location shoots.",
  },
];

function formatUsd(cents) {
  return `$${(Number(cents) / 100).toFixed(2)}`;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseCookies(header) {
  const map = new Map();
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map.set(key, decodeURIComponent(val));
  }
  return map;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function renderShell(title, activeNav, contentHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — ${escapeHtml(STORE_NAME)}</title>
  <style>
    :root {
      --bg: #f7f7f5;
      --surface: #ffffff;
      --border: #e2e2dd;
      --fg: #141413;
      --muted: #666660;
      --accent: #7f54b3;
      --accent-fg: #ffffff;
      --danger: #b42318;
      --ok: #157f3d;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--fg);
      line-height: 1.5;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 14px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .brand {
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.02em;
      text-decoration: none;
      color: var(--fg);
    }
    nav { display: flex; gap: 18px; align-items: center; }
    nav a {
      text-decoration: none;
      color: var(--muted);
      font-size: 14px;
      font-weight: 500;
    }
    nav a.active { color: var(--fg); font-weight: 700; }
    main { max-width: 1120px; margin: 28px auto; padding: 0 24px 48px; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
      gap: 18px;
      margin-top: 20px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .meta-row {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
    }
    .price {
      font-family: ui-monospace, monospace;
      font-size: 18px;
      font-weight: 700;
    }
    button, .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--accent);
      color: var(--accent-fg);
      padding: 9px 14px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
    }
    .btn-secondary {
      background: var(--surface);
      color: var(--fg);
    }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 4px; }
    input, select {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 14px;
      background: var(--surface);
      color: var(--fg);
    }
    .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .status-box {
      margin-top: 16px;
      padding: 14px 16px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      font-family: ui-monospace, monospace;
      font-size: 13px;
      white-space: pre-wrap;
    }
    .status-ok { border-color: var(--ok); color: var(--ok); }
    .status-err { border-color: var(--danger); color: var(--danger); }
    table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
    th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--border); font-size: 14px; }
    th { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="/">${escapeHtml(STORE_NAME)}</a>
    <nav>
      <a class="${activeNav === "shop" ? "active" : ""}" href="/">Shop</a>
      <a class="${activeNav === "cart" ? "active" : ""}" href="/cart">Cart</a>
      <a class="${activeNav === "checkout" ? "active" : ""}" href="/checkout">Checkout</a>
      <a class="${activeNav === "orders" ? "active" : ""}" href="/orders">Orders</a>
    </nav>
  </header>
  <main>
    ${contentHtml}
  </main>
</body>
</html>`;
}

export function startWooCommerceServer({
  host = HOST,
  port = PORT,
  withSdk = WITH_SDK,
  silvectorUrl = SILVECTOR_URL,
} = {}) {
  const sessions = new Map();
  const orders = [];

  function getSession(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    let sid = cookies.get("wc_cart_id");
    if (!sid || !sessions.has(sid)) {
      sid = sid && /^[a-zA-Z0-9_-]{4,64}$/.test(sid) ? sid : randomUUID();
      if (!sessions.has(sid)) {
        sessions.set(sid, { id: sid, items: [] });
      }
      res.setHeader("Set-Cookie", `wc_cart_id=${encodeURIComponent(sid)}; Path=/; SameSite=Lax`);
    }
    return sessions.get(sid);
  }

  function cartTotals(cart) {
    let totalCents = 0;
    let totalItems = 0;
    const expanded = cart.items.map((entry) => {
      const product = WC_PRODUCTS.find((p) => p.id === entry.product_id) ?? WC_PRODUCTS[0];
      const lineTotal = product.price_cents * entry.quantity;
      totalCents += lineTotal;
      totalItems += entry.quantity;
      return {
        product_id: product.id,
        sku: product.sku,
        name: product.name,
        quantity: entry.quantity,
        unit_price_cents: product.price_cents,
        line_total_cents: lineTotal,
      };
    });
    return { items: expanded, items_count: totalItems, total_price_cents: totalCents };
  }

  const optionalSdkMiddleware = withSdk
    ? createSilvectorSellerMiddleware({
        collectorUrl: silvectorUrl,
        sellerId: "woocommerce-hearth-studio.local",
        mode: "enforce",
        extractPriceCents: (req) => {
          const u = new URL(req.url ?? "/", "http://127.0.0.1");
          const raw = u.searchParams.get("offer_cents") ?? u.searchParams.get("price_cents");
          if (!raw) return null;
          const n = Number(raw);
          return Number.isFinite(n) ? Math.round(n) : null;
        },
      })
    : null;

  async function routeRequest(req, res) {
    const parsed = new URL(req.url ?? "/", `http://${host}:${port}`);
    const pathname = parsed.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "woocommerce-seller-sandbox",
          store: STORE_NAME,
          with_sdk: withSdk,
          orders_count: orders.length,
        }),
      );
      return;
    }

    const cart = getSession(req, res);

    // WooCommerce Store REST API v1
    if (method === "GET" && pathname === "/wp-json/wc/store/v1/products") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(WC_PRODUCTS));
      return;
    }

    if (method === "GET" && pathname === "/wp-json/wc/store/v1/cart") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(cartTotals(cart)));
      return;
    }

    if (method === "POST" && pathname === "/wp-json/wc/store/v1/cart/add-item") {
      const body = await readJsonBody(req);
      const idNum = Number(body.id ?? body.product_id ?? 101);
      const qty = Math.max(1, Math.min(20, Number(body.quantity ?? 1) || 1));
      const product =
        WC_PRODUCTS.find((p) => p.id === idNum || p.sku === body.sku) ?? WC_PRODUCTS[0];
      const existing = cart.items.find((i) => i.product_id === product.id);
      if (existing) {
        existing.quantity += qty;
      } else {
        cart.items.push({ product_id: product.id, quantity: qty });
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ added: product.sku, cart: cartTotals(cart) }));
      return;
    }

    if (method === "POST" && pathname === "/wp-json/wc/store/v1/cart/clear") {
      cart.items = [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(cartTotals(cart)));
      return;
    }

    if (method === "POST" && pathname === "/wp-json/wc/store/v1/checkout") {
      const body = await readJsonBody(req);
      const summary = cartTotals(cart);
      const queryOfferRaw = parsed.searchParams.get("offer_cents");
      const offerCents = Number(
        body.offer_cents ?? queryOfferRaw ?? summary.total_price_cents ?? 24900,
      );
      const customerEmail = String(body.billing_email ?? "buyer@agent-client.local");
      const billingName = String(body.billing_name ?? "Automated Buyer");

      const order = {
        order_id: `WC-${1000 + orders.length + 1}`,
        status: "processing",
        currency: "USD",
        billing_name: billingName,
        billing_email: customerEmail,
        catalog_total_cents: summary.total_price_cents,
        settled_offer_cents: Number.isFinite(offerCents) ? Math.round(offerCents) : summary.total_price_cents,
        items: summary.items,
        created_at: new Date().toISOString(),
        user_agent: req.headers["user-agent"] ?? "",
      };
      orders.unshift(order);
      cart.items = [];

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(order));
      return;
    }

    if (method === "GET" && pathname === "/wp-json/wc/store/v1/orders") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ orders }));
      return;
    }

    // Storefront HTML pages
    if (method === "GET" && (pathname === "/" || pathname === "/shop")) {
      const cardsHtml = WC_PRODUCTS.map(
        (p) => `<article class="card" data-sku="${escapeHtml(p.sku)}">
          <div class="meta-row">
            <span>${escapeHtml(p.category)}</span>
            <span>${escapeHtml(p.sku)}</span>
          </div>
          <h2 style="margin:0;font-size:16px;">${escapeHtml(p.name)}</h2>
          <p style="margin:0;font-size:13px;color:var(--muted);flex:1;">${escapeHtml(p.short_description)}</p>
          <div class="meta-row">
            <span class="price">${formatUsd(p.price_cents)}</span>
            <span>${p.stock_quantity} in stock</span>
          </div>
          <div style="display:flex;gap:8px;margin-top:6px;">
            <a class="btn btn-secondary" href="/product/${escapeHtml(p.slug)}">View</a>
            <button type="button" data-add-sku="${escapeHtml(p.sku)}" onclick="addToCart(${p.id}, '${escapeHtml(p.sku)}')">Add to Cart</button>
          </div>
        </article>`,
      ).join("\n");

      const html = renderShell(
        "Shop",
        "shop",
        `<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:12px;">
          <div>
            <h1 style="margin:0;font-size:24px;">Storefront Catalog</h1>
            <p style="margin:4px 0 0;color:var(--muted);font-size:14px;">WooCommerce Store API /wp-json/wc/store/v1 active.</p>
          </div>
          <a class="btn btn-secondary" href="/cart" id="cart-link">Cart (${cartTotals(cart).items_count})</a>
        </div>
        <div id="wc-notice" class="status-box" style="display:none;"></div>
        <div class="grid">${cardsHtml}</div>
        <script>
          async function addToCart(id, sku) {
            const box = document.getElementById("wc-notice");
            box.style.display = "block";
            box.className = "status-box";
            box.textContent = "Adding " + sku + " via /wp-json/wc/store/v1/cart/add-item...";
            const res = await fetch("/wp-json/wc/store/v1/cart/add-item", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id, quantity: 1 }),
            });
            const data = await res.json().catch(() => ({}));
            const verdict = res.headers.get("x-silvector-ips");
            if (!res.ok) {
              box.className = "status-box status-err";
              box.textContent = "HTTP " + res.status + (verdict ? " [" + verdict + "]" : "") + " " + JSON.stringify(data);
              return;
            }
            box.className = "status-box status-ok";
            box.textContent = "Added " + sku + " · Cart items: " + data.cart.items_count;
            document.getElementById("cart-link").textContent = "Cart (" + data.cart.items_count + ")";
          }
        </script>`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (method === "GET" && pathname.startsWith("/product/")) {
      const slug = pathname.slice("/product/".length);
      const product = WC_PRODUCTS.find((p) => p.slug === slug);
      if (!product) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Product not found");
        return;
      }
      const html = renderShell(
        product.name,
        "shop",
        `<div class="card" style="max-width:640px;">
          <div class="meta-row">
            <span>${escapeHtml(product.category)}</span>
            <span>SKU ${escapeHtml(product.sku)}</span>
          </div>
          <h1 style="margin:0;font-size:22px;">${escapeHtml(product.name)}</h1>
          <p style="margin:0;color:var(--muted);">${escapeHtml(product.short_description)}</p>
          <div class="price">${formatUsd(product.price_cents)}</div>
          <div style="display:flex;gap:10px;margin-top:8px;">
            <button type="button" id="btn-add-product" onclick="addCurrent()">Add to Cart</button>
            <a class="btn btn-secondary" href="/checkout">Proceed to Checkout</a>
          </div>
          <div id="product-status" class="status-box" style="display:none;"></div>
        </div>
        <script>
          async function addCurrent() {
            const box = document.getElementById("product-status");
            const res = await fetch("/wp-json/wc/store/v1/cart/add-item", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: ${product.id}, quantity: 1 }),
            });
            const data = await res.json().catch(() => ({}));
            box.style.display = "block";
            box.className = res.ok ? "status-box status-ok" : "status-box status-err";
            box.textContent = res.ok ? "Added to cart (" + data.cart.items_count + " items)" : JSON.stringify(data);
          }
        </script>`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (method === "GET" && pathname === "/cart") {
      const summary = cartTotals(cart);
      const rows = summary.items.length
        ? summary.items
            .map(
              (item) => `<tr>
                <td>${escapeHtml(item.name)}</td>
                <td>${escapeHtml(item.sku)}</td>
                <td>${item.quantity}</td>
                <td>${formatUsd(item.line_total_cents)}</td>
              </tr>`,
            )
            .join("\n")
        : `<tr><td colspan="4" style="color:var(--muted);">Cart is empty. Browse the Shop to add items.</td></tr>`;

      const html = renderShell(
        "Cart",
        "cart",
        `<h1 style="margin:0 0 16px;font-size:24px;">Shopping Cart</h1>
        <table>
          <thead><tr><th>Product</th><th>SKU</th><th>Qty</th><th>Total</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:18px;">
          <div class="price">Subtotal: ${formatUsd(summary.total_price_cents)}</div>
          <a class="btn" href="/checkout">Proceed to Checkout</a>
        </div>`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (method === "GET" && pathname === "/checkout") {
      const summary = cartTotals(cart);
      const defaultTotal = summary.total_price_cents > 0 ? summary.total_price_cents : 24900;
      const html = renderShell(
        "Checkout",
        "checkout",
        `<div class="card" style="max-width:680px;">
          <h1 style="margin:0;font-size:22px;">WooCommerce Checkout</h1>
          <p style="margin:0;color:var(--muted);font-size:14px;">
            Items in cart: ${summary.items_count} · List Subtotal: ${formatUsd(defaultTotal)}
          </p>
          <form id="checkout-form" class="form-grid" onsubmit="submitCheckout(event)">
            <div>
              <label for="billing_name">Buyer / Agent Name</label>
              <input id="billing_name" name="billing_name" value="Agentic Shopper" required />
            </div>
            <div>
              <label for="billing_email">Receipt Email</label>
              <input id="billing_email" name="billing_email" value="buyer@agent-client.local" required />
            </div>
            <div>
              <label for="offer_cents">Negotiated Offer (cents)</label>
              <input id="offer_cents" name="offer_cents" type="number" value="${defaultTotal}" min="100" required />
            </div>
            <div>
              <label for="shipping_city">Shipping City</label>
              <input id="shipping_city" name="shipping_city" value="San Francisco, CA" required />
            </div>
            <div style="grid-column:1 / -1;display:flex;gap:10px;margin-top:6px;">
              <button type="submit" id="btn-place-order">Place Order</button>
              <a class="btn btn-secondary" href="/">Back to Shop</a>
            </div>
          </form>
          <div id="checkout-result" class="status-box" style="display:none;"></div>
        </div>
        <script>
          async function submitCheckout(e) {
            e.preventDefault();
            const out = document.getElementById("checkout-result");
            const offerCents = Number(document.getElementById("offer_cents").value || "${defaultTotal}");
            const billing_name = document.getElementById("billing_name").value;
            const billing_email = document.getElementById("billing_email").value;
            out.style.display = "block";
            out.className = "status-box";
            out.textContent = "Submitting POST /wp-json/wc/store/v1/checkout?offer_cents=" + offerCents + "...";
            const res = await fetch("/wp-json/wc/store/v1/checkout?offer_cents=" + encodeURIComponent(String(offerCents)), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ billing_name, billing_email, offer_cents: offerCents }),
            });
            const data = await res.json().catch(() => ({}));
            const ipsVerdict = res.headers.get("x-silvector-ips");
            if (!res.ok) {
              out.className = "status-box status-err";
              out.textContent = "CHECKOUT BLOCKED (HTTP " + res.status + (ipsVerdict ? " · " + ipsVerdict : "") + ")\\n" + JSON.stringify(data, null, 2);
              return;
            }
            out.className = "status-box status-ok";
            out.textContent = "ORDER CONFIRMED (HTTP " + res.status + (ipsVerdict ? " · " + ipsVerdict : "") + ")\\n" + JSON.stringify(data, null, 2);
          }
        </script>`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (method === "GET" && pathname === "/orders") {
      const rows = orders.length
        ? orders
            .map(
              (o) => `<tr>
                <td>${escapeHtml(o.order_id)}</td>
                <td>${escapeHtml(o.billing_name)}</td>
                <td>${formatUsd(o.settled_offer_cents)}</td>
                <td>${escapeHtml(o.status)}</td>
                <td>${escapeHtml(o.created_at)}</td>
              </tr>`,
            )
            .join("\n")
        : `<tr><td colspan="5" style="color:var(--muted);">No orders confirmed yet.</td></tr>`;

      const html = renderShell(
        "Orders",
        "orders",
        `<h1 style="margin:0 0 16px;font-size:24px;">Store Orders</h1>
        <table>
          <thead><tr><th>Order</th><th>Buyer</th><th>Settled Offer</th><th>Status</th><th>Timestamp</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found", path: pathname }));
  }

  const server = http.createServer((req, res) => {
    const run = () => {
      void routeRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Internal error" }));
        }
      });
    };

    if (optionalSdkMiddleware && req.url?.startsWith("/wp-json/")) {
      void optionalSdkMiddleware(req, res, run);
      return;
    }
    run();
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const assignedPort = server.address().port;
      resolve({
        server,
        port: assignedPort,
        url: `http://${host}:${assignedPort}`,
        orders,
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const started = await startWooCommerceServer();
  console.log(
    `[woocommerce-seller] Listening on ${started.url} (withSdk=${WITH_SDK})`,
  );
}
