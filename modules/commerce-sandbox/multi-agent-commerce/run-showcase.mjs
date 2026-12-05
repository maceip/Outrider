#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BuyerAgent, OutriderAdminClient } from "./buyer-agent.mjs";
import { createSellerCluster } from "./seller-agent.mjs";
import { runAcpFlow } from "./flows/acp-flow.mjs";
import { runA2aFlow } from "./flows/a2a-flow.mjs";
import { runUcpFlow } from "./flows/ucp-flow.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForUrl(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function resolveSilvectorBin() {
  const debugBin = path.join(REPO_ROOT, "target/debug/silvector");
  const releaseBin = path.join(REPO_ROOT, "target/release/silvector");
  if (existsSync(debugBin)) return debugBin;
  if (existsSync(releaseBin)) return releaseBin;
  throw new Error(
    `Outrider silvector binary not found at ${debugBin} or ${releaseBin}. Run 'cargo build -p proxyfor' first.`,
  );
}

async function startFrontierInstance() {
  const bin = resolveSilvectorBin();
  const port = await pickFreePort();
  const configDir = await mkdtemp(path.join(tmpdir(), "outrider-showcase-"));
  const nativeMacos = path.join(REPO_ROOT, "native/macos");
  const env = {
    ...process.env,
    OUTRIDER_CLEF_NO_FETCH: "1",
    ...(existsSync(nativeMacos)
      ? {
          DYLD_LIBRARY_PATH: process.env.DYLD_LIBRARY_PATH
            ? `${nativeMacos}:${process.env.DYLD_LIBRARY_PATH}`
            : nativeMacos,
        }
      : {}),
  };

  const proc = spawn(
    bin,
    [
      "--web",
      "--no-demo",
      "--no-open",
      "--probe-policy",
      "off",
      "-l",
      `127.0.0.1:${port}`,
      "--config-dir",
      configDir,
    ],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderrTail = "";
  proc.stderr?.on("data", (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });

  const frontierUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForUrl(`${frontierUrl}/__proxyfor__/commerce/status`);
  } catch (err) {
    proc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`${err.message}\n${stderrTail}`);
  }

  const adminToken = (await readFile(path.join(configDir, "outrider-admin-token"), "utf8")).trim();

  return {
    frontierUrl,
    adminToken,
    async close() {
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        proc.once("exit", resolve);
        setTimeout(resolve, 2000);
      });
      await rm(configDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function ensureShowcaseIpsRules(adminClient) {
  const state = await adminClient.getIpsState();
  const existingNames = new Set((state.rules ?? []).map((r) => r.name));

  const desiredRules = [
    {
      name: "Enforce $200 Checkout Margin Floor",
      source_scope: "any",
      host_pattern: "",
      path_prefix: "/checkout",
      agent_pattern: "",
      min_price_cents: 20000,
      action: "block",
      priority: 10,
      enabled: true,
    },
    {
      name: "Require Ed25519 Pass on A2A Below-List Acceptance",
      source_scope: "sdk",
      host_pattern: "",
      path_prefix: "/a2a",
      agent_pattern: "",
      min_price_cents: 23000,
      action: "require_pass",
      priority: 15,
      enabled: true,
    },
    {
      name: "Alert on Shopping Agents",
      source_scope: "any",
      host_pattern: "",
      path_prefix: "",
      agent_pattern: "Agent",
      min_price_cents: null,
      action: "alert",
      priority: 50,
      enabled: true,
    },
  ];

  const ensured = [];
  for (const rule of desiredRules) {
    if (!existingNames.has(rule.name)) {
      ensured.push(await adminClient.upsertIpsRule(rule));
    }
  }
  await adminClient.ensureBundle({
    bundleId: "seller-checkout",
    title: "Seller Checkout Pass",
    items: ["outrider_session_evidence"],
    rules: {},
  });
  return ensured;
}

export async function runShowcase({
  protocol = "all",
  frontierUrl = null,
  adminToken = null,
  wooUrl = "http://127.0.0.1:4200",
  seller1Url = null,
  seller2Url = null,
  persona = "openai",
  budgetCents = 30000,
  ensureRules = true,
} = {}) {
  const normalizedProto = String(protocol || "all").toLowerCase();
  if (!["all", "acp", "a2a", "ucp"].includes(normalizedProto)) {
    throw new Error(`Unsupported --protocol '${protocol}' (expected all, acp, a2a, or ucp)`);
  }

  let ownedFrontier = null;
  let activeFrontierUrl = frontierUrl ? frontierUrl.replace(/\/+$/, "") : null;
  let activeAdminToken = adminToken;

  if (!activeFrontierUrl) {
    ownedFrontier = await startFrontierInstance();
    activeFrontierUrl = ownedFrontier.frontierUrl;
    activeAdminToken = ownedFrontier.adminToken;
  }

  let cluster = null;
  try {
    const adminClient = new OutriderAdminClient({
      frontierUrl: activeFrontierUrl,
      adminToken: activeAdminToken,
    });
    if (ensureRules) {
      await ensureShowcaseIpsRules(adminClient);
    }

    cluster = await createSellerCluster({
      silvectorUrl: activeFrontierUrl,
      wooUrl,
      seller1Url,
      seller2Url,
      isolatedDb: true,
      failOpen: false,
    });

    const runProtocols =
      normalizedProto === "all" ? ["acp", "a2a", "ucp"] : [normalizedProto];

    const buyer = new BuyerAgent({
      persona,
      frontierProxyUrl: activeFrontierUrl,
      budgetCents,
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

    const results = {};
    if (runProtocols.includes("acp")) {
      results.acp = await runAcpFlow({
        buyer,
        seller1: cluster.seller1,
        seller2: cluster.seller2,
        adminClient,
      });
    }
    if (runProtocols.includes("a2a")) {
      results.a2a = await runA2aFlow({
        buyer,
        seller1: cluster.seller1,
        seller2: cluster.seller2,
        adminClient,
      });
    }
    if (runProtocols.includes("ucp")) {
      results.ucp = await runUcpFlow({
        buyer,
        seller1: cluster.seller1,
        seller2: cluster.seller2,
        adminClient,
      });
    }

    const [orders1, orders2, ipsState] = await Promise.all([
      cluster.seller1.orders(),
      cluster.seller2.orders(),
      adminClient.getIpsState(),
    ]);

    return {
      ok: true,
      protocol: normalizedProto,
      frontier_url: activeFrontierUrl,
      persona: buyer.persona,
      agent_family: buyer.agentFamily,
      sellers: [
        {
          seller_id: cluster.seller1.sellerId,
          seller_name: cluster.seller1.sellerName,
          mode: cluster.seller1.mode,
          url: cluster.seller1.url,
          orders_count: orders1.orders?.length ?? 0,
        },
        {
          seller_id: cluster.seller2.sellerId,
          seller_name: cluster.seller2.sellerName,
          mode: cluster.seller2.mode,
          url: cluster.seller2.url,
          orders_count: orders2.orders?.length ?? 0,
        },
      ],
      flows: results,
      ips_summary: {
        rules_count: ipsState.rules?.length ?? 0,
        stats: ipsState.stats ?? {},
        recent_event_ids: (ipsState.events ?? []).slice(0, 15).map((e) => ({
          event_id: e.event_id,
          source: e.source,
          protocol: e.protocol,
          path: e.path,
          verdict: e.verdict,
          price_cents: e.price_cents,
          pass_verified: e.pass_verified,
        })),
      },
    };
  } finally {
    if (cluster) {
      await cluster.close().catch(() => {});
    }
    if (ownedFrontier) {
      await ownedFrontier.close().catch(() => {});
    }
  }
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--protocol") out.protocol = argv[++i];
    else if (k === "--frontier-url") out.frontierUrl = argv[++i];
    else if (k === "--admin-token") out.adminToken = argv[++i];
    else if (k === "--woo-url") out.wooUrl = argv[++i];
    else if (k === "--seller1-url") out.seller1Url = argv[++i];
    else if (k === "--seller2-url") out.seller2Url = argv[++i];
    else if (k === "--persona") out.persona = argv[++i];
    else if (k === "--budget-cents") out.budgetCents = Number(argv[++i]);
    else if (k === "--no-ensure-rules") out.ensureRules = false;
    else if (k === "--json") out.jsonOnly = true;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseCliArgs(process.argv.slice(2));
  const summary = await runShowcase(args);
  console.log(JSON.stringify(summary, null, 2));
}
