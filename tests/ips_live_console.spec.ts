import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

if (
  !process.env.CI &&
  existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
) {
  test.use({ channel: "chrome" });
}

const ROOT = path.resolve(import.meta.dirname, "..");
const FRONTIER_BIN = path.join(ROOT, "target/debug/silvector");
const COLLECTOR_BIN = path.join(ROOT, "target/debug/silvector-collector");
const DECK_SCREENS_DIR = path.join(ROOT, "docs/presentations/screens");
const DECK_PREVIEW_DIR =
  process.env.SILVECTOR_PREVIEW_DIR ?? path.join(tmpdir(), "silvector-e2e-previews");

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

function sendViaProxy(
  proxyPort: number,
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; ipsHeader: string | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers: {
          host: new URL(targetUrl).host,
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            ipsHeader: (res.headers["x-silvector-ips"] as string | undefined) ?? null,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("Shared core powers both Frontier Runtime + Visualization Engine and Standalone Seller SDK Collector", async ({
  page,
}) => {
  await mkdir(DECK_SCREENS_DIR, { recursive: true });
  await mkdir(DECK_PREVIEW_DIR, { recursive: true });

  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-ips-e2e-"));
  const frontierPort = await pickFreePort();
  const collectorPort = await pickFreePort();
  const baseUrl = `http://localhost:${frontierPort}`;
  const collectorUrl = `http://127.0.0.1:${collectorPort}`;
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

  const collectorProc: ChildProcess = spawn(
    COLLECTOR_BIN,
    ["--listen", `127.0.0.1:${collectorPort}`, "--db", ":memory:"],
    { cwd: ROOT, stdio: "pipe" },
  );

  let storefront: { server: http.Server; port: number; url: string } | null = null;
  try {
    await Promise.all([
      waitForUrl(`http://127.0.0.1:${frontierPort}/__proxyfor__/commerce/status`),
      waitForUrl(`${collectorUrl}/__proxyfor__/sdk/health`),
    ]);

    const {
      SilvectorSellerClient,
      createSilvectorSellerMiddleware,
      wrapShoppingAgentFetch,
    } = await import("../deployments/sdk/typescript/dist/index.js");

    // PART A: Verify standalone SDK Collector (`deployments/sdk/collector` -> `silvector-core`)
    const collectorHealth = await (await fetch(`${collectorUrl}/__proxyfor__/sdk/health`)).json();
    expect(collectorHealth.ok).toBe(true);
    expect(collectorHealth.core).toBe("silvector-core");
    expect(collectorHealth.mode).toBe("standalone-sdk-collector");

    await fetch(`${collectorUrl}/__proxyfor__/sdk/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Standalone $200 Margin Floor",
        source_scope: "sdk",
        path_prefix: "/api/checkout",
        min_price_cents: 20000,
        action: "block",
        priority: 10,
      }),
    });

    const standaloneClient = new SilvectorSellerClient({
      collectorUrl,
      sellerId: "standalone-seller.shop",
      mode: "enforce",
    });
    const standaloneBlocked = await standaloneClient.evaluate({
      path: "/api/checkout",
      user_agent: "ClaudeBot/1.0",
      price_cents: 14900,
    });
    expect(standaloneBlocked.verdict).toBe("BLOCK");
    expect(standaloneBlocked.allow).toBe(false);

    const standaloneAllowed = await standaloneClient.evaluate({
      path: "/api/checkout",
      user_agent: "ChatGPT-User/1.0",
      price_cents: 24900,
    });
    expect(standaloneAllowed.verdict).toBe("ALLOW");
    expect(standaloneAllowed.allow).toBe(true);

    const standaloneState = await (await fetch(`${collectorUrl}/__proxyfor__/sdk/state`)).json();
    expect(standaloneState.stats.total_events).toBe(2);
    expect(standaloneState.stats.blocked_events).toBe(1);

    // PART B: Verify Frontier Runtime + Visualization Engine (`deployments/frontier/`)
    const adminToken = (
      await readFile(path.join(configDir, "outrider-admin-token"), "utf8")
    ).trim();

    page.setDefaultTimeout(8_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/__proxyfor__/`, { waitUntil: "domcontentloaded" });

    await expect(page.getByText("Listening for Real Network & SDK Traffic")).toBeVisible();
    await expect(page.getByText("audioshop", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Outrider", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Silvector", { exact: true }).first()).toBeVisible();

    const ipsTabs = page.locator('[aria-label="IPS console view"]');

    // Create real $200 Margin Floor rule + Agent Alert rule in SQLite & toggle
    await ipsTabs.getByText(/^Rules/).click();
    await page.getByRole("button", { name: "+ $200 Floor Rule" }).click();
    await expect(
      page.getByText("Enforce $200 Checkout Margin Floor", { exact: true }),
    ).toBeVisible();

    const ruleToggle = page.getByRole("button", {
      name: "Toggle Enforce $200 Checkout Margin Floor",
    });
    await expect(ruleToggle).toHaveText("Enabled");
    await ruleToggle.click();
    await expect(ruleToggle).toHaveText("Paused");
    await ruleToggle.click();
    await expect(ruleToggle).toHaveText("Enabled");

    await page.getByRole("button", { name: "+ Agent Alert Rule" }).click();
    await expect(page.getByText("Alert on Shopping Agents", { exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(DECK_SCREENS_DIR, "ips-policy-rules.png") });

    const ipsStateBefore = await (
      await fetch(`${baseUrl}/__proxyfor__/commerce/ips/state`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(ipsStateBefore.rules.length).toBe(2);

    // Launch real marketplace seller storefront instrumented with @silvector/seller-sdk
    const mw = createSilvectorSellerMiddleware({
      collectorUrl: `http://127.0.0.1:${frontierPort}`,
      sellerId: "meridian-marketplace.shop",
      mode: "enforce",
      extractPriceCents: (req) => {
        const u = new URL(req.url ?? "/", "http://meridian-marketplace.shop");
        const raw = u.searchParams.get("offer_cents");
        return raw ? Number(raw) : null;
      },
      extractPayload: (req) => {
        const u = new URL(req.url ?? "/", "http://meridian-marketplace.shop");
        return {
          storefront: "meridian-marketplace.shop",
          sku: u.searchParams.get("sku") ?? "PRO-ANC-900",
          offer_cents: u.searchParams.get("offer_cents") ?? null,
        };
      },
    });
    const srv = http.createServer((req, res) => {
      void mw(req, res, () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const sellerPort = (srv.address() as net.AddressInfo).port;
    storefront = { server: srv, port: sellerPort, url: `http://127.0.0.1:${sellerPort}` };

    // Fire REAL Shape 1 (Frontier Proxy) traffic
    const proxied = await sendViaProxy(frontierPort, `${storefront.url}/api/catalog`, {
      "user-agent": "PerplexityBot/1.0",
    });
    expect(proxied.status).toBe(200);
    expect(proxied.ipsHeader).toBe("ALERT");

    // Fire REAL Shape 2 (Seller SDK Storefront) traffic: below-floor BLOCK + above-floor ALLOW
    const blockedSdk = await fetch(
      `${storefront.url}/api/checkout?sku=PRO-ANC-900&offer_cents=14900`,
      { headers: { "user-agent": "ClaudeBot/1.0" } },
    );
    expect(blockedSdk.status).toBe(403);
    expect(blockedSdk.headers.get("x-silvector-ips")).toBe("BLOCK");

    const allowedSdk = await fetch(
      `${storefront.url}/api/checkout?sku=PRO-ANC-900&offer_cents=24900`,
      { headers: { "user-agent": "ChatGPT-User/1.0" } },
    );
    expect(allowedSdk.status).toBe(200);
    expect(allowedSdk.headers.get("x-silvector-ips")).toBe("ALERT");

    // Fire REAL Shape 2b (Agentic Workflow `wrapShoppingAgentFetch`)
    const agentClient = new SilvectorSellerClient({
      collectorUrl: `http://127.0.0.1:${frontierPort}`,
      sellerId: "meridian-marketplace.shop",
      mode: "observe",
    });
    const agentFetch = wrapShoppingAgentFetch(agentClient, {
      agentId: "meridian-pricing-agent",
    });
    const agentRes = await agentFetch(`${storefront.url}/api/catalog?sku=DESK-MIC-X`);
    expect(agentRes.status).toBe(200);

    // Inspect Live IPS Visualization Engine (Desktop Geometry B unified stream)
    await ipsTabs.getByText("Live IPS", { exact: true }).click();
    await expect(page.getByTestId("ips-desktop-workbench")).toBeVisible();
    await expect(page.getByTestId("ips-mobile-companion")).toHaveCount(0);
    await expect(page.getByText("Anthropic Claude Agent").first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("OpenAI Shopping Agent").first()).toBeVisible();
    await expect(page.getByText("Perplexity Agent").first()).toBeVisible();
    await expect(page.getByText("meridian-pricing-agent").first()).toBeVisible();

    // Verify Geometry B chrome budget: first data row starts cleanly near top (<= 165px)
    const firstRowBox = await page
      .getByRole("grid", { name: "Live IPS packet and SDK flow stream" })
      .locator('[role="row"]')
      .nth(1)
      .boundingBox();
    expect(firstRowBox?.y ?? 999).toBeLessThanOrEqual(165);

    // Select the blocked ClaudeBot checkout row so dissector highlights the real BLOCK verdict + headers + payload
    await page.getByText("Anthropic Claude Agent").first().click();
    await page.screenshot({ path: path.join(DECK_SCREENS_DIR, "frontier-live-ips.png") });

    // Click Perplexity row, pin it, and click "Block Agent" right from the locked Action Rail -> real HTTP 403 on wire!
    await page.getByText("Perplexity Agent").first().click();
    await page.getByRole("button", { name: /^Pin #/ }).click();
    await page.getByRole("button", { name: "Block Agent" }).click();
    await expect(page.getByText(/Rule active: Block Perplexity Agent/)).toBeVisible();

    const blockedProxy = await sendViaProxy(frontierPort, `${storefront.url}/api/catalog`, {
      "user-agent": "PerplexityBot/1.0",
    });
    expect(blockedProxy.status).toBe(403);
    expect(blockedProxy.ipsHeader).toBe("BLOCK");

    // Inspect upgraded Seller SDK Integration tab (columnar DataGrid + Workflows)
    await ipsTabs.getByText("Seller SDK", { exact: true }).click();
    await expect(page.getByText("Seller SDK & Agentic Workflow Integration")).toBeVisible();
    await expect(page.getByText("meridian-marketplace.shop").first()).toBeVisible();
    await expect(page.getByText(/meridian-pricing-agent/).first()).toBeVisible();
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(DECK_SCREENS_DIR, "sdk-live-integration.png") });

    // Click "Inspect Flows" button -> jumps cleanly back to Live IPS filtered to SDK
    await page.getByRole("button", { name: "Inspect Flows" }).first().click();
    await expect(page.getByRole("grid", { name: "Live IPS packet and SDK flow stream" })).toBeVisible();

    // Verify Raw Wire & Passes tabs
    await ipsTabs.getByText(/^Raw Wire/).click();
    await expect(page.getByText(/api\/catalog/).first()).toBeVisible();
    await ipsTabs.getByText("Passes", { exact: true }).click();
    await expect(page.getByRole("button", { name: /Issue Pass/ }).first()).toBeVisible();

    // PART B2: Verify Separate Mobile Companion Layout (390x844, zero shared min-w-[880px] DataGrid)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel("IPS console view").getByText("Live IPS", { exact: true }).click();
    await expect(page.getByTestId("ips-mobile-companion")).toBeVisible();
    await expect(page.getByTestId("ips-desktop-workbench")).toHaveCount(0);
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(mobileOverflow).toBe(false);
    await expect(page.getByRole("button", { name: /Block Agent/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Pin Hop|Pinned/ })).toBeVisible();
    await page.screenshot({ path: path.join(DECK_SCREENS_DIR, "frontier-mobile-ips.png") });
    await page.setViewportSize({ width: 1440, height: 900 });

    // PART C: Verify Presentation Deck end-button fix + embedded fresh live screenshots
    const deckUrl = pathToFileURL(
      path.join(ROOT, "docs/presentations/silvector-overview.html"),
    ).href;
    await page.goto(deckUrl, { waitUntil: "load" });
    await expect(page.getByText("Visibility & Margin Control")).toBeVisible();
    await expect(page.getByText("Outrider", { exact: false })).toHaveCount(0);

    // Slide 1: Prev must be disabled, Next visible, Restart hidden
    await expect(page.locator("#btnPrev")).toBeDisabled();
    await expect(page.locator("#btnNext")).toBeVisible();
    await expect(page.locator("#btnRestart")).toBeHidden();
    await page.screenshot({ path: path.join(DECK_PREVIEW_DIR, "deck-slide1.png") });

    // Slide 4 & 5: verify embedded Frontier & SDK screenshots actually render (naturalWidth > 0)
    await page.locator('[aria-label="Go to slide 4"]').click();
    await expect(page.getByText("Real wire traffic, agent fingerprinting")).toBeVisible();
    await page.waitForTimeout(250);
    const s4ImgWidth = await page
      .locator('img[alt="Frontier Runtime Live IPS Visualization Engine"]')
      .evaluate((img: HTMLImageElement) => img.naturalWidth);
    expect(s4ImgWidth).toBeGreaterThan(500);
    await page.screenshot({ path: path.join(DECK_PREVIEW_DIR, "deck-slide4.png") });

    await page.locator('[aria-label="Go to slide 5"]').click();
    await expect(page.getByText("Drop 3 lines into your seller API")).toBeVisible();
    await page.waitForTimeout(250);
    const s5ImgWidth = await page
      .locator('img[alt="Live Seller SDK Integration Screen"]')
      .evaluate((img: HTMLImageElement) => img.naturalWidth);
    expect(s5ImgWidth).toBeGreaterThan(500);
    await page.screenshot({ path: path.join(DECK_PREVIEW_DIR, "deck-slide5.png") });

    // Jump to FINAL Slide (Slide 8): Next button MUST be hidden; Restart Deck & Print visible and functional!
    await page.locator('[aria-label="Go to slide 8"]').click();
    await expect(page.getByText("Land in 5 minutes with the SDK.")).toBeVisible();
    await expect(page.locator("#btnNext")).toBeHidden();
    await expect(page.locator("#btnRestart")).toBeVisible();
    await expect(page.locator("#btnPrint")).toBeVisible();
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(DECK_PREVIEW_DIR, "deck-slide8.png") });

    // Click Restart Deck -> returns cleanly to Slide 1!
    await page.locator("#btnRestart").click();
    await expect(page.getByText("Visibility & Margin Control")).toBeVisible();
    await expect(page.locator("#btnPrev")).toBeDisabled();
    await expect(page.locator("#btnNext")).toBeVisible();
  } finally {
    if (storefront) {
      await new Promise<void>((resolve) => storefront!.server.close(() => resolve()));
    }
    frontierProc.kill("SIGTERM");
    collectorProc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
});
