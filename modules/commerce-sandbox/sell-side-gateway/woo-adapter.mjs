import crypto from "node:crypto";
import {
  DEFAULT_FLOOR_CENTS_BY_SKU,
  GatewayHttpError,
  nowIso,
} from "./db.mjs";

export const FULFILLMENT_OPTIONS = [
  {
    id: "flat_rate:1",
    type: "shipping",
    title: "Standard Ground Shipping",
    subtitle: "3-5 business days",
    amount: 0,
  },
  {
    id: "free_shipping:2",
    type: "shipping",
    title: "Free Economy Shipping",
    subtitle: "5-7 business days",
    amount: 0,
  },
  {
    id: "express_shipping",
    type: "shipping",
    title: "Express Air Courier",
    subtitle: "1-2 business days",
    amount: 1500,
  },
];

function normalizeAddress(buyer = {}) {
  const addr = buyer?.shipping_address ?? buyer?.billing_address ?? buyer ?? {};
  return {
    first_name: String(addr.first_name || buyer.first_name || "Agent"),
    last_name: String(addr.last_name || buyer.last_name || "Buyer"),
    company: String(addr.company || ""),
    address_1: String(addr.address_1 || addr.street || "742 Evergreen Market Way"),
    address_2: String(addr.address_2 || ""),
    city: String(addr.city || "San Francisco"),
    state: String(addr.state || "CA"),
    postcode: String(addr.postcode || addr.postal_code || "94107"),
    country: String(addr.country || "US"),
    email: String(addr.email || buyer.email || "buyer@agent-commerce.local"),
    phone: String(addr.phone || buyer.phone || "4155550199"),
  };
}

function getFloorForSku(sku, listPriceCents, floorRules = {}) {
  if (floorRules && Number.isFinite(floorRules[sku])) {
    return Number(floorRules[sku]);
  }
  if (Number.isFinite(DEFAULT_FLOOR_CENTS_BY_SKU[sku])) {
    return DEFAULT_FLOOR_CENTS_BY_SKU[sku];
  }
  return Math.round(listPriceCents * 0.8);
}

function computeShippingCents(shippingOptionId) {
  const opt = FULFILLMENT_OPTIONS.find((o) => o.id === shippingOptionId);
  return opt ? opt.amount : 0;
}

function formatStoreApiProduct(p) {
  return {
    id: p.id,
    name: p.name,
    sku: p.sku,
    description: p.description,
    short_description: p.description,
    prices: {
      price: String(p.list_price_cents),
      regular_price: String(p.regular_price_cents),
      sale_price: String(p.list_price_cents),
      price_range: null,
      currency_code: p.currency || "USD",
      currency_symbol: "$",
      currency_minor_unit: 2,
      currency_decimal_separator: ".",
      currency_thousand_separator: ",",
      currency_prefix: "$",
      currency_suffix: "",
    },
    is_purchasable: p.stock > 0,
    is_in_stock: p.stock > 0,
    stock_quantity: p.stock,
    floor_cents: p.floor_cents,
  };
}

function captureWooHeaders(res, sessionState) {
  const cookies = { ...(sessionState.cookies ?? {}) };
  if (typeof res.headers.getSetCookie === "function") {
    for (const raw of res.headers.getSetCookie()) {
      const kv = raw.split(";")[0];
      const eq = kv.indexOf("=");
      if (eq > 0) {
        cookies[kv.slice(0, eq).trim()] = kv.slice(eq + 1);
      }
    }
  }
  const nonce = res.headers.get("nonce") || sessionState.nonce || "";
  const cartToken = res.headers.get("cart-token") || sessionState.cartToken || "";
  return { cookies, nonce, cartToken };
}

