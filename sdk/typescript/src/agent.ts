import {
  SilvectorPolicyError,
  SilvectorSellerClient,
  type SilvectorDecision,
} from "./client.js";

export interface WrapMcpToolOptions<TArgs, TResult> {
  /** Logical tool or endpoint path (default: `/mcp/tools/${toolName}`). */
  path?: string;
  /** Extract buyer agent identity from tool args/context. */
  extractAgentId?: (args: TArgs) => string | undefined;
  /** Extract Ed25519 capability pass token from args/context. */
  extractPassToken?: (args: TArgs) => string | null | undefined;
  /** Extract pre-call or post-call quote price in cents for margin-floor enforcement. */
  extractPriceCents?: (args: TArgs, result?: TResult) => number | null | undefined;
  /** Optional callback after Silvector policy evaluation. */
  onDecision?: (decision: SilvectorDecision) => void;
}

/**
 * Wrap any marketplace seller MCP tool handler (e.g., `search_catalog`, `get_quote`, `create_checkout`)
 * so every real agent tool invocation is visible in Silvector and checked against live margin/pass rules.
 */
export function wrapMcpTool<TArgs extends Record<string, unknown>, TResult>(
  client: SilvectorSellerClient,
  toolName: string,
  handler: (args: TArgs) => Promise<TResult> | TResult,
  options?: WrapMcpToolOptions<TArgs, TResult>,
): (args: TArgs) => Promise<TResult> {
  const path = options?.path ?? `/mcp/tools/${toolName}`;

  return async function guardedTool(args: TArgs): Promise<TResult> {
    const started = Date.now();
    const agentId =
      options?.extractAgentId?.(args) ??
      (typeof args.agent_id === "string" ? args.agent_id : undefined);
    const passToken =
      options?.extractPassToken?.(args) ??
      (typeof args.pass_token === "string" ? args.pass_token : null);
    const prePrice =
      options?.extractPriceCents?.(args) ??
      (typeof args.price_cents === "number" ? args.price_cents : null);

    // Pre-execution policy check (e.g., pass gating or agent blocklist).
    if (client.mode === "enforce") {
      const preDecision = await client.evaluate({
        protocol: "SDK_MCP",
        method: "TOOL",
        host: client.sellerId,
        path,
        agent_id: agentId,
        pass_token: passToken,
        price_cents: prePrice,
        payload: { phase: "pre_tool", tool: toolName, args },
      });
      options?.onDecision?.(preDecision);
      if (!preDecision.allow) {
        throw new SilvectorPolicyError(preDecision);
      }
    }

    const result = await handler(args);
    const postPrice =
      options?.extractPriceCents?.(args, result) ??
      (result && typeof result === "object" && "price_cents" in result && typeof (result as Record<string, unknown>).price_cents === "number"
        ? ((result as Record<string, unknown>).price_cents as number)
        : prePrice);

    // Post-execution quote/margin check before releasing the tool response to the buyer agent.
    if (client.mode === "enforce" && postPrice !== null && postPrice !== prePrice) {
      const postDecision = await client.evaluate({
        protocol: "SDK_MCP",
        method: "TOOL",
        host: client.sellerId,
        path,
        agent_id: agentId,
        pass_token: passToken,
        price_cents: postPrice,
        status_code: 200,
        latency_ms: Date.now() - started,
        payload: { phase: "post_quote", tool: toolName, args, result },
      });
      options?.onDecision?.(postDecision);
      if (!postDecision.allow) {
        throw new SilvectorPolicyError(postDecision);
      }
      return result;
    }

    if (client.mode === "observe") {
      void client
        .ingest({
          protocol: "SDK_MCP",
          method: "TOOL",
          host: client.sellerId,
          path,
          agent_id: agentId,
          pass_token: passToken,
          price_cents: postPrice,
          status_code: 200,
          latency_ms: Date.now() - started,
          payload: { tool: toolName, args, result },
        })
        .catch(() => {});
    }

    return result;
  };
}

export interface WrapAgentFetchOptions {
  /** Identity of the seller's shopping/concierge agent (e.g. "acme-concierge-v2"). */
  agentId: string;
  /** Base fetch function to wrap (default: globalThis.fetch). */
  fetchImpl?: typeof globalThis.fetch;
}

/**
 * Drop-in `fetch` wrapper for marketplace sellers building shopping or quoting agents.
 * Every outbound HTTP call made by the shopping agent is streamed into Silvector's IPS console
 * (and checked against active IPS rules in "enforce" mode) with zero proxy configuration.
 */
export function wrapShoppingAgentFetch(
  client: SilvectorSellerClient,
  options: WrapAgentFetchOptions,
): typeof globalThis.fetch {
  const baseFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  return async function silvectorAgentFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const reqUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    // Never recursively instrument calls to the Silvector collector itself.
    if (reqUrl.startsWith(client.collectorUrl)) {
      return baseFetch(input, init);
    }

    const parsed = new URL(reqUrl);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers: Record<string, string> = {};
    const rawHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    rawHeaders.forEach((v, k) => {
      const lower = k.toLowerCase();
      headers[lower] = lower === "authorization" || lower === "cookie" ? "[redacted]" : v;
    });

    const started = Date.now();
    if (client.mode === "enforce") {
      const decision = await client.evaluate({
        protocol: "SDK_AGENT",
        method,
        host: parsed.host,
        path: `${parsed.pathname}${parsed.search}`,
        agent_id: options.agentId,
        user_agent: headers["user-agent"] ?? options.agentId,
        pass_token: headers["x-silvector-pass"] ?? null,
        headers,
      });
      if (!decision.allow) {
        throw new SilvectorPolicyError(decision);
      }
    }

    const response = await baseFetch(input, init);
    if (client.mode === "observe") {
      void client
        .ingest({
          protocol: "SDK_AGENT",
          method,
          host: parsed.host,
          path: `${parsed.pathname}${parsed.search}`,
          agent_id: options.agentId,
          user_agent: headers["user-agent"] ?? options.agentId,
          pass_token: headers["x-silvector-pass"] ?? null,
          status_code: response.status,
          latency_ms: Date.now() - started,
          headers,
        })
        .catch(() => {});
    }

    return response;
  };
}
