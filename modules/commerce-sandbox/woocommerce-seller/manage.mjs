#!/usr/bin/env node
/**
 * Lifecycle manager for the real WordPress + WooCommerce Docker Compose stack.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

const WOO_DIR = import.meta.dirname;
const COMPOSE_FILE = path.join(WOO_DIR, "docker-compose.yml");
export const DEFAULT_WOO_URL = process.env.WC_URL ?? "http://127.0.0.1:4200";

export async function startWooCommerceStack({ waitMs = 240_000 } = {}) {
  try {
    return await waitForWooCommerceReady({ url: DEFAULT_WOO_URL, waitMs: 2500 });
  } catch {
    execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "up", "-d"], {
      cwd: WOO_DIR,
      stdio: "inherit",
    });
    return waitForWooCommerceReady({ url: DEFAULT_WOO_URL, waitMs });
  }
}

export function stopWooCommerceStack() {
  execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "down"], {
    cwd: WOO_DIR,
    stdio: "inherit",
  });
}

export async function waitForWooCommerceReady({
  url = DEFAULT_WOO_URL,
  waitMs = 240_000,
} = {}) {
  const deadline = Date.now() + waitMs;
  const rootUrl = url.replace(/\/+$/, "");

  while (Date.now() < deadline) {
    try {
      // Check both Store API products (proves WooCommerce plugin + permalinks active)
      // and setup marker inside container
      const readyCheck = execFileSync(
        "docker",
        ["exec", "silvector-woo-web", "test", "-f", "/var/www/html/.silvector-woo-ready"],
        { stdio: "ignore" },
      );
      void readyCheck;

      const res = await fetch(`${rootUrl}/wp-json/wc/store/v1/products`, {
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const items = await res.json();
        if (Array.isArray(items) && items.length >= 4) {
          return { url: rootUrl, products: items };
        }
      }
    } catch {
      // still booting or provisioning plugins
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out waiting for real WooCommerce stack at ${rootUrl}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2] ?? "up";
  if (cmd === "down") {
    stopWooCommerceStack();
  } else {
    const info = await startWooCommerceStack();
    console.log(`[woocommerce-seller] Ready at ${info.url} (${info.products.length} products loaded)`);
  }
}
