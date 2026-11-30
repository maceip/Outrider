import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SilvectorSellerClient,
  type SilvectorClientOptions,
  type SilvectorDecision,
} from "./client.js";

export interface SellerMiddlewareOptions extends SilvectorClientOptions {
  /** Optional function to extract a quote/order price in cents from the incoming request. */
  extractPriceCents?: (req: IncomingMessage) => number | null | undefined;
  /** Optional function to extract structured payload metadata from the incoming request. */
  extractPayload?: (req: IncomingMessage) => Record<string, unknown> | undefined;
  /** Optional hook invoked after Silvector evaluates a request. */
  onDecision?: (decision: SilvectorDecision, req: IncomingMessage) => void;
}

function sanitizeHeaders(headers: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(headers)) {
    if (raw === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "cookie") {
      out[lower] = "[redacted]";
      continue;
    }
    out[lower] = Array.isArray(raw) ? raw.join(", ") : String(raw);
  }
  return out;
}

/**
 * Drop-in HTTP middleware for Node.js, Express, Connect, and Fastify seller APIs.
 * Captures real AI shopping agent traffic, fingerprints callers, enforces margin/pass rules
 * in "enforce" mode, and streams live telemetry into the Silvector IPS console.
 */
export function createSilvectorSellerMiddleware(options: SellerMiddlewareOptions) {
  const client = new SilvectorSellerClient(options);

  return async function silvectorMiddleware(
    req: IncomingMessage,
    res: ServerResponse,
    next: (err?: unknown) => void,
  ): Promise<void> {
    const started = Date.now();
    const headers = sanitizeHeaders(req.headers);
    const host = headers["host"] ?? options.sellerId;
    const path = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();
    const userAgent = headers["user-agent"] ?? "";
    const passToken = headers["x-silvector-pass"] ?? null;
    const priceCents = options.extractPriceCents?.(req) ?? null;
    const payload = options.extractPayload?.(req) ?? {};

    if (client.mode === "enforce") {
      const decision = await client.evaluate({
        protocol: "SDK_HTTP",
        method,
        host,
        path,
        user_agent: userAgent,
        pass_token: passToken,
        price_cents: priceCents,
        headers,
        payload,
      });
      options.onDecision?.(decision, req);
      res.setHeader("x-silvector-ips", decision.verdict);

      if (!decision.allow) {
        const statusCode = decision.verdict === "PASS_REQUIRED" ? 402 : 403;
        res.statusCode = statusCode;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: decision.reason,
            verdict: decision.verdict,
            rule_id: decision.matched_rule_id,
            rule_name: decision.matched_rule_name,
            agent_family: decision.agent_family,
          }),
        );
        return;
      }

      next();
      return;
    }

    // Observe mode: never block seller response; stream real outcome after response finishes.
    res.once("finish", () => {
      void client
        .ingest({
          protocol: "SDK_HTTP",
          method,
          host,
          path,
          user_agent: userAgent,
          pass_token: passToken,
          price_cents: priceCents,
          status_code: res.statusCode,
          latency_ms: Date.now() - started,
          headers,
          payload,
        })
        .catch(() => {
          // Never interrupt seller storefront availability in observe mode.
        });
    });

    next();
  };
}

/**
 * Drop-in wrapper for Next.js App Router / Web Fetch Request handlers (`GET`, `POST`, etc.).
 */
export function withSilvectorRoute<TArgs extends unknown[]>(
  client: SilvectorSellerClient,
  handler: (req: Request, ...args: TArgs) => Promise<Response> | Response,
  options?: {
    extractPriceCents?: (req: Request) => Promise<number | null> | number | null;
  },
) {
  return async function wrappedRoute(req: Request, ...args: TArgs): Promise<Response> {
    const started = Date.now();
    const url = new URL(req.url);
    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      headers[lower] = lower === "authorization" || lower === "cookie" ? "[redacted]" : value;
    });
    const priceCents = options?.extractPriceCents ? await options.extractPriceCents(req) : null;

    if (client.mode === "enforce") {
      const decision = await client.evaluate({
        protocol: "SDK_HTTP",
        method: req.method,
        host: url.host,
        path: `${url.pathname}${url.search}`,
        user_agent: headers["user-agent"] ?? "",
        pass_token: headers["x-silvector-pass"] ?? null,
        price_cents: priceCents,
        headers,
      });

      if (!decision.allow) {
        const status = decision.verdict === "PASS_REQUIRED" ? 402 : 403;
        return new Response(
          JSON.stringify({
            error: decision.reason,
            verdict: decision.verdict,
            rule_id: decision.matched_rule_id,
            agent_family: decision.agent_family,
          }),
          {
            status,
            headers: {
              "content-type": "application/json",
              "x-silvector-ips": decision.verdict,
            },
          },
        );
      }

      const response = await handler(req, ...args);
      const nextHeaders = new Headers(response.headers);
      nextHeaders.set("x-silvector-ips", decision.verdict);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: nextHeaders,
      });
    }

    const response = await handler(req, ...args);
    void client
      .ingest({
        protocol: "SDK_HTTP",
        method: req.method,
        host: url.host,
        path: `${url.pathname}${url.search}`,
        user_agent: headers["user-agent"] ?? "",
        pass_token: headers["x-silvector-pass"] ?? null,
        price_cents: priceCents,
        status_code: response.status,
        latency_ms: Date.now() - started,
        headers,
      })
      .catch(() => {});
    return response;
  };
}
