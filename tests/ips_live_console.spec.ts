import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
const DEBUG_BIN = path.join(ROOT, "target/debug/silvector");
const SHOT_DIR = path.join(ROOT, "docs/validation/ips-live-e2e");

async function pickFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const assigned = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return assigned;
}

async function waitForReady(baseUrl: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(`${baseUrl}/__proxyfor__/commerce/status`);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Outrider did not become ready at ${baseUrl}`);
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

test("Live IPS Console + Shape 1 VPC Proxy + Shape 2 Marketplace Seller SDK E2E", async ({
  page,
}) => {
  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-ips-e2e-"));
  const port = await pickFreePort();
  const baseUrl = `http://localhost:${port}`;
  const nativeMacos = path.join(ROOT, "native/macos");

  const proc: ChildProcess = spawn(
    DEBUG_BIN,
    ["--web", "--no-demo", "--no-open", "-l", `127.0.0.1:${port}`, "--config-dir", configDir],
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

  let storefront: { server: http.Server; port: number; url: string } | null = null;
  try {
    await waitForReady(`http://127.0.0.1:${port}`);
    const adminToken = (
      await readFile(path.join(configDir, "outrider-admin-token"), "utf8")
    ).trim();

    page.setDefaultTimeout(8_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/__proxyfor__/`, { waitUntil: "domcontentloaded" });

    // 1. Verify empty live IPS state (zero synthetic/scripted rows & zero Outrider branding!)
    await expect(page.getByText("Listening for Real Network & SDK Traffic")).toBeVisible();
    await expect(page.getByText("audioshop", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Outrider", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Silvector", { exact: true }).first()).toBeVisible();

    const ipsTabs = page.locator('[aria-label="IPS console view"]');

    // 2. Open Rules tab, create real $200 Margin Floor rule, toggle it off/on, verify SQLite state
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

    const ipsStateBefore = await (
      await fetch(`${baseUrl}/__proxyfor__/commerce/ips/state`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(ipsStateBefore.rules.length).toBe(1);
    expect(ipsStateBefore.rules[0].enabled).toBe(true);

    // 3. Fire REAL TCP traffic across Shape 1 (Proxy) & Shape 2 (Seller SDK storefront)
    process.env.SILVECTOR_URL = `http://127.0.0.1:${port}`;
    // Re-import dynamically or run against explicit collector using custom storefront middleware
    const { createSilvectorSellerMiddleware } = await import(
      "../sdk/typescript/dist/index.js"
    );
    const mw = createSilvectorSellerMiddleware({
      collectorUrl: `http://127.0.0.1:${port}`,
      sellerId: "meridian-marketplace.shop",
      mode: "enforce",
      extractPriceCents: (req) => {
        const u = new URL(req.url ?? "/", "http://meridian-marketplace.shop");
        const raw = u.searchParams.get("offer_cents");
        return raw ? Number(raw) : null;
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

    // Shape 1: Real HTTP request through Outrider's forward proxy
    const proxied = await sendViaProxy(port, `${storefront.url}/api/catalog`, {
      "user-agent": "PerplexityBot/1.0",
    });
    expect(proxied.status).toBe(200);
    expect(proxied.ipsHeader).toBe("ALLOW");

    // Shape 2: Below-floor $149 checkout hitting SDK storefront -> real 403 BLOCK
    const blockedSdk = await fetch(`${storefront.url}/api/checkout?offer_cents=14900`, {
      headers: { "user-agent": "ClaudeBot/1.0" },
    });
    expect(blockedSdk.status).toBe(403);
    expect(blockedSdk.headers.get("x-silvector-ips")).toBe("BLOCK");

    // Shape 2: Above-floor $249 checkout hitting SDK storefront -> real 200 ALLOW
    const allowedSdk = await fetch(`${storefront.url}/api/checkout?offer_cents=24900`, {
      headers: { "user-agent": "ChatGPT-User/1.0" },
    });
    expect(allowedSdk.status).toBe(200);
    expect(allowedSdk.headers.get("x-silvector-ips")).toBe("ALLOW");

    // 4. Switch back to Live IPS tab and assert real flows + dissector + 1-click Block Agent
    await ipsTabs.getByText("Live IPS", { exact: true }).click();
    await expect(page.getByText("Anthropic Claude Agent").first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("OpenAI Shopping Agent").first()).toBeVisible();
    await expect(page.getByText("Perplexity Agent").first()).toBeVisible();

    await page.screenshot({ path: path.join(SHOT_DIR, "ips-live-stream.png") });

    // Click the Perplexity row and click "Block Agent" right from the dissector!
    await page.getByText("Perplexity Agent").first().click();
    await page.getByRole("button", { name: "Block Agent" }).click();
    await expect(page.getByText(/Rule active: Block Perplexity Agent/)).toBeVisible();

    // Verify Perplexity is now REALLY blocked on the proxy wire with HTTP 403!
    const blockedProxy = await sendViaProxy(port, `${storefront.url}/api/catalog`, {
      "user-agent": "PerplexityBot/1.0",
    });
    expect(blockedProxy.status).toBe(403);
    expect(blockedProxy.ipsHeader).toBe("BLOCK");

    // Verify Seller SDK, Raw Wire, and Passes tabs render cleanly
    await ipsTabs.getByText("Seller SDK", { exact: true }).click();
    await expect(page.getByText("Marketplace Seller SDK Collector")).toBeVisible();
    await ipsTabs.getByText(/^Raw Wire/).click();
    await expect(page.getByText(/api\/catalog/).first()).toBeVisible();
    await ipsTabs.getByText("Passes", { exact: true }).click();
    await expect(page.getByRole("button", { name: /Issue Pass/ }).first()).toBeVisible();

    // 5. Also render and capture Slide 1 & Slide 3 of the Mukesh 3 PM presentation deck
    const deckUrl = pathToFileURL(
      path.join(ROOT, "docs/presentations/2026-11-30-mukesh-jam-session.html"),
    ).href;
    await page.goto(deckUrl, { waitUntil: "load" });
    await expect(page.getByText("Visibility & Margin Control")).toBeVisible();
    await expect(page.getByText("Outrider", { exact: false })).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOT_DIR, "mukesh-deck-slide1.png") });
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(page.getByText("The Silvector MCP Gateway")).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, "mukesh-deck-slide3.png") });
  } finally {
    if (storefront) {
      await new Promise<void>((resolve) => storefront!.server.close(() => resolve()));
    }
    proc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
});
