import crypto from "node:crypto";
import http from "node:http";

export const BUYER_PERSONAS = {
  openai: {
    id: "openai",
    agentFamily: "OpenAI Shopping Agent",
    userAgent: "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    buyer: {
      first_name: "Operator",
      last_name: "OpenAI",
      email: "operator@openai-buyer.local",
      phone: "4155550101",
      address_1: "742 Evergreen Market Way",
      city: "San Francisco",
      state: "CA",
      postcode: "94107",
      country: "US",
    },
  },
  claude: {
    id: "claude",
    agentFamily: "Anthropic Claude Agent",
    userAgent: "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    buyer: {
      first_name: "Claude",
      last_name: "BuyerAgent",
      email: "buyer@anthropic-agent.local",
      phone: "4155550102",
      address_1: "742 Evergreen Market Way",
      city: "San Francisco",
      state: "CA",
      postcode: "94107",
      country: "US",
    },
  },
  gemini: {
    id: "gemini",
    agentFamily: "Google Gemini Agent",
    userAgent: "Mozilla/5.0 (compatible; Google-Extended/1.0; GeminiShopper)",
    buyer: {
      first_name: "Gemini",
      last_name: "Shopper",
      email: "agent@gemini-buyer.local",
      phone: "4155550103",
      address_1: "742 Evergreen Market Way",
      city: "San Francisco",
      state: "CA",
      postcode: "94107",
      country: "US",
    },
  },
  perplexity: {
    id: "perplexity",
    agentFamily: "Perplexity Agent",
    userAgent: "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai)",
    buyer: {
      first_name: "Perplexity",
      last_name: "Comet",
      email: "comet@perplexity-buyer.local",
      phone: "4155550104",
      address_1: "742 Evergreen Market Way",
      city: "San Francisco",
      state: "CA",
      postcode: "94107",
      country: "US",
    },
  },
};

function parseProxyEndpoint(frontierProxyUrl) {
  const parsed = new URL(frontierProxyUrl);
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
  };
}

function sendViaHttpProxy({
  proxyHost,
  proxyPort,
  method = "GET",
  targetUrl,
  headers = {},
  bodyText = null,
  timeoutMs = 15000,
}) {
  return new Promise((resolve, reject) => {
    const parsedTarget = new URL(targetUrl);
    const reqHeaders = {
      host: parsedTarget.host,
      connection: "close",
      ...headers,
    };
    if (bodyText !== null && reqHeaders["content-length"] === undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(bodyText, "utf8"));
    }

    const req = http.request(
      {
        host: proxyHost,
        port: proxyPort,
        agent: false,
        method: method.toUpperCase(),
        path: targetUrl,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = rawText ? JSON.parse(rawText) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            ipsVerdict:
              typeof res.headers["x-silvector-ips"] === "string"
                ? res.headers["x-silvector-ips"]
                : null,
            rawText,
            json,
          });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Proxied HTTP request timed out after ${timeoutMs}ms: ${method} ${targetUrl}`));
    });
    req.on("error", reject);
    if (bodyText !== null) {
      req.write(bodyText);
    }
    req.end();
  });
}

function sendSseViaHttpProxy({
  proxyHost,
  proxyPort,
  method = "POST",
  targetUrl,
  headers = {},
  bodyText = null,
  timeoutMs = 15000,
}) {
  return new Promise((resolve, reject) => {
    const parsedTarget = new URL(targetUrl);
    const reqHeaders = {
      host: parsedTarget.host,
      accept: "text/event-stream",
      connection: "close",
      ...headers,
    };
    if (bodyText !== null && reqHeaders["content-length"] === undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(bodyText, "utf8"));
    }

    const req = http.request(
      {
        host: proxyHost,
        port: proxyPort,
        agent: false,
        method: method.toUpperCase(),
        path: targetUrl,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
          const frames = [];
          if (contentType.includes("text/event-stream")) {
            const blocks = rawText.split(/\r?\n\r?\n/);
            for (const block of blocks) {
              const trimmed = block.trim();
              if (!trimmed) continue;
              const dataLines = trimmed
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              const payloadStr = dataLines.join("\n");
              try {
                frames.push(JSON.parse(payloadStr));
              } catch {
                frames.push({ raw: payloadStr });
              }
            }
          }
          let json = null;
          if (!contentType.includes("text/event-stream")) {
            try {
              json = rawText ? JSON.parse(rawText) : null;
            } catch {
              json = null;
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            ipsVerdict:
              typeof res.headers["x-silvector-ips"] === "string"
                ? res.headers["x-silvector-ips"]
                : null,
            rawText,
            frames,
            json,
          });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Proxied SSE request timed out after ${timeoutMs}ms: ${method} ${targetUrl}`));
    });
    req.on("error", reject);
    if (bodyText !== null) {
      req.write(bodyText);
    }
    req.end();
  });
}

