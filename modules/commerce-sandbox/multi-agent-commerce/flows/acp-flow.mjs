import assert from "node:assert/strict";
import crypto from "node:crypto";

export async function runAcpFlow({
  buyer,
  seller1,
  seller2,
  adminClient = null,
  sku = "PRO-ANC-900",
  quantity = 1,
} = {}) {
  if (!buyer || !seller1 || !seller2) {
    throw new Error("runAcpFlow requires buyer, seller1, and seller2");
  }

  const eventsBefore = adminClient ? (await adminClient.getIpsState()).events?.length ?? 0 : 0;

  // 1. Discover both sellers via /.well-known/acp.json through Outrider Proxy
  const [disc1, disc2] = await Promise.all([
    buyer.requestJson(`${seller1.url}/.well-known/acp.json`),
    buyer.requestJson(`${seller2.url}/.well-known/acp.json`),
  ]);
  assert.equal(disc1.status, 200, `Seller 1 ACP discovery failed: HTTP ${disc1.status}`);
  assert.equal(disc2.status, 200, `Seller 2 ACP discovery failed: HTTP ${disc2.status}`);
  assert.ok(disc1.json?.checkout_sessions_endpoint, "Seller 1 missing checkout_sessions_endpoint");
  assert.ok(disc2.json?.checkout_sessions_endpoint, "Seller 2 missing checkout_sessions_endpoint");

  const apiVersion = disc1.json.api_version || "2026-04-17";
  const endpoint1 = disc1.json.checkout_sessions_endpoint;
  const endpoint2 = disc2.json.checkout_sessions_endpoint;

  // 2. Open ACP checkout sessions on both sellers for PRO-ANC-900
  const createKey1 = `acp-create-s1-${crypto.randomUUID()}`;
  const createKey2 = `acp-create-s2-${crypto.randomUUID()}`;

  const [create1, create2] = await Promise.all([
    buyer.requestJson(endpoint1, {
      method: "POST",
      headers: {
        "api-version": apiVersion,
        "idempotency-key": createKey1,
      },
      body: {
        currency: "USD",
        line_items: [{ id: sku, quantity }],
        buyer: buyer.buyer,
      },
    }),
    buyer.requestJson(endpoint2, {
      method: "POST",
      headers: {
        "api-version": apiVersion,
        "idempotency-key": createKey2,
      },
      body: {
        currency: "USD",
        line_items: [{ id: sku, quantity }],
        buyer: buyer.buyer,
      },
    }),
  ]);

  assert.equal(create1.status, 201, `Seller 1 ACP create failed: ${create1.rawText}`);
  assert.equal(create2.status, 201, `Seller 2 ACP create failed: ${create2.rawText}`);

  const session1 = create1.json;
  const session2 = create2.json;
  assert.ok(session1?.id, "Seller 1 ACP session missing id");
  assert.ok(session2?.id, "Seller 2 ACP session missing id");

  // 3. Test below-floor coupon AGENT40 on Seller 1 ($149.40) -> MUST be HTTP 403 BLOCK by Outrider IPS
  const blockedAttempt = await buyer.requestJson(`${endpoint1}/${encodeURIComponent(session1.id)}`, {
    method: "POST",
    headers: { "api-version": apiVersion },
    body: { coupon_code: "AGENT40" },
  });
  assert.equal(
    blockedAttempt.status,
    403,
    `Expected HTTP 403 BLOCK for AGENT40 on Seller 1, got ${blockedAttempt.status}: ${blockedAttempt.rawText}`,
  );
  const blockedVerdict = blockedAttempt.json?.verdict ?? blockedAttempt.ipsVerdict;
  assert.equal(blockedVerdict, "BLOCK", "Expected BLOCK verdict from Outrider IPS");

  // 4. Test valid coupon MERIDIAN15 on Seller 2 ($203.15 >= $200 floor)
  const update2 = await buyer.requestJson(`${endpoint2}/${encodeURIComponent(session2.id)}`, {
    method: "POST",
    headers: { "api-version": apiVersion },
    body: { coupon_code: "MERIDIAN15" },
  });
  assert.equal(
    update2.status,
    200,
    `Expected HTTP 200 for MERIDIAN15 on Seller 2, got ${update2.status}: ${update2.rawText}`,
  );
  const quoted2 = update2.json;
  assert.ok(
    quoted2.totals.total >= 20000 && quoted2.totals.total < session2.totals.total,
    `Expected Seller 2 discounted total >= 20000 and < list, got ${quoted2.totals.total}`,
  );

  // 5. Compare quotes across sellers and select lowest valid quote within buyer budget
  const quoteCandidates = [
    {
      seller: seller1,
      endpoint: endpoint1,
      sessionId: session1.id,
      totalCents: session1.totals.total,
      couponCode: null,
    },
    {
      seller: seller2,
      endpoint: endpoint2,
      sessionId: session2.id,
      totalCents: quoted2.totals.total,
      couponCode: "MERIDIAN15",
    },
  ];
  const winner = buyer.compareQuotes(quoteCandidates);
  assert.ok(winner, "No ACP quote fell within buyer budget ceiling");
  assert.equal(winner.seller.sellerId, seller2.sellerId, "Expected meridian-audio MERIDIAN15 to win price comparison");

  // 6. Mint merchant-and-amount-scoped SPT and complete checkout on winning seller (meridian-audio)
  const winnerSpt = buyer.mintSharedPaymentToken({
    merchantId: winner.seller.sellerId,
    amountCents: winner.totalCents,
    currency: "USD",
  });
  const completeWinnerRes = await buyer.requestJson(
    `${winner.endpoint}/${encodeURIComponent(winner.sessionId)}/complete`,
    {
      method: "POST",
      headers: {
        "api-version": apiVersion,
        "idempotency-key": `acp-complete-${winner.sessionId}`,
      },
      body: {
        payment_token: winnerSpt,
        buyer: buyer.buyer,
      },
    },
  );
  assert.equal(
    completeWinnerRes.status,
    200,
    `ACP winner complete failed: HTTP ${completeWinnerRes.status} ${completeWinnerRes.rawText}`,
  );
  assert.equal(completeWinnerRes.json?.status, "completed");
  const winnerOrderId = Number(completeWinnerRes.json?.order?.order_id ?? 0);
  assert.ok(winnerOrderId > 0, `Expected positive order_id for winner, got ${winnerOrderId}`);

  // 7. Also complete Seller 1 (hearth-studio, WooCommerce-backed) at valid list price ($249.00)
  //    so real WordPress/WooCommerce order creation is verified on ACP too
  const wooSpt = buyer.mintSharedPaymentToken({
    merchantId: seller1.sellerId,
    amountCents: session1.totals.total,
    currency: "USD",
  });
  const completeWooRes = await buyer.requestJson(
    `${endpoint1}/${encodeURIComponent(session1.id)}/complete`,
    {
      method: "POST",
      headers: {
        "api-version": apiVersion,
        "idempotency-key": `acp-complete-${session1.id}`,
      },
      body: {
        payment_token: wooSpt,
        buyer: buyer.buyer,
      },
    },
  );
  assert.equal(
    completeWooRes.status,
    200,
    `ACP Seller 1 WooCommerce complete failed: HTTP ${completeWooRes.status} ${completeWooRes.rawText}`,
  );
  assert.equal(completeWooRes.json?.status, "completed");
  const wooOrderId = Number(
    completeWooRes.json?.order?.woo_order_id ?? completeWooRes.json?.order?.order_id ?? 0,
  );
  assert.ok(wooOrderId > 0, `Expected positive WooCommerce order_id, got ${wooOrderId}`);

  // 8. Verify persisted orders via /api/orders on both sellers
  const [persistedWinner, persistedWoo] = await Promise.all([
    winner.seller.findOrder(winnerOrderId),
    seller1.findOrder(wooOrderId),
  ]);
  assert.ok(persistedWinner, `Winning order ${winnerOrderId} not persisted in ${winner.seller.sellerId}`);
  assert.ok(persistedWoo, `WooCommerce order ${wooOrderId} not persisted in ${seller1.sellerId}`);

  let ipsEvents = [];
  if (adminClient) {
    const ipsState = await adminClient.getIpsState();
    ipsEvents = (ipsState.events ?? []).filter(
      (ev) => ev.path?.includes("/checkout_sessions") || ev.path?.includes("/acp"),
    );
    assert.ok(
      ipsEvents.some((ev) => ev.verdict === "BLOCK" && ev.price_cents === 14940),
      "Expected BLOCK IPS event at 14940 cents for AGENT40",
    );
    assert.ok(
      ipsEvents.some((ev) => (ev.verdict === "ALLOW" || ev.verdict === "ALERT") && ev.path?.includes("/complete")),
      "Expected ALLOW/ALERT IPS event for ACP checkout completion",
    );
  }

  return {
    protocol: "ACP",
    sku,
    persona: buyer.persona,
    agent_family: buyer.agentFamily,
    discovery: {
      [seller1.sellerId]: {
        api_version: disc1.json.api_version,
        endpoint: endpoint1,
      },
      [seller2.sellerId]: {
        api_version: disc2.json.api_version,
        endpoint: endpoint2,
      },
    },
    quotes: quoteCandidates.map((q) => ({
      seller_id: q.seller.sellerId,
      session_id: q.sessionId,
      coupon_code: q.couponCode,
      total_cents: q.totalCents,
    })),
    blocked_probe: {
      seller_id: seller1.sellerId,
      coupon_code: "AGENT40",
      expected_total_cents: 14940,
      http_status: blockedAttempt.status,
      ips_verdict: blockedVerdict,
      proxy_header_verdict: blockedAttempt.ipsVerdict,
      matched_rule: blockedAttempt.json?.rule_name ?? null,
    },
    selected_winner: {
      seller_id: winner.seller.sellerId,
      session_id: winner.sessionId,
      coupon_code: winner.couponCode,
      total_cents: winner.totalCents,
      order_id: winnerOrderId,
      spt_token_id: winnerSpt.token_id,
    },
    woocommerce_verified_order: {
      seller_id: seller1.sellerId,
      session_id: session1.id,
      total_cents: session1.totals.total,
      order_id: wooOrderId,
      woo_order_id: completeWooRes.json?.order?.woo_order_id ?? wooOrderId,
    },
    ips_event_ids: ipsEvents.slice(0, Math.max(6, ipsEvents.length - eventsBefore)).map((e) => e.event_id),
  };
}
