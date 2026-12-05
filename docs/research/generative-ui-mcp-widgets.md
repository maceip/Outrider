# Generative UI & Server-Pushed MCP Widgets for Agentic Commerce

**Project:** Outrider / Silvector Agentic Commerce Showcase  
**Scope:** Requirement `R3` — Client capabilities for server-pushed generative UI (OpenAI Apps SDK / ChatGPT embedded widgets, MCP Apps `SEP-1865`, `mcp-ui`, Claude, VS Code, Goose, Outrider Inspector), feasibility assessment for Outrider's `CommerceGateway` (`/mcp`), and security/intermediation architecture.  
**Status:** Verified against live protocol specifications and `/Users/mac/Outrider` codebase (`rust-sdk-main`, `deployments/frontier/`).

---

## 1. Executive Summary & Core Determination

**Can Outrider's MCP server (`CommerceGateway` on `/mcp`) push interactive commerce UI components to MCP clients?**

**Yes — directly, natively, and in a dual-compatible format.**

Codebase verification of `rust-sdk-main` (`rmcp`) and `deployments/frontier/runtime/src/mcp_gateway/` confirms that Outrider's underlying MCP SDK **already models every protocol primitive required** by both the open **MCP Apps standard (`SEP-1865` / `io.modelcontextprotocol/ui`)** and **OpenAI's Apps SDK (`openai/outputTemplate` / `text/html+skybridge`)**:
- `ServerCapabilities.extensions` (`ExtensionCapabilities` in `rust-sdk-main/crates/rmcp/src/model/capabilities.rs`) explicitly supports `"io.modelcontextprotocol/ui"`.
- `Tool.meta`, `Resource.meta`, and `ResourceContents.meta` carry arbitrary JSON `_meta` objects (`_meta.ui.resourceUri`, `_meta.ui.csp`, `_meta["openai/outputTemplate"]`, `_meta["openai/widgetAccessible"]`).
- `CallToolResult.structured_content` (`rust-sdk-main/crates/rmcp/src/model/content.rs`) delivers typed JSON payloads alongside human-readable `content` blocks, providing deterministic widget hydration *and* automatic graceful degradation for text-only/headless agents.

By serving a dual-bridge HTML/JS widget bundle under `ui://silvector/...` and routing widget-initiated `tools/call` actions back through `/mcp`, Outrider turns generative UI from a passive display surface into an **IPS-enforced, Ed25519-receipted commerce execution plane**.

---

## 2. Generative UI Paradigms for Seller-to-Buyer Commerce

When a seller renders commerce components (SKU selectors, live shipping/tax calculators, coupon inputs, checkout confirmations) inside a buyer's AI client, three architectural patterns exist:

1. **Text / Markdown + Client Guessing (Legacy MCP):** The server returns text or raw JSON; the host LLM summarizes or renders generic markdown tables. High token overhead, prone to price/SKU hallucination, and unable to enforce deterministic checkout forms.
2. **LLM-Synthesized Ephemeral UI:** The buyer's model generates React/HTML code on the fly from tool output. Useful for exploratory charts, but **unsafe for commerce**: sellers lose control over legal disclosures, authoritative price formatting, coupon validation, and payment handoffs.
3. **Server-Pushed Sandboxed Widgets (MCP Apps `SEP-1865` & OpenAI Apps SDK):** The **seller / MCP server** authors and serves self-contained HTML/CSS/JS bundles via `ui://` MCP resources, bound declaratively to tool descriptors via `_meta`. The **host client** mounts the bundle in a sandboxed `<iframe>`, hydrates it with live `structuredContent`, and proxies user interactions (`tools/call`) back to the server.

Pattern #3 gives sellers deterministic brand and pricing fidelity while preserving host security boundaries and Outrider policy visibility.

---

## 3. Protocol Specifications & Runtime Bridges

### 3.1 MCP Apps Extension (`SEP-1865` / `io.modelcontextprotocol/ui`)

Standardized across Anthropic, OpenAI, and the `mcp-ui` maintainers (`@modelcontextprotocol/ext-apps`), **SEP-1865** formalizes interactive UI inside MCP:

