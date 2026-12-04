#!/usr/bin/env node
/**
 * Starts the separate WooCommerce Seller Storefront + drives real Automated Buyer Agent
 * browser missions strictly through Outrider / Silvector proxy (`127.0.0.1:8081`).
 */
import { runBuyerBrowserMission } from "./buyer-agent-browser/agent-browser.mjs";
import { startWooCommerceServer } from "./woocommerce-seller/server.mjs";

const PROXY_URL = process.env.OUTRIDER_PROXY_URL ?? "http://127.0.0.1:8081";
const WC_PORT = Number(process.env.WC_PORT ?? "4200");
const ONCE = process.argv.includes("--once");
const HEADED = process.argv.includes("--headed");
const LOOP = process.argv.includes("--loop");

async function main() {
  const seller = await startWooCommerceServer({ port: WC_PORT });
  console.log(`[commerce-sandbox] WooCommerce seller storefront running at ${seller.url}`);
  console.log(`[commerce-sandbox] Buyer browser traffic routed via Outrider proxy: ${PROXY_URL}`);

  const scenarios = [
    { persona: "openai", sku: "PRO-ANC-900", offerCents: 24900 },
    { persona: "claude", sku: "PRO-ANC-900", offerCents: 14900 },
    { persona: "perplexity", sku: "DESK-MIC-X", offerCents: 29900 },
  ];

  let cycle = 0;
  do {
    for (const s of scenarios) {
      const outcome = await runBuyerBrowserMission({
        proxyUrl: PROXY_URL,
        storefrontUrl: seller.url,
        headless: !HEADED,
        ...s,
      });
      console.log(
        `[cycle ${cycle + 1}] ${outcome.agentName} -> ${outcome.sku} ($${(outcome.offerCents / 100).toFixed(2)}) => HTTP ${outcome.checkoutStatus} [${outcome.ipsVerdict ?? "PASS"}]`,
      );
    }
    cycle += 1;
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, LOOP ? 7000 : 10000));
  } while (LOOP);

  if (ONCE) {
    await new Promise((resolve) => seller.server.close(() => resolve()));
  }
}

void main();
