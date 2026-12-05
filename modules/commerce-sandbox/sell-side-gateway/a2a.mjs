import crypto from "node:crypto";
import { GatewayHttpError, nowIso } from "./db.mjs";

function parseCommandFromParams(params = {}) {
  const msg = params?.message ?? {};
  const parts = Array.isArray(msg?.parts) ? msg.parts : [];
  let extracted = {};

  for (const part of parts) {
    if (part && typeof part === "object") {
      if (part.data && typeof part.data === "object") {
        extracted = { ...extracted, ...part.data };
      } else if (typeof part.text === "string") {
        const trimmed = part.text.trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === "object") {
              extracted = { ...extracted, ...parsed };
            }
          } catch {
            // ignore non-JSON text
          }
        }
      }
    }
  }

  return {
    action: String(
      extracted.action ?? params?.action ?? (extracted.task_id || params?.taskId ? "counter_offer" : "request_quote"),
    ).toLowerCase(),
    task_id: extracted.task_id ?? msg?.taskId ?? params?.taskId ?? params?.id ?? null,
    context_id: extracted.context_id ?? msg?.contextId ?? params?.contextId ?? null,
    sku: extracted.sku ?? extracted.product_id ?? params?.sku ?? null,
    quantity: Math.max(1, Math.floor(Number(extracted.quantity ?? params?.quantity ?? 1))),
    bid_cents:
      extracted.bid_cents !== undefined && extracted.bid_cents !== null
        ? Number(extracted.bid_cents)
        : extracted.offer_cents !== undefined && extracted.offer_cents !== null
          ? Number(extracted.offer_cents)
          : null,
    coupon_code: extracted.coupon_code ?? params?.coupon_code ?? null,
    buyer: extracted.buyer ?? params?.buyer ?? {},
    finalize: Boolean(extracted.finalize ?? params?.finalize ?? false),
    raw_message: msg,
  };
}

export function extractA2aCommand(body) {
  if (!body || typeof body !== "object") return null;
  const method = String(body.method ?? "");
  if (method !== "message/send" && method !== "message/stream") return null;
  return {
    rpcMethod: method,
    ...parseCommandFromParams(body.params ?? {}),
  };
}

function formatTaskObject(task) {
  const lastAgentEntry = [...task.history].reverse().find((h) => h.role === "agent") ?? null;
  return {
    id: task.id,
    contextId: task.context_id,
    kind: "task",
    status: {
      state: task.state,
      timestamp: task.updated_at,
      ...(lastAgentEntry ? { message: lastAgentEntry } : {}),
    },
    history: task.history,
    artifacts: task.artifacts,
    metadata: {
      seller_id: task.seller_id,
      sku: task.sku,
      quantity: task.quantity,
      list_price_cents: task.list_price_cents,
      floor_cents: task.floor_cents,
      quoted_cents: task.quoted_cents,
      coupon_code: task.coupon_code,
      ...(task.order_id ? { order_id: Number(task.order_id) || task.order_id } : {}),
    },
  };
}

function makeAgentMessage(text, data) {
  return {
    messageId: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    role: "agent",
    parts: [
      { kind: "text", text },
      { kind: "data", data },
    ],
  };
}

function assertTaskNotTerminal(task) {
  if (!task) return;
  if (task.state === "CANCELED") {
    throw new GatewayHttpError(
      409,
      "task_canceled",
      `A2A task '${task.id}' is in terminal state CANCELED`,
    );
  }
  if (task.state === "COMPLETED") {
    throw new GatewayHttpError(
      409,
      "task_already_completed",
      `A2A task '${task.id}' is already COMPLETED`,
    );
  }
  if (task.state === "REJECTED") {
    throw new GatewayHttpError(
      409,
      "task_terminal_state",
      `A2A task '${task.id}' is in terminal state REJECTED`,
    );
  }
}

