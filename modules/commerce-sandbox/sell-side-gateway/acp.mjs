import crypto from "node:crypto";
import { GatewayHttpError, nowIso, sha256Hex } from "./db.mjs";
import { FULFILLMENT_OPTIONS } from "./woo-adapter.mjs";

export const ACP_API_VERSION = "2026-04-17";

function formatSessionResponse(session) {
  return {
    id: session.id,
    object: "checkout_session",
    status: session.status,
    currency: session.currency,
    seller_id: session.seller_id,
    line_items: session.line_items,
    coupon_code: session.coupon_code ?? null,
    buyer: session.buyer,
    fulfillment_options: session.fulfillment_options,
    selected_fulfillment_option_id: session.selected_fulfillment_option_id,
    totals: session.totals,
    payment: {
      handlers: ["dev.acp.tokenized.card"],
      merchant_id: session.seller_id,
    },
    ...(session.order_id
      ? {
          order: {
            order_id: Number(session.order_id) || session.order_id,
            total_cents: session.totals.total,
            currency: session.currency,
            seller_id: session.seller_id,
          },
        }
      : {}),
    expires_at: session.expires_at,
    created_at: session.created_at,
    updated_at: session.updated_at,
  };
}

function validateApiVersion(headers) {
  const ver = headers["api-version"];
  if (!ver) return;
  if (!/^202[56]-\d{2}-\d{2}$/.test(String(ver).trim())) {
    throw new GatewayHttpError(
      400,
      "invalid_api_version",
      `Unsupported ACP API-Version '${ver}' (expected YYYY-MM-DD, e.g. ${ACP_API_VERSION})`,
    );
  }
}

function validateSharedPaymentToken(token, session, sellerId, db) {
  if (!token || typeof token !== "object") {
    throw new GatewayHttpError(400, "missing_payment_token", "payment_token object is required");
  }
  const { token_id, merchant_id, amount_cents, currency, expires_at, signature } = token;
  if (!token_id || !merchant_id || amount_cents === undefined || !currency || !expires_at || !signature) {
    throw new GatewayHttpError(
      422,
      "invalid_payment_token",
      "Scoped Shared Payment Token must include token_id, merchant_id, amount_cents, currency, expires_at, signature",
    );
  }
  if (String(merchant_id) !== String(sellerId)) {
    throw new GatewayHttpError(
      422,
      "token_merchant_mismatch",
      `Payment token merchant_id '${merchant_id}' does not match seller '${sellerId}'`,
    );
  }
  if (Number(amount_cents) !== Number(session.totals.total)) {
    throw new GatewayHttpError(
      422,
      "token_amount_mismatch",
      `Payment token amount_cents (${amount_cents}) does not match authoritative total (${session.totals.total})`,
    );
  }
  if (String(currency).toUpperCase() !== String(session.currency).toUpperCase()) {
    throw new GatewayHttpError(
      422,
      "token_currency_mismatch",
      `Payment token currency '${currency}' does not match '${session.currency}'`,
    );
  }
  const expMs = Date.parse(String(expires_at));
  if (!Number.isFinite(expMs) || expMs <= Date.now()) {
    throw new GatewayHttpError(422, "token_expired", "Shared Payment Token has expired");
  }
  if (String(signature).trim().length < 8) {
    throw new GatewayHttpError(422, "invalid_token_signature", "Payment token signature is invalid");
  }
  if (db.isTokenUsed(token_id)) {
    throw new GatewayHttpError(
      409,
      "token_replayed",
      `Shared Payment Token '${token_id}' has already been redeemed`,
    );
  }
}