1. **Capability Negotiation (`initialize`):**
   - Client and server advertise support in `capabilities.extensions`:
     ```json
     {
       "extensions": {
         "io.modelcontextprotocol/ui": {
           "mimeTypes": ["text/html;profile=mcp-app"]
         }
       }
     }
     ```
2. **Tool-to-Widget Binding (`tools/list`):**
   - Tools declare `_meta.ui.resourceUri` pointing to a `ui://` resource (e.g., `"ui://silvector/commerce-checkout.html"`), plus optional `_meta.ui.visibility` (`["model", "app"]`) and `_meta.ui.csp` allowlists.
3. **Widget Bundle Retrieval (`resources/read`):**
   - Server returns `TextResourceContents` with `mimeType: "text/html;profile=mcp-app"` and self-contained HTML/CSS/JS.
4. **Host-Guest `window.postMessage` JSON-RPC 2.0 Lifecycle:**
   - Host mounts the HTML inside `<iframe sandbox="allow-scripts">` (isolated from parent DOM/cookies/localStorage).
   - **Guest -> Host Request (`ui/initialize`):** Widget initiates handshake (e.g., `protocolVersion: "2026-01-26"`), receiving host theme/context/capabilities.
   - **Host -> Guest Notifications:**
     - `ui/notifications/tool-input`: Delivers initial tool arguments.
     - `ui/notifications/tool-result`: Delivers the full `CallToolResult` (`content`, `structuredContent`, `isError`) whenever the initial or subsequent tool completes.
   - **Guest -> Host Requests (`tools/call`):** Clicking a button inside the widget (e.g., applying a coupon or completing checkout) sends a JSON-RPC `tools/call` request over `postMessage`. The host validates/proxies the call to the MCP server and returns the live result to the widget.

### 3.2 OpenAI Apps SDK (ChatGPT Desktop & Web Embedded Widgets)

OpenAI's Apps SDK (originally introduced for ChatGPT Desktop & Web embedded widgets, now converging with SEP-1865) binds MCP tools to interactive iframe views via Skybridge metadata and an injected `window.openai` runtime bridge:

- **Tool & Resource Metadata:**
  - Tool `_meta["openai/outputTemplate"] = "ui://silvector/commerce-checkout-skybridge.html"`
  - Tool `_meta["openai/widgetAccessible"] = true` (allows widget-initiated `callTool` invocations)
  - Optional `_meta["openai/toolInvocation/invoking"]` / `invoked` status strings and `_meta["openai/widgetCSP"]`.
  - Resource `mimeType: "text/html+skybridge"`.
- **Injected `window.openai` API Surface:**
  - `window.openai.toolInput` — Initial arguments passed to the tool.
  - `window.openai.toolOutput` — `structuredContent` JSON payload returned by the tool.
  - `window.openai.widgetState` & `window.openai.setWidgetState(state)` — Persists UI state across conversation turns and exposes widget state snapshots back to the model.
  - `window.openai.callTool(name, args)` — Invokes server MCP tools directly from widget UI events (returning a Promise with updated `structuredContent`).
  - `window.openai.sendFollowUpMessage({ prompt, scrollToBottom })` — Injects a user/widget follow-up turn into the ChatGPT conversation.
  - `window.openai.requestCheckout(...)` — Triggers ChatGPT's host-managed native checkout/SPT confirmation sheet.
  - `window.openai.theme` / `displayMode` / `locale` & `openai:set_globals` event — Synchronizes host dark/light themes and inline/fullscreen layout transitions.

### 3.3 Legacy `mcp-ui` & Convergence

The community **`mcp-ui`** project (created by Ido Salomon and Liad Yosef) pioneered `ui://` resources and sandboxed iframe `postMessage` actions for MCP tools. OpenAI, Anthropic, and the `mcp-ui` authors merged those patterns into **SEP-1865** (`io.modelcontextprotocol/ui`) and `@modelcontextprotocol/ext-apps`. Supporting SEP-1865 alongside OpenAI's `_meta["openai/outputTemplate"]` / `window.openai` bindings ensures broad compatibility across both modern and legacy hosts.

---

## 4. Client Capability Comparison Matrix

