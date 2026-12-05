import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_FLOOR_CENTS_BY_SKU = {
  "PRO-ANC-900": 20000,
  "DESK-MIC-X": 24500,
  "USB-DAC-24": 14500,
  "FLD-REC-32": 29000,
};

const MERIDIAN_PRODUCTS = [
  {
    id: 101,
    sku: "PRO-ANC-900",
    name: "Studio ANC Wireless Headphones",
    description: "Closed-back reference wireless headphones with low-latency USB-C DAC.",
    list_price_cents: 23900,
    regular_price_cents: 27900,
    floor_cents: 20000,
    stock: 18,
    currency: "USD",
  },
  {
    id: 102,
    sku: "DESK-MIC-X",
    name: "Broadcast Dynamic XLR Microphone",
    description: "Cardioid broadcast XLR dynamic microphone with ultra-clean inline preamp.",
    list_price_cents: 28500,
    regular_price_cents: 31900,
    floor_cents: 24500,
    stock: 10,
    currency: "USD",
  },
  {
    id: 103,
    sku: "USB-DAC-24",
    name: "Reference 24-Bit USB-C DAC",
    description: "Balanced desktop 24-bit converter with discrete Class-A headphone stage.",
    list_price_cents: 16900,
    regular_price_cents: 19900,
    floor_cents: 14500,
    stock: 22,
    currency: "USD",
  },
  {
    id: 104,
    sku: "FLD-REC-32",
    name: "32-Bit Float Field Recorder",
    description: "Dual-ADC portable field recorder with SMPTE timecode sync.",
    list_price_cents: 33900,
    regular_price_cents: 36900,
    floor_cents: 29000,
    stock: 9,
    currency: "USD",
  },
];

const MERIDIAN_COUPONS = [
  { code: "MERIDIAN15", discount_type: "percent", percent_off: 15, amount_cents: 0, active: 1 },
  { code: "DEEP35", discount_type: "percent", percent_off: 35, amount_cents: 0, active: 1 },
];