export class BuyerAgent {
  constructor({
    persona = "openai",
    frontierProxyUrl = "http://127.0.0.1:8081",
    budgetCents = 30000,
    passToken = null,
    onObtainPass = null,
    timeoutMs = 15000,
  } = {}) {
    this.profile = BUYER_PERSONAS[persona] ?? BUYER_PERSONAS.openai;
    this.persona = this.profile.id;
    this.agentFamily = this.profile.agentFamily;
    this.userAgent = this.profile.userAgent;
    this.buyer = { ...this.profile.buyer };
    this.frontierProxyUrl = frontierProxyUrl.replace(/\/+$/, "");
    this.proxyEndpoint = parseProxyEndpoint(this.frontierProxyUrl);
    this.budgetCents = Number(budgetCents);
    this.passToken = passToken;
    this.onObtainPass = onObtainPass;
    this.timeoutMs = timeoutMs;
    this.trace = [];
  }

  buildHeaders(extraHeaders = {}, includeJson = false, passOverride = undefined) {
    const headers = {
      "user-agent": this.userAgent,
      ...(includeJson ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    };
    const activePass = passOverride !== undefined ? passOverride : this.passToken;
    if (activePass) {
      headers["x-silvector-pass"] = activePass;
    }
    return headers;
  }

  async requestJson(
    targetUrl,
    {
      method = "GET",
      headers = {},
      body = undefined,
      autoRetryPass = true,
      passToken = undefined,
    } = {},
  ) {
    const hasBody = body !== undefined && body !== null;
    const bodyText = hasBody ? JSON.stringify(body) : null;
    const reqHeaders = this.buildHeaders(headers, hasBody, passToken);

    const first = await sendViaHttpProxy({
      proxyHost: this.proxyEndpoint.host,
      proxyPort: this.proxyEndpoint.port,
      method,
      targetUrl,
      headers: reqHeaders,
      bodyText,
      timeoutMs: this.timeoutMs,
    });

    this.trace.push({
      method: method.toUpperCase(),
      targetUrl,
      status: first.status,
      ipsVerdict: first.ipsVerdict,
      presentedPass: Boolean(reqHeaders["x-silvector-pass"]),
    });

    if (first.status === 402 && autoRetryPass && !reqHeaders["x-silvector-pass"]) {
      let obtained = this.passToken;
      if (!obtained && typeof this.onObtainPass === "function") {
        obtained = await this.onObtainPass({
          buyer: this,
          targetUrl,
          challengeResponse: first,
        });
        if (obtained) {
          this.passToken = obtained;
        }
      }
      if (obtained) {
        const retryHeaders = this.buildHeaders(headers, hasBody, obtained);
        const retry = await sendViaHttpProxy({
          proxyHost: this.proxyEndpoint.host,
          proxyPort: this.proxyEndpoint.port,
          method,
          targetUrl,
          headers: retryHeaders,
          bodyText,
          timeoutMs: this.timeoutMs,
        });
        this.trace.push({
          method: method.toUpperCase(),
          targetUrl,
          status: retry.status,
          ipsVerdict: retry.ipsVerdict,
          presentedPass: true,
          retriedAfter402: true,
        });
        return {
          ...retry,
          challenged402: first,
          retriedWithPass: true,
        };
      }
    }

    return first;
  }

  async requestSse(
    targetUrl,
    {
      method = "POST",
      headers = {},
      body = undefined,
      autoRetryPass = true,
      passToken = undefined,
    } = {},
  ) {
    const hasBody = body !== undefined && body !== null;
    const bodyText = hasBody ? JSON.stringify(body) : null;
    const reqHeaders = this.buildHeaders(headers, hasBody, passToken);

    const first = await sendSseViaHttpProxy({
      proxyHost: this.proxyEndpoint.host,
      proxyPort: this.proxyEndpoint.port,
      method,
      targetUrl,
      headers: reqHeaders,
      bodyText,
      timeoutMs: this.timeoutMs,
    });

    this.trace.push({
      method: method.toUpperCase(),
      targetUrl,
      status: first.status,
      ipsVerdict: first.ipsVerdict,
      sseFrames: first.frames.length,
      presentedPass: Boolean(reqHeaders["x-silvector-pass"]),
    });

    if (first.status === 402 && autoRetryPass && !reqHeaders["x-silvector-pass"]) {
      let obtained = this.passToken;
      if (!obtained && typeof this.onObtainPass === "function") {
        obtained = await this.onObtainPass({
          buyer: this,
          targetUrl,
          challengeResponse: first,
        });
        if (obtained) {
          this.passToken = obtained;
        }
      }
      if (obtained) {
        const retryHeaders = this.buildHeaders(headers, hasBody, obtained);
        const retry = await sendSseViaHttpProxy({
          proxyHost: this.proxyEndpoint.host,
          proxyPort: this.proxyEndpoint.port,
          method,
          targetUrl,
          headers: retryHeaders,
          bodyText,
          timeoutMs: this.timeoutMs,
        });
        this.trace.push({
          method: method.toUpperCase(),
          targetUrl,
          status: retry.status,
          ipsVerdict: retry.ipsVerdict,
          sseFrames: retry.frames.length,
          presentedPass: true,
          retriedAfter402: true,
        });
        return {
          ...retry,
          challenged402: first,
          retriedWithPass: true,
        };
      }
    }

    return first;
  }

  compareQuotes(quotes) {
    const withinBudget = quotes
      .filter((q) => Number.isFinite(q.totalCents) && q.totalCents <= this.budgetCents)
      .sort((a, b) => a.totalCents - b.totalCents);
    return withinBudget[0] ?? null;
  }

  mintSharedPaymentToken({ merchantId, amountCents, currency = "USD", ttlSeconds = 900 }) {
    const tokenId = `spt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const payload = `${tokenId}:${merchantId}:${amountCents}:${currency}:${expiresAt}`;
    const signature = crypto
      .createHmac("sha256", `${this.persona}-buyer-spt-key`)
      .update(payload)
      .digest("hex");
    return {
      token_id: tokenId,
      merchant_id: merchantId,
      amount_cents: Number(amountCents),
      currency,
      expires_at: expiresAt,
      signature,
    };
  }

  signAp2Mandate({
    merchantId,
    totalCents,
    maxAmountCents = this.budgetCents,
    currency = "USD",
    ttlSeconds = 900,
  }) {
    const mandateId = `ap2_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const signer = crypto.createHmac("sha256", `${this.persona}-ap2-mandate-key`);
    const sigInput = `${mandateId}:${merchantId}:${totalCents}:${maxAmountCents}:${currency}:${expiresAt}`;
    const signature = signer.update(sigInput).digest("hex");
    return {
      checkout_mandate: {
        mandate_id: `${mandateId}_chk`,
        merchant_id: merchantId,
        total_cents: Number(totalCents),
        currency,
        expires_at: expiresAt,
        signature,
      },
      payment_mandate: {
        mandate_id: mandateId,
        merchant_id: merchantId,
        max_amount_cents: Number(maxAmountCents),
        currency,
        expires_at: expiresAt,
        signature,
      },
    };
  }
}

export class OutriderAdminClient {
  constructor({ frontierUrl = "http://127.0.0.1:8081", adminToken = null } = {}) {
    this.frontierUrl = frontierUrl.replace(/\/+$/, "");
    this.adminToken = adminToken;
  }