| MCP Host / Client | Protocol / Extension Support | Rendering Mechanism | Widget-to-Server Action Support | Outrider Compatibility Strategy |
| :--- | :--- | :--- | :--- | :--- |
| **ChatGPT Desktop & Web** (OpenAI) | Apps SDK (`openai/outputTemplate`, `text/html+skybridge`, `window.openai`) + modern MCP Apps (`SEP-1865`) | Sandboxed iframe (`window.openai` injected + Skybridge / SEP-1865) | `window.openai.callTool`, `sendFollowUpMessage`, `requestCheckout`, `SEP-1865` `tools/call` | Dual `_meta` keys + dual `ui://` templates (`mcp-app` & `skybridge`) + `V_2025_11_25` / `V_2025_06_18` init |
| **Claude Desktop & Claude Web** (Anthropic) | Native **MCP Apps (`SEP-1865` / `io.modelcontextprotocol/ui`)** | Sandboxed iframe (`text/html;profile=mcp-app`) + strict CSP | JSON-RPC `tools/call` over `window.postMessage` | `_meta.ui.resourceUri` + `ServerCapabilities.extensions` + `structuredContent` |
| **VS Code** (GitHub Copilot / MCP Host) | **MCP Apps (`SEP-1865`)** | Editor webview / sandboxed iframe | JSON-RPC `tools/call` over `postMessage` | Standard `SEP-1865` `ui://` resource + `V_2025_11_25` |
| **Goose** (Block) | **MCP Apps (`SEP-1865` / `mcp-ui`)** | Embedded webview / iframe | `tools/call` over `postMessage` | Standard `SEP-1865` `ui://` resource |
| **Outrider Console Inspector** (`/__proxyfor__/inspector`) | **Both `SEP-1865` & OpenAI `window.openai` Shim** | `<iframe sandbox="allow-scripts">` (`McpAppHost`) | Proxied via `/__proxyfor__/commerce/inspector/request` to `/mcp` | Native live verification surface with wire-log visibility |
| **Headless / CLI Agents** (`rmcp`, LangGraph, etc.) | No UI extension advertised | Text / JSON only | Direct `tools/call` | Automatic fallback via `CallToolResult.content` + `structuredContent` |

---

## 5. Outrider `CommerceGateway` (`/mcp`) Implementation Assessment

Inspecting `deployments/frontier/runtime/src/mcp_gateway/handler.rs` and `inspector.rs` reveals four concrete engineering gaps that must be addressed so Outrider's MCP server can push live commerce UI widgets cleanly to external hosts and the built-in Console Inspector:

1. **Protocol Version Compatibility (`handler.rs:702-704`):**
   - Currently `CommerceGateway::supported_protocol_versions()` only advertises `[ProtocolVersion::V_2026_07_28]`. External clients (ChatGPT, Claude Desktop, `@modelcontextprotocol/sdk`) negotiate `2025-11-25` or `2025-06-18`. Adding `V_2025_11_25` and `V_2025_06_18` while keeping `V_2026_07_28` first preserves all existing `V_2026_07_28` `server/discover` and MRTR behavior while unblocking standard clients.
2. **Extension Capability Advertisement (`handler.rs:705-709` & `inspector.rs:254-264`):**
   - `CommerceGateway::get_info()` and `InspectorClient::get_info()` should declare `"io.modelcontextprotocol/ui": { "mimeTypes": ["text/html;profile=mcp-app"] }` inside `extensions` via `rmcp`'s `enable_extensions_with(...)`.
3. **Probe & Receipt Gating Exemptions for Builtin UI Commerce Tools (`handler.rs:403-520` & `878-944`):**
   - Currently, `call()` triggers automatic `mrtr::begin` probes on sampling-capable clients under `ProbePolicy::Auto`, and unknown tools fall through to `catalog_items` bundle-receipt checks (`handler.rs:487-508`).
   - Builtin commerce UI tools (`outrider_commerce_offer_widget`, `outrider_commerce_quote`, `outrider_commerce_checkout`) must be registered in `BUILTINS`, routed before `catalog_items`, and exempted from automatic `mrtr::begin` stalling so Inspector/UI hosts render immediately, while **`outrider_commerce_quote` and `outrider_commerce_checkout` still enforce `commerce::ips::evaluate_and_record`** (including Ed25519 `outrider/receipt` / `x-silvector-pass` checks).
   - Likewise, `read_resource()` must serve `ui://silvector/*` widget templates without demanding a skill-bundle receipt, while preserving receipt enforcement for skill files and `catalog_items`.
