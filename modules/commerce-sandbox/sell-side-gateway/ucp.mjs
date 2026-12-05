import crypto from "node:crypto";
import { GatewayHttpError, nowIso, sha256Hex } from "./db.mjs";
import { FULFILLMENT_OPTIONS } from "./woo-adapter.mjs";

export const UCP_VERSION = "2026-01-11";
export const SERVER_CAPABILITIES = [
  "dev.ucp.shopping.checkout",
  "dev.ucp.shopping.discount",
  "dev.ucp.ap2_mandate",
];

function extractDiscountCode(body = {}) {
  if (Array.isArray(body?.discounts?.codes)) {
    return body.discounts.codes[0] ? String(body.discounts.codes[0]).trim() : null;
  }
  if (Object.prototype.hasOwnProperty.call(body ?? {}, "coupon_code")) {
    return body.coupon_code ? String(body.coupon_code).trim() : null;
  }
  return undefined;
}

function intersectCapabilities(requested) {
  if (!Array.isArray(requested) || requested.length === 0) {
    return [...SERVER_CAPABILITIES];
  }
  const intersected = SERVER_CAPABILITIES.filter((cap) => requested.includes(cap));
  if (!intersected.includes("dev.ucp.shopping.checkout")) {
    throw new GatewayHttpError(
      422,
      "incompatible_capabilities",
      "Buyer UCP profile must support dev.ucp.shopping.checkout",
    );
  }
  return intersected;
}