function buildWooHeaders(sessionState, includeJson = false) {
  const cookieHeader = Object.entries(sessionState.cookies ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  return {
    ...(includeJson ? { "content-type": "application/json" } : {}),
    ...(sessionState.nonce ? { Nonce: sessionState.nonce } : {}),
    ...(sessionState.cartToken ? { "Cart-Token": sessionState.cartToken } : {}),
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };
}

async function wooFetch(url, options = {}) {
  try {
    return await fetch(url, {
      ...options,
      signal: options.signal ?? AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new GatewayHttpError(
      502,
      "upstream_unavailable",
      `WooCommerce upstream unreachable at ${url}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function createWooBackend({ wooUrl, sellerId, db, floorRules = {} }) {
  const baseUrl = wooUrl.replace(/\/+$/, "");

  async function fetchProductsRaw() {
    const res = await wooFetch(`${baseUrl}/wp-json/wc/store/v1/products?per_page=100`);
    if (res.status >= 500) {
      throw new GatewayHttpError(
        502,
        "upstream_error",
        `WooCommerce Store API returned HTTP ${res.status}`,
      );
    }
    if (!res.ok) {
      throw new GatewayHttpError(
        502,
        "upstream_error",
        `WooCommerce Store API products error HTTP ${res.status}`,
      );
    }
    const items = await res.json();
    if (!Array.isArray(items)) {
      throw new GatewayHttpError(502, "upstream_invalid", "WooCommerce returned invalid product list");
    }
    return items;
  }

  async function listNormalizedProducts() {
    const items = await fetchProductsRaw();
    return items.map((p) => {
      const listPriceCents = Number(p?.prices?.price ?? 0);
      const regularPriceCents = Number(p?.prices?.regular_price ?? listPriceCents);
      const sku = String(p.sku || `SKU-${p.id}`);
      return {
        id: Number(p.id),
        sku,
        name: String(p.name || sku),
        description: String(p.short_description || p.description || ""),
        list_price_cents: listPriceCents,
        regular_price_cents: regularPriceCents,
        floor_cents: getFloorForSku(sku, listPriceCents, floorRules),
        stock: p.is_in_stock ? Number(p.stock_quantity ?? 25) : 0,
        currency: String(p?.prices?.currency_code || "USD"),
        raw: p,
      };
    });
  }

  async function resolveProduct(identifier) {
    const products = await listNormalizedProducts();
    const key = String(identifier ?? "").trim();
    const match =
      products.find((p) => p.sku.toUpperCase() === key.toUpperCase()) ??
      (/^\d+$/.test(key) ? products.find((p) => p.id === Number(key)) : null);
    if (!match) {
      throw new GatewayHttpError(404, "product_not_found", `Product not found in WooCommerce: ${identifier}`);
    }
    return match;
  }

  async function initWooCart() {
    const res = await wooFetch(`${baseUrl}/wp-json/wc/store/v1/cart`, { method: "GET" });
    if (res.status >= 500) {
      throw new GatewayHttpError(502, "upstream_error", `WooCommerce cart init failed: HTTP ${res.status}`);
    }
    const session = captureWooHeaders(res, { cookies: {}, nonce: "", cartToken: "" });
    const cart = await res.json();
    return { session, cart };
  }

  async function addItemToWooCart(session, productId, quantity) {
    const res = await wooFetch(`${baseUrl}/wp-json/wc/store/v1/cart/add-item`, {
      method: "POST",
      headers: buildWooHeaders(session, true),
      body: JSON.stringify({ id: Number(productId), quantity: Number(quantity) }),
    });
    if (res.status >= 500) {
      throw new GatewayHttpError(502, "upstream_error", `WooCommerce add-item failed: HTTP ${res.status}`);
    }
    const nextSession = captureWooHeaders(res, session);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new GatewayHttpError(
        res.status,
        body?.code || "woo_add_item_failed",
        body?.message || `WooCommerce add-item failed with HTTP ${res.status}`,
      );
    }
    return { session: nextSession, cart: body };
  }

  async function applyCouponToWooCart(session, couponCode) {
    const res = await wooFetch(`${baseUrl}/wp-json/wc/store/v1/cart/apply-coupon`, {
      method: "POST",
      headers: buildWooHeaders(session, true),
      body: JSON.stringify({ code: String(couponCode).trim() }),
    });
    if (res.status >= 500) {
      throw new GatewayHttpError(502, "upstream_error", `WooCommerce apply-coupon failed: HTTP ${res.status}`);
    }
    const nextSession = captureWooHeaders(res, session);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new GatewayHttpError(
        400,
        body?.code || "invalid_coupon",
        body?.message || `Coupon '${couponCode}' rejected by WooCommerce`,
      );
    }
    return { session: nextSession, cart: body };
  }

  async function quoteCart({
    lineItems,
    couponCode = null,
    shippingOptionId = "flat_rate:1",
    existingWooSession = null,
    applyCouponOnly = false,
  }) {
    const products = await listNormalizedProducts();
    const resolvedItems = [];
    for (const item of lineItems) {
      const idOrSku = String(item?.id ?? item?.sku ?? "").trim();
      const qty = Math.max(1, Math.floor(Number(item?.quantity ?? 1)));
      const product =
        products.find((p) => p.sku.toUpperCase() === idOrSku.toUpperCase()) ??
        (/^\d+$/.test(idOrSku) ? products.find((p) => p.id === Number(idOrSku)) : null);
      if (!product) {
        throw new GatewayHttpError(404, "product_not_found", `Unknown SKU/product: ${idOrSku}`);
      }
      resolvedItems.push({ product, quantity: qty });
    }

    let session;
    let cart;
    if (existingWooSession && applyCouponOnly && couponCode) {
      const applied = await applyCouponToWooCart(existingWooSession, couponCode);
      session = applied.session;
      cart = applied.cart;
    } else {
      const init = await initWooCart();
      session = init.session;
      cart = init.cart;
      for (const entry of resolvedItems) {
        const added = await addItemToWooCart(session, entry.product.id, entry.quantity);
        session = added.session;
        cart = added.cart;
      }
      if (couponCode) {
        const applied = await applyCouponToWooCart(session, couponCode);
        session = applied.session;
        cart = applied.cart;
      }
    }

    const subtotal = Number(cart?.totals?.total_items ?? 0);
    const discount = Number(cart?.totals?.total_discount ?? 0);
    const wooShipping = Number(cart?.totals?.total_shipping ?? 0);
    const shipping =
      shippingOptionId === "express_shipping" ? 1500 : wooShipping;
    const tax = Number(cart?.totals?.total_tax ?? 0);
    const total = Math.max(0, subtotal - discount + shipping + tax);

    const mappedItems = resolvedItems.map((entry) => {
      const cartItem = Array.isArray(cart?.items)
        ? cart.items.find((ci) => Number(ci.id) === entry.product.id)
        : null;
      const lineSub = Number(cartItem?.totals?.line_subtotal ?? entry.product.list_price_cents * entry.quantity);
      const lineTotal = Number(cartItem?.totals?.line_total ?? lineSub);
      const lineDisc = Math.max(0, lineSub - lineTotal);
      return {
        id: entry.product.sku,
        product_id: entry.product.id,
        sku: entry.product.sku,
        name: entry.product.name,
        quantity: entry.quantity,
        unit_amount: entry.product.list_price_cents,
        base_amount: lineSub,
        discount_amount: lineDisc,
        subtotal: lineSub,
        total: lineTotal,
      };
    });

    return {
      line_items: mappedItems,
      totals: {
        subtotal,
        discount,
        shipping,
        tax,
        total,
      },
      currency: String(cart?.totals?.currency_code || "USD"),
      woo_session: session,
      woo_cart: cart,
    };
  }

  async function completeCheckout({
    protocol,
    sessionId,
    lineItems,
    couponCode = null,
    buyer = {},
    shippingOptionId = "flat_rate:1",
    wooSession = null,
    overrideTotalCents = null,
  }) {
    let activeSession = wooSession;
    let activeQuote = null;
    if (!activeSession) {
      activeQuote = await quoteCart({ lineItems, couponCode, shippingOptionId });
      activeSession = activeQuote.woo_session;
    }

    const address = normalizeAddress(buyer);
    const checkoutPayload = {
      billing_address: address,
      shipping_address: address,
      payment_method: "cod",
      customer_note: `Silvector ${protocol} session ${sessionId}`,
    };

    const res = await wooFetch(`${baseUrl}/wp-json/wc/store/v1/checkout`, {
      method: "POST",
      headers: buildWooHeaders(activeSession, true),
      body: JSON.stringify(checkoutPayload),
    });
    if (res.status >= 500) {
      throw new GatewayHttpError(502, "upstream_error", `WooCommerce checkout failed: HTTP ${res.status}`);
    }
    const wooResult = await res.json().catch(() => ({}));
    if (!res.ok || !Number(wooResult?.order_id)) {
      throw new GatewayHttpError(
        res.ok ? 502 : res.status,
        wooResult?.code || "woo_checkout_failed",
        wooResult?.message || "WooCommerce checkout did not produce an order_id",
        wooResult,
      );
    }

    const wooOrderId = Number(wooResult.order_id);
    const totals = activeQuote?.totals ?? {
      subtotal: lineItems.reduce((acc, li) => acc + Number(li.base_amount ?? li.subtotal ?? 0), 0),
      discount: lineItems.reduce((acc, li) => acc + Number(li.discount_amount ?? 0), 0),
      shipping: computeShippingCents(shippingOptionId),
      tax: 0,
      total:
        overrideTotalCents ??
        lineItems.reduce((acc, li) => acc + Number(li.total ?? li.base_amount ?? 0), 0),
    };
    const finalTotal = overrideTotalCents !== null ? Number(overrideTotalCents) : totals.total;

    const orderRecord = {
      order_id: String(wooOrderId),
      woo_order_id: wooOrderId,
      seller_id: sellerId,
      protocol,
      session_id: sessionId,
      line_items: lineItems,
      coupon_code: couponCode ?? null,
      subtotal_cents: totals.subtotal,
      discount_cents: totals.discount,
      shipping_cents: totals.shipping,
      tax_cents: totals.tax,
      total_cents: finalTotal,
      currency: "USD",
      buyer: address,
      status: String(wooResult.status || "processing"),
      created_at: nowIso(),
    };

    db.insertOrder(orderRecord);

    return {
      order_id: wooOrderId,
      woo_order_id: wooOrderId,
      order_number: String(wooResult.order_number ?? wooOrderId),
      total_cents: finalTotal,
      currency: "USD",
      seller_id: sellerId,
      status: orderRecord.status,
    };
  }

  async function handleStoreApi({ method, pathname, query, body, headers }) {
    if (pathname === "/wp-json/wc/store/v1/products" && method === "GET") {
      const products = await fetchProductsRaw();
      return { status: 200, body: products };
    }

    const inboundSession = {
      cookies: {},
      nonce: headers["nonce"] || "",
      cartToken: headers["cart-token"] || "",
    };
    if (headers["cookie"]) {
      for (const part of String(headers["cookie"]).split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          inboundSession.cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
        }
      }
    }

    const upstreamUrl = `${baseUrl}${pathname}${query || ""}`;
    const res = await wooFetch(upstreamUrl, {
      method,
      headers: buildWooHeaders(inboundSession, method !== "GET"),
      ...(method !== "GET" && body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (res.status >= 500) {
      throw new GatewayHttpError(502, "upstream_error", `WooCommerce returned HTTP ${res.status}`);
    }

    const outHeaders = {};
    const nonce = res.headers.get("nonce");
    const cartToken = res.headers.get("cart-token");
    if (nonce) outHeaders["nonce"] = nonce;
    if (cartToken) outHeaders["cart-token"] = cartToken;
    if (typeof res.headers.getSetCookie === "function") {
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) outHeaders["set-cookie"] = setCookies;
    }

    const json = await res.json().catch(() => ({}));
    if (pathname === "/wp-json/wc/store/v1/checkout" && method === "POST" && res.ok && Number(json?.order_id) > 0) {
      db.insertOrder({
        order_id: String(json.order_id),
        woo_order_id: Number(json.order_id),
        seller_id: sellerId,
        protocol: "WC_STORE_API",
        session_id: inboundSession.cartToken || `wc_${json.order_id}`,
        line_items: [],
        coupon_code: null,
        subtotal_cents: Number(json?.totals?.total_items ?? 0),
        discount_cents: Number(json?.totals?.total_discount ?? 0),
        shipping_cents: Number(json?.totals?.total_shipping ?? 0),
        tax_cents: Number(json?.totals?.total_tax ?? 0),
        total_cents: Number(json?.totals?.total_price ?? 0),
        currency: String(json?.totals?.currency_code || "USD"),
        buyer: json?.billing_address ?? {},
        status: String(json?.status || "processing"),
        created_at: nowIso(),
      });
    }
    return { status: res.status, headers: outHeaders, body: json };
  }

  return {
    mode: "woocommerce",
    sellerId,
    listProducts: listNormalizedProducts,
    resolveProduct,
    quoteCart,
    completeCheckout,
    handleStoreApi,
  };
}

export function createSqliteBackend({ sellerId, db, floorRules = {} }) {
  async function listNormalizedProducts() {
    return db.listProducts().map((p) => ({
      ...p,
      floor_cents: getFloorForSku(p.sku, p.list_price_cents, floorRules),
    }));
  }

  async function resolveProduct(identifier) {
    const p = db.getProductBySkuOrId(identifier);
    if (!p) {
      throw new GatewayHttpError(404, "product_not_found", `Product not found: ${identifier}`);
    }
    return {
      ...p,
      floor_cents: getFloorForSku(p.sku, p.list_price_cents, floorRules),
    };
  }

  function calculateTotalsSync({ lineItems, couponCode = null, shippingOptionId = "flat_rate:1" }) {
    let subtotal = 0;
    const resolved = [];
    for (const item of lineItems) {
      const idOrSku = String(item?.id ?? item?.sku ?? "").trim();
      const qty = Math.max(1, Math.floor(Number(item?.quantity ?? 1)));
      const product = db.getProductBySkuOrId(idOrSku);
      if (!product) {
        throw new GatewayHttpError(404, "product_not_found", `Unknown SKU/product: ${idOrSku}`);
      }
      if (product.stock < qty) {
        throw new GatewayHttpError(
          409,
          "out_of_stock",
          `Insufficient stock for ${product.sku} (available ${product.stock})`,
        );
      }
      const lineSub = product.list_price_cents * qty;
      subtotal += lineSub;
      resolved.push({ product, quantity: qty, lineSub });
    }

    let discount = 0;
    let coupon = null;
    if (couponCode) {
      coupon = db.getCoupon(couponCode);
      if (!coupon) {
        throw new GatewayHttpError(400, "invalid_coupon", `Coupon '${couponCode}' does not exist`);
      }
      if (coupon.discount_type === "percent") {
        discount = Math.round((subtotal * coupon.percent_off) / 100);
      } else {
        discount = Math.min(subtotal, coupon.amount_cents);
      }
    }

    const shipping = computeShippingCents(shippingOptionId);
    const tax = 0;
    const total = Math.max(0, subtotal - discount + shipping + tax);

    let remainingDiscount = discount;
    const mappedItems = resolved.map((entry, idx) => {
      const itemDisc =
        idx === resolved.length - 1
          ? remainingDiscount
          : Math.round((entry.lineSub / Math.max(1, subtotal)) * discount);
      remainingDiscount = Math.max(0, remainingDiscount - itemDisc);
      return {
        id: entry.product.sku,
        product_id: entry.product.id,
        sku: entry.product.sku,
        name: entry.product.name,
        quantity: entry.quantity,
        unit_amount: entry.product.list_price_cents,
        base_amount: entry.lineSub,
        discount_amount: itemDisc,
        subtotal: entry.lineSub,
        total: Math.max(0, entry.lineSub - itemDisc),
      };
    });

    return {
      line_items: mappedItems,
      totals: { subtotal, discount, shipping, tax, total },
      currency: "USD",
      woo_session: null,
      coupon,
    };
  }

  async function quoteCart(params) {
    return calculateTotalsSync(params);
  }

  function nextNumericOrderId() {
    const row = db.db
      .prepare("SELECT COALESCE(MAX(CAST(order_id AS INTEGER)), 10000) AS max_id FROM orders")
      .get();
    return Number(row?.max_id ?? 10000) + 1;
  }

  async function completeCheckout({
    protocol,
    sessionId,
    lineItems,
    couponCode = null,
    buyer = {},
    shippingOptionId = "flat_rate:1",
    overrideTotalCents = null,
  }) {
    const address = normalizeAddress(buyer);
    return db.withTransaction(() => {
      for (const li of lineItems) {
        db.decrementProductStock(li.sku ?? li.id, li.quantity);
      }
      const orderId = nextNumericOrderId();
      const subtotal = lineItems.reduce((acc, li) => acc + Number(li.base_amount ?? li.subtotal ?? 0), 0);
      const discount = lineItems.reduce((acc, li) => acc + Number(li.discount_amount ?? 0), 0);
      const shipping = computeShippingCents(shippingOptionId);
      const computedTotal = Math.max(0, subtotal - discount + shipping);
      const finalTotal = overrideTotalCents !== null ? Number(overrideTotalCents) : computedTotal;

      db.insertOrder({
        order_id: String(orderId),
        woo_order_id: null,
        seller_id: sellerId,
        protocol,
        session_id: sessionId,
        line_items: lineItems,
        coupon_code: couponCode ?? null,
        subtotal_cents: subtotal,
        discount_cents: discount,
        shipping_cents: shipping,
        tax_cents: 0,
        total_cents: finalTotal,
        currency: "USD",
        buyer: address,
        status: "confirmed",
        created_at: nowIso(),
      });

      return {
        order_id: orderId,
        woo_order_id: null,
        order_number: String(orderId),
        total_cents: finalTotal,
        currency: "USD",
        seller_id: sellerId,
        status: "confirmed",
      };
    });
  }

  function formatStoreCartResponse(cart) {
    const quoted =
      cart.items.length > 0
        ? calculateTotalsSync({
            lineItems: cart.items,
            couponCode: cart.coupons[0] ?? null,
            shippingOptionId: cart.selected_shipping_rate,
          })
        : {
            line_items: [],
            totals: { subtotal: 0, discount: 0, shipping: 0, tax: 0, total: 0 },
            currency: "USD",
          };

    return {
      items: quoted.line_items.map((li) => ({
        key: crypto.createHash("md5").update(`${li.product_id}:${li.sku}`).digest("hex"),
        id: li.product_id,
        sku: li.sku,
        name: li.name,
        quantity: li.quantity,
        prices: {
          price: String(li.unit_amount),
          regular_price: String(li.unit_amount),
          sale_price: String(li.unit_amount),
          currency_code: "USD",
          currency_minor_unit: 2,
        },
        totals: {
          line_subtotal: String(li.subtotal),
          line_total: String(li.total),
          currency_code: "USD",
          currency_minor_unit: 2,
        },
      })),
      coupons: cart.coupons.map((code) => ({
        code: code.toLowerCase(),
        discount_type: "percent",
        totals: {
          total_discount: String(quoted.totals.discount),
          total_discount_tax: "0",
          currency_code: "USD",
          currency_minor_unit: 2,
        },
      })),
      totals: {
        total_items: String(quoted.totals.subtotal),
        total_items_tax: "0",
        total_fees: "0",
        total_fees_tax: "0",
        total_discount: String(quoted.totals.discount),
        total_discount_tax: "0",
        total_shipping: String(quoted.totals.shipping),
        total_shipping_tax: "0",
        total_price: String(quoted.totals.total),
        total_tax: "0",
        tax_lines: [],
        currency_code: "USD",
        currency_symbol: "$",
        currency_minor_unit: 2,
      },
      shipping_address: cart.shipping_address,
      billing_address: cart.billing_address,
      needs_payment: quoted.totals.total > 0,
      needs_shipping: cart.items.length > 0,
      shipping_rates:
        cart.items.length > 0
          ? [
              {
                package_id: 0,
                name: "Shipment",
                shipping_rates: FULFILLMENT_OPTIONS.map((opt) => ({
                  rate_id: opt.id,
                  name: opt.title,
                  price: String(opt.amount),
                  selected: opt.id === cart.selected_shipping_rate,
                  currency_code: "USD",
                })),
              },
            ]
          : [],
      items_count: cart.items.reduce((acc, i) => acc + i.quantity, 0),
      payment_methods: ["cod"],
    };
  }

  async function handleStoreApi({ method, pathname, body, headers }) {
    if (pathname === "/wp-json/wc/store/v1/products" && method === "GET") {
      const products = db.listProducts().map(formatStoreApiProduct);
      return { status: 200, body: products };
    }

    let cartToken = headers["cart-token"] || "";
    if (!cartToken && headers["cookie"]) {
      const match = String(headers["cookie"]).match(/silvector_cart_token=([^;]+)/);
      if (match) cartToken = match[1];
    }

    let cart = cartToken ? db.getWcCart(cartToken) : null;
    if (!cart) {
      cartToken = cartToken || `cart_${crypto.randomUUID()}`;
      cart = {
        cart_token: cartToken,
        items: [],
        coupons: [],
        shipping_address: {},
        billing_address: {},
        selected_shipping_rate: "flat_rate:1",
      };
      db.saveWcCart(cart);
    }

    const outHeaders = {
      "cart-token": cartToken,
      nonce: "silvector-sqlite-nonce",
      "set-cookie": [`silvector_cart_token=${cartToken}; path=/`],
    };

    if (pathname === "/wp-json/wc/store/v1/cart" && method === "GET") {
      return { status: 200, headers: outHeaders, body: formatStoreCartResponse(cart) };
    }

    if (pathname === "/wp-json/wc/store/v1/cart/add-item" && method === "POST") {
      const id = body?.id ?? body?.sku;
      const qty = Math.max(1, Math.floor(Number(body?.quantity ?? 1)));
      const product = await resolveProduct(id);
      const existing = cart.items.find((i) => i.product_id === product.id);
      if (existing) {
        existing.quantity += qty;
      } else {
        cart.items.push({ id: product.sku, product_id: product.id, quantity: qty });
      }
      db.saveWcCart(cart);
      return { status: 201, headers: outHeaders, body: formatStoreCartResponse(cart) };
    }

    if (pathname === "/wp-json/wc/store/v1/cart/apply-coupon" && method === "POST") {
      const code = String(body?.code ?? "").trim();
      const coupon = db.getCoupon(code);
      if (!coupon) {
        throw new GatewayHttpError(400, "invalid_coupon", `Coupon '${code}' is invalid`);
      }
      cart.coupons = [coupon.code];
      db.saveWcCart(cart);
      return { status: 200, headers: outHeaders, body: formatStoreCartResponse(cart) };
    }

    if (pathname === "/wp-json/wc/store/v1/checkout" && method === "POST") {
      if (cart.items.length === 0) {
        throw new GatewayHttpError(400, "empty_cart", "Cannot checkout an empty cart");
      }
      const quoted = calculateTotalsSync({
        lineItems: cart.items,
        couponCode: cart.coupons[0] ?? null,
        shippingOptionId: cart.selected_shipping_rate,
      });
      const order = await completeCheckout({
        protocol: "WC_STORE_API",
        sessionId: cartToken,
        lineItems: quoted.line_items,
        couponCode: cart.coupons[0] ?? null,
        buyer: body?.billing_address ?? body?.shipping_address ?? {},
        shippingOptionId: cart.selected_shipping_rate,
      });
      db.deleteWcCart(cartToken);
      return {
        status: 200,
        headers: outHeaders,
        body: {
          order_id: order.order_id,
          order_number: order.order_number,
          status: order.status,
          payment_method: body?.payment_method || "cod",
          totals: {
            total_price: String(order.total_cents),
            currency_code: order.currency,
          },
        },
      };
    }

    throw new GatewayHttpError(404, "not_found", `Unknown Store API route: ${method} ${pathname}`);
  }

  return {
    mode: "sqlite",
    sellerId,
    listProducts: listNormalizedProducts,
    resolveProduct,
    quoteCart,
    completeCheckout,
    handleStoreApi,
  };
}
