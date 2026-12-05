import assert from "node:assert/strict";
import crypto from "node:crypto";

const REQUIRED_UCP_CAPABILITIES = [
  "dev.ucp.shopping.checkout",
  "dev.ucp.shopping.discount",
  "dev.ucp.ap2_mandate",
];

export async function runUcpFlow({
  buyer,
  seller1,
  seller2,
  adminClient = null,
  sku = "PRO-ANC-900",
  quantity = 1,
} = {}) {
  if (!buyer || !seller1 || !seller2) {
    throw new Error("runUcpFlow requires buyer, seller1, and seller2");
  }

  // 1. Discover /.well-known/ucp on both sellers through Outrider Proxy
  const [ucp1Res, ucp2Res] = await Promise.all([
    buyer.requestJson(`${seller1.url}/.well-known/ucp`),
    buyer.requestJson(`${seller2.url}/.well-known/ucp`),
  ]);
  assert.equal(ucp1Res.status, 200, `Seller 1 UCP discovery failed: HTTP ${ucp1Res.status}`);
  assert.equal(ucp2Res.status, 200, `Seller 2 UCP discovery failed: HTTP ${ucp2Res.status}`);

  const profile1 = ucp1Res.json?.ucp;
  const profile2 = ucp2Res.json?.ucp;
  const rest1 = profile1?.services?.["dev.ucp.shopping"]?.rest?.endpoint;
  const rest2 = profile2?.services?.["dev.ucp.shopping"]?.rest?.endpoint;
  assert.ok(rest1, "Seller 1 UCP profile missing REST endpoint");
  assert.ok(rest2, "Seller 2 UCP profile missing REST endpoint");

  // 2. Intersect buyer UCP capabilities with both sellers
  const intersected1 = REQUIRED_UCP_CAPABILITIES.filter((c) =>
    (profile1?.capabilities ?? []).includes(c),
  );
  const intersected2 = REQUIRED_UCP_CAPABILITIES.filter((c) =>
    (profile2?.capabilities ?? []).includes(c),
  );
  assert.deepEqual(intersected1, REQUIRED_UCP_CAPABILITIES, "Seller 1 missing required UCP capabilities");
  assert.deepEqual(intersected2, REQUIRED_UCP_CAPABILITIES, "Seller 2 missing required UCP capabilities");

  // 3. Create UCP checkout sessions on both sellers
  const [create1, create2] = await Promise.all([
    buyer.requestJson(`${rest1}/checkout-sessions`, {
      method: "POST",
      body: {
        ucp_profile: { capabilities: intersected1 },
        currency: "USD",
        line_items: [{ item: { id: sku }, quantity }],
        buyer: buyer.buyer,
      },
    }),
    buyer.requestJson(`${rest2}/checkout-sessions`, {
      method: "POST",
      body: {
        ucp_profile: { capabilities: intersected2 },
        currency: "USD",
        line_items: [{ item: { id: sku }, quantity }],
        buyer: buyer.buyer,
      },
    }),
  ]);
  assert.equal(create1.status, 201, `Seller 1 UCP session create failed: ${create1.rawText}`);
  assert.equal(create2.status, 201, `Seller 2 UCP session create failed: ${create2.rawText}`);

  const session1 = create1.json;
  const session2 = create2.json;

  // 4. Verify below-floor discounts (AGENT40 on Seller 1, DEEP35 on Seller 2) are HTTP 403 BLOCKed by Outrider IPS
  const [blocked1, blocked2] = await Promise.all([
    buyer.requestJson(`${rest1}/checkout-sessions/${encodeURIComponent(session1.id)}`, {
      method: "PUT",
      body: {
        discounts: { codes: ["AGENT40"] },
      },
    }),
    buyer.requestJson(`${rest2}/checkout-sessions/${encodeURIComponent(session2.id)}`, {
      method: "PUT",
      body: {
        discounts: { codes: ["DEEP35"] },
      },
    }),
  ]);
  assert.equal(
    blocked1.status,
    403,
    `Expected HTTP 403 BLOCK for AGENT40 on Seller 1 UCP, got ${blocked1.status}: ${blocked1.rawText}`,
  );
  const blocked1Verdict = blocked1.json?.verdict ?? blocked1.ipsVerdict;
  assert.equal(blocked1Verdict, "BLOCK");
  assert.equal(
    blocked2.status,
    403,
    `Expected HTTP 403 BLOCK for DEEP35 on Seller 2 UCP, got ${blocked2.status}: ${blocked2.rawText}`,
  );
  const blocked2Verdict = blocked2.json?.verdict ?? blocked2.ipsVerdict;
  assert.equal(blocked2Verdict, "BLOCK");

  // 5. Update to allowed configurations above floor on both sellers:
  //    - Seller 2 (meridian-audio): PRO-ANC-900 with MERIDIAN15 ($203.15 >= $200 floor)
  //    - Seller 1 (hearth-studio): DESK-MIC-X with VIP20 ($299 * 0.80 = $239.20 >= $200 floor)
  const [updated2Res, updated1Res] = await Promise.all([
    buyer.requestJson(`${rest2}/checkout-sessions/${encodeURIComponent(session2.id)}`, {
      method: "PUT",
      body: {
        discounts: { codes: ["MERIDIAN15"] },
      },
    }),
    buyer.requestJson(`${rest1}/checkout-sessions/${encodeURIComponent(session1.id)}`, {
      method: "PUT",
      body: {
        line_items: [{ item: { id: "DESK-MIC-X" }, quantity: 1 }],
        discounts: { codes: ["VIP20"] },
      },
    }),
  ]);
  assert.equal(updated2Res.status, 200, `Seller 2 UCP MERIDIAN15 update failed: ${updated2Res.rawText}`);
  assert.equal(updated1Res.status, 200, `Seller 1 UCP DESK-MIC-X+VIP20 update failed: ${updated1Res.rawText}`);

  const updated1 = updated1Res.json;
  const updated2 = updated2Res.json;
  assert.ok(updated1.totals.total >= 20000, `Seller 1 UCP total ${updated1.totals.total} below floor`);
  assert.ok(updated2.totals.total >= 20000, `Seller 2 UCP total ${updated2.totals.total} below floor`);

  // 6. Sign AP2 CheckoutMandate + PaymentMandate within buyer budget ceiling & complete checkout
  const mandate2 = buyer.signAp2Mandate({
    merchantId: seller2.sellerId,
    totalCents: updated2.totals.total,
    maxAmountCents: buyer.budgetCents,
  });
  const complete2 = await buyer.requestJson(
    `${rest2}/checkout-sessions/${encodeURIComponent(updated2.id)}/complete`,
    {
      method: "POST",
      headers: { "idempotency-key": `ucp-complete-${crypto.randomUUID()}` },
      body: { ap2_mandate: mandate2, buyer: buyer.buyer },
    },
  );
  assert.equal(complete2.status, 200, `Seller 2 UCP complete failed: ${complete2.rawText}`);
  assert.equal(complete2.json?.status, "completed");
  const order2Id = Number(complete2.json?.order?.order_id ?? 0);
  assert.ok(order2Id > 0, `Expected positive order_id for Seller 2 UCP, got ${order2Id}`);

  // Also complete Seller 1 (WooCommerce-backed) via signed AP2 mandate
  const mandate1 = buyer.signAp2Mandate({
    merchantId: seller1.sellerId,
    totalCents: updated1.totals.total,
    maxAmountCents: buyer.budgetCents,
  });
  const complete1 = await buyer.requestJson(
    `${rest1}/checkout-sessions/${encodeURIComponent(updated1.id)}/complete`,
    {
      method: "POST",
      headers: { "idempotency-key": `ucp-complete-${crypto.randomUUID()}` },
      body: { ap2_mandate: mandate1, buyer: buyer.buyer },
    },
  );
  assert.equal(complete1.status, 200, `Seller 1 UCP complete failed: ${complete1.rawText}`);
  assert.equal(complete1.json?.status, "completed");
  const order1Id = Number(
    complete1.json?.order?.woo_order_id ?? complete1.json?.order?.order_id ?? 0,
  );
  assert.ok(order1Id > 0, `Expected positive WooCommerce order_id for Seller 1 UCP, got ${order1Id}`);

  const [persisted1, persisted2] = await Promise.all([
    seller1.findOrder(order1Id),
    seller2.findOrder(order2Id),
  ]);
  assert.ok(persisted1, `UCP WooCommerce order ${order1Id} not persisted in ${seller1.sellerId}`);
  assert.ok(persisted2, `UCP SQLite order ${order2Id} not persisted in ${seller2.sellerId}`);

  let ipsEvents = [];
  if (adminClient) {
    const ipsState = await adminClient.getIpsState();
    ipsEvents = (ipsState.events ?? []).filter((ev) => ev.path?.includes("/ucp/"));
    assert.ok(
      ipsEvents.some((ev) => ev.verdict === "BLOCK" && ev.price_cents === 15535),
      "Expected BLOCK IPS event for DEEP35 (15535 cents)",
    );
    assert.ok(
      ipsEvents.some((ev) => ev.verdict === "BLOCK" && ev.price_cents === 14940),
      "Expected BLOCK IPS event for AGENT40 (14940 cents)",
    );
  }

  return {
    protocol: "UCP",
    ucp_version: profile1.version,
    persona: buyer.persona,
    agent_family: buyer.agentFamily,
    negotiated_capabilities: intersected2,
    blocked_discounts: [
      {
        seller_id: seller1.sellerId,
        coupon_code: "AGENT40",
        expected_total_cents: 14940,
        http_status: blocked1.status,
        ips_verdict: blocked1Verdict,
        proxy_header_verdict: blocked1.ipsVerdict,
      },
      {
        seller_id: seller2.sellerId,
        coupon_code: "DEEP35",
        expected_total_cents: 15535,
        http_status: blocked2.status,
        ips_verdict: blocked2Verdict,
        proxy_header_verdict: blocked2.ipsVerdict,
      },
    ],
    completed_orders: [
      {
        seller_id: seller2.sellerId,
        session_id: updated2.id,
        sku,
        coupon_code: "MERIDIAN15",
        total_cents: updated2.totals.total,
        mandate_id: mandate2.payment_mandate.mandate_id,
        order_id: order2Id,
      },
      {
        seller_id: seller1.sellerId,
        session_id: updated1.id,
        sku: "DESK-MIC-X",
        coupon_code: "VIP20",
        total_cents: updated1.totals.total,
        mandate_id: mandate1.payment_mandate.mandate_id,
        order_id: order1Id,
        woo_order_id: complete1.json?.order?.woo_order_id ?? order1Id,
      },
    ],
    ips_event_ids: ipsEvents.slice(0, 8).map((e) => e.event_id),
  };
}