export function nowIso() {
  return new Date().toISOString();
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function openGatewayDb({ dbPath, seedCatalog = false } = {}) {
  const resolvedPath = dbPath || ":memory:";
  if (resolvedPath !== ":memory:") {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }
  const db = new DatabaseSync(resolvedPath);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA busy_timeout=5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      list_price_cents INTEGER NOT NULL,
      regular_price_cents INTEGER NOT NULL,
      floor_cents INTEGER NOT NULL,
      stock INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS coupons (
      code TEXT PRIMARY KEY,
      discount_type TEXT NOT NULL DEFAULT 'percent',
      percent_off INTEGER NOT NULL DEFAULT 0,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS wc_carts (
      cart_token TEXT PRIMARY KEY,
      items_json TEXT NOT NULL,
      coupons_json TEXT NOT NULL,
      shipping_address_json TEXT NOT NULL,
      billing_address_json TEXT NOT NULL,
      selected_shipping_rate TEXT NOT NULL DEFAULT 'flat_rate:1',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acp_checkout_sessions (
      id TEXT PRIMARY KEY,
      seller_id TEXT NOT NULL,
      status TEXT NOT NULL,
      currency TEXT NOT NULL,
      line_items_json TEXT NOT NULL,
      coupon_code TEXT,
      buyer_json TEXT NOT NULL,
      fulfillment_options_json TEXT NOT NULL,
      selected_fulfillment_option_id TEXT NOT NULL,
      totals_json TEXT NOT NULL,
      woo_session_json TEXT,
      order_id TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS a2a_tasks (
      id TEXT PRIMARY KEY,
      context_id TEXT NOT NULL,
      seller_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      state TEXT NOT NULL,
      list_price_cents INTEGER NOT NULL,
      floor_cents INTEGER NOT NULL,
      quoted_cents INTEGER NOT NULL,
      coupon_code TEXT,
      history_json TEXT NOT NULL,
      artifacts_json TEXT NOT NULL,
      order_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ucp_checkout_sessions (
      id TEXT PRIMARY KEY,
      seller_id TEXT NOT NULL,
      status TEXT NOT NULL,
      currency TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      line_items_json TEXT NOT NULL,
      discounts_json TEXT NOT NULL,
      fulfillment_json TEXT NOT NULL,
      buyer_json TEXT NOT NULL,
      totals_json TEXT NOT NULL,
      woo_session_json TEXT,
      order_id TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      idempotency_key TEXT NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (idempotency_key, method, path)
    );

    CREATE TABLE IF NOT EXISTS used_tokens (
      token_id TEXT PRIMARY KEY,
      protocol TEXT NOT NULL,
      session_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      used_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      woo_order_id INTEGER,
      seller_id TEXT NOT NULL,
      protocol TEXT NOT NULL,
      session_id TEXT NOT NULL,
      line_items_json TEXT NOT NULL,
      coupon_code TEXT,
      subtotal_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL,
      shipping_cents INTEGER NOT NULL,
      tax_cents INTEGER NOT NULL,
      total_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      buyer_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS negotiation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seller_id TEXT NOT NULL,
      protocol TEXT NOT NULL,
      session_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      amount_cents INTEGER,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  if (seedCatalog) {
    const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM products").get();
    if (Number(countRow?.cnt ?? 0) === 0) {
      const insertProduct = db.prepare(`
        INSERT INTO products (id, sku, name, description, list_price_cents, regular_price_cents, floor_cents, stock, currency, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const ts = nowIso();
      for (const p of MERIDIAN_PRODUCTS) {
        insertProduct.run(
          p.id,
          p.sku,
          p.name,
          p.description,
          p.list_price_cents,
          p.regular_price_cents,
          p.floor_cents,
          p.stock,
          p.currency,
          ts,
        );
      }
    }

    const couponCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM coupons").get();
    if (Number(couponCountRow?.cnt ?? 0) === 0) {
      const insertCoupon = db.prepare(`
        INSERT INTO coupons (code, discount_type, percent_off, amount_cents, active)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const c of MERIDIAN_COUPONS) {
        insertCoupon.run(c.code, c.discount_type, c.percent_off, c.amount_cents, c.active);
      }
    }
  }

  function withTransaction(fn) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  function listProducts() {
    return db.prepare("SELECT * FROM products ORDER BY id ASC").all();
  }

  function getProductBySkuOrId(identifier) {
    if (identifier === null || identifier === undefined) return null;
    const raw = String(identifier).trim();
    const bySku = db.prepare("SELECT * FROM products WHERE UPPER(sku) = UPPER(?)").get(raw);
    if (bySku) return bySku;
    if (/^\d+$/.test(raw)) {
      return db.prepare("SELECT * FROM products WHERE id = ?").get(Number(raw)) ?? null;
    }
    return null;
  }

  function getCoupon(code) {
    if (!code) return null;
    return (
      db
        .prepare("SELECT * FROM coupons WHERE UPPER(code) = UPPER(?) AND active = 1")
        .get(String(code).trim()) ?? null
    );
  }

  function getIdempotency(key, method, reqPath) {
    if (!key) return null;
    return (
      db
        .prepare(
          "SELECT * FROM idempotency_keys WHERE idempotency_key = ? AND method = ? AND path = ?",
        )
        .get(String(key), String(method).toUpperCase(), String(reqPath)) ?? null
    );
  }

  function saveIdempotency(key, method, reqPath, requestHash, statusCode, responseObj) {
    if (!key) return;
    db.prepare(`
      INSERT INTO idempotency_keys (idempotency_key, method, path, request_hash, status_code, response_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(idempotency_key, method, path) DO NOTHING
    `).run(
      String(key),
      String(method).toUpperCase(),
      String(reqPath),
      String(requestHash),
      Number(statusCode),
      JSON.stringify(responseObj),
      nowIso(),
    );
  }

  function isTokenUsed(tokenId) {
    if (!tokenId) return false;
    const row = db
      .prepare("SELECT token_id FROM used_tokens WHERE token_id = ?")
      .get(String(tokenId));
    return Boolean(row);
  }

  function markTokenUsed({ tokenId, protocol, sessionId, amountCents, currency }) {
    db.prepare(`
      INSERT INTO used_tokens (token_id, protocol, session_id, amount_cents, currency, used_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      String(tokenId),
      String(protocol),
      String(sessionId),
      Number(amountCents),
      String(currency),
      nowIso(),
    );
  }

  function insertOrder(order) {
    db.prepare(`
      INSERT INTO orders (
        order_id, woo_order_id, seller_id, protocol, session_id,
        line_items_json, coupon_code, subtotal_cents, discount_cents,
        shipping_cents, tax_cents, total_cents, currency, buyer_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(order.order_id),
      order.woo_order_id ?? null,
      String(order.seller_id),
      String(order.protocol),
      String(order.session_id),
      JSON.stringify(order.line_items ?? []),
      order.coupon_code ?? null,
      Number(order.subtotal_cents),
      Number(order.discount_cents ?? 0),
      Number(order.shipping_cents ?? 0),
      Number(order.tax_cents ?? 0),
      Number(order.total_cents),
      String(order.currency ?? "USD"),
      JSON.stringify(order.buyer ?? {}),
      String(order.status ?? "confirmed"),
      order.created_at ?? nowIso(),
    );
  }

  function listOrders(sellerId) {
    const rows = sellerId
      ? db
          .prepare("SELECT * FROM orders WHERE seller_id = ? ORDER BY created_at DESC")
          .all(sellerId)
      : db.prepare("SELECT * FROM orders ORDER BY created_at DESC").all();
    return rows.map((row) => ({
      order_id: row.order_id,
      woo_order_id: row.woo_order_id,
      seller_id: row.seller_id,
      protocol: row.protocol,
      session_id: row.session_id,
      line_items: JSON.parse(row.line_items_json),
      coupon_code: row.coupon_code,
      subtotal_cents: row.subtotal_cents,
      discount_cents: row.discount_cents,
      shipping_cents: row.shipping_cents,
      tax_cents: row.tax_cents,
      total_cents: row.total_cents,
      currency: row.currency,
      buyer: JSON.parse(row.buyer_json),
      status: row.status,
      created_at: row.created_at,
    }));
  }

  function countOrders(sellerId) {
    const row = sellerId
      ? db.prepare("SELECT COUNT(*) AS cnt FROM orders WHERE seller_id = ?").get(sellerId)
      : db.prepare("SELECT COUNT(*) AS cnt FROM orders").get();
    return Number(row?.cnt ?? 0);
  }

  function logNegotiation({ sellerId, protocol, sessionId, actor, action, amountCents, payload }) {
    db.prepare(`
      INSERT INTO negotiation_log (seller_id, protocol, session_id, actor, action, amount_cents, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(sellerId),
      String(protocol),
      String(sessionId),
      String(actor),
      String(action),
      amountCents === null || amountCents === undefined ? null : Number(amountCents),
      JSON.stringify(payload ?? {}),
      nowIso(),
    );
  }

  function saveAcpSession(session) {
    const ts = nowIso();
    db.prepare(`
      INSERT INTO acp_checkout_sessions (
        id, seller_id, status, currency, line_items_json, coupon_code, buyer_json,
        fulfillment_options_json, selected_fulfillment_option_id, totals_json,
        woo_session_json, order_id, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        currency = excluded.currency,
        line_items_json = excluded.line_items_json,
        coupon_code = excluded.coupon_code,
        buyer_json = excluded.buyer_json,
        fulfillment_options_json = excluded.fulfillment_options_json,
        selected_fulfillment_option_id = excluded.selected_fulfillment_option_id,
        totals_json = excluded.totals_json,
        woo_session_json = excluded.woo_session_json,
        order_id = excluded.order_id,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
    `).run(
      session.id,
      session.seller_id,
      session.status,
      session.currency,
      JSON.stringify(session.line_items ?? []),
      session.coupon_code ?? null,
      JSON.stringify(session.buyer ?? {}),
      JSON.stringify(session.fulfillment_options ?? []),
      session.selected_fulfillment_option_id,
      JSON.stringify(session.totals),
      session.woo_session ? JSON.stringify(session.woo_session) : null,
      session.order_id ?? null,
      session.expires_at,
      session.created_at ?? ts,
      ts,
    );
  }

  function getAcpSession(id) {
    const row = db.prepare("SELECT * FROM acp_checkout_sessions WHERE id = ?").get(String(id));
    if (!row) return null;
    return {
      id: row.id,
      seller_id: row.seller_id,
      status: row.status,
      currency: row.currency,
      line_items: JSON.parse(row.line_items_json),
      coupon_code: row.coupon_code,
      buyer: JSON.parse(row.buyer_json),
      fulfillment_options: JSON.parse(row.fulfillment_options_json),
      selected_fulfillment_option_id: row.selected_fulfillment_option_id,
      totals: JSON.parse(row.totals_json),
      woo_session: row.woo_session_json ? JSON.parse(row.woo_session_json) : null,
      order_id: row.order_id,
      expires_at: row.expires_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function saveA2aTask(task) {
    const ts = nowIso();
    db.prepare(`
      INSERT INTO a2a_tasks (
        id, context_id, seller_id, sku, quantity, state, list_price_cents,
        floor_cents, quoted_cents, coupon_code, history_json, artifacts_json,
        order_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        state = excluded.state,
        list_price_cents = excluded.list_price_cents,
        floor_cents = excluded.floor_cents,
        quoted_cents = excluded.quoted_cents,
        coupon_code = excluded.coupon_code,
        history_json = excluded.history_json,
        artifacts_json = excluded.artifacts_json,
        order_id = excluded.order_id,
        updated_at = excluded.updated_at
    `).run(
      task.id,
      task.context_id,
      task.seller_id,
      task.sku,
      Number(task.quantity),
      task.state,
      Number(task.list_price_cents),
      Number(task.floor_cents),
      Number(task.quoted_cents),
      task.coupon_code ?? null,
      JSON.stringify(task.history ?? []),
      JSON.stringify(task.artifacts ?? []),
      task.order_id ?? null,
      task.created_at ?? ts,
      ts,
    );
  }

  function getA2aTask(id) {
    const row = db.prepare("SELECT * FROM a2a_tasks WHERE id = ?").get(String(id));
    if (!row) return null;
    return {
      id: row.id,
      context_id: row.context_id,
      seller_id: row.seller_id,
      sku: row.sku,
      quantity: row.quantity,
      state: row.state,
      list_price_cents: row.list_price_cents,
      floor_cents: row.floor_cents,
      quoted_cents: row.quoted_cents,
      coupon_code: row.coupon_code,
      history: JSON.parse(row.history_json),
      artifacts: JSON.parse(row.artifacts_json),
      order_id: row.order_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function saveUcpSession(session) {
    const ts = nowIso();
    db.prepare(`
      INSERT INTO ucp_checkout_sessions (
        id, seller_id, status, currency, capabilities_json, line_items_json,
        discounts_json, fulfillment_json, buyer_json, totals_json,
        woo_session_json, order_id, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        currency = excluded.currency,
        capabilities_json = excluded.capabilities_json,
        line_items_json = excluded.line_items_json,
        discounts_json = excluded.discounts_json,
        fulfillment_json = excluded.fulfillment_json,
        buyer_json = excluded.buyer_json,
        totals_json = excluded.totals_json,
        woo_session_json = excluded.woo_session_json,
        order_id = excluded.order_id,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
    `).run(
      session.id,
      session.seller_id,
      session.status,
      session.currency,
      JSON.stringify(session.capabilities ?? []),
      JSON.stringify(session.line_items ?? []),
      JSON.stringify(session.discounts ?? { codes: [] }),
      JSON.stringify(session.fulfillment ?? {}),
      JSON.stringify(session.buyer ?? {}),
      JSON.stringify(session.totals),
      session.woo_session ? JSON.stringify(session.woo_session) : null,
      session.order_id ?? null,
      session.expires_at,
      session.created_at ?? ts,
      ts,
    );
  }

  function getUcpSession(id) {
    const row = db.prepare("SELECT * FROM ucp_checkout_sessions WHERE id = ?").get(String(id));
    if (!row) return null;
    return {
      id: row.id,
      seller_id: row.seller_id,
      status: row.status,
      currency: row.currency,
      capabilities: JSON.parse(row.capabilities_json),
      line_items: JSON.parse(row.line_items_json),
      discounts: JSON.parse(row.discounts_json),
      fulfillment: JSON.parse(row.fulfillment_json),
      buyer: JSON.parse(row.buyer_json),
      totals: JSON.parse(row.totals_json),
      woo_session: row.woo_session_json ? JSON.parse(row.woo_session_json) : null,
      order_id: row.order_id,
      expires_at: row.expires_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function getWcCart(cartToken) {
    const row = db.prepare("SELECT * FROM wc_carts WHERE cart_token = ?").get(String(cartToken));
    if (!row) return null;
    return {
      cart_token: row.cart_token,
      items: JSON.parse(row.items_json),
      coupons: JSON.parse(row.coupons_json),
      shipping_address: JSON.parse(row.shipping_address_json),
      billing_address: JSON.parse(row.billing_address_json),
      selected_shipping_rate: row.selected_shipping_rate,
      updated_at: row.updated_at,
    };
  }

  function saveWcCart(cart) {
    const ts = nowIso();
    db.prepare(`
      INSERT INTO wc_carts (
        cart_token, items_json, coupons_json, shipping_address_json,
        billing_address_json, selected_shipping_rate, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cart_token) DO UPDATE SET
        items_json = excluded.items_json,
        coupons_json = excluded.coupons_json,
        shipping_address_json = excluded.shipping_address_json,
        billing_address_json = excluded.billing_address_json,
        selected_shipping_rate = excluded.selected_shipping_rate,
        updated_at = excluded.updated_at
    `).run(
      cart.cart_token,
      JSON.stringify(cart.items ?? []),
      JSON.stringify(cart.coupons ?? []),
      JSON.stringify(cart.shipping_address ?? {}),
      JSON.stringify(cart.billing_address ?? {}),
      cart.selected_shipping_rate ?? "flat_rate:1",
      ts,
    );
  }

  function deleteWcCart(cartToken) {
    db.prepare("DELETE FROM wc_carts WHERE cart_token = ?").run(String(cartToken));
  }

  function decrementProductStock(skuOrId, quantity) {
    const prod = getProductBySkuOrId(skuOrId);
    if (!prod) throw new GatewayHttpError(404, "product_not_found", `Product not found: ${skuOrId}`);
    if (prod.stock < quantity) {
      throw new GatewayHttpError(
        409,
        "out_of_stock",
        `Insufficient stock for ${prod.sku} (available ${prod.stock}, requested ${quantity})`,
      );
    }
    db.prepare("UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?").run(
      Number(quantity),
      nowIso(),
      prod.id,
    );
  }

  return {
    db,
    withTransaction,
    listProducts,
    getProductBySkuOrId,
    getCoupon,
    getIdempotency,
    saveIdempotency,
    isTokenUsed,
    markTokenUsed,
    insertOrder,
    listOrders,
    countOrders,
    logNegotiation,
    saveAcpSession,
    getAcpSession,
    saveA2aTask,
    getA2aTask,
    saveUcpSession,
    getUcpSession,
    getWcCart,
    saveWcCart,
    deleteWcCart,
    decrementProductStock,
  };
}

export class GatewayHttpError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = "GatewayHttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
