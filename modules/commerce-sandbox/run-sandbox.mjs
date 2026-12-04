#!/usr/bin/env node
/**
 * Starts the genuine WordPress + WooCommerce Docker Compose stack and drives real
 * Automated Buyer Agent browser checkouts strictly through Outrider proxy (:8081).
 */
import { runBuyerBrowserMission } from "./buyer-agent-browser/agent-browser.mjs";
import { startWooCommerceStack } from "./woocommerce-seller/manage.mjs";

const PROXY_URL = process.env.OUTRIDER_PROXY_URL ?? "http://127.0.0.1:8081";
const ONCE = process.argv.includes("--once");
const HEADED = process.argv.includes("--headed");
const LOOP = process.argv.includes("--loop");

async function main() {
  const store = await startWooCommerceStack();
  console.log(`[commerce-sandbox] Real WooCommerce seller ready at ${store.url} (${store.products.length} products)`);
  console.log(`[commerce-sandbox] Buyer browser traffic routed via Outrider proxy: ${PROXY_URL}`);

  const scenarios = [
    { persona: "openai", sku: "PRO-ANC-900", couponCode: null },
    { persona: "claude", sku: "PRO-ANC-900", couponCode: "AGENT40" },
    { persona: "perplexity", sku: "DESK-MIC-X", couponCode: null },
  ];

  let cycle = 0;
  do {
    for (const s of scenarios) {
      const outcome = await runBuyerBrowserMission({
        proxyUrl: PROXY_URL,
        storefrontUrl: store.url,
        headless: !HEADED,
        ...s,
      });
      console.log(
        `[cycle ${cycle + 1}] ${outcome.agentName} -> ${outcome.sku} (coupon=${outcome.couponCode ?? "none"}, total=$${(outcome.cartTotalCents / 100).toFixed(2)}) => HTTP ${outcome.checkoutStatus} [${outcome.ipsVerdict ?? "—"}] order=${outcome.orderId ?? "blocked"}`,
      );
    }
    cycle += 1;
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, LOOP ? 7000 : 10000));
  } while (LOOP);
}

void main();
