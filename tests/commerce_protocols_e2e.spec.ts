import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BuyerAgent,
  OutriderAdminClient,
} from "../modules/commerce-sandbox/multi-agent-commerce/buyer-agent.mjs";
import { runA2aFlow } from "../modules/commerce-sandbox/multi-agent-commerce/flows/a2a-flow.mjs";
import { runAcpFlow } from "../modules/commerce-sandbox/multi-agent-commerce/flows/acp-flow.mjs";
import { runUcpFlow } from "../modules/commerce-sandbox/multi-agent-commerce/flows/ucp-flow.mjs";
import { ensureShowcaseIpsRules } from "../modules/commerce-sandbox/multi-agent-commerce/run-showcase.mjs";
import { createSellerCluster } from "../modules/commerce-sandbox/multi-agent-commerce/seller-agent.mjs";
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

async function waitForUrl(url: string, getStderr?: () => string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const errTail = getStderr ? `\nFrontier stderr:\n${getStderr()}` : "";
  throw new Error(`Endpoint did not become ready: ${url}${errTail}`);
}

test("Multi-agent buyer-seller ACP, A2A, and UCP commerce flows execute end-to-end against live WooCommerce & SQLite sellers with Outrider IPS enforcement", async ({
  page,
}) => {
  const woo = await startWooCommerceStack();
  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-protocols-e2e-"));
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

  let cluster: Awaited<ReturnType<typeof createSellerCluster>> | null = null;
  try {
    await waitForUrl(
      `http://127.0.0.1:${frontierPort}/__proxyfor__/commerce/status`,
      () => frontierStderr,
    );

    const adminToken = (
      await readFile(path.join(configDir, "outrider-admin-token"), "utf8")
    ).trim();

    const adminClient = new OutriderAdminClient({
      frontierUrl: proxyUrl,
      adminToken,
    });
    await ensureShowcaseIpsRules(adminClient);

    cluster = await createSellerCluster({
      silvectorUrl: proxyUrl,
      wooUrl: woo.url,
      isolatedDb: true,
      failOpen: false,
    });

    const buyer = new BuyerAgent({
      persona: "openai",
      frontierProxyUrl: proxyUrl,
      budgetCents: 30000,
      onObtainPass: async ({ buyer: b }) => {
        const issued = await adminClient.issueReceipt({
          subject: b.agentFamily,
          bundleId: "seller-checkout",
          maxCalls: 10,
          ttlSeconds: 3600,
        });
        return issued.token;
      },
    });

    // 1. ACP Multi-Seller Flow
    const acpResult = await runAcpFlow({
      buyer,
      seller1: cluster.seller1,
      seller2: cluster.seller2,
      adminClient,
    });
    expect(acpResult.blocked_probe.http_status).toBe(403);
    expect(acpResult.blocked_probe.ips_verdict).toBe("BLOCK");
    expect(Number(acpResult.selected_winner.order_id)).toBeGreaterThan(0);
    expect(Number(acpResult.woocommerce_verified_order.woo_order_id)).toBeGreaterThan(0);

    // 2. A2A Multi-Turn Negotiation + SSE + 402 PASS_REQUIRED + Ed25519 X-Silvector-Pass Flow
    const a2aResult = await runA2aFlow({
      buyer,
      seller1: cluster.seller1,
      seller2: cluster.seller2,
      adminClient,
    });
    expect(a2aResult.counter_offers.length).toBe(2);
    for (const offer of a2aResult.counter_offers) {
      expect(offer.state).toBe("INPUT_REQUIRED");
      expect(offer.quoted_cents).toBeGreaterThanOrEqual(20000);
    }
    expect(a2aResult.sse_stream.frame_count).toBeGreaterThanOrEqual(2);
    expect(a2aResult.sse_stream.states[0]).toBe("WORKING");
    expect(a2aResult.pass_challenge.http_status).toBe(402);
    expect(a2aResult.pass_challenge.ips_verdict).toBe("PASS_REQUIRED");
    expect(a2aResult.completed_order.state).toBe("COMPLETED");
    expect(Number(a2aResult.completed_order.order_id)).toBeGreaterThan(0);

    // 2b. Regression: Terminal A2A tasks (COMPLETED & CANCELED) must reject mutations (-32000 / 409) without duplicating orders
    const completedSeller =
      a2aResult.completed_order.seller_id === cluster.seller1.sellerId
        ? cluster.seller1
        : cluster.seller2;
    const completedTaskId = a2aResult.completed_order.task_id;
    const ordersBeforeTerminalProbe = (await completedSeller.orders()).orders.length;

    for (const action of ["counter_offer", "request_quote"] as const) {
      const mutateCompleted = await buyer.requestJson(`${completedSeller.url}/a2a`, {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          id: `term-completed-${action}`,
          method: "message/send",
          params: {
            message: {
              role: "user",
              parts: [
                {
                  kind: "data",
                  data: {
                    action,
                    task_id: completedTaskId,
                    sku: "PRO-ANC-900",
                    bid_cents: 22000,
                  },
                },
              ],
            },
          },
        },
        autoRetryPass: false,
      });
      expect(mutateCompleted.status).toBe(200);
      expect(mutateCompleted.json?.error?.code).toBe(-32000);
      expect(mutateCompleted.json?.error?.data?.code).toBe("task_already_completed");
      expect(mutateCompleted.json?.error?.data?.status).toBe(409);
    }

    const verifyCompletedState = await buyer.requestJson(`${completedSeller.url}/a2a`, {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: "term-completed-get",
        method: "tasks/get",
        params: { id: completedTaskId },
      },
      autoRetryPass: false,
    });
    expect(verifyCompletedState.json?.result?.status?.state).toBe("COMPLETED");
    expect(verifyCompletedState.json?.result?.metadata?.order_id).toBe(
      a2aResult.completed_order.order_id,
    );
    expect((await completedSeller.orders()).orders.length).toBe(ordersBeforeTerminalProbe);

    // Separately create and cancel an A2A task, then verify CANCELED terminal-state rejection
    const quoteToCancel = await buyer.requestJson(`${completedSeller.url}/a2a`, {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: "term-cancel-create",
        method: "message/send",
        params: {
          message: {
            role: "user",
            parts: [
              {
                kind: "data",
                data: {
                  action: "request_quote",
                  sku: "PRO-ANC-900",
                  quantity: 1,
                  bid_cents: 16500,
                },
              },
            ],
          },
        },
      },
      autoRetryPass: false,
    });
    const canceledTaskId = quoteToCancel.json?.result?.id;
    expect(typeof canceledTaskId).toBe("string");

    const cancelRes = await buyer.requestJson(`${completedSeller.url}/a2a`, {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: "term-cancel-exec",
        method: "tasks/cancel",
        params: { id: canceledTaskId },
      },
      autoRetryPass: false,
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.json?.result?.status?.state).toBe("CANCELED");

    for (const action of ["counter_offer", "request_quote"] as const) {
      const mutateCanceled = await buyer.requestJson(`${completedSeller.url}/a2a`, {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          id: `term-canceled-${action}`,
          method: "message/send",
          params: {
            message: {
              role: "user",
              parts: [
                {
                  kind: "data",
                  data: {
                    action,
                    task_id: canceledTaskId,
                    sku: "PRO-ANC-900",
                    bid_cents: 22000,
                  },
                },
              ],
            },
          },
        },
        autoRetryPass: false,
      });
      expect(mutateCanceled.status).toBe(200);
      expect(mutateCanceled.json?.error?.code).toBe(-32000);
      expect(mutateCanceled.json?.error?.data?.code).toBe("task_canceled");
      expect(mutateCanceled.json?.error?.data?.status).toBe(409);
    }

    const verifyCanceledState = await buyer.requestJson(`${completedSeller.url}/a2a`, {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: "term-canceled-get",
        method: "tasks/get",
        params: { id: canceledTaskId },
      },
      autoRetryPass: false,
    });
    expect(verifyCanceledState.json?.result?.status?.state).toBe("CANCELED");
    expect((await completedSeller.orders()).orders.length).toBe(ordersBeforeTerminalProbe);

    // 3. UCP Capability Negotiation + Discount IPS Enforcement + AP2 Mandate Flow
    const ucpResult = await runUcpFlow({
      buyer,
      seller1: cluster.seller1,
      seller2: cluster.seller2,
      adminClient,
    });
    expect(ucpResult.blocked_discounts.length).toBe(2);
    for (const blocked of ucpResult.blocked_discounts) {
      expect(blocked.http_status).toBe(403);
      expect(blocked.ips_verdict).toBe("BLOCK");
    }
    expect(ucpResult.completed_orders.length).toBe(2);
    for (const ord of ucpResult.completed_orders) {
      expect(Number(ord.order_id)).toBeGreaterThan(0);
    }

    // Verify real persisted orders exist on both Seller 1 (WooCommerce) and Seller 2 (SQLite)
    const [s1Orders, s2Orders] = await Promise.all([
      cluster.seller1.orders(),
      cluster.seller2.orders(),
    ]);
    expect(s1Orders.orders.length).toBeGreaterThanOrEqual(2);
    expect(s2Orders.orders.length).toBeGreaterThanOrEqual(3);
    expect(
      s1Orders.orders.some(
        (o: { woo_order_id?: number; order_id?: number }) => Number(o.woo_order_id ?? 0) > 0,
      ),
    ).toBe(true);

    // Verify Outrider IPS backend recorded ALLOW, BLOCK, and PASS_REQUIRED across ACP, A2A, and UCP
    const ipsState = await adminClient.getIpsState();
    const events: Array<{
      verdict: string;
      path: string;
      price_cents: number | null;
      pass_verified: boolean;
    }> = ipsState.events ?? [];
    expect(
      events.some((e) => e.path.includes("/checkout_sessions") && e.verdict === "BLOCK"),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.path.includes("/checkout_sessions") &&
          (e.verdict === "ALLOW" || e.verdict === "ALERT"),
      ),
    ).toBe(true);
    expect(events.some((e) => e.path.includes("/a2a") && e.verdict === "PASS_REQUIRED")).toBe(true);
    expect(
      events.some((e) => e.path.includes("/a2a") && e.verdict === "ALLOW" && e.pass_verified),
    ).toBe(true);
    expect(events.some((e) => e.path.includes("/ucp/") && e.verdict === "BLOCK")).toBe(true);
    expect(
      events.some(
        (e) => e.path.includes("/ucp/") && (e.verdict === "ALLOW" || e.verdict === "ALERT"),
      ),
    ).toBe(true);

    // 4. Open Outrider Live IPS Console and verify real ACP, A2A, and UCP events render in the UI
    page.setDefaultTimeout(10_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/__proxyfor__/`, { waitUntil: "domcontentloaded" });
    await page.evaluate((tok) => {
      sessionStorage.setItem("conduit_admin_token", tok);
    }, adminToken);
    await page.reload({ waitUntil: "domcontentloaded" });

    await expect(page.getByTestId("ips-desktop-workbench")).toBeVisible();
    const grid = page.getByRole("grid", { name: "Live IPS packet and SDK flow stream" });
    await expect(grid).toBeVisible();

    const searchInput = page.getByPlaceholder("Filter host, agent, rule...");

    // ACP events: BLOCK ($149.40) and ALERT/ALLOW ($203.15 / $249.00)
    await searchInput.fill("/checkout_sessions");
    await expect(grid.getByText("BLOCK", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
    await expect(grid.getByText(/ALLOW|ALERT/).first()).toBeVisible();
    await expect(grid.getByText("$149.40").first()).toBeVisible();
    await expect(grid.getByText("$203.15").first()).toBeVisible();

    // A2A events: PASS REQ (402 PASS_REQUIRED) and ALLOW (with X-Silvector-Pass)
    await searchInput.fill("/a2a");
    await expect(grid.getByText("PASS REQ", { exact: true }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(grid.getByText("ALLOW", { exact: true }).first()).toBeVisible();

    // UCP events: BLOCK ($155.35 DEEP35 / $149.40 AGENT40) and ALERT/ALLOW
    await searchInput.fill("/ucp/");
    await expect(grid.getByText("BLOCK", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
    await expect(grid.getByText(/ALLOW|ALERT/).first()).toBeVisible();
    await expect(grid.getByText("$155.35").first()).toBeVisible();

    await searchInput.fill("");
    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter((e) => !e.includes("favicon"))).toEqual([]);
  } finally {
    if (cluster) {
      await cluster.close().catch(() => {});
    }
    frontierProc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
});
