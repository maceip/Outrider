export type SilvectorMode = "observe" | "enforce";
export type SilvectorProtocol = "SDK_HTTP" | "SDK_MCP" | "SDK_AGENT";
export type SilvectorVerdict = "ALLOW" | "ALERT" | "BLOCK" | "PASS_REQUIRED";

export interface SilvectorClientOptions {
  /** Base URL of the running Silvector IPS / collector (e.g. "http://127.0.0.1:8081"). */
  collectorUrl: string;
  /** Marketplace seller identifier (store slug, domain, or merchant ID). */
  sellerId: string;
  /** Optional API key / admin bearer token when posting to a remote Silvector VPC collector. */
  apiKey?: string;
  /** "observe" streams non-blocking telemetry; "enforce" evaluates IPS rules & blocks inline. */
  mode?: SilvectorMode;
  /** Timeout in ms for collector evaluation calls (default: 1500ms). */
  timeoutMs?: number;
  /** If collector is unreachable in enforce mode, allow request by default (true) or block (false). */
  failOpen?: boolean;
  /** Optional custom fetch implementation. */
  fetchImpl?: typeof globalThis.fetch;
}

export interface SilvectorEventInput {
  protocol?: SilvectorProtocol;
  method?: string;
  host?: string;
  path?: string;
  agent_id?: string;
  user_agent?: string;
  price_cents?: number | null;
  pass_token?: string | null;
  status_code?: number | null;
  latency_ms?: number | null;
  headers?: Record<string, string>;
  payload?: Record<string, unknown>;
}

export interface SilvectorDecision {
  event_id: number;
  verdict: SilvectorVerdict;
  allow: boolean;
  pass_verified: boolean;
  matched_rule_id: string | null;
  matched_rule_name: string | null;
  agent_family: string;
  reason: string;
}

export interface SilvectorHealth {
  ok: boolean;
  service: string;
  version: string;
  listen_addr?: string | null;
  mcp_endpoint?: string | null;
}

export class SilvectorPolicyError extends Error {
  readonly decision: SilvectorDecision;
  readonly httpStatus: number;

  constructor(decision: SilvectorDecision) {
    super(decision.reason);
    this.name = "SilvectorPolicyError";
    this.decision = decision;
    this.httpStatus = decision.verdict === "PASS_REQUIRED" ? 402 : 403;
  }
}

export class SilvectorSellerClient {
  readonly collectorUrl: string;
  readonly sellerId: string;
  readonly mode: SilvectorMode;
  readonly timeoutMs: number;
  readonly failOpen: boolean;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: SilvectorClientOptions) {
    this.collectorUrl = options.collectorUrl.replace(/\/+$/, "");
    this.sellerId = options.sellerId;
    this.apiKey = options.apiKey;
    this.mode = options.mode ?? "observe";
    this.timeoutMs = options.timeoutMs ?? 1500;
    this.failOpen = options.failOpen ?? true;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.apiKey) {
      headers["x-silvector-key"] = this.apiKey;
    }
    return headers;
  }

  private normalizeBody(input: SilvectorEventInput): Record<string, unknown> {
    return {
      seller_id: this.sellerId,
      protocol: input.protocol ?? "SDK_HTTP",
      method: (input.method ?? "POST").toUpperCase(),
      host: input.host ?? this.sellerId,
      path: input.path ?? "/",
      agent_id: input.agent_id,
      user_agent: input.user_agent ?? "",
      price_cents: input.price_cents ?? null,
      pass_token: input.pass_token ?? null,
      status_code: input.status_code ?? null,
      latency_ms: input.latency_ms ?? null,
      headers: input.headers ?? {},
      payload: input.payload ?? {},
    };
  }

  async health(): Promise<SilvectorHealth> {
    const res = await this.fetchImpl(`${this.collectorUrl}/__proxyfor__/sdk/health`, {
      method: "GET",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Silvector collector health failed with HTTP ${res.status}`);
    }
    return (await res.json()) as SilvectorHealth;
  }

  async evaluate(input: SilvectorEventInput): Promise<SilvectorDecision> {
    try {
      const res = await this.fetchImpl(`${this.collectorUrl}/__proxyfor__/sdk/evaluate`, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(this.normalizeBody(input)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`Collector returned HTTP ${res.status}`);
      }
      return (await res.json()) as SilvectorDecision;
    } catch (err) {
      if (this.failOpen) {
        return {
          event_id: 0,
          verdict: "ALLOW",
          allow: true,
          pass_verified: false,
          matched_rule_id: null,
          matched_rule_name: null,
          agent_family: input.agent_id ?? (input.user_agent || "Direct HTTP Client"),
          reason: `Collector unavailable (fail-open): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      throw err;
    }
  }

  async ingest(events: SilvectorEventInput | SilvectorEventInput[]): Promise<{ accepted: number }> {
    const batch = Array.isArray(events) ? events : [events];
    const body =
      batch.length === 1
        ? this.normalizeBody(batch[0])
        : { events: batch.map((ev) => this.normalizeBody(ev)) };

    const res = await this.fetchImpl(`${this.collectorUrl}/__proxyfor__/sdk/ingest`, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Collector ingest failed with HTTP ${res.status}`);
    }
    return (await res.json()) as { accepted: number };
  }
}
