import assert from "node:assert/strict";
import crypto from "node:crypto";

export async function runA2aFlow({
  buyer,
  seller1,
  seller2,
  adminClient = null,
  passToken = null,
  sku = "PRO-ANC-900",
  quantity = 1,
  initialBidCents = 16500,
} = {}) {
  if (!buyer || !seller1 || !seller2) {
    throw new Error("runA2aFlow requires buyer, seller1, and seller2");
  }

  // 1. Discover both sellers via /.well-known/agent-card.json through Outrider Proxy
  const [card1Res, card2Res] = await Promise.all([
    buyer.requestJson(`${seller1.url}/.well-known/agent-card.json`),
    buyer.requestJson(`${seller2.url}/.well-known/agent-card.json`),
  ]);
  assert.equal(card1Res.status, 200, `Seller 1 AgentCard failed: HTTP ${card1Res.status}`);
  assert.equal(card2Res.status, 200, `Seller 2 AgentCard failed: HTTP ${card2Res.status}`);

  const a2aUrl1 = card1Res.json?.supportedInterfaces?.[0]?.url;
  const a2aUrl2 = card2Res.json?.supportedInterfaces?.[0]?.url;
  assert.ok(a2aUrl1, "Seller 1 AgentCard missing supportedInterfaces[0].url");
  assert.ok(a2aUrl2, "Seller 2 AgentCard missing supportedInterfaces[0].url");
  assert.equal(card1Res.json?.capabilities?.streaming, true, "Seller 1 must advertise streaming");
  assert.equal(card2Res.json?.capabilities?.streaming, true, "Seller 2 must advertise streaming");

  // 2. Send JSON-RPC message/send initial low bid ($165.00) to both sellers (no pass yet)
  const bidPayload = (msgId) => ({
    jsonrpc: "2.0",
    id: msgId,
    method: "message/send",
    params: {
      message: {
        messageId: `msg_${crypto.randomUUID().slice(0, 8)}`,
        role: "user",
        parts: [
          {
            kind: "data",
            data: {
              action: "request_quote",
              sku,
              quantity,
              bid_cents: initialBidCents,
              buyer: buyer.buyer,
            },
          },
        ],
      },
    },
  });

  const [turn1S1, turn1S2] = await Promise.all([
    buyer.requestJson(a2aUrl1, {
      method: "POST",
      body: bidPayload("req-s1-1"),
      autoRetryPass: false,
      passToken: null,
    }),
    buyer.requestJson(a2aUrl2, {
      method: "POST",
      body: bidPayload("req-s2-1"),
      autoRetryPass: false,
      passToken: null,
    }),
  ]);

  assert.equal(turn1S1.status, 200, `Seller 1 A2A bid failed: HTTP ${turn1S1.status} ${turn1S1.rawText}`);
  assert.equal(turn1S2.status, 200, `Seller 2 A2A bid failed: HTTP ${turn1S2.status} ${turn1S2.rawText}`);

  const task1 = turn1S1.json?.result;
  const task2 = turn1S2.json?.result;
  assert.equal(task1?.status?.state, "INPUT_REQUIRED", "Seller 1 should return INPUT_REQUIRED counter-offer");
  assert.equal(task2?.status?.state, "INPUT_REQUIRED", "Seller 2 should return INPUT_REQUIRED counter-offer");

  const counter1Cents = Number(task1?.metadata?.quoted_cents ?? 0);
  const counter2Cents = Number(task2?.metadata?.quoted_cents ?? 0);
  assert.ok(counter1Cents >= 20000, `Seller 1 counter-offer ${counter1Cents} below $200 floor`);
  assert.ok(counter2Cents >= 20000, `Seller 2 counter-offer ${counter2Cents} below $200 floor`);

  // 3. Compare counter-offers and select the lowest counter-offer within budget
  const candidates = [
    {
      seller: seller1,
      a2aUrl: a2aUrl1,
      task: task1,
      totalCents: counter1Cents,
    },
    {
      seller: seller2,
      a2aUrl: a2aUrl2,
      task: task2,
      totalCents: counter2Cents,
    },
  ];
  const best = buyer.compareQuotes(candidates);
  assert.ok(best, "No A2A counter-offer fell within buyer budget");

  // 4. Stream counter-offer confirmation via message/stream (SSE)
  const sseRes = await buyer.requestSse(best.a2aUrl, {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: "stream-2",
      method: "message/stream",
      params: {
        message: {
          messageId: `msg_${crypto.randomUUID().slice(0, 8)}`,
          role: "user",
          parts: [
            {
              kind: "data",
              data: {
                action: "counter_offer",
                task_id: best.task.id,
                sku,
                quantity,
                bid_cents: best.totalCents,
                buyer: buyer.buyer,
              },
            },
          ],
        },
      },
    },
    autoRetryPass: false,
    passToken: null,
  });
  assert.equal(sseRes.status, 200, `A2A message/stream failed: HTTP ${sseRes.status} ${sseRes.rawText}`);
  assert.ok(sseRes.frames.length >= 2, `Expected >= 2 SSE frames, got ${sseRes.frames.length}`);
  assert.equal(sseRes.frames[0]?.result?.status?.state, "WORKING", "First SSE frame must be WORKING");
  const lastSseResult = sseRes.frames[sseRes.frames.length - 1]?.result;
  assert.equal(lastSseResult?.final, true, "Final SSE frame must set final=true");
  assert.equal(lastSseResult?.status?.state, "INPUT_REQUIRED");

  // Verify persisted task state via tasks/get
  const getTaskRes = await buyer.requestJson(best.a2aUrl, {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: "get-task-3",
      method: "tasks/get",
      params: { id: best.task.id },
    },
    autoRetryPass: false,
    passToken: null,
  });
  assert.equal(getTaskRes.status, 200);
  assert.equal(getTaskRes.json?.result?.id, best.task.id);

  // 5. Test unauthorized accept_quote against require_pass IPS rule -> expect HTTP 402 PASS_REQUIRED
  const acceptPayload = {
    jsonrpc: "2.0",
    id: "accept-4",
    method: "message/send",
    params: {
      message: {
        messageId: `msg_${crypto.randomUUID().slice(0, 8)}`,
        role: "user",
        parts: [
          {
            kind: "data",
            data: {
              action: "accept_quote",
              task_id: best.task.id,
              bid_cents: best.totalCents,
              buyer: buyer.buyer,
            },
          },
        ],
      },
    },
  };

  const unauthorizedAccept = await buyer.requestJson(best.a2aUrl, {
    method: "POST",
    body: acceptPayload,
    autoRetryPass: false,
    passToken: null,
  });
  assert.equal(
    unauthorizedAccept.status,
    402,
    `Expected HTTP 402 PASS_REQUIRED for unauthorized accept_quote, got ${unauthorizedAccept.status}: ${unauthorizedAccept.rawText}`,
  );
  const challengeVerdict = unauthorizedAccept.json?.verdict ?? unauthorizedAccept.ipsVerdict;
  assert.equal(challengeVerdict, "PASS_REQUIRED");

  // 6. Mint/obtain real operator-issued Ed25519 receipt and retry accept_quote via X-Silvector-Pass
  let activePassToken = passToken || buyer.passToken;
  let issuedReceiptId = null;
  if (!activePassToken && adminClient) {
    const issued = await adminClient.issueReceipt({
      subject: buyer.agentFamily,
      bundleId: "seller-checkout",
      maxCalls: 10,
      ttlSeconds: 3600,
    });
    activePassToken = issued.token;
    issuedReceiptId = issued.signed_receipt?.receipt?.receipt_id ?? null;
  }
  assert.ok(activePassToken, "No Ed25519 passToken available to retry after 402 PASS_REQUIRED");

  const prevPass = buyer.passToken;
  buyer.passToken = activePassToken;
  let authorizedAccept;
  try {
    authorizedAccept = await buyer.requestJson(best.a2aUrl, {
      method: "POST",
      body: { ...acceptPayload, id: "accept-5" },
      autoRetryPass: true,
    });
  } finally {
    buyer.passToken = prevPass;
  }

  assert.equal(
    authorizedAccept.status,
    200,
    `Authorized A2A accept_quote failed: HTTP ${authorizedAccept.status} ${authorizedAccept.rawText}`,
  );
  assert.ok(
    authorizedAccept.ipsVerdict === "ALLOW" || authorizedAccept.ipsVerdict === "ALERT",
    `Expected ALLOW/ALERT after X-Silvector-Pass, got ${authorizedAccept.ipsVerdict}`,
  );

  const completedTask = authorizedAccept.json?.result;
  assert.equal(completedTask?.status?.state, "COMPLETED", "Expected A2A task state COMPLETED");
  const orderArtifact = completedTask?.artifacts?.find((a) => a.name === "order_confirmation");
  const orderData = orderArtifact?.parts?.[0]?.data;
  const orderId = Number(orderData?.order_id ?? completedTask?.metadata?.order_id ?? 0);
  assert.ok(orderId > 0, `Expected positive order_id in A2A order_confirmation artifact, got ${orderId}`);

  const persistedOrder = await best.seller.findOrder(orderId);
  assert.ok(persistedOrder, `A2A order ${orderId} not persisted in ${best.seller.sellerId}`);

  let ipsEvents = [];
  if (adminClient) {
    const ipsState = await adminClient.getIpsState();
    ipsEvents = (ipsState.events ?? []).filter((ev) => ev.path?.includes("/a2a"));
    assert.ok(
      ipsEvents.some((ev) => ev.verdict === "PASS_REQUIRED"),
      "Expected PASS_REQUIRED IPS event for unauthorized A2A accept_quote",
    );
    assert.ok(
      ipsEvents.some((ev) => ev.verdict === "ALLOW" && ev.pass_verified === true),
      "Expected ALLOW IPS event with pass_verified=true after X-Silvector-Pass",
    );
  }

  return {
    protocol: "A2A",
    sku,
    persona: buyer.persona,
    agent_family: buyer.agentFamily,
    initial_bid_cents: initialBidCents,
    counter_offers: candidates.map((c) => ({
      seller_id: c.seller.sellerId,
      task_id: c.task.id,
      state: c.task.status.state,
      quoted_cents: c.totalCents,
    })),
    sse_stream: {
      seller_id: best.seller.sellerId,
      task_id: best.task.id,
      frame_count: sseRes.frames.length,
      states: sseRes.frames.map((f) => f?.result?.status?.state),
    },
    pass_challenge: {
      http_status: unauthorizedAccept.status,
      ips_verdict: challengeVerdict,
      proxy_header_verdict: unauthorizedAccept.ipsVerdict,
      receipt_id: issuedReceiptId,
    },
    completed_order: {
      seller_id: best.seller.sellerId,
      task_id: completedTask.id,
      state: completedTask.status.state,
      total_cents: orderData?.total_cents ?? best.totalCents,
      order_id: orderId,
    },
    ips_event_ids: ipsEvents.slice(0, 6).map((e) => e.event_id),
  };
}