4. **Dual-Template & Federation Support (`ui_widgets.rs` & `federation.rs`):**
   - Serve `ui://silvector/commerce-checkout.html` (`text/html;profile=mcp-app`) and `ui://silvector/commerce-checkout-skybridge.html` (`text/html+skybridge`) from a shared dual-bridge widget generator that speaks both `window.parent.postMessage` (`ui/initialize`, `ui/notifications/tool-result`, `tools/call`) and `window.openai` (`toolOutput`, `callTool`, `setWidgetState`).
   - In `federation.rs`, preserve `_meta.ui` and `_meta["openai/outputTemplate"]` on federated upstream seller tools and rewrite upstream `ui://...` resource URIs to `mcp-upstream://{name}/{base64(uri)}` so third-party seller widgets proxy seamlessly through Outrider.

---

## 6. Security, Sandboxing, and Outrider Intermediation Model

### 6.1 Sandboxed Iframe & Opaque Origin Handling
- Hosts mount server-pushed widgets with `<iframe sandbox="allow-scripts">` (never combining `allow-scripts` with `allow-same-origin` on untrusted HTML).
- Because `sandbox="allow-scripts"` assigns the iframe an **opaque `"null"` origin**, `window.postMessage` cannot target a specific origin string; the parent host must post with targetOrigin `"*"` and validate every inbound message strictly by checking **`event.source === iframeRef.current?.contentWindow`**, JSON-RPC schema shape, and allowed method names (`ui/initialize`, `tools/call`).
- Resource metadata includes `_meta.ui.csp` (`connectDomains: []`, `resourceDomains: []`) so widgets remain self-contained and cannot exfiltrate session tokens to arbitrary third-party servers.

### 6.2 Zero-Fabrication & Authoritative Backend Grounding
- The commerce widget renders **only** live `structuredContent` returned by `outrider_commerce_offer_widget` (sourced from the live Sell-Side Gateway / WooCommerce Store API) and never substitutes hardcoded product arrays or synthetic prices if upstream services fail.
- Interactive actions (`Apply Coupon & Quote` -> `outrider_commerce_quote`; `Complete Checkout` -> `outrider_commerce_checkout`) round-trip through the host to `CommerceGateway` and the live Sell-Side Gateway (`POST /acp/checkout_sessions` and `/complete`), returning real `ALLOW` / `BLOCK` / `PASS_REQUIRED` verdicts and persisted `order_id` records.

### 6.3 Why Server-Pushed Widgets Strengthen Outrider Intermediation
A common risk with rich client UIs is **out-of-band checkout bypass** (e.g., an iframe opening an external Stripe/store URL directly). Under Outrider's MCP Apps architecture:
1. **All Interactive Tool Calls Traverse `/mcp`:** Every coupon application or checkout click inside the widget invokes `tools/call` through the host back to `CommerceGateway`.
2. **Real-Time IPS & Margin-Floor Enforcement:** `outrider_commerce_quote` and `outrider_commerce_checkout` run `commerce::ips::evaluate_and_record` (`protocol: "MCP"`, `price_cents: Some(total_cents)`). If a user or agent tests `AGENT40` inside the widget and drops the total below a `$200.00` Margin Floor rule, Outrider immediately returns `ips_verdict: "BLOCK"` (`allow: false`) and logs the `ips_events` violation in SQLite—rendering the block banner inside the widget itself without touching order fulfillment.
3. **Ed25519 Capability Pass Propagation:** When a rule requires `require_pass` (`PASS_REQUIRED`), pass tokens supplied via tool arguments, `_meta["outrider/receipt"]`, `x-silvector-pass`, or `Authorization: Bearer` are cryptographically verified before `POST /acp/checkout_sessions/{id}/complete` executes.
