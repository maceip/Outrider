#!/usr/bin/env node
/**
 * Automated Buyer Agent Browser (modules/commerce-sandbox/buyer-agent-browser).
 *
 * Drives a real Playwright Chrome/Chromium browser routed through Outrider / Silvector proxy
 * (`--proxy-server` + `--proxy-bypass-list=<-loopback>`) against genuine WordPress + WooCommerce
 * (/wp-json/wc/store/v1/* + WooCommerce Blocks Cart & Checkout).
 */
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

export const BUYER_PERSONAS = {
  openai: {
    name: "OpenAI Shopping Agent",
    userAgent: "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    firstName: "Operator",
    lastName: "OpenAI",
    email: "operator@openai-buyer.local",
  },
  claude: {
    name: "Anthropic Claude Agent",
    userAgent: "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    firstName: "Claude",
    lastName: "BuyerAgent",
    email: "buyer@anthropic-agent.local",
  },
  perplexity: {
    name: "Perplexity Agent",
    userAgent: "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai)",
    firstName: "Perplexity",
    lastName: "Comet",
    email: "comet@perplexity-buyer.local",
  },
  gemini: {
    name: "Google Gemini Agent",
    userAgent: "Mozilla/5.0 (compatible; Google-Extended/1.0; GeminiShopper)",
    firstName: "Gemini",
    lastName: "Shopper",
    email: "agent@gemini-buyer.local",
  },
  browser: {
    name: "Human Shopper Browser",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    firstName: "Direct",
    lastName: "Shopper",
    email: "shopper@desktop.local",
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
  couponCode = null,
  passToken = null,
  headless = process.env.HEADED !== "1",
  keepOpenMs = 0,
} = {}) {
  const profile = BUYER_PERSONAS[persona] ?? BUYER_PERSONAS.openai;
  const channel = resolveChromeChannel();
  const rootUrl = storefrontUrl.replace(/\/+$/, "");

  const browser = await chromium.launch({
    headless,
    ...(channel ? { channel } : {}),
    proxy: { server: proxyUrl },
    args: ["--proxy-bypass-list=<-loopback>"],
  });

  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      userAgent: profile.userAgent,
      ...(passToken ? { extraHTTPHeaders: { "x-silvector-pass": passToken } } : {}),
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);

    const observedResponses = [];
    page.on("response", (res) => {
      const u = res.url();
      if (u.startsWith(rootUrl)) {
        const parsed = new URL(u);
        observedResponses.push({
          url: parsed.pathname + parsed.search,
          status: res.status(),
          ipsHeader: res.headers()["x-silvector-ips"] ?? null,
        });
      }
    });

    // Step 1: Load genuine WordPress + WooCommerce Storefront homepage via Outrider proxy
    await page.goto(`${rootUrl}/`, { waitUntil: "domcontentloaded" });

    // Step 2: Query genuine WooCommerce Store REST API to resolve target product ID & price
    const catalog = await page.evaluate(async () => {
      const res = await fetch("/wp-json/wc/store/v1/products");
      return res.json();
    });
    const product =
      Array.isArray(catalog)
        ? (catalog.find((p) => p.sku === sku) ?? catalog[0])
        : null;
    if (!product) {
      throw new Error(`SKU ${sku} not found in WooCommerce Store API`);
    }

    // Step 3: Click real "Add to cart" button on the WooCommerce storefront DOM
    const addBtn = page.locator(`[data-product_id="${product.id}"]`).first();
    await addBtn.waitFor({ state: "visible" });
    await Promise.all([
      page.waitForResponse(
        (res) =>
          (res.url().includes("wc-ajax=add_to_cart") ||
            res.url().includes("/wp-json/wc/store/v1/cart/add-item")) &&
          res.status() < 400,
      ),
      addBtn.click(),
    ]);

    // Step 4: Inspect real WooCommerce Cart page & Store API totals (and optionally apply coupon)
    await page.goto(`${rootUrl}/cart/`, { waitUntil: "domcontentloaded" });
    const cartState = await page.evaluate(async (coupon) => {
      const getRes = await fetch("/wp-json/wc/store/v1/cart");
      const nonce = getRes.headers.get("nonce") ?? "";
      let cart = await getRes.json();
      if (coupon) {
        const applyRes = await fetch("/wp-json/wc/store/v1/cart/apply-coupon", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(nonce ? { Nonce: nonce } : {}),
          },
          body: JSON.stringify({ code: coupon }),
        });
        if (applyRes.ok) {
          cart = await applyRes.json();
        }
      }
      return cart;
    }, couponCode);

    const observedTotalCents = Number(cartState?.totals?.total_price ?? product.prices?.price ?? 0);

    // Step 5: Navigate to genuine WooCommerce Blocks Checkout page
    await page.goto(`${rootUrl}/checkout/`, { waitUntil: "networkidle" });
    await page.locator("#email").waitFor({ state: "visible" });
    await page.fill("#email", profile.email);
    await page.fill("#shipping-first_name", profile.firstName);
    await page.fill("#shipping-last_name", profile.lastName);
    await page.fill("#shipping-address_1", "742 Evergreen Market Way");
    await page.fill("#shipping-city", "San Francisco");
    await page.selectOption("#shipping-state", "CA");
    await page.fill("#shipping-postcode", "94107");
    if (await page.locator("#shipping-phone").count()) {
      await page.fill("#shipping-phone", "4155550199");
    }
    const codOption = page.locator("#radio-control-wc-payment-method-options-cod");
    if (await codOption.count()) {
      await codOption.check().catch(() => {});
    }
    await page.locator("h1").first().click().catch(() => {});

    // Allow WooCommerce Blocks debounced /wp-json/wc/store/v1/batch address & shipping sync to settle
    await page.waitForTimeout(900);
    await page.waitForLoadState("networkidle");

    // Step 6: Submit real WooCommerce checkout via Outrider proxy
    const placeOrderBtn = page.getByRole("button", { name: "Place Order" });
    await placeOrderBtn.waitFor({ state: "visible" });
    await placeOrderBtn.scrollIntoViewIfNeeded();

    const [checkoutResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().includes("/wp-json/wc/store/v1/checkout") &&
          res.request().method() === "POST",
      ),
      placeOrderBtn.click(),
    ]);

    const checkoutStatus = checkoutResponse.status();
    const ipsVerdict = checkoutResponse.headers()["x-silvector-ips"] ?? null;
    const checkoutPayload = await checkoutResponse.json().catch(() => ({}));

    if (checkoutStatus >= 200 && checkoutStatus < 300) {
      await page.waitForURL("**/order-received/**", { timeout: 10_000 }).catch(() => {});
    } else {
      await page.waitForTimeout(300);
    }

    if (keepOpenMs > 0) {
      await page.waitForTimeout(keepOpenMs);
    }

    return {
      persona,
      agentName: profile.name,
      sku: product.sku,
      couponCode,
      cartTotalCents: observedTotalCents,
      checkoutStatus,
      ipsVerdict,
      orderId: checkoutPayload?.order_id ?? null,
      orderNumber: checkoutPayload?.order_number ?? null,
      checkoutResponse: checkoutPayload,
      pageUrl: page.url(),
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
    else if (k === "--coupon") out.couponCode = argv[++i];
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
    { persona: args.persona ?? "openai", sku: args.sku ?? "PRO-ANC-900", couponCode: args.couponCode ?? null },
    { persona: args.persona ?? "claude", sku: args.sku ?? "PRO-ANC-900", couponCode: args.couponCode ?? "AGENT40" },
    { persona: args.persona ?? "perplexity", sku: args.sku ?? "DESK-MIC-X", couponCode: args.couponCode ?? null },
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
          `[buyer-browser] ${res.agentName} | SKU=${res.sku} | total=$${(res.cartTotalCents / 100).toFixed(2)} -> HTTP ${res.checkoutStatus} [${res.ipsVerdict ?? "—"}] order=${res.orderId ?? "blocked"}`,
        );
      } catch (err) {
        console.error("[buyer-browser] mission failed:", err instanceof Error ? err.message : err);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}