function formatUcpSession(session) {
  return {
    id: session.id,
    ucp: {
      version: UCP_VERSION,
      capabilities: session.capabilities,
    },
    status: session.status,
    seller_id: session.seller_id,
    currency: session.currency,
    line_items: session.line_items,
    discounts: session.discounts,
    fulfillment: session.fulfillment,
    buyer: session.buyer,
    totals: session.totals,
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

function validateAp2Mandate(body, session, sellerId, db) {
  const envelope = body?.ap2_mandate ?? body?.payment_data?.ap2_mandate ?? body ?? {};
  const checkoutMandate = envelope?.checkout_mandate ?? envelope?.CheckoutMandate;
  const paymentMandate = envelope?.payment_mandate ?? envelope?.PaymentMandate;

  if (!checkoutMandate || typeof checkoutMandate !== "object") {
    throw new GatewayHttpError(
      422,
      "missing_checkout_mandate",
      "dev.ucp.ap2_mandate requires CheckoutMandate (checkout_mandate)",
    );
  }
  if (!paymentMandate || typeof paymentMandate !== "object") {
    throw new GatewayHttpError(
      422,
      "missing_payment_mandate",
      "dev.ucp.ap2_mandate requires PaymentMandate (payment_mandate)",
    );
  }

  const mandateId = paymentMandate.mandate_id ?? paymentMandate.id;
  const merchantId = paymentMandate.merchant_id ?? checkoutMandate.merchant_id;
  const maxAmountCents = paymentMandate.max_amount_cents;
  const currency = paymentMandate.currency ?? session.currency;
  const expiresAt = paymentMandate.expires_at ?? checkoutMandate.expires_at;
  const signature = paymentMandate.signature ?? checkoutMandate.signature;

  if (!mandateId || !merchantId || maxAmountCents === undefined || !expiresAt || !signature) {
    throw new GatewayHttpError(
      422,
      "invalid_ap2_mandate",
      "AP2 mandate must include mandate_id, merchant_id, max_amount_cents, expires_at, and signature",
    );
  }
  if (String(merchantId) !== String(sellerId)) {
    throw new GatewayHttpError(
      422,
      "mandate_merchant_mismatch",
      `Mandate merchant_id '${merchantId}' does not match '${sellerId}'`,
    );
  }
  if (Number(maxAmountCents) < Number(session.totals.total)) {
    throw new GatewayHttpError(
      422,
      "mandate_limit_exceeded",
      `PaymentMandate max_amount_cents (${maxAmountCents}) is below session total (${session.totals.total})`,
    );
  }
  if (
    checkoutMandate.total_cents !== undefined &&
    Number(checkoutMandate.total_cents) !== Number(session.totals.total)
  ) {
    throw new GatewayHttpError(
      422,
      "checkout_mandate_total_mismatch",
      `CheckoutMandate total_cents (${checkoutMandate.total_cents}) does not match session total (${session.totals.total})`,
    );
  }
  if (String(currency).toUpperCase() !== String(session.currency).toUpperCase()) {
    throw new GatewayHttpError(
      422,
      "mandate_currency_mismatch",
      `Mandate currency '${currency}' does not match '${session.currency}'`,
    );
  }
  const expMs = Date.parse(String(expiresAt));
  if (!Number.isFinite(expMs) || expMs <= Date.now()) {
    throw new GatewayHttpError(422, "mandate_expired", "AP2 mandate has expired");
  }
  if (String(signature).trim().length < 8) {
    throw new GatewayHttpError(422, "invalid_mandate_signature", "AP2 mandate signature is invalid");
  }
  if (db.isTokenUsed(mandateId)) {
    throw new GatewayHttpError(
      409,
      "mandate_replayed",
      `AP2 mandate '${mandateId}' has already been redeemed`,
    );
  }

  return { mandateId: String(mandateId), maxAmountCents: Number(maxAmountCents) };
}

export function createUcpRouter({ sellerId, sellerName, db, backend }) {
  async function handle({ method, pathname, headers, body, baseUrl }) {
    if (pathname === "/.well-known/ucp" && method === "GET") {
      return {
        status: 200,
        body: {
          ucp: {
            version: UCP_VERSION,
            seller_id: sellerId,
            seller_name: sellerName,
            services: {
              "dev.ucp.shopping": {
                version: UCP_VERSION,
                rest: { endpoint: `${baseUrl}/ucp/v1` },
                a2a: { agentCard: `${baseUrl}/.well-known/agent-card.json` },
                mcp: { endpoint: `${baseUrl}/mcp` },
              },
            },
            capabilities: [...SERVER_CAPABILITIES],
            payment_handlers: [
              {
                id: "dev.ucp.ap2_mandate",
                type: "mandate",
                supported_schemes: ["CheckoutMandate", "PaymentMandate"],
              },
            ],
          },
        },
      };
    }

    if (pathname === "/ucp/v1/checkout-sessions" && method === "POST") {
      const requestedCaps =
        body?.ucp_profile?.capabilities ??
        body?.ucp?.capabilities ??
        body?.capabilities ??
        [];
      const capabilities = intersectCapabilities(requestedCaps);

      const lineItems = Array.isArray(body?.line_items) ? body.line_items : [];
      if (lineItems.length === 0) {
        throw new GatewayHttpError(400, "invalid_request", "line_items must be a non-empty array");
      }
      const currency = String(body?.currency || "USD").toUpperCase();
      if (currency !== "USD") {
        throw new GatewayHttpError(422, "unsupported_currency", `Unsupported currency '${currency}'`);
      }

      const discountCode = extractDiscountCode(body) ?? null;
      const shippingOptionId =
        body?.fulfillment?.selected_option_id ?? FULFILLMENT_OPTIONS[0].id;
      const buyer = body?.buyer && typeof body.buyer === "object" ? body.buyer : {};

      const quoted = await backend.quoteCart({
        lineItems: lineItems.map((li) => ({
          id: li?.item?.id ?? li?.id ?? li?.sku,
          quantity: li?.quantity ?? 1,
        })),
        couponCode: discountCode,
        shippingOptionId,
      });

      const ts = nowIso();
      const session = {
        id: `ucp_cs_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        seller_id: sellerId,
        status: "ready_for_complete",
        currency,
        capabilities,
        line_items: quoted.line_items,
        discounts: {
          codes: discountCode ? [discountCode] : [],
          applied: discountCode
            ? [{ code: discountCode, amount_cents: quoted.totals.discount }]
            : [],
        },
        fulfillment: {
          options: FULFILLMENT_OPTIONS,
          selected_option_id: shippingOptionId,
        },
        buyer,
        totals: quoted.totals,
        woo_session: quoted.woo_session,
        order_id: null,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        created_at: ts,
        updated_at: ts,
      };

      db.saveUcpSession(session);
      db.logNegotiation({
        sellerId,
        protocol: "UCP",
        sessionId: session.id,
        actor: buyer?.email || "buyer_agent",
        action: "create_session",
        amountCents: session.totals.total,
        payload: { capabilities, discount_code: discountCode },
      });

      return { status: 201, body: formatUcpSession(session) };
    }

    const match = pathname.match(
      /^\/ucp\/v1\/checkout-sessions\/([^/]+)(?:\/(complete|cancel))?$/,
    );
    if (!match) return null;

    const sessionId = decodeURIComponent(match[1]);
    const action = match[2] || null;
    const session = db.getUcpSession(sessionId);
    if (!session) {
      throw new GatewayHttpError(404, "session_not_found", `UCP checkout session '${sessionId}' not found`);
    }

    if (!action && method === "GET") {
      return { status: 200, body: formatUcpSession(session) };
    }

    if (!action && (method === "PUT" || method === "PATCH")) {
      if (session.status === "completed" || session.status === "canceled") {
        throw new GatewayHttpError(
          409,
          "session_immutable",
          `Cannot update UCP session '${sessionId}' in status '${session.status}'`,
        );
      }

      const nextDiscountInput = extractDiscountCode(body);
      const nextCode =
        nextDiscountInput === undefined
          ? (session.discounts?.codes?.[0] ?? null)
          : nextDiscountInput;
      const nextShipping =
        body?.fulfillment?.selected_option_id ??
        session.fulfillment?.selected_option_id ??
        FULFILLMENT_OPTIONS[0].id;
      const nextBuyer =
        body?.buyer && typeof body.buyer === "object"
          ? { ...session.buyer, ...body.buyer }
          : session.buyer;
      const nextLineItems =
        Array.isArray(body?.line_items) && body.line_items.length > 0
          ? body.line_items.map((li) => ({
              id: li?.item?.id ?? li?.id ?? li?.sku,
              quantity: li?.quantity ?? 1,
            }))
          : session.line_items.map((li) => ({ id: li.sku || li.id, quantity: li.quantity }));

      const quoted = await backend.quoteCart({
        lineItems: nextLineItems,
        couponCode: nextCode,
        shippingOptionId: nextShipping,
      });

      const updated = {
        ...session,
        line_items: quoted.line_items,
        discounts: {
          codes: nextCode ? [nextCode] : [],
          applied: nextCode
            ? [{ code: nextCode, amount_cents: quoted.totals.discount }]
            : [],
        },
        fulfillment: {
          options: FULFILLMENT_OPTIONS,
          selected_option_id: nextShipping,
        },
        buyer: nextBuyer,
        totals: quoted.totals,
        woo_session: quoted.woo_session,
        updated_at: nowIso(),
      };
      db.saveUcpSession(updated);
      db.logNegotiation({
        sellerId,
        protocol: "UCP",
        sessionId: updated.id,
        actor: nextBuyer?.email || "buyer_agent",
        action: "update_session",
        amountCents: updated.totals.total,
        payload: { discount_code: nextCode, shipping: nextShipping },
      });

      return { status: 200, body: formatUcpSession(updated) };
    }

    if (action === "cancel" && method === "POST") {
      if (session.status === "completed") {
        throw new GatewayHttpError(409, "already_completed", "Cannot cancel a completed UCP session");
      }
      const canceled = { ...session, status: "canceled", updated_at: nowIso() };
      db.saveUcpSession(canceled);
      return { status: 200, body: formatUcpSession(canceled) };
    }

    if (action === "complete" && method === "POST") {
      const idempotencyKey = headers["idempotency-key"] || null;
      const reqHash = sha256Hex(JSON.stringify(body ?? {}));
      if (idempotencyKey) {
        const cached = db.getIdempotency(idempotencyKey, method, pathname);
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
        throw new GatewayHttpError(409, "already_completed", "UCP session already completed");
      }
      if (session.status === "canceled") {
        throw new GatewayHttpError(409, "session_canceled", "UCP session was canceled");
      }
      if (Date.parse(session.expires_at) <= Date.now()) {
        throw new GatewayHttpError(410, "session_expired", "UCP checkout session has expired");
      }

      const verifiedMandate = validateAp2Mandate(body, session, sellerId, db);
      const finalBuyer =
        body?.buyer && typeof body.buyer === "object"
          ? { ...session.buyer, ...body.buyer }
          : session.buyer;

      const order = await backend.completeCheckout({
        protocol: "UCP",
        sessionId: session.id,
        lineItems: session.line_items,
        couponCode: session.discounts?.codes?.[0] ?? null,
        buyer: finalBuyer,
        shippingOptionId: session.fulfillment?.selected_option_id ?? FULFILLMENT_OPTIONS[0].id,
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
          tokenId: verifiedMandate.mandateId,
          protocol: "UCP",
          sessionId: session.id,
          amountCents: session.totals.total,
          currency: session.currency,
        });
        db.saveUcpSession(completed);
      });

      db.logNegotiation({
        sellerId,
        protocol: "UCP",
        sessionId: session.id,
        actor: finalBuyer?.email || "buyer_agent",
        action: "complete_session",
        amountCents: order.total_cents,
        payload: { order_id: order.order_id, mandate_id: verifiedMandate.mandateId },
      });

      const responseBody = {
        ...formatUcpSession(completed),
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
        db.saveIdempotency(idempotencyKey, method, pathname, reqHash, 200, responseBody);
      }
      return { status: 200, body: responseBody };
    }

    return null;
  }

  return { handle };
}
