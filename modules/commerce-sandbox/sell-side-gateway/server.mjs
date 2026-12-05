#!/usr/bin/env node
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createSilvectorSellerMiddleware } from "../../../deployments/sdk/typescript/dist/index.js";
import { GatewayHttpError, openGatewayDb } from "./db.mjs";
import { createWooBackend, createSqliteBackend } from "./woo-adapter.mjs";
import { createAcpRouter } from "./acp.mjs";
import { createA2aRouter, extractA2aCommand } from "./a2a.mjs";
import { createUcpRouter } from "./ucp.mjs";

const MAX_JSON_BODY_BYTES = 65536;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function sendSse(res, frames) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.end();
}

function normalizeHeaders(rawHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

async function readJsonBody(req) {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "DELETE") {
    return undefined;
  }

  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  const contentLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    throw new GatewayHttpError(
      413,
      "payload_too_large",
      `Request body exceeds ${MAX_JSON_BODY_BYTES}-byte limit`,
    );
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new GatewayHttpError(
        413,
        "payload_too_large",
        `Request body exceeds ${MAX_JSON_BODY_BYTES}-byte limit`,
      );
    }
    chunks.push(chunk);
  }

  if (totalBytes === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};

  if (!contentType || contentType.startsWith("application/json")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new GatewayHttpError(400, "invalid_json", "Malformed JSON request body");
    }
  }
  return {};
}