  async ensureToken() {
    if (this.adminToken) return this.adminToken;
    const parsed = new URL(this.frontierUrl);
    const res = await fetch(`${this.frontierUrl}/__proxyfor__/commerce/bootstrap/local`, {
      method: "POST",
      headers: {
        host: parsed.host,
        "x-conduit-client": "dashboard",
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`Failed to bootstrap Outrider admin token (HTTP ${res.status})`);
    }
    const data = await res.json();
    if (!data?.token) {
      throw new Error("Outrider bootstrap/local did not return a token");
    }
    this.adminToken = data.token;
    return this.adminToken;
  }

  async request(pathSuffix, { method = "GET", body = undefined } = {}) {
    const token = await this.ensureToken();
    const res = await fetch(`${this.frontierUrl}/__proxyfor__/commerce${pathSuffix}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new Error(
        `Outrider admin ${method} ${pathSuffix} failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
      );
    }
    return json;
  }

  async getIpsState() {
    return this.request("/ips/state");
  }

  async upsertIpsRule(rule) {
    return this.request("/ips/rules/upsert", { method: "POST", body: rule });
  }

  async ensureBundle({
    bundleId = "seller-checkout",
    title = "Seller Checkout Pass",
    items = ["outrider_session_evidence"],
    rules = {},
  } = {}) {
    return this.request("/bundles/put", {
      method: "POST",
      body: {
        bundle_id: bundleId,
        title,
        items,
        rules,
      },
    });
  }

  async issueReceipt({
    subject,
    bundleId = "seller-checkout",
    maxCalls = 10,
    ttlSeconds = 3600,
  }) {
    await this.ensureBundle({ bundleId });
    return this.request("/receipts/issue", {
      method: "POST",
      body: {
        subject,
        bundle_id: bundleId,
        max_calls: maxCalls,
        expires_at_unix: Math.floor(Date.now() / 1000) + ttlSeconds,
      },
    });
  }
}