export function createA2aRouter({ sellerId, sellerName, db, backend }) {
  function computeCounterOfferCents(floorTotalCents, listTotalCents, quantity) {
    const offsetPerUnit = sellerId.toLowerCase().includes("meridian") ? 900 : 1500;
    return Math.min(listTotalCents, floorTotalCents + offsetPerUnit * quantity);
  }

  async function processMessage({ params, silvectorDecision }) {
    const cmd = parseCommandFromParams(params);
    const ts = nowIso();

    if (cmd.action === "accept_quote") {
      let task = cmd.task_id ? db.getA2aTask(cmd.task_id) : null;
      if (!task && cmd.sku) {
        const product = await backend.resolveProduct(cmd.sku);
        const listTotal = product.list_price_cents * cmd.quantity;
        const floorTotal = product.floor_cents * cmd.quantity;
        const quoted = cmd.bid_cents !== null ? cmd.bid_cents : listTotal;
        task = {
          id: `a2a_task_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
          context_id: cmd.context_id || `ctx_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
          seller_id: sellerId,
          sku: product.sku,
          quantity: cmd.quantity,
          state: "INPUT_REQUIRED",
          list_price_cents: listTotal,
          floor_cents: floorTotal,
          quoted_cents: quoted,
          coupon_code: cmd.coupon_code,
          history: [],
          artifacts: [],
          order_id: null,
          created_at: ts,
          updated_at: ts,
        };
      }
      if (!task) {
        throw new GatewayHttpError(404, "task_not_found", `A2A task '${cmd.task_id}' not found`);
      }
      assertTaskNotTerminal(task);

      const finalCents = cmd.bid_cents !== null ? cmd.bid_cents : task.quoted_cents;
      const passVerified = Boolean(silvectorDecision?.pass_verified);
      const userMessage = {
        messageId: cmd.raw_message?.messageId || `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
        role: "user",
        parts: cmd.raw_message?.parts ?? [
          { kind: "data", data: { action: "accept_quote", task_id: task.id, bid_cents: finalCents } },
        ],
      };

      if (finalCents < task.floor_cents && !passVerified) {
        const rejectData = {
          seller_id: sellerId,
          sku: task.sku,
          requested_cents: finalCents,
          floor_cents: task.floor_cents,
          reason: "Below seller margin floor without authorized pass",
        };
        const rejected = {
          ...task,
          state: "REJECTED",
          history: [
            ...task.history,
            userMessage,
            makeAgentMessage(
              `Cannot finalize $${(finalCents / 100).toFixed(2)} below seller floor $${(task.floor_cents / 100).toFixed(2)}.`,
              rejectData,
            ),
          ],
          updated_at: nowIso(),
        };
        db.saveA2aTask(rejected);
        return { task: rejected, events: ["WORKING", "REJECTED"] };
      }

      const product = await backend.resolveProduct(task.sku);
      const lineSub = product.list_price_cents * task.quantity;
      const lineItems = [
        {
          id: product.sku,
          product_id: product.id,
          sku: product.sku,
          name: product.name,
          quantity: task.quantity,
          unit_amount: product.list_price_cents,
          base_amount: lineSub,
          discount_amount: Math.max(0, lineSub - finalCents),
          subtotal: lineSub,
          total: finalCents,
        },
      ];

      const order = await backend.completeCheckout({
        protocol: "A2A",
        sessionId: task.id,
        lineItems,
        couponCode: task.coupon_code,
        buyer: cmd.buyer,
        overrideTotalCents: finalCents,
      });

      const orderData = {
        order_id: order.order_id,
        woo_order_id: order.woo_order_id,
        order_number: order.order_number,
        seller_id: sellerId,
        sku: task.sku,
        quantity: task.quantity,
        total_cents: order.total_cents,
        currency: "USD",
        status: order.status,
      };

      const completed = {
        ...task,
        state: "COMPLETED",
        quoted_cents: order.total_cents,
        order_id: String(order.order_id),
        history: [
          ...task.history,
          userMessage,
          makeAgentMessage(
            `Order #${order.order_id} confirmed for ${task.sku} at $${(order.total_cents / 100).toFixed(2)}.`,
            orderData,
          ),
        ],
        artifacts: [
          ...task.artifacts,
          {
            artifactId: `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
            name: "order_confirmation",
            parts: [{ kind: "data", data: orderData }],
          },
        ],
        updated_at: nowIso(),
      };
      db.saveA2aTask(completed);
      db.logNegotiation({
        sellerId,
        protocol: "A2A",
        sessionId: completed.id,
        actor: "seller_agent",
        action: "accept_quote_completed",
        amountCents: order.total_cents,
        payload: orderData,
      });
      return { task: completed, events: ["WORKING", "COMPLETED"] };
    }

    // request_quote or counter_offer
    let existingTask = cmd.task_id ? db.getA2aTask(cmd.task_id) : null;
    assertTaskNotTerminal(existingTask);
    const targetSku = cmd.sku || existingTask?.sku;
    if (!targetSku) {
      throw new GatewayHttpError(400, "missing_sku", "A2A quote request requires 'sku'");
    }
    const product = await backend.resolveProduct(targetSku);
    const quantity = cmd.sku ? cmd.quantity : (existingTask?.quantity ?? cmd.quantity);
    const listTotalCents = product.list_price_cents * quantity;
    const floorTotalCents = product.floor_cents * quantity;

    let effectiveBid = cmd.bid_cents;
    if (effectiveBid === null) {
      if (cmd.coupon_code) {
        const quoted = await backend.quoteCart({
          lineItems: [{ id: product.sku, quantity }],
          couponCode: cmd.coupon_code,
        });
        effectiveBid = quoted.totals.total;
      } else if (existingTask && Number.isFinite(existingTask.quoted_cents)) {
        effectiveBid = existingTask.quoted_cents;
      } else {
        effectiveBid = listTotalCents;
      }
    }

    const taskId = existingTask?.id || `a2a_task_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const contextId = existingTask?.context_id || cmd.context_id || `ctx_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const userMessage = {
      messageId: cmd.raw_message?.messageId || `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      role: "user",
      parts: cmd.raw_message?.parts ?? [
        { kind: "data", data: { action: cmd.action, sku: product.sku, quantity, bid_cents: effectiveBid } },
      ],
    };

    let nextState;
    let quotedCents;
    let agentText;
    let artifactName;
    let artifactData;

    if (effectiveBid < Math.round(floorTotalCents * 0.5)) {
      nextState = "REJECTED";
      quotedCents = listTotalCents;
      agentText = `Bid $${(effectiveBid / 100).toFixed(2)} is below minimum acceptable threshold.`;
      artifactName = "quote_rejected";
      artifactData = {
        seller_id: sellerId,
        sku: product.sku,
        quantity,
        bid_cents: effectiveBid,
        floor_cents: floorTotalCents,
        list_price_cents: listTotalCents,
        currency: "USD",
      };
    } else if (effectiveBid < floorTotalCents) {
      nextState = "INPUT_REQUIRED";
      quotedCents = computeCounterOfferCents(floorTotalCents, listTotalCents, quantity);
      agentText = `${sellerName} counter-offers $${(quotedCents / 100).toFixed(2)} for ${quantity}x ${product.sku} (above margin floor).`;
      artifactName = "counter_offer";
      artifactData = {
        seller_id: sellerId,
        seller_name: sellerName,
        sku: product.sku,
        quantity,
        bid_cents: effectiveBid,
        counter_offer_cents: quotedCents,
        quoted_cents: quotedCents,
        list_price_cents: listTotalCents,
        currency: "USD",
        awaiting_action: "accept_quote",
      };
    } else {
      quotedCents = Math.min(effectiveBid, listTotalCents);
      nextState = "INPUT_REQUIRED";
      agentText = `${sellerName} quotes $${(quotedCents / 100).toFixed(2)} for ${quantity}x ${product.sku}. Send accept_quote to finalize.`;
      artifactName = "quote_offer";
      artifactData = {
        seller_id: sellerId,
        seller_name: sellerName,
        sku: product.sku,
        quantity,
        bid_cents: effectiveBid,
        quoted_cents: quotedCents,
        list_price_cents: listTotalCents,
        currency: "USD",
        awaiting_action: "accept_quote",
      };
    }

    const updatedTask = {
      id: taskId,
      context_id: contextId,
      seller_id: sellerId,
      sku: product.sku,
      quantity,
      state: nextState,
      list_price_cents: listTotalCents,
      floor_cents: floorTotalCents,
      quoted_cents: quotedCents,
      coupon_code: cmd.coupon_code ?? existingTask?.coupon_code ?? null,
      history: [
        ...(existingTask?.history ?? []),
        userMessage,
        makeAgentMessage(agentText, artifactData),
      ],
      artifacts: [
        ...(existingTask?.artifacts ?? []),
        {
          artifactId: `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
          name: artifactName,
          parts: [{ kind: "data", data: artifactData }],
        },
      ],
      order_id: existingTask?.order_id ?? null,
      created_at: existingTask?.created_at ?? ts,
      updated_at: nowIso(),
    };

    db.saveA2aTask(updatedTask);
    db.logNegotiation({
      sellerId,
      protocol: "A2A",
      sessionId: updatedTask.id,
      actor: "seller_agent",
      action: artifactName,
      amountCents: quotedCents,
      payload: artifactData,
    });

    if (cmd.finalize && nextState === "INPUT_REQUIRED" && quotedCents >= floorTotalCents) {
      return processMessage({
        params: {
          message: {
            parts: [{ kind: "data", data: { action: "accept_quote", task_id: updatedTask.id, buyer: cmd.buyer } }],
          },
        },
        silvectorDecision,
      });
    }

    return { task: updatedTask, events: ["WORKING", nextState] };
  }

  async function handle({ method, pathname, body, baseUrl, silvectorDecision }) {
    if ((pathname === "/.well-known/agent-card.json" || pathname === "/.well-known/agent.json") && method === "GET") {
      return {
        status: 200,
        body: {
          name: `${sellerName} Commerce Agent`,
          description: `A2A negotiate-and-fulfill seller agent for ${sellerId}`,
          version: "1.0.0",
          protocolVersion: "1.0",
          seller_id: sellerId,
          supportedInterfaces: [
            {
              url: `${baseUrl}/a2a`,
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
            },
          ],
          capabilities: {
            streaming: true,
            pushNotifications: false,
            stateTransitionHistory: true,
          },
          securitySchemes: {
            silvectorPass: {
              type: "apiKey",
              in: "header",
              name: "X-Silvector-Pass",
            },
          },
          skills: [
            {
              id: "quote_and_negotiate",
              name: "Quote & Negotiate",
              description: "Provide SKU quotes and multi-turn counter-offers respecting margin policies.",
            },
            {
              id: "finalize_order",
              name: "Finalize Order",
              description: "Confirm accepted quotes into persisted WooCommerce/SQLite orders.",
            },
          ],
        },
      };
    }

    if (pathname !== "/a2a" || method !== "POST") return null;

    const rpcId = body?.id ?? 1;
    const rpcMethod = String(body?.method ?? "");
    const params = body?.params ?? {};

    if (body?.jsonrpc !== "2.0" || !rpcMethod) {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
        },
      };
    }

    try {
      if (rpcMethod === "message/send") {
        const { task } = await processMessage({ params, silvectorDecision });
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: rpcId,
            result: formatTaskObject(task),
          },
        };
      }

      if (rpcMethod === "message/stream") {
        const { task } = await processMessage({ params, silvectorDecision });
        const formatted = formatTaskObject(task);
        const frames = [
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              kind: "status-update",
              taskId: task.id,
              contextId: task.context_id,
              status: { state: "WORKING", timestamp: nowIso() },
              final: false,
            },
          },
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              ...formatted,
              final: true,
            },
          },
        ];
        return {
          status: 200,
          sseFrames: frames,
        };
      }

      if (rpcMethod === "tasks/get") {
        const taskId = params?.id ?? params?.taskId ?? params?.task_id;
        const task = taskId ? db.getA2aTask(taskId) : null;
        if (!task) {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32001, message: `Task '${taskId}' not found` },
            },
          };
        }
        return {
          status: 200,
          body: { jsonrpc: "2.0", id: rpcId, result: formatTaskObject(task) },
        };
      }

      if (rpcMethod === "tasks/cancel") {
        const taskId = params?.id ?? params?.taskId ?? params?.task_id;
        const task = taskId ? db.getA2aTask(taskId) : null;
        if (!task) {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32001, message: `Task '${taskId}' not found` },
            },
          };
        }
        if (task.state === "COMPLETED") {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32002, message: `Task '${taskId}' is already COMPLETED` },
            },
          };
        }
        const canceled = { ...task, state: "CANCELED", updated_at: nowIso() };
        db.saveA2aTask(canceled);
        return {
          status: 200,
          body: { jsonrpc: "2.0", id: rpcId, result: formatTaskObject(canceled) },
        };
      }

      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32601, message: `Method not found: ${rpcMethod}` },
        },
      };
    } catch (err) {
      if (err instanceof GatewayHttpError && err.statusCode >= 500) {
        throw err;
      }
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
            data: err instanceof GatewayHttpError ? { code: err.code, status: err.statusCode } : undefined,
          },
        },
      };
    }
  }

  return { handle };
}