async function resolveAuthoritativePriceCents({
  method,
  pathname,
  searchParams,
  headers,
  body,
  db,
  backend,
  wooUrl,
}) {
  const normalizedAcpPath = pathname.startsWith("/acp/") ? pathname.slice(4) : pathname;

  // 1. ACP routes
  if (normalizedAcpPath === "/checkout_sessions" && method === "POST") {
    const lineItems = Array.isArray(body?.line_items) ? body.line_items : [];
    if (lineItems.length > 0) {
      const quoted = await backend.quoteCart({
        lineItems,
        couponCode: body?.coupon_code ? String(body.coupon_code).trim() : null,
        shippingOptionId: body?.selected_fulfillment_option_id || "flat_rate:1",
      });
      return quoted.totals.total;
    }
  }
  const acpMatch = normalizedAcpPath.match(
    /^\/checkout_sessions\/([^/]+)(?:\/(complete|cancel))?$/,
  );
  if (acpMatch) {
    const sessionId = decodeURIComponent(acpMatch[1]);
    const action = acpMatch[2] || null;
    const session = db.getAcpSession(sessionId);
    if (session) {
      if (action === "complete" && method === "POST") {
        return session.totals.total;
      }
      if (!action && method === "POST") {
        const hasCouponProp = Object.prototype.hasOwnProperty.call(body ?? {}, "coupon_code");
        const nextCoupon = hasCouponProp
          ? body.coupon_code
            ? String(body.coupon_code).trim()
            : null
          : session.coupon_code;
        const nextItems =
          Array.isArray(body?.line_items) && body.line_items.length > 0
            ? body.line_items
            : session.line_items.map((li) => ({ id: li.sku || li.id, quantity: li.quantity }));
        const nextShipping =
          body?.selected_fulfillment_option_id ?? session.selected_fulfillment_option_id;
        const quoted = await backend.quoteCart({
          lineItems: nextItems,
          couponCode: nextCoupon,
          shippingOptionId: nextShipping,
        });
        return quoted.totals.total;
      }
    }
  }

  // 2. UCP routes
  if (pathname === "/ucp/v1/checkout-sessions" && method === "POST") {
    const lineItems = Array.isArray(body?.line_items) ? body.line_items : [];
    if (lineItems.length > 0) {
      const discountCode = Array.isArray(body?.discounts?.codes)
        ? (body.discounts.codes[0] ?? null)
        : (body?.coupon_code ?? null);
      const quoted = await backend.quoteCart({
        lineItems: lineItems.map((li) => ({
          id: li?.item?.id ?? li?.id ?? li?.sku,
          quantity: li?.quantity ?? 1,
        })),
        couponCode: discountCode,
        shippingOptionId: body?.fulfillment?.selected_option_id || "flat_rate:1",
      });
      return quoted.totals.total;
    }
  }
  const ucpMatch = pathname.match(
    /^\/ucp\/v1\/checkout-sessions\/([^/]+)(?:\/(complete|cancel))?$/,
  );
  if (ucpMatch) {
    const sessionId = decodeURIComponent(ucpMatch[1]);
    const action = ucpMatch[2] || null;
    const session = db.getUcpSession(sessionId);
    if (session) {
      if (action === "complete" && method === "POST") {
        return session.totals.total;
      }
      if (!action && (method === "PUT" || method === "PATCH")) {
        const discountCode = Array.isArray(body?.discounts?.codes)
          ? (body.discounts.codes[0] ?? null)
          : Object.prototype.hasOwnProperty.call(body ?? {}, "coupon_code")
            ? (body.coupon_code ?? null)
            : (session.discounts?.codes?.[0] ?? null);
        const nextItems =
          Array.isArray(body?.line_items) && body.line_items.length > 0
            ? body.line_items.map((li) => ({
                id: li?.item?.id ?? li?.id ?? li?.sku,
                quantity: li?.quantity ?? 1,
              }))
            : session.line_items.map((li) => ({ id: li.sku || li.id, quantity: li.quantity }));
        const nextShipping =
          body?.fulfillment?.selected_option_id ?? session.fulfillment?.selected_option_id;
        const quoted = await backend.quoteCart({
          lineItems: nextItems,
          couponCode: discountCode,
          shippingOptionId: nextShipping,
        });
        return quoted.totals.total;
      }
    }
  }

  // 3. A2A routes
  if (pathname === "/a2a" && method === "POST") {
    const cmd = extractA2aCommand(body);
    if (cmd) {
      if (cmd.action === "accept_quote") {
        if (cmd.bid_cents !== null) return cmd.bid_cents;
        if (cmd.task_id) {
          const task = db.getA2aTask(cmd.task_id);
          if (task) return task.quoted_cents;
        }
        if (cmd.sku) {
          const product = await backend.resolveProduct(cmd.sku);
          return product.list_price_cents * cmd.quantity;
        }
      } else if (cmd.finalize) {
        if (cmd.bid_cents !== null) return cmd.bid_cents;
        const existingTask = cmd.task_id ? db.getA2aTask(cmd.task_id) : null;
        const targetSku = cmd.sku || existingTask?.sku;
        const quantity = cmd.sku ? cmd.quantity : (existingTask?.quantity ?? cmd.quantity);
        if (cmd.coupon_code && targetSku) {
          const quoted = await backend.quoteCart({
            lineItems: [{ id: targetSku, quantity }],
            couponCode: cmd.coupon_code,
          });
          return quoted.totals.total;
        }
        if (existingTask && Number.isFinite(existingTask.quoted_cents)) {
          return existingTask.quoted_cents;
        }
        if (targetSku) {
          const product = await backend.resolveProduct(targetSku);
          return product.list_price_cents * quantity;
        }
      }
    }
    return null;
  }

  // 4. WooCommerce Store API routes
  if (
    (pathname === "/wp-json/wc/store/v1/cart/apply-coupon" ||
      pathname === "/wp-json/wc/store/v1/checkout") &&
    method === "POST"
  ) {
    if (backend.mode === "sqlite") {
      let cartToken = headers["cart-token"] || "";
      if (!cartToken && headers["cookie"]) {
        const match = String(headers["cookie"]).match(/silvector_cart_token=([^;]+)/);
        if (match) cartToken = match[1];
      }
      const cart = cartToken ? db.getWcCart(cartToken) : null;
      if (cart && cart.items.length > 0) {
        const couponCode =
          pathname.endsWith("/apply-coupon")
            ? (body?.code ? String(body.code).trim() : null)
            : (cart.coupons?.[0] ?? null);
        const quoted = await backend.quoteCart({
          lineItems: cart.items,
          couponCode,
          shippingOptionId: cart.selected_shipping_rate,
        });
        return quoted.totals.total;
      }
    } else if (wooUrl) {
      try {
        const res = await fetch(`${wooUrl.replace(/\/+$/, "")}/wp-json/wc/store/v1/cart`, {
          headers: {
            ...(headers["cart-token"] ? { "Cart-Token": headers["cart-token"] } : {}),
            ...(headers["cookie"] ? { Cookie: headers["cookie"] } : {}),
          },
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const cart = await res.json();
          const baseTotal = Number(cart?.totals?.total_price ?? 0);
          if (Number.isFinite(baseTotal) && baseTotal > 0) {
            return baseTotal;
          }
        }
      } catch {
        // let upstream call report 502 cleanly
      }
    }
  }

  // 5. Explicit header / query overrides
  const rawOverride =
    headers["x-silvector-price-cents"] ??
    searchParams.get("offer_cents") ??
    searchParams.get("price_cents");
  if (rawOverride !== null && rawOverride !== undefined && rawOverride !== "") {
    const parsed = Number(rawOverride);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }

  return null;
}

export async function startSellSideServer({
  sellerId,
  sellerName,
  mode,
  wooUrl = null,
  dbPath = null,
  silvectorUrl = null,
  port,
  floorRules = {},
  failOpen,
} = {}) {
  const resolvedMode = mode ?? (wooUrl ? "woocommerce" : "sqlite");
  const resolvedSellerId =
    sellerId ?? (resolvedMode === "woocommerce" ? "hearth-studio" : "meridian-audio");
  const resolvedSellerName =
    sellerName ??
    (resolvedSellerId === "hearth-studio"
      ? "Hearth & Studio Supply"
      : resolvedSellerId === "meridian-audio"
        ? "Meridian Audio Supply"
        : resolvedSellerId);
  const resolvedPort =
    port !== undefined && port !== null
      ? Number(port)
      : resolvedSellerId === "hearth-studio"
        ? 4210
        : 4211;
  const resolvedDbPath =
    dbPath ?? path.join(import.meta.dirname, ".data", `${resolvedSellerId}.sqlite`);
  const resolvedFailOpen = failOpen !== undefined ? Boolean(failOpen) : false;

  const db = openGatewayDb({
    dbPath: resolvedDbPath,
    seedCatalog: resolvedMode === "sqlite",
  });

  const backend =
    resolvedMode === "woocommerce"
      ? createWooBackend({
          wooUrl,
          sellerId: resolvedSellerId,
          db,
          floorRules,
        })
      : createSqliteBackend({
          sellerId: resolvedSellerId,
          db,
          floorRules,
        });

  const acpRouter = createAcpRouter({
    sellerId: resolvedSellerId,
    sellerName: resolvedSellerName,
    db,
    backend,
  });
  const a2aRouter = createA2aRouter({
    sellerId: resolvedSellerId,
    sellerName: resolvedSellerName,
    db,
    backend,
  });
  const ucpRouter = createUcpRouter({
    sellerId: resolvedSellerId,
    sellerName: resolvedSellerName,
    db,
    backend,
  });

  const silvectorMiddleware = silvectorUrl
    ? createSilvectorSellerMiddleware({
        collectorUrl: silvectorUrl,
        sellerId: resolvedSellerId,
        mode: "enforce",
        failOpen: resolvedFailOpen,
        extractPriceCents: (req) => req.silvectorPriceCents ?? null,
        extractPayload: (req) => ({
          seller_id: resolvedSellerId,
          mode: resolvedMode,
          ...(req.silvectorBody ? { body: req.silvectorBody } : {}),
        }),
        onDecision: (decision, req) => {
          req.silvectorDecision = decision;
        },
      })
    : null;

  async function dispatchRoute(req, res, parsedUrl, headers, body) {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = parsedUrl.pathname;
    const baseUrl = `http://${headers.host || `127.0.0.1:${resolvedPort}`}`;

    if (pathname === "/health" && method === "GET") {
      let productsCount = 0;
      let upstreamOk = true;
      try {
        const products = await backend.listProducts();
        productsCount = products.length;
      } catch {
        upstreamOk = false;
      }
      sendJson(res, 200, {
        ok: true,
        seller_id: resolvedSellerId,
        seller_name: resolvedSellerName,
        mode: resolvedMode,
        woo_url: wooUrl || null,
        upstream_ok: upstreamOk,
        products_count: productsCount,
        orders_count: db.countOrders(resolvedSellerId),
      });
      return;
    }

    if (pathname === "/api/orders" && method === "GET") {
      sendJson(res, 200, {
        seller_id: resolvedSellerId,
        mode: resolvedMode,
        orders: db.listOrders(resolvedSellerId),
      });
      return;
    }

    if (pathname === "/api/catalog" && method === "GET") {
      const products = await backend.listProducts();
      sendJson(res, 200, {
        seller_id: resolvedSellerId,
        seller_name: resolvedSellerName,
        mode: resolvedMode,
        products: products.map(({ raw: _raw, ...rest }) => rest),
      });
      return;
    }

    if (pathname.startsWith("/wp-json/wc/store/v1/")) {
      const result = await backend.handleStoreApi({
        method,
        pathname,
        query: parsedUrl.search,
        body,
        headers,
      });
      if (result.headers) {
        for (const [hk, hv] of Object.entries(result.headers)) {
          res.setHeader(hk, hv);
        }
      }
      sendJson(res, result.status, result.body);
      return;
    }

    const acpResult = await acpRouter.handle({ method, pathname, headers, body, baseUrl });
    if (acpResult) {
      sendJson(res, acpResult.status, acpResult.body);
      return;
    }

    const a2aResult = await a2aRouter.handle({
      method,
      pathname,
      body,
      baseUrl,
      silvectorDecision: req.silvectorDecision,
    });
    if (a2aResult) {
      if (a2aResult.sseFrames) {
        sendSse(res, a2aResult.sseFrames);
      } else {
        sendJson(res, a2aResult.status, a2aResult.body);
      }
      return;
    }

    const ucpResult = await ucpRouter.handle({ method, pathname, headers, body, baseUrl });
    if (ucpResult) {
      sendJson(res, ucpResult.status, ucpResult.body);
      return;
    }

    sendJson(res, 404, { error: "not_found", message: `Unknown route: ${method} ${pathname}` });
  }

  const server = http.createServer(async (req, res) => {
    const headers = normalizeHeaders(req.headers);
    const parsedUrl = new URL(req.url ?? "/", `http://${headers.host || "127.0.0.1"}`);
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = parsedUrl.pathname;

    try {
      const body = await readJsonBody(req);
      req.silvectorBody = body;

      // Bypass IPS enforcement on operational health & order-read endpoints
      const isOperationalRead =
        method === "GET" && (pathname === "/health" || pathname === "/api/orders");

      if (silvectorMiddleware && !isOperationalRead) {
        req.silvectorPriceCents = await resolveAuthoritativePriceCents({
          method,
          pathname,
          searchParams: parsedUrl.searchParams,
          headers,
          body,
          db,
          backend,
          wooUrl,
        });

        let passed = false;
        try {
          await silvectorMiddleware(req, res, () => {
            passed = true;
          });
        } catch (err) {
          if (!res.writableEnded) {
            sendJson(res, 502, {
              error: "silvector_collector_unreachable",
              message: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (!passed || res.writableEnded) return;
      }

      await dispatchRoute(req, res, parsedUrl, headers, body);
    } catch (err) {
      if (res.writableEnded) return;
      if (err instanceof GatewayHttpError) {
        sendJson(res, err.statusCode, {
          error: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
      sendJson(res, 500, {
        error: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(resolvedPort, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : resolvedPort;
  const url = `http://127.0.0.1:${actualPort}`;

  async function close() {
    await new Promise((resolve) => server.close(() => resolve()));
    db.db.close();
  }

  return {
    server,
    port: actualPort,
    url,
    sellerId: resolvedSellerId,
    sellerName: resolvedSellerName,
    mode: resolvedMode,
    db,
    close,
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--seller") out.sellerId = argv[++i];
    else if (arg === "--seller-name") out.sellerName = argv[++i];
    else if (arg === "--mode") out.mode = argv[++i];
    else if (arg === "--woo-url") out.wooUrl = argv[++i];
    else if (arg === "--db-path") out.dbPath = argv[++i];
    else if (arg === "--silvector-url") out.silvectorUrl = argv[++i];
    else if (arg === "--port") out.port = Number(argv[++i]);
    else if (arg === "--fail-open") out.failOpen = true;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseCliArgs(process.argv.slice(2));
  const started = await startSellSideServer(args);
  console.log(
    `[sell-side-gateway] ${started.sellerName} (${started.sellerId}, mode=${started.mode}) listening on ${started.url}${args.silvectorUrl ? ` -> Silvector IPS ${args.silvectorUrl}` : ""}`,
  );
  const shutdown = async () => {
    await started.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
