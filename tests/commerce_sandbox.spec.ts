import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { runBuyerBrowserMission } from "../modules/commerce-sandbox/buyer-agent-browser/agent-browser.mjs";
import { startWooCommerceServer } from "../modules/commerce-sandbox/woocommerce-seller/server.mjs";

if (
  !process.env.CI &&
  existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
) {
  test.use({ channel: "chrome" });
}

const ROOT = path.resolve(import.meta.dirname, "..");
const FRONTIER_BIN = path.join(ROOT, "target/debug/silvector");

async function pickFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const assigned = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return assigned;
}

async function waitForUrl(url: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Endpoint did not become ready: ${url}`);
}

test("Outrider Frontier Proxy intermediates real WooCommerce storefront + Automated Buyer Browser traffic", async ({
  page,
}) => {
  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-sandbox-e2e-"));
  const frontierPort = await pickFreePort();
  const baseUrl = `http://localhost:${frontierPort}`;
  const proxyUrl = `http://127.0.0.1:${frontierPort}`;
  const nativeMacos = path.join(ROOT, "native/macos");

  const frontierProc: ChildProcess = spawn(
    FRONTIER_BIN,
    [
      "--web",
      "--no-demo",
      "--no-open",
      "-l",
      `127.0.0.1:${frontierPort}`,
      "--config-dir",
      configDir,
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        OUTRIDER_CLEF_NO_FETCH: "1",
        DYLD_LIBRARY_PATH: process.env.DYLD_LIBRARY_PATH
          ? `${nativeMacos}:${process.env.DYLD_LIBRARY_PATH}`
          : nativeMacos,
      },
      stdio: "pipe",
    },
  );

  // Pure un-instrumented WooCommerce storefront (`withSdk: false`): all IPS enforcement happens on Outrider wire proxy!
  const storefront = await startWooCommerceServer({ port: 0, withSdk: false });

  try {
    await waitForUrl(`http://127.0.0.1:${frontierPort}/__proxyfor__/commerce/status`);
    await waitForUrl(`${storefront.url}/health`);

    const adminToken = (
      await readFile(path.join(configDir, "outrider-admin-token"), "utf8")
    ).trim();

    // Configure real Wire Proxy Margin Floor Rule via Frontier Admin API
    const upsertRes = await fetch(`${baseUrl}/__proxyfor__/commerce/ips/rules/upsert`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: "WooCommerce Proxy $200 Margin Floor",
        source_scope: "proxy",
        host_pattern: "",
        path_prefix: "/wp-json/wc/store/v1/checkout",
        agent_pattern: "",
        min_price_cents: 20000,
        action: "block",
        priority: 10,
        enabled: true,
      }),
    });
    expect(upsertRes.status).toBe(200);

    // Mission A: Automated Buyer Browser (OpenAI) offers $249 -> allowed through proxy to WooCommerce!
    const allowOutcome = await runBuyerBrowserMission({
      proxyUrl,
      storefrontUrl: storefront.url,
      persona: "openai",
      sku: "PRO-ANC-900",
      offerCents: 24900,
      headless: true,
    });
    expect(allowOutcome.checkoutStatus).toBe(200);
    expect(allowOutcome.ipsVerdict).toBe("ALLOW");
    expect(allowOutcome.checkoutText).toContain("ORDER CONFIRMED");
    expect(storefront.orders.length).toBe(1);

    // Mission B: Automated Buyer Browser (Claude) offers $149 -> blocked on the wire by Outrider proxy (403)!
    const blockOutcome = await runBuyerBrowserMission({
      proxyUrl,
      storefrontUrl: storefront.url,
      persona: "claude",
      sku: "PRO-ANC-900",
      offerCents: 14900,
      headless: true,
    });
    expect(blockOutcome.checkoutStatus).toBe(403);
    expect(blockOutcome.ipsVerdict).toBe("BLOCK");
    expect(blockOutcome.checkoutText).toContain("CHECKOUT BLOCKED");
    // Backend WooCommerce never received the blocked checkout!
    expect(storefront.orders.length).toBe(1);

    // Verify Outrider Visualization Engine captured both real browser journeys & wire frames!
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/__proxyfor__/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("OpenAI Shopping Agent").first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("Anthropic Claude Agent").first()).toBeVisible();
    await expect(
      page.getByText(/\/wp-json\/wc\/store\/v1\/checkout\?offer_cents=14900/).first(),
    ).toBeVisible();
    await expect(page.getByText("$149.00").first()).toBeVisible();
    await expect(page.getByText("$249.00").first()).toBeVisible();
  } finally {
    await new Promise<void>((resolve) => storefront.server.close(() => resolve()));
    frontierProc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
});
