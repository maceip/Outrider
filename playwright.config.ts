import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: [
    "ips_live_console.spec.ts",
    "inspector_and_omni.spec.ts",
    "commerce_sandbox.spec.ts",
    "commerce_protocols_e2e.spec.ts",
    "mcp_generative_ui.spec.ts",
  ],
  timeout: 120_000,
  workers: 1,
  use: {
    viewport: { width: 1500, height: 960 },
    headless: true,
    ignoreHTTPSErrors: true,
    permissions: ["clipboard-read", "clipboard-write"],
  },
  reporter: "list",
});
