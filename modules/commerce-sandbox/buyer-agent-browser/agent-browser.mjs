#!/usr/bin/env node
/**
 * Automated Buyer Agent Browser (modules/commerce-sandbox/buyer-agent-browser).
 *
 * Launches a real Playwright Chromium instance routed strictly through Outrider / Silvector's
 * forward HTTP proxy (`--proxy-server` + `--proxy-bypass-list=<-loopback>`), navigates the
 * WooCommerce storefront DOM, inspects catalog items, adds to cart, and submits checkout offers.
 */
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

export const BUYER_PERSONAS = {
  openai: {
    name: "OpenAI Shopping Agent",
    userAgent: "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    billingName: "ChatGPT Operator",
    billingEmail: "operator@openai-buyer.local",
  },
  claude: {
    name: "Anthropic Claude Agent",
    userAgent: "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    billingName: "Claude Shopping Assistant",
    billingEmail: "buyer@anthropic-agent.local",
  },
  perplexity: {
    name: "Perplexity Agent",
    userAgent: "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai)",
    billingName: "Perplexity Buy With Pro",
    billingEmail: "comet@perplexity-buyer.local",
  },
  gemini: {
    name: "Google Gemini Agent",
    userAgent: "Mozilla/5.0 (compatible; Google-Extended/1.0; GeminiShopper)",
    billingName: "Gemini Commerce Agent",
    billingEmail: "agent@gemini-buyer.local",
  },
  browser: {
    name: "Human Shopper Browser",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    billingName: "Direct Human Shopper",
    billingEmail: "shopper@desktop.local",
  },
};

function resolveChromeChannel() {
  if (process.env.PLAYWRIGHT_CHANNEL) return process.env.PLAYWRIGHT_CHANNEL;
  if (
    process.platform === "darwin" &&
    existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
  ) {
    return "chrome";
  }
  return undefined;
}

export async function runBuyerBrowserMission({
  proxyUrl = process.env.OUTRIDER_PROXY_URL ?? "http://127.0.0.1:8081",
  storefrontUrl = process.env.WC_URL ?? "http://127.0.0.1:4200",
  persona = "openai",
  sku = "PRO-ANC-900",
  offerCents = 24900,
  passToken = null,
  headless = process.env.HEADED !== "1",
  keepOpenMs = 0,
} = {}) {
  const profile = BUYER_PERSONAS[persona] ?? BUYER_PERSONAS.openai;
  const channel = resolveChromeChannel();

  const browser = await chromium.launch({
    headless,
    ...(channel ? { channel } : {}),
    proxy: { server: proxyUrl },
    args: ["--proxy-bypass-list=<-loopback>"],
  });

  try {
    const context = await browser.newContext({
      userAgent: profile.userAgent,
      ...(passToken ? { extraHTTPHeaders: { "x-silvector-pass": passToken } } : {}),
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);

    const observedResponses = [];
    page.on("response", (res) => {
      const u = res.url();
      if (u.startsWith(storefrontUrl)) {
        observedResponses.push({
          url: new URL(u).pathname + new URL(u).search,
          status: res.status(),
          ipsHeader: res.headers()["x-silvector-ips"] ?? null,
        });
      }
    });

    // Step 1: Load WooCommerce storefront homepage through Outrider proxy
    await page.goto(storefrontUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(`button[data-add-sku="${sku}"]`);

    // Step 2: Query Store REST API products endpoint from inside browser context
    await page.evaluate(async () => {
      await fetch("/wp-json/wc/store/v1/products").then((r) => r.json());
    });

    // Step 3: Add target SKU to WooCommerce cart via DOM click
    await page.locator(`button[data-add-sku="${sku}"]`).click();
    await page.waitForSelector("#wc-notice.status-ok, #wc-notice.status-err");

    // Step 4: Navigate to Cart -> Checkout
    await page.locator("#cart-link").click();
    await page.waitForURL("**/cart");
    await page.getByRole("link", { name: "Proceed to Checkout" }).click();
    await page.waitForURL("**/checkout");

    // Step 5: Fill offer/buyer fields and submit live checkout through Outrider proxy
    await page.fill("#billing_name", profile.billingName);
    await page.fill("#billing_email", profile.billingEmail);
    await page.fill("#offer_cents", String(offerCents));

    const [checkoutResponse] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes("/wp-json/wc/store/v1/checkout") && res.request().method() === "POST",
      ),
      page.locator("#btn-place-order").click(),
    ]);

    await page.waitForSelector("#checkout-result.status-ok, #checkout-result.status-err");
    const checkoutText = (await page.locator("#checkout-result").innerText()).trim();
    const checkoutStatus = checkoutResponse.status();
    const ipsVerdict = checkoutResponse.headers()["x-silvector-ips"] ?? null;

    if (keepOpenMs > 0) {
      await page.waitForTimeout(keepOpenMs);
    }

    return {
      persona,
      agentName: profile.name,
      sku,
      offerCents,
      checkoutStatus,
      ipsVerdict,
      checkoutText,
      observedResponses,
    };
  } finally {
    await browser.close();
  }
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--proxy") out.proxyUrl = argv[++i];
    else if (k === "--storefront") out.storefrontUrl = argv[++i];
    else if (k === "--persona") out.persona = argv[++i];
    else if (k === "--sku") out.sku = argv[++i];
    else if (k === "--offer-cents") out.offerCents = Number(argv[++i]);
    else if (k === "--pass-token") out.passToken = argv[++i];
    else if (k === "--headed") out.headless = false;
    else if (k === "--loop") out.loop = true;
    else if (k === "--interval-ms") out.intervalMs = Number(argv[++i]);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseCliArgs(process.argv.slice(2));
  const loop = Boolean(args.loop);
  const intervalMs = Number.isFinite(args.intervalMs) ? args.intervalMs : 8000;
  const missions = [
    { persona: args.persona ?? "openai", sku: args.sku ?? "PRO-ANC-900", offerCents: args.offerCents ?? 24900 },
    { persona: args.persona ?? "claude", sku: args.sku ?? "PRO-ANC-900", offerCents: args.offerCents ?? 14900 },
    { persona: args.persona ?? "perplexity", sku: args.sku ?? "DESK-MIC-X", offerCents: args.offerCents ?? 29900 },
  ];

  if (!loop) {
    const res = await runBuyerBrowserMission(args);
    console.log(JSON.stringify(res, null, 2));
  } else {
    let idx = 0;
    while (true) {
      const m = missions[idx % missions.length];
      idx += 1;
      try {
        const res = await runBuyerBrowserMission({
          proxyUrl: args.proxyUrl,
          storefrontUrl: args.storefrontUrl,
          headless: args.headless,
          ...m,
        });
        console.log(
          `[buyer-browser] ${res.agentName} | SKU=${res.sku} | offer=${res.offerCents}c -> HTTP ${res.checkoutStatus} [${res.ipsVerdict ?? "—"}]`,
        );
      } catch (err) {
        console.error("[buyer-browser] mission failed:", err instanceof Error ? err.message : err);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}