export function createAcpRouter({ sellerId, sellerName, db, backend }) {
  async function handle({ method, pathname, headers, body, baseUrl }) {
    // Discovery manifest
    if (pathname === "/.well-known/acp.json" && method === "GET") {
      return {
        status: 200,
        body: {
          api_version: ACP_API_VERSION,
          seller_id: sellerId,
          seller_name: sellerName,
          checkout_sessions_endpoint: `${baseUrl}/checkout_sessions`,
          supported_payment_handlers: ["dev.acp.tokenized.card"],
          currencies: ["USD"],
          capabilities: {
            coupons: true,
            idempotency: true,
            fulfillment_options: true,
          },
        },
      };
    }

    const normalizedPath = pathname.startsWith("/acp/")
      ? pathname.slice(4)
      : pathname === "/acp"
        ? "/"
        : pathname;

    // Create Checkout Session
    if (normalizedPath === "/checkout_sessions" && method === "POST") {
      validateApiVersion(headers);
      const idempotencyKey = headers["idempotency-key"] || null;
      const reqHash = sha256Hex(JSON.stringify(body ?? {}));
      if (idempotencyKey) {
        const cached = db.getIdempotency(idempotencyKey, method, normalizedPath);
        if (cached) {
          if (cached.request_hash !== reqHash) {
            throw new GatewayHttpError(
              409,
              "idempotency_conflict",
              "Idempotency-Key reused with different request payload",
            );
          }
          return { status: cached.status_code, body: JSON.parse(cached.response_json) };
        }
      }

      const lineItems = Array.isArray(body?.line_items) ? body.line_items : [];
      if (lineItems.length === 0) {
        throw new GatewayHttpError(400, "invalid_request", "line_items must be a non-empty array");
      }
      const currency = String(body?.currency || "USD").toUpperCase();
      if (currency !== "USD") {
        throw new GatewayHttpError(422, "unsupported_currency", `Unsupported currency '${currency}'`);
      }

      const selectedFulfillment =
        String(body?.selected_fulfillment_option_id || FULFILLMENT_OPTIONS[0].id);
      const couponCode = body?.coupon_code ? String(body.coupon_code).trim() : null;
      const buyer = body?.buyer && typeof body.buyer === "object" ? body.buyer : {};

      const quoted = await backend.quoteCart({
        lineItems,
        couponCode,
        shippingOptionId: selectedFulfillment,
      });

      const ts = nowIso();
      const session = {
        id: `acp_cs_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        seller_id: sellerId,
        status: "ready_for_payment",
        currency,
        line_items: quoted.line_items,
        coupon_code: couponCode,
        buyer,
        fulfillment_options: FULFILLMENT_OPTIONS,
        selected_fulfillment_option_id: selectedFulfillment,
        totals: quoted.totals,
        woo_session: quoted.woo_session,
        order_id: null,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        created_at: ts,
        updated_at: ts,
      };

      db.saveAcpSession(session);
      db.logNegotiation({
        sellerId,
        protocol: "ACP",
        sessionId: session.id,
        actor: buyer?.email || "buyer_agent",
        action: "create_session",
        amountCents: session.totals.total,
        payload: { line_items: session.line_items, coupon_code: couponCode },
      });

      const responseBody = formatSessionResponse(session);
      if (idempotencyKey) {
        db.saveIdempotency(idempotencyKey, method, normalizedPath, reqHash, 201, responseBody);
      }
      return { status: 201, body: responseBody };
    }

    // Match /checkout_sessions/:id or /checkout_sessions/:id/complete or /checkout_sessions/:id/cancel
    const sessionMatch = normalizedPath.match(
      /^\/checkout_sessions\/([^/]+)(?:\/(complete|cancel))?$/,
    );
    if (!sessionMatch) return null;

    const sessionId = decodeURIComponent(sessionMatch[1]);
    const action = sessionMatch[2] || null;
    const session = db.getAcpSession(sessionId);
    if (!session) {
      throw new GatewayHttpError(404, "session_not_found", `ACP checkout session '${sessionId}' not found`);
    }

    if (!action && method === "GET") {
      return { status: 200, body: formatSessionResponse(session) };
    }

    if (!action && method === "POST") {
      validateApiVersion(headers);
      if (session.status === "completed" || session.status === "canceled") {
        throw new GatewayHttpError(
          409,
          "session_immutable",
          `Cannot update ACP session '${sessionId}' in status '${session.status}'`,
        );
      }

      const nextBuyer =
        body?.buyer && typeof body.buyer === "object"
          ? { ...session.buyer, ...body.buyer }
          : session.buyer;
      const nextFulfillment = body?.selected_fulfillment_option_id
        ? String(body.selected_fulfillment_option_id)
        : session.selected_fulfillment_option_id;
      const hasCouponProp = Object.prototype.hasOwnProperty.call(body ?? {}, "coupon_code");
      const nextCoupon = hasCouponProp
        ? body.coupon_code
          ? String(body.coupon_code).trim()
          : null
        : session.coupon_code;
      const nextLineItems =
        Array.isArray(body?.line_items) && body.line_items.length > 0
          ? body.line_items
          : session.line_items.map((li) => ({ id: li.sku || li.id, quantity: li.quantity }));

      const quoted = await backend.quoteCart({
        lineItems: nextLineItems,
        couponCode: nextCoupon,
        shippingOptionId: nextFulfillment,
      });

      const updated = {
        ...session,
        line_items: quoted.line_items,
        coupon_code: nextCoupon,
        buyer: nextBuyer,
        selected_fulfillment_option_id: nextFulfillment,
        totals: quoted.totals,
        woo_session: quoted.woo_session,
        updated_at: nowIso(),
      };
      db.saveAcpSession(updated);
      db.logNegotiation({
        sellerId,
        protocol: "ACP",
        sessionId: updated.id,
        actor: nextBuyer?.email || "buyer_agent",
        action: "update_session",
        amountCents: updated.totals.total,
        payload: { coupon_code: nextCoupon, fulfillment: nextFulfillment },
      });
      return { status: 200, body: formatSessionResponse(updated) };
    }

    if (action === "cancel" && method === "POST") {
      if (session.status === "completed") {
        throw new GatewayHttpError(409, "already_completed", "Cannot cancel a completed session");
      }
      const canceled = { ...session, status: "canceled", updated_at: nowIso() };
      db.saveAcpSession(canceled);
      return { status: 200, body: formatSessionResponse(canceled) };
    }

    if (action === "complete" && method === "POST") {
      validateApiVersion(headers);
      const idempotencyKey = headers["idempotency-key"] || null;
      const reqHash = sha256Hex(JSON.stringify(body ?? {}));
      if (idempotencyKey) {
        const cached = db.getIdempotency(idempotencyKey, method, normalizedPath);
        if (cached) {
          if (cached.request_hash !== reqHash) {
            throw new GatewayHttpError(
              409,
              "idempotency_conflict",
              "Idempotency-Key reused with different request payload",
            );
          }
          return { status: cached.status_code, body: JSON.parse(cached.response_json) };
        }
      }

      if (session.status === "completed") {
        throw new GatewayHttpError(409, "already_completed", "ACP session already completed");
      }
      if (session.status === "canceled") {
        throw new GatewayHttpError(409, "session_canceled", "ACP session was canceled");
      }
      if (Date.parse(session.expires_at) <= Date.now()) {
        throw new GatewayHttpError(410, "session_expired", "ACP checkout session has expired");
      }

      const paymentToken = body?.payment_token ?? body?.shared_payment_token;
      validateSharedPaymentToken(paymentToken, session, sellerId, db);

      const finalBuyer =
        body?.buyer && typeof body.buyer === "object"
          ? { ...session.buyer, ...body.buyer }
          : session.buyer;

      const order = await backend.completeCheckout({
        protocol: "ACP",
        sessionId: session.id,
        lineItems: session.line_items,
        couponCode: session.coupon_code,
        buyer: finalBuyer,
        shippingOptionId: session.selected_fulfillment_option_id,
        wooSession: session.woo_session,
      });

      const completed = {
        ...session,
        status: "completed",
        buyer: finalBuyer,
        order_id: String(order.order_id),
        updated_at: nowIso(),
      };

      db.withTransaction(() => {
        db.markTokenUsed({
          tokenId: paymentToken.token_id,
          protocol: "ACP",
          sessionId: session.id,
          amountCents: session.totals.total,
          currency: session.currency,
        });
        db.saveAcpSession(completed);
      });

      db.logNegotiation({
        sellerId,
        protocol: "ACP",
        sessionId: session.id,
        actor: finalBuyer?.email || "buyer_agent",
        action: "complete_session",
        amountCents: order.total_cents,
        payload: { order_id: order.order_id, token_id: paymentToken.token_id },
      });

      const responseBody = {
        id: completed.id,
        object: "checkout_session",
        status: "completed",
        currency: completed.currency,
        line_items: completed.line_items,
        totals: completed.totals,
        order: {
          order_id: order.order_id,
          woo_order_id: order.woo_order_id,
          order_number: order.order_number,
          total_cents: order.total_cents,
          currency: order.currency,
          seller_id: sellerId,
        },
      };

      if (idempotencyKey) {
        db.saveIdempotency(idempotencyKey, method, normalizedPath, reqHash, 200, responseBody);
      }
      return { status: 200, body: responseBody };
    }

    return null;
  }

  return { handle };
}
