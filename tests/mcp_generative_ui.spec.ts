import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { startSellSideServer } from "../modules/commerce-sandbox/sell-side-gateway/server.mjs";
import { startWooCommerceStack } from "../modules/commerce-sandbox/woocommerce-seller/manage.mjs";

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
  for (let i = 0; i < 300; i++) {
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

test("MCP server-pushed generative UI widget executes live WooCommerce quote, IPS block, checkout, and Skybridge mode inside Console Inspector", async ({
  page,
}) => {
  const woo = await startWooCommerceStack();
  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-mcp-ui-e2e-"));
  const sellerTempDir = await mkdtemp(path.join(tmpdir(), "silvector-mcp-seller-"));
  const frontierPort = await pickFreePort();
  const baseUrl = `http://localhost:${frontierPort}`;
  const proxyUrl = `http://127.0.0.1:${frontierPort}`;
  const nativeMacos = path.join(ROOT, "native/macos");

  // Start live WooCommerce-backed Sell-Side Gateway (hearth-studio)
  const seller = await startSellSideServer({
    sellerId: "hearth-studio",
    sellerName: "Hearth & Studio Supply",
    mode: "woocommerce",
    wooUrl: woo.url,
    dbPath: path.join(sellerTempDir, "hearth-studio.sqlite"),
    silvectorUrl: proxyUrl,
    port: 0,
    failOpen: false,
  });

  const frontierProc: ChildProcess = spawn(
    FRONTIER_BIN,
    [
      "--web",
      "--no-demo",
      "--no-open",
      "--probe-policy",
      "off",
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
        OUTRIDER_SELLER_URL: seller.url,
        DYLD_LIBRARY_PATH: process.env.DYLD_LIBRARY_PATH
          ? `${nativeMacos}:${process.env.DYLD_LIBRARY_PATH}`
          : nativeMacos,
      },
      stdio: "pipe",
    },
  );

  let frontierStderr = "";
  frontierProc.stderr?.on("data", (chunk: Buffer) => {
    frontierStderr = (frontierStderr + chunk.toString()).slice(-4000);
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    await waitForUrl(`http://127.0.0.1:${frontierPort}/__proxyfor__/commerce/status`);

    const adminToken = (
      await readFile(path.join(configDir, "outrider-admin-token"), "utf8")
    ).trim();

    // Seed $200 Margin Floor IPS rule on MCP widget tool paths (/mcp/tools/*)
    const ruleRes = await fetch(`${proxyUrl}/__proxyfor__/commerce/ips/rules/upsert`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: "MCP Widget $200 Margin Floor",
        source_scope: "any",
        host_pattern: "",
        path_prefix: "/mcp/tools/",
        agent_pattern: "",
        min_price_cents: 20000,
        action: "block",
        priority: 10,
        enabled: true,
      }),
    });
    expect(ruleRes.status).toBe(200);

    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1500, height: 960 });

    // Bootstrap admin session in browser and open /__proxyfor__/inspector
    await page.goto(`${baseUrl}/__proxyfor__/`, { waitUntil: "domcontentloaded" });
    await page.evaluate((tok) => {
      sessionStorage.setItem("conduit_admin_token", tok);
    }, adminToken);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Inspector" }).click();
    await expect(page).toHaveURL(/\/__proxyfor__\/inspector\/?$/);

    // Connect Inspector to /mcp
    await expect(page.getByRole("button", { name: "Connect" })).toBeVisible();
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole("tablist", { name: "MCP Inspector Explorer" })).toBeVisible();

    // Select outrider_commerce_offer_widget from Tools selector and invoke it
    const toolSelectTrigger = page
      .getByRole("tabpanel")
      .locator('button[aria-haspopup="listbox"]')
      .first();
    await expect(toolSelectTrigger).toBeEnabled();
    await toolSelectTrigger.click();
    await page.getByRole("option", { name: /outrider_commerce_offer_widget/ }).click();
    await page.getByRole("button", { name: "Run Tool" }).click();

    // 1. Verify sandboxed MCP Apps (SEP-1865) iframe mounts ui://silvector/commerce-checkout.html
    const appHost = page.getByTestId("mcp-app-host");
    await expect(appHost).toBeVisible();
    await expect(appHost.getByText("ui://silvector/commerce-checkout.html")).toBeVisible();
    await expect(appHost.getByText("MCP Apps (SEP-1865)")).toBeVisible();

    const iframeEl = page.getByTestId("mcp-app-iframe");
    await expect(iframeEl).toBeVisible();
    const frame = page.frameLocator('[data-testid="mcp-app-iframe"]');

    // Wait for live WooCommerce products to hydrate inside the sandboxed iframe
    const productSelect = frame.getByTestId("product-select");
    await expect(productSelect).toBeVisible();
    await expect(productSelect.locator('option[value="PRO-ANC-900"]')).toHaveCount(1);
    await productSelect.selectOption("PRO-ANC-900");

    // 2. Apply below-floor coupon AGENT40 ($149.40 < $200.00) inside iframe -> real IPS BLOCK
    await iframeEl.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await frame.getByTestId("coupon-input").fill("AGENT40");
    await frame.getByTestId("btn-quote").click();

    const ipsBanner = frame.getByTestId("ips-verdict");
    await expect(ipsBanner).toBeVisible();
    await expect(ipsBanner).toContainText("Outrider IPS: BLOCK");
    await expect(frame.getByTestId("quote-card")).toContainText("$149.40");
    await expect(appHost.getByText("Bridge activity: tools/call -> outrider_commerce_quote")).toBeVisible();

    // Verify wire log captured the live tools/call exchange
    const wireMessages = page.getByRole("listbox", { name: "Wire messages" });
    await expect(wireMessages.getByText(/tools\/call/).first()).toBeVisible();

    // 3. Clear coupon -> quote at $249.00 -> ALLOW -> Complete Checkout -> real WooCommerce order_id > 0
    await frame.getByTestId("coupon-input").fill("");
    await frame.getByTestId("btn-quote").click();
    await expect(ipsBanner).toContainText("Outrider IPS: ALLOW");
    await expect(frame.getByTestId("quote-card")).toContainText("$249.00");

    await frame.getByTestId("btn-checkout").click();
    const orderCard = frame.getByTestId("order-confirmation");
    await expect(orderCard).toBeVisible();
    await expect(orderCard).toContainText("Order Confirmed: #");
    await expect(orderCard).toContainText("$249.00");

    const orderText = (await orderCard.textContent()) ?? "";
    const orderMatch = orderText.match(/Order Confirmed:\s*#(\d+)/);
    const createdOrderId = Number(orderMatch?.[1] ?? 0);
    expect(createdOrderId).toBeGreaterThan(0);

    // Verify order is genuinely persisted on the Sell-Side Gateway & WooCommerce
    const ordersRes = await fetch(`${seller.url}/api/orders`);
    expect(ordersRes.status).toBe(200);
    const ordersJson = (await ordersRes.json()) as {
      orders: Array<{ order_id: number; woo_order_id?: number; total_cents: number }>;
    };
    const matchedOrder = ordersJson.orders.find(
      (o) => Number(o.order_id) === createdOrderId || Number(o.woo_order_id ?? 0) === createdOrderId,
    );
    expect(matchedOrder).toBeTruthy();
    expect(Number(matchedOrder?.woo_order_id ?? matchedOrder?.order_id ?? 0)).toBeGreaterThan(0);
    expect(matchedOrder?.total_cents).toBe(24900);

    // 4. Switch to OpenAI Skybridge mode, re-invoke offer widget, and verify window.openai hydration & callTool
    await appHost.getByRole("button", { name: "Skybridge", exact: true }).click();
    await expect(appHost.getByText("ui://silvector/commerce-checkout-skybridge.html")).toBeVisible();
    await expect(appHost.getByText("OpenAI Skybridge")).toBeVisible();
    await page.getByRole("button", { name: "Run Tool" }).click();

    const skyFrame = page.frameLocator('[data-testid="mcp-app-iframe"]');
    await expect(skyFrame.getByTestId("bridge-mode")).toHaveText("OpenAI Skybridge");
    await expect(skyFrame.getByTestId("product-select").locator('option[value="PRO-ANC-900"]')).toHaveCount(1);
    await iframeEl.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await skyFrame.getByTestId("product-select").selectOption("PRO-ANC-900");
    await skyFrame.getByTestId("coupon-input").fill("AGENT40");
    await skyFrame.getByTestId("btn-quote").click();

    await expect(skyFrame.getByTestId("ips-verdict")).toContainText("Outrider IPS: BLOCK");
    await expect(skyFrame.getByTestId("quote-card")).toContainText("$149.40");

    // 5. Open Live IPS Console and verify MCP tool BLOCK and ALLOW events appear
    await page.getByRole("button", { name: "Live IPS" }).click();
    await expect(page).toHaveURL(/\/__proxyfor__\/?$/);
    await expect(page.getByTestId("ips-desktop-workbench")).toBeVisible();

    const grid = page.getByRole("grid", { name: "Live IPS packet and SDK flow stream" });
    await page.getByPlaceholder("Filter host, agent, rule...").fill("/mcp/tools/");
    await expect(grid.getByText("BLOCK", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
    await expect(grid.getByText("ALLOW", { exact: true }).first()).toBeVisible();
    await expect(grid.getByText("$149.40").first()).toBeVisible();
    await expect(grid.getByText("$249.00").first()).toBeVisible();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter((e) => !e.includes("favicon"))).toEqual([]);
  } catch (err) {
    console.error("Frontier stderr:", frontierStderr);
    console.error("Frontier exitCode:", frontierProc.exitCode, "signalCode:", frontierProc.signalCode);
    console.error("Console errors:", consoleErrors);
    console.error("Page errors:", pageErrors);
    throw err;
  } finally {
    await seller.close().catch(() => {});
    frontierProc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
    await rm(sellerTempDir, { recursive: true, force: true }).catch(() => {});
  }
});
