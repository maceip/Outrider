import { expect, test } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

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

function sendViaProxy(
  proxyPort: number,
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<number> {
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
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("Simplified Live IPS stays default while Traffic, MCP Inspector, and Omni-Pane work live", async ({
  page,
}) => {
  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-views-e2e-"));
  const port = await pickFreePort();
  const baseUrl = `http://localhost:${port}`;
  const nativeMacos = path.join(ROOT, "native/macos");

  const proc: ChildProcess = spawn(
    FRONTIER_BIN,
    [
      "--web",
      "--no-demo",
      "--no-open",
      "-l",
      `127.0.0.1:${port}`,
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

  // Real local origin so Traffic Monitor captures genuine HTTP proxy wire traffic
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url, agent: req.headers["user-agent"] ?? null }));
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const originPort = (origin.address() as net.AddressInfo).port;

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    await waitForUrl(`http://127.0.0.1:${port}/__proxyfor__/commerce/status`);

    const statusCode = await sendViaProxy(
      port,
      `http://127.0.0.1:${originPort}/products/widget-42`,
      { "user-agent": "ChatGPT-User/1.0" },
    );
    expect(statusCode).toBe(200);

    const adminToken = (
      await readFile(path.join(configDir, "outrider-admin-token"), "utf8")
    ).trim();

    page.setDefaultTimeout(10_000);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Seed sessionStorage auth token identically to bootstrap exchange
    await page.goto(`${baseUrl}/__proxyfor__/`, { waitUntil: "domcontentloaded" });
    await page.evaluate((tok) => {
      sessionStorage.setItem("conduit_admin_token", tok);
    }, adminToken);
    await page.reload({ waitUntil: "domcontentloaded" });

    // 1. Simplified Live IPS view must be the default `/` screen
    await expect(page.getByTestId("ips-desktop-workbench")).toBeVisible();
    await expect(page.getByRole("button", { name: "Traffic" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Inspector" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Omni-Pane" })).toBeVisible();

    // 2. Navigate to Wireshark-style Traffic Monitor (`/traffic`)
    await page.getByRole("button", { name: "Traffic" }).click();
    await expect(page).toHaveURL(/\/__proxyfor__\/traffic\/?$/);
    const trafficGrid = page.getByRole("grid", { name: "Live packet stream" });
    await expect(trafficGrid).toBeVisible();
    await expect(trafficGrid.getByText(/widget-42/).first()).toBeVisible({ timeout: 10_000 });
    await trafficGrid.getByText(/widget-42/).first().click();
    await expect(page.getByText("ChatGPT-User/1.0").first()).toBeVisible();

    // 3. Navigate to HeroUI Pro 2-pane MCP Inspector (`/inspector`) and connect to real /mcp
    await page.getByRole("button", { name: "Inspector" }).click();
    await expect(page).toHaveURL(/\/__proxyfor__\/inspector\/?$/);
    await expect(page.getByRole("button", { name: "Connect" })).toBeVisible();
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole("tablist", { name: "MCP Inspector Explorer" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();

    // 4. Navigate to Omni-Pane (`CommerceInterceptorView` at `/omni`)
    await page.getByRole("button", { name: "Omni-Pane" }).click();
    await expect(page).toHaveURL(/\/__proxyfor__\/omni\/?$/);
    await expect(
      page.getByRole("heading", { name: "Agentic Commerce Control Plane" }),
    ).toBeVisible();
    const omniTabs = page.getByRole("radiogroup", { name: "Investigation view" });
    await expect(omniTabs).toBeVisible();
    await omniTabs.getByText("Wire", { exact: true }).click();
    await expect(page.getByText(/widget-42/).first()).toBeVisible({ timeout: 10_000 });
    await omniTabs.getByText("Passes", { exact: true }).click();
    await expect(page.getByRole("button", { name: /Issue Pass/ }).first()).toBeVisible();

    // 5. Return cleanly to simplified Live IPS default
    await page.getByRole("button", { name: "Live IPS" }).click();
    await expect(page).toHaveURL(/\/__proxyfor__\/?$/);
    await expect(page.getByTestId("ips-desktop-workbench")).toBeVisible();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter((e) => !e.includes("favicon"))).toEqual([]);
  } finally {
    origin.close();
    proc.kill("SIGTERM");
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Native macOS WKWebView window launches in --desktop mode and exits cleanly", async () => {
  test.skip(process.platform !== "darwin", "macOS Cocoa/WKWebView window test runs on darwin");

  const configDir = await mkdtemp(path.join(tmpdir(), "silvector-window-e2e-"));
  const port = await pickFreePort();
  const nativeMacos = path.join(ROOT, "native/macos");

  const proc: ChildProcess = spawn(
    FRONTIER_BIN,
    [
      "--desktop",
      "--no-demo",
      "-l",
      `127.0.0.1:${port}`,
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

  try {
    await waitForUrl(`http://127.0.0.1:${port}/__proxyfor__/`);
    expect(proc.pid).toBeTruthy();

    // Query Quartz for an actual on-screen NSWindow belonging to silvector's PID
    let foundWindow = false;
    for (let i = 0; i < 40; i++) {
      const swiftOut = execFileSync(
        "swift",
        [
          "-e",
          `import CoreGraphics
let pid = ${proc.pid}
let list = (CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]]) ?? []
let hits = list.filter { ($0[kCGWindowOwnerPID as String] as? Int) == pid && (($0[kCGWindowBounds as String] as? [String: Any])?["Width"] as? Double ?? 0) >= 800 }
print(hits.count)`,
        ],
        { encoding: "utf8" },
      ).trim();
      if (Number(swiftOut) > 0) {
        foundWindow = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(foundWindow).toBe(true);

    const exitPromise = new Promise<number | null>((resolve) => {
      proc.once("exit", (code) => resolve(code));
    });
    proc.kill("SIGTERM");
    const exitCode = await exitPromise;
    expect(exitCode).toBe(0);
  } finally {
    if (!proc.killed && proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
});
