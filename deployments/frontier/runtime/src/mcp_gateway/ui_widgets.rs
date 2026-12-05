use crate::commerce::{Commerce, db::id, ips};
use rmcp::model::{
    CallToolResult, ExtensionCapabilities, JsonObject, MetaObject, ReadResourceResult, Resource,
    ResourceContents, Tool,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};

pub const UI_EXTENSION_ID: &str = "io.modelcontextprotocol/ui";
pub const MCP_APP_MIME: &str = "text/html;profile=mcp-app";
pub const SKYBRIDGE_MIME: &str = "text/html+skybridge";
pub const COMMERCE_WIDGET_URI: &str = "ui://silvector/commerce-checkout.html";
pub const COMMERCE_SKYBRIDGE_URI: &str = "ui://silvector/commerce-checkout-skybridge.html";

pub const UI_TOOL_NAMES: [&str; 3] = [
    "outrider_commerce_offer_widget",
    "outrider_commerce_quote",
    "outrider_commerce_checkout",
];

#[derive(Clone, Debug)]
pub struct McpToolCallContext {
    pub user_agent: String,
    pub pass_token: Option<String>,
    pub request_headers: Value,
    pub explicit_agent: Option<String>,
}

pub fn is_ui_tool(name: &str) -> bool {
    UI_TOOL_NAMES.contains(&name)
}

pub fn is_ui_resource(uri: &str) -> bool {
    uri.starts_with("ui://silvector/")
}

pub fn insert_ui_extension(extensions: &mut Option<ExtensionCapabilities>) {
    let mut settings = JsonObject::new();
    settings.insert("mimeTypes".to_owned(), json!([MCP_APP_MIME]));
    extensions
        .get_or_insert_with(ExtensionCapabilities::new)
        .insert(UI_EXTENSION_ID.to_owned(), settings);
}

fn csp_meta() -> MetaObject {
    MetaObject(
        json!({
            "ui": {
                "csp": {
                    "connectDomains": [],
                    "resourceDomains": [],
                    "frameDomains": []
                }
            }
        })
        .as_object()
        .cloned()
        .unwrap_or_default(),
    )
}

pub fn builtin_tool(name: &str) -> Option<Tool> {
    match name {
        "outrider_commerce_offer_widget" => {
            let schema = Arc::new(
                json!({
                    "type": "object",
                    "properties": {
                        "seller_url": {
                            "type": "string",
                            "description": "Sell-Side Gateway base URL (defaults to OUTRIDER_SELLER_URL)"
                        },
                        "sku": {
                            "type": "string",
                            "description": "Optional initial product SKU to preselect"
                        },
                        "coupon_code": {
                            "type": "string",
                            "description": "Optional coupon code"
                        },
                        "quantity": {
                            "type": "integer",
                            "description": "Optional item quantity (default 1)"
                        }
                    }
                })
                .as_object()
                .cloned()
                .unwrap_or_default(),
            );
            let meta = MetaObject(
                json!({
                    "ui": {
                        "resourceUri": COMMERCE_WIDGET_URI
                    },
                    "openai/outputTemplate": COMMERCE_SKYBRIDGE_URI,
                    "openai/widgetAccessible": true
                })
                .as_object()
                .cloned()
                .unwrap_or_default(),
            );
            Some(
                Tool::new(
                    "outrider_commerce_offer_widget",
                    "Open interactive commerce offer & checkout widget backed by a live Sell-Side Gateway",
                    schema,
                )
                .with_title("Commerce Offer Widget")
                .with_meta(meta),
            )
        }
        "outrider_commerce_quote" => {
            let schema = Arc::new(
                json!({
                    "type": "object",
                    "properties": {
                        "seller_url": {
                            "type": "string",
                            "description": "Sell-Side Gateway base URL (defaults to OUTRIDER_SELLER_URL)"
                        },
                        "sku": {
                            "type": "string",
                            "description": "Product SKU to quote"
                        },
                        "quantity": {
                            "type": "integer",
                            "description": "Item quantity (default 1)"
                        },
                        "coupon_code": {
                            "type": "string",
                            "description": "Optional coupon code to apply"
                        },
                        "pass_token": {
                            "type": "string",
                            "description": "Optional Ed25519 capability pass token"
                        }
                    },
                    "required": ["sku"]
                })
                .as_object()
                .cloned()
                .unwrap_or_default(),
            );
            Some(
                Tool::new(
                    "outrider_commerce_quote",
                    "Create an ACP checkout quote on the live Sell-Side Gateway and evaluate Outrider IPS policy",
                    schema,
                )
                .with_title("Commerce Quote"),
            )
        }
        "outrider_commerce_checkout" => {
            let schema = Arc::new(
                json!({
                    "type": "object",
                    "properties": {
                        "seller_url": {
                            "type": "string",
                            "description": "Sell-Side Gateway base URL (defaults to OUTRIDER_SELLER_URL)"
                        },
                        "session_id": {
                            "type": "string",
                            "description": "Existing ACP checkout session ID from outrider_commerce_quote"
                        },
                        "sku": {
                            "type": "string",
                            "description": "Product SKU (used if session_id is omitted)"
                        },
                        "quantity": {
                            "type": "integer",
                            "description": "Item quantity (default 1)"
                        },
                        "coupon_code": {
                            "type": "string",
                            "description": "Optional coupon code"
                        },
                        "pass_token": {
                            "type": "string",
                            "description": "Optional Ed25519 capability pass token"
                        },
                        "payment_token": {
                            "type": "object",
                            "description": "Optional ACP Shared Payment Token override"
                        }
                    }
                })
                .as_object()
                .cloned()
                .unwrap_or_default(),
            );
            Some(
                Tool::new(
                    "outrider_commerce_checkout",
                    "Enforce Outrider IPS policy and complete ACP checkout on the live Sell-Side Gateway",
                    schema,
                )
                .with_title("Commerce Checkout"),
            )
        }
        _ => None,
    }
}

pub fn ui_resources() -> Vec<Resource> {
    let meta = csp_meta();
    vec![
        Resource::new(COMMERCE_WIDGET_URI, "commerce-checkout")
            .with_title("Silvector Commerce Checkout Widget (MCP Apps)")
            .with_description(
                "Interactive MCP Apps SEP-1865 commerce offer, coupon quote, IPS verdict, and checkout widget",
            )
            .with_mime_type(MCP_APP_MIME)
            .with_meta(meta.clone()),
        Resource::new(COMMERCE_SKYBRIDGE_URI, "commerce-checkout-skybridge")
            .with_title("Silvector Commerce Checkout Widget (OpenAI Skybridge)")
            .with_description("Interactive OpenAI Apps SDK Skybridge commerce widget")
            .with_mime_type(SKYBRIDGE_MIME)
            .with_meta(meta),
    ]
}

pub fn read_ui_resource(uri: &str) -> Option<ReadResourceResult> {
    let mime = match uri {
        COMMERCE_WIDGET_URI => MCP_APP_MIME,
        COMMERCE_SKYBRIDGE_URI => SKYBRIDGE_MIME,
        _ => return None,
    };
    let html = render_commerce_widget_html(uri == COMMERCE_SKYBRIDGE_URI);
    Some(ReadResourceResult::new(vec![
        ResourceContents::text(html, uri)
            .with_mime_type(mime)
            .with_meta(csp_meta()),
    ]))
}

fn render_commerce_widget_html(prefer_skybridge: bool) -> String {
    let mode_label = if prefer_skybridge {
        "OpenAI Skybridge"
    } else {
        "MCP Apps (SEP-1865)"
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Silvector Commerce Checkout</title>
<style>
  :root {{
    color-scheme: dark;
    --bg: #0b0d12;
    --panel: #131722;
    --panel-2: #191f2d;
    --border: #283146;
    --text: #eef2f9;
    --muted: #98a4be;
    --accent: #3b82f6;
    --accent-hover: #2563eb;
    --ok-bg: rgba(16, 185, 129, 0.14);
    --ok-border: rgba(16, 185, 129, 0.45);
    --ok-text: #6ee7b7;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --warn-border: rgba(245, 158, 11, 0.45);
    --warn-text: #fcd34d;
    --err-bg: rgba(239, 68, 68, 0.14);
    --err-border: rgba(239, 68, 68, 0.45);
    --err-text: #fca5a5;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    padding: 16px;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
    line-height: 1.45;
  }}
  .shell {{
    max-width: 720px;
    margin: 0 auto;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }}
  .topbar {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 10px;
  }}
  .title {{ font-weight: 600; font-size: 14px; }}
  .badge {{
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 999px;
    background: var(--panel-2);
    border: 1px solid var(--border);
    color: var(--muted);
  }}
  .grid {{
    display: grid;
    grid-template-columns: 1fr 110px;
    gap: 10px;
  }}
  .row {{
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    align-items: flex-end;
  }}
  label {{
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 11px;
    color: var(--muted);
    flex: 1;
    min-width: 120px;
  }}
  select, input {{
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--panel-2);
    color: var(--text);
    font-size: 13px;
    font-family: inherit;
  }}
  input.mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }}
  .actions {{
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }}
  button {{
    border: 1px solid transparent;
    border-radius: 8px;
    padding: 8px 14px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.15s ease, background 0.15s ease;
  }}
  button:disabled {{ opacity: 0.5; cursor: not-allowed; }}
  .btn-secondary {{
    background: var(--panel-2);
    color: var(--text);
    border-color: var(--border);
  }}
  .btn-primary {{
    background: var(--accent);
    color: #fff;
  }}
  .btn-primary:hover:not(:disabled) {{ background: var(--accent-hover); }}
  .card {{
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }}
  .kv {{
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: 12px;
  }}
  .kv .k {{ color: var(--muted); }}
  .kv .v {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }}
  .banner {{
    border-radius: 10px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    font-size: 12px;
    display: none;
    flex-direction: column;
    gap: 4px;
  }}
  .banner.visible {{ display: flex; }}
  .banner.allow {{ background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }}
  .banner.warn {{ background: var(--warn-bg); border-color: var(--warn-border); color: var(--warn-text); }}
  .banner.block {{ background: var(--err-bg); border-color: var(--err-border); color: var(--err-text); }}
  .hidden {{ display: none; }}
  .muted {{ color: var(--muted); font-size: 12px; }}
</style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="title">Silvector Live ACP Checkout</div>
      <span id="bridge-mode" data-testid="bridge-mode" class="badge">{mode_label}</span>
    </header>

    <div id="empty-state" class="muted">Waiting for live Sell-Side Gateway catalog from tool result...</div>

    <section id="controls-section" class="card hidden">
      <div class="grid">
        <label>
          <span>Product (Live Catalog)</span>
          <select id="product-select" data-testid="product-select"></select>
        </label>
        <label>
          <span>Quantity</span>
          <input id="quantity-input" data-testid="quantity-input" class="mono" type="number" min="1" step="1" value="1" />
        </label>
      </div>
      <div class="row">
        <label>
          <span>Coupon Code</span>
          <input id="coupon-input" data-testid="coupon-input" class="mono" type="text" placeholder="Enter coupon code" />
        </label>
        <div class="actions">
          <button id="btn-quote" data-testid="btn-quote" type="button" class="btn-secondary">Apply Coupon &amp; Quote</button>
          <button id="btn-checkout" data-testid="btn-checkout" type="button" class="btn-primary">Complete Checkout</button>
        </div>
      </div>
    </section>

    <section id="ips-banner" data-testid="ips-verdict" class="banner" role="status"></section>

    <section id="quote-card" data-testid="quote-card" class="card hidden">
      <div class="kv"><span class="k">Session</span><span id="q-session" class="v">-</span></div>
      <div class="kv"><span class="k">Subtotal</span><span id="q-subtotal" class="v">-</span></div>
      <div class="kv"><span class="k">Discount</span><span id="q-discount" class="v">-</span></div>
      <div class="kv"><span class="k">Total</span><span id="q-total" class="v">-</span></div>
    </section>

    <section id="order-card" data-testid="order-confirmation" class="banner allow"></section>
    <section id="error-card" data-testid="error-banner" class="banner block"></section>
  </main>

  <script>
  (() => {{
    const state = {{
      sellerUrl: null,
      products: [],
      selectedSku: "",
      quantity: 1,
      couponCode: "",
      sessionId: null,
      quote: null,
      order: null,
      ips: null,
      busy: false,
      bridgeMode: window.openai ? "OpenAI Skybridge" : "{mode_label}",
      pendingRpc: new Map(),
      nextId: 1,
    }};

    const el = (id) => document.getElementById(id);
    const fmtCents = (cents, currency = "USD") => {{
      if (typeof cents !== "number" || !Number.isFinite(cents)) return "-";
      const sym = currency === "USD" ? "$" : currency + " ";
      return sym + (cents / 100).toFixed(2);
    }};

    function updateBridgeBadge() {{
      const node = el("bridge-mode");
      if (node) node.textContent = state.bridgeMode;
    }}

    function render() {{
      updateBridgeBadge();
      const hasProducts = state.products.length > 0;
      el("empty-state").classList.toggle("hidden", hasProducts || Boolean(state.errorMessage));
      el("controls-section").classList.toggle("hidden", !hasProducts);

      const select = el("product-select");
      if (hasProducts) {{
        const currentOptions = Array.from(select.options).map((o) => o.value).join("|");
        const nextOptions = state.products.map((p) => p.sku).join("|");
        if (currentOptions !== nextOptions) {{
          select.textContent = "";
          for (const p of state.products) {{
            const opt = document.createElement("option");
            opt.value = p.sku;
            opt.textContent = `${{p.name}} (${{p.sku}}) — ${{fmtCents(p.price_cents, p.currency || "USD")}}`;
            select.appendChild(opt);
          }}
        }}
        if (!state.selectedSku && state.products[0]) {{
          state.selectedSku = state.products[0].sku;
        }}
        select.value = state.selectedSku;
      }}

      el("quantity-input").value = String(state.quantity);
      if (document.activeElement !== el("coupon-input")) {{
        el("coupon-input").value = state.couponCode;
      }}
      el("btn-quote").disabled = state.busy || !hasProducts;
      el("btn-checkout").disabled = state.busy || !hasProducts;

      const ipsBanner = el("ips-banner");
      ipsBanner.textContent = "";
      ipsBanner.className = "banner";
      if (state.ips && state.ips.verdict) {{
        const v = String(state.ips.verdict).toUpperCase();
        const cls = v === "ALLOW" ? "allow" : v === "ALERT" || v === "PASS_REQUIRED" ? "warn" : "block";
        ipsBanner.classList.add("visible", cls);
        const headline = document.createElement("strong");
        headline.textContent = `Outrider IPS: ${{v}}${{state.ips.eventId != null ? " (event #" + state.ips.eventId + ")" : ""}}`;
        const detail = document.createElement("span");
        detail.textContent = state.ips.reason || "";
        ipsBanner.appendChild(headline);
        ipsBanner.appendChild(detail);
      }}

      const qCard = el("quote-card");
      if (state.quote && typeof state.quote.total_cents === "number") {{
        qCard.classList.remove("hidden");
        const curr = state.quote.currency || "USD";
        el("q-session").textContent = state.sessionId || "-";
        el("q-subtotal").textContent = fmtCents(state.quote.subtotal_cents, curr);
        el("q-discount").textContent = fmtCents(state.quote.discount_cents, curr);
        el("q-total").textContent = fmtCents(state.quote.total_cents, curr);
      }} else {{
        qCard.classList.add("hidden");
      }}

      const orderCard = el("order-card");
      orderCard.textContent = "";
      orderCard.className = "banner allow";
      if (state.order && state.order.order_id !== undefined && state.order.order_id !== null) {{
        orderCard.classList.add("visible");
        const strong = document.createElement("strong");
        strong.textContent = `Order Confirmed: #${{state.order.order_id}}`;
        const span = document.createElement("span");
        span.textContent = `Total charged: ${{fmtCents(state.order.total_cents, state.order.currency || "USD")}}`;
        orderCard.appendChild(strong);
        orderCard.appendChild(span);
      }}

      const errCard = el("error-card");
      errCard.textContent = "";
      errCard.className = "banner block";
      if (state.errorMessage) {{
        errCard.classList.add("visible");
        const strong = document.createElement("strong");
        strong.textContent = "Error";
        const span = document.createElement("span");
        span.textContent = state.errorMessage;
        errCard.appendChild(strong);
        errCard.appendChild(span);
      }}
    }}

    function applyStructuredResult(payload) {{
      if (!payload || typeof payload !== "object") return;
      const sc = payload.structuredContent && typeof payload.structuredContent === "object"
        ? payload.structuredContent
        : (() => {{
            if (Array.isArray(payload.content) && payload.content[0] && typeof payload.content[0].text === "string") {{
              try {{ return JSON.parse(payload.content[0].text); }} catch {{ return null; }}
            }}
            return payload;
          }})();
      if (!sc || typeof sc !== "object") return;

      if (typeof sc.seller_url === "string" && sc.seller_url) {{
        state.sellerUrl = sc.seller_url;
      }}
      if (Array.isArray(sc.products) && sc.products.length > 0) {{
        state.products = sc.products;
        if (!state.selectedSku && sc.products[0] && sc.products[0].sku) {{
          state.selectedSku = sc.products[0].sku;
        }}
      }}
      if (typeof sc.selected_sku === "string" && sc.selected_sku) {{
        state.selectedSku = sc.selected_sku;
      }} else if (typeof sc.sku === "string" && sc.sku) {{
        state.selectedSku = sc.sku;
      }}
      if (typeof sc.quantity === "number" && sc.quantity >= 1) {{
        state.quantity = Math.trunc(sc.quantity);
      }}
      if (typeof sc.coupon_code === "string") {{
        state.couponCode = sc.coupon_code;
      }}
      if (typeof sc.session_id === "string" && sc.session_id) {{
        state.sessionId = sc.session_id;
      }}
      if (typeof sc.total_cents === "number") {{
        state.quote = {{
          subtotal_cents: typeof sc.subtotal_cents === "number" ? sc.subtotal_cents : sc.total_cents,
          discount_cents: typeof sc.discount_cents === "number" ? sc.discount_cents : 0,
          total_cents: sc.total_cents,
          currency: sc.currency || "USD",
        }};
      }}
      if (typeof sc.ips_verdict === "string" && sc.ips_verdict) {{
        state.ips = {{
          verdict: sc.ips_verdict,
          eventId: sc.ips_event_id ?? null,
          reason: sc.reason || "",
        }};
      }}
      if (sc.order_id !== undefined && sc.order_id !== null) {{
        state.order = {{
          order_id: sc.order_id,
          total_cents: sc.total_cents,
          currency: sc.currency || "USD",
        }};
      }} else if (sc.allow === false) {{
        state.order = null;
      }}
      if (typeof sc.error === "string" && sc.error && !sc.ips_verdict) {{
        state.errorMessage = sc.error;
      }} else {{
        state.errorMessage = null;
      }}
      render();
    }}

    function applyToolInput(input) {{
      if (!input || typeof input !== "object") return;
      const args = input.arguments && typeof input.arguments === "object" ? input.arguments : input;
      if (typeof args.seller_url === "string" && args.seller_url) state.sellerUrl = args.seller_url;
      if (typeof args.sku === "string" && args.sku) state.selectedSku = args.sku;
      if (typeof args.coupon_code === "string") state.couponCode = args.coupon_code;
      if (typeof args.quantity === "number" && args.quantity >= 1) state.quantity = Math.trunc(args.quantity);
      render();
    }}

    function rpcCall(method, params) {{
      const id = state.nextId++;
      return new Promise((resolve, reject) => {{
        state.pendingRpc.set(id, {{ resolve, reject }});
        window.parent.postMessage({{ jsonrpc: "2.0", id, method, params }}, "*");
      }});
    }}

    async function callServerTool(name, args) {{
      state.busy = true;
      state.errorMessage = null;
      render();
      try {{
        let result;
        if (window.openai && typeof window.openai.callTool === "function") {{
          state.bridgeMode = "OpenAI Skybridge";
          result = await window.openai.callTool(name, args);
        }} else {{
          state.bridgeMode = "MCP Apps (SEP-1865)";
          result = await rpcCall("tools/call", {{ name, arguments: args }});
        }}
        applyStructuredResult(result);
        if (window.openai && typeof window.openai.setWidgetState === "function") {{
          window.openai.setWidgetState({{
            selectedSku: state.selectedSku,
            quantity: state.quantity,
            couponCode: state.couponCode,
            sessionId: state.sessionId,
          }});
        }}
      }} catch (err) {{
        state.errorMessage = err && err.message ? err.message : String(err);
      }} finally {{
        state.busy = false;
        render();
      }}
    }}

    window.addEventListener("message", (event) => {{
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.id !== undefined && state.pendingRpc.has(msg.id)) {{
        const entry = state.pendingRpc.get(msg.id);
        state.pendingRpc.delete(msg.id);
        if (msg.error) {{
          entry.reject(new Error(msg.error.message || "JSON-RPC error"));
        }} else {{
          entry.resolve(msg.result);
        }}
        return;
      }}
      if (msg.method === "ui/notifications/tool-input") {{
        applyToolInput(msg.params);
      }} else if (msg.method === "ui/notifications/tool-result") {{
        applyStructuredResult(msg.params);
      }} else if (msg.method === "openai/set_globals") {{
        state.bridgeMode = "OpenAI Skybridge";
        if (msg.params && msg.params.toolInput) applyToolInput(msg.params.toolInput);
        if (msg.params && msg.params.toolOutput) applyStructuredResult({{ structuredContent: msg.params.toolOutput }});
      }}
    }});

    window.addEventListener("openai:set_globals", (event) => {{
      state.bridgeMode = "OpenAI Skybridge";
      const detail = event && event.detail ? event.detail : null;
      if (detail && detail.toolInput) applyToolInput(detail.toolInput);
      if (detail && detail.toolOutput) applyStructuredResult({{ structuredContent: detail.toolOutput }});
    }});

    el("product-select").addEventListener("change", (e) => {{
      state.selectedSku = e.target.value;
      state.sessionId = null;
      state.order = null;
    }});
    el("quantity-input").addEventListener("change", (e) => {{
      const val = Number(e.target.value);
      state.quantity = Number.isFinite(val) && val >= 1 ? Math.trunc(val) : 1;
      state.sessionId = null;
      state.order = null;
    }});
    el("coupon-input").addEventListener("input", (e) => {{
      state.couponCode = e.target.value;
    }});

    el("btn-quote").addEventListener("click", () => {{
      const args = {{
        sku: state.selectedSku,
        quantity: state.quantity,
      }};
      if (state.sellerUrl) args.seller_url = state.sellerUrl;
      const coupon = el("coupon-input").value.trim();
      state.couponCode = coupon;
      if (coupon) args.coupon_code = coupon;
      void callServerTool("outrider_commerce_quote", args);
    }});

    el("btn-checkout").addEventListener("click", () => {{
      const args = {{
        sku: state.selectedSku,
        quantity: state.quantity,
      }};
      if (state.sellerUrl) args.seller_url = state.sellerUrl;
      if (state.sessionId) args.session_id = state.sessionId;
      const coupon = el("coupon-input").value.trim();
      state.couponCode = coupon;
      if (coupon) args.coupon_code = coupon;
      void callServerTool("outrider_commerce_checkout", args);
    }});

    if (window.openai) {{
      state.bridgeMode = "OpenAI Skybridge";
      if (window.openai.toolInput) applyToolInput(window.openai.toolInput);
      if (window.openai.toolOutput) applyStructuredResult({{ structuredContent: window.openai.toolOutput }});
    }}

    void rpcCall("ui/initialize", {{
      appInfo: {{ name: "silvector-commerce-widget", version: "1.0.0" }},
      appCapabilities: {{}},
      protocolVersion: "2026-01-26",
    }})
      .then(() => {{
        window.parent.postMessage({{ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {{}} }}, "*");
      }})
      .catch(() => {{}});

    render();
  }})();
  </script>
</body>
</html>
"#
    )
}

fn structured_err(message: impl Into<String>, extra: Value) -> CallToolResult {
    let mut obj = extra.as_object().cloned().unwrap_or_default();
    obj.insert("ok".to_owned(), Value::Bool(false));
    obj.insert("allow".to_owned(), Value::Bool(false));
    obj.insert("error".to_owned(), Value::String(message.into()));
    CallToolResult::structured_error(Value::Object(obj))
}

fn resolve_seller_url(args: &Map<String, Value>) -> std::result::Result<String, CallToolResult> {
    let raw = args
        .get("seller_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var("OUTRIDER_SELLER_URL")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    let Some(raw) = raw else {
        return Err(structured_err(
            "Sell-Side Gateway URL not configured. Set OUTRIDER_SELLER_URL or pass seller_url.",
            json!({ "products": [] }),
        ));
    };
    let trimmed = raw.trim_end_matches('/').to_owned();
    let Ok(parsed) = url::Url::parse(&trimmed) else {
        return Err(structured_err(
            format!("Invalid seller_url: {trimmed}"),
            json!({ "seller_url": trimmed, "products": [] }),
        ));
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(structured_err(
            format!("Unsupported seller_url scheme: {}", parsed.scheme()),
            json!({ "seller_url": trimmed, "products": [] }),
        ));
    }
    Ok(trimmed)
}

fn seller_host_from_url(seller_url: &str) -> String {
    url::Url::parse(seller_url)
        .ok()
        .and_then(|u| match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => Some(format!("{h}:{p}")),
            (Some(h), None) => Some(h.to_owned()),
            _ => None,
        })
        .unwrap_or_else(|| "sell-side-gateway".to_owned())
}

fn build_http_client() -> std::result::Result<reqwest13::Client, CallToolResult> {
    reqwest13::Client::builder()
        .timeout(Duration::from_secs(15))
        .no_proxy()
        .build()
        .map_err(|e| {
            structured_err(
                format!("Failed to create HTTP client: {e}"),
                json!({ "products": [] }),
            )
        })
}

fn parse_cents_value(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn normalize_store_products(raw_items: &[Value]) -> Vec<Value> {
    raw_items
        .iter()
        .filter_map(|item| {
            let sku = item
                .get("sku")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?
                .to_owned();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&sku)
                .to_owned();
            let price_cents = item
                .get("prices")
                .and_then(|p| p.get("price"))
                .and_then(parse_cents_value)
                .or_else(|| item.get("price_cents").and_then(parse_cents_value))?;
            let regular_price_cents = item
                .get("prices")
                .and_then(|p| p.get("regular_price"))
                .and_then(parse_cents_value)
                .or_else(|| item.get("regular_price_cents").and_then(parse_cents_value));
            let currency = item
                .get("prices")
                .and_then(|p| p.get("currency_code"))
                .and_then(Value::as_str)
                .or_else(|| item.get("currency").and_then(Value::as_str))
                .unwrap_or("USD")
                .to_owned();
            let in_stock = item
                .get("is_in_stock")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let stock_text = item
                .get("stock_availability")
                .and_then(|s| s.get("text"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            Some(json!({
                "id": item.get("id").cloned().unwrap_or(Value::Null),
                "sku": sku,
                "name": name,
                "price_cents": price_cents,
                "regular_price_cents": regular_price_cents,
                "currency": currency,
                "in_stock": in_stock,
                "stock_text": stock_text,
            }))
        })
        .collect()
}

pub async fn offer_widget(commerce: &Arc<Commerce>, args: &Map<String, Value>) -> CallToolResult {
    let seller_url = match resolve_seller_url(args) {
        Ok(u) => u,
        Err(err_res) => return err_res,
    };
    let client = match build_http_client() {
        Ok(c) => c,
        Err(err_res) => return err_res,
    };

    let products_url = format!("{seller_url}/wp-json/wc/store/v1/products");
    let resp = match client.get(&products_url).send().await {
        Ok(r) => r,
        Err(e) => {
            return structured_err(
                format!("Sell-Side Gateway unreachable at {products_url}: {e}"),
                json!({ "seller_url": seller_url, "products": [] }),
            );
        }
    };
    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return structured_err(
            format!("Sell-Side Gateway returned HTTP {} from {products_url}: {body_text}", status.as_u16()),
            json!({ "seller_url": seller_url, "http_status": status.as_u16(), "products": [] }),
        );
    }
    let raw_products: Vec<Value> = match serde_json::from_str(&body_text) {
        Ok(Value::Array(arr)) => arr,
        Ok(_) => {
            return structured_err(
                "Sell-Side Gateway returned non-array product catalog",
                json!({ "seller_url": seller_url, "products": [] }),
            );
        }
        Err(e) => {
            return structured_err(
                format!("Invalid JSON from Sell-Side Gateway catalog: {e}"),
                json!({ "seller_url": seller_url, "products": [] }),
            );
        }
    };
    let products = normalize_store_products(&raw_products);
    let selected_sku = args
        .get("sku")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            products
                .first()
                .and_then(|p| p.get("sku"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let quantity = args
        .get("quantity")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .max(1);
    let coupon_code = args
        .get("coupon_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let rules = ips::list_rules(commerce).unwrap_or_default();
    let enabled_rules: Vec<_> = rules.into_iter().filter(|r| r.enabled).collect();
    let margin_floor_cents = enabled_rules.iter().filter_map(|r| r.min_price_cents).max();

    CallToolResult::structured(json!({
        "ok": true,
        "seller_url": seller_url,
        "products": products,
        "selected_sku": selected_sku,
        "quantity": quantity,
        "coupon_code": coupon_code,
        "active_rules_count": enabled_rules.len(),
        "margin_floor_cents": margin_floor_cents,
    }))
}

async fn create_acp_session(
    client: &reqwest13::Client,
    seller_url: &str,
    sku: &str,
    quantity: i64,
    coupon_code: Option<&str>,
    call_ctx: &McpToolCallContext,
) -> std::result::Result<Value, CallToolResult> {
    let mut payload = json!({
        "currency": "USD",
        "line_items": [{ "id": sku, "quantity": quantity }],
    });
    if let Some(code) = coupon_code
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("coupon_code".to_owned(), Value::String(code.to_owned()));
    }
    let endpoint = format!("{seller_url}/acp/checkout_sessions");
    let mut req = client
        .post(&endpoint)
        .header("API-Version", "2026-04-17")
        .header("Idempotency-Key", format!("mcp-acp-{}", id()))
        .json(&payload);
    if !call_ctx.user_agent.is_empty() {
        req = req.header("User-Agent", &call_ctx.user_agent);
    }
    if let Some(pass) = &call_ctx.pass_token {
        req = req.header("x-silvector-pass", pass);
    }
    let resp = req.send().await.map_err(|e| {
        structured_err(
            format!("Sell-Side Gateway unreachable at {endpoint}: {e}"),
            json!({ "seller_url": seller_url, "sku": sku }),
        )
    })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    if !status.is_success() {
        let verdict = parsed
            .get("verdict")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let reason = parsed
            .get("error")
            .or_else(|| parsed.get("reason"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Sell-Side Gateway returned HTTP {}", status.as_u16()));
        return Err(CallToolResult::structured_error(json!({
            "ok": false,
            "allow": false,
            "seller_url": seller_url,
            "sku": sku,
            "quantity": quantity,
            "coupon_code": coupon_code,
            "http_status": status.as_u16(),
            "ips_verdict": verdict,
            "reason": reason,
            "error": reason,
        })));
    }
    Ok(parsed)
}

async fn fetch_acp_session(
    client: &reqwest13::Client,
    seller_url: &str,
    session_id: &str,
    call_ctx: &McpToolCallContext,
) -> std::result::Result<Value, CallToolResult> {
    let endpoint = format!("{seller_url}/acp/checkout_sessions/{session_id}");
    let mut req = client.get(&endpoint).header("API-Version", "2026-04-17");
    if !call_ctx.user_agent.is_empty() {
        req = req.header("User-Agent", &call_ctx.user_agent);
    }
    if let Some(pass) = &call_ctx.pass_token {
        req = req.header("x-silvector-pass", pass);
    }
    let resp = req.send().await.map_err(|e| {
        structured_err(
            format!("Sell-Side Gateway unreachable at {endpoint}: {e}"),
            json!({ "seller_url": seller_url, "session_id": session_id }),
        )
    })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    if !status.is_success() {
        let reason = parsed
            .get("error")
            .or_else(|| parsed.get("reason"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Sell-Side Gateway returned HTTP {}", status.as_u16()));
        return Err(structured_err(
            reason,
            json!({ "seller_url": seller_url, "session_id": session_id, "http_status": status.as_u16() }),
        ));
    }
    Ok(parsed)
}

fn extract_acp_totals(session: &Value) -> (i64, i64, i64, i64, i64, String) {
    let totals = session.get("totals").unwrap_or(&Value::Null);
    let subtotal = totals
        .get("subtotal")
        .and_then(parse_cents_value)
        .unwrap_or(0);
    let discount = totals
        .get("discount")
        .and_then(parse_cents_value)
        .unwrap_or(0);
    let shipping = totals
        .get("shipping")
        .and_then(parse_cents_value)
        .unwrap_or(0);
    let tax = totals.get("tax").and_then(parse_cents_value).unwrap_or(0);
    let total = totals
        .get("total")
        .and_then(parse_cents_value)
        .or_else(|| session.get("total_cents").and_then(parse_cents_value))
        .unwrap_or(subtotal.saturating_sub(discount));
    let currency = session
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or("USD")
        .to_owned();
    (subtotal, discount, shipping, tax, total, currency)
}

pub async fn quote(
    commerce: &Arc<Commerce>,
    args: &Map<String, Value>,
    call_ctx: &McpToolCallContext,
) -> CallToolResult {
    let seller_url = match resolve_seller_url(args) {
        Ok(u) => u,
        Err(err_res) => return err_res,
    };
    let Some(sku) = args
        .get("sku")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    else {
        return structured_err("Missing required parameter 'sku'", json!({ "seller_url": seller_url }));
    };
    let quantity = args
        .get("quantity")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .max(1);
    let coupon_code = args
        .get("coupon_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let client = match build_http_client() {
        Ok(c) => c,
        Err(err_res) => return err_res,
    };
    let session = match create_acp_session(
        &client,
        &seller_url,
        &sku,
        quantity,
        coupon_code.as_deref(),
        call_ctx,
    )
    .await
    {
        Ok(s) => s,
        Err(err_res) => return err_res,
    };

    let session_id = session
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let (subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents, currency) =
        extract_acp_totals(&session);

    let inspect_ctx = ips::InspectContext {
        source: "proxy".to_owned(),
        seller_id: seller_host_from_url(&seller_url),
        protocol: "MCP".to_owned(),
        method: "POST".to_owned(),
        host: "mcp-gateway".to_owned(),
        path: "/mcp/tools/outrider_commerce_quote".to_owned(),
        user_agent: call_ctx.user_agent.clone(),
        explicit_agent: call_ctx.explicit_agent.clone(),
        tls_ja4: None,
        price_cents: Some(total_cents),
        pass_token: call_ctx.pass_token.clone(),
        status_code: None,
        latency_ms: None,
        traffic_id: None,
        request_headers: call_ctx.request_headers.clone(),
        payload: json!({
            "tool": "outrider_commerce_quote",
            "seller_url": seller_url,
            "sku": sku,
            "quantity": quantity,
            "coupon_code": coupon_code,
            "session_id": session_id,
            "total_cents": total_cents,
        }),
    };

    let (event_id, decision) = match ips::evaluate_and_record(commerce, &inspect_ctx) {
        Ok(res) => res,
        Err(e) => {
            return structured_err(
                format!("IPS evaluation failed: {e}"),
                json!({ "seller_url": seller_url, "session_id": session_id }),
            );
        }
    };

    let payload = json!({
        "ok": decision.allow,
        "allow": decision.allow,
        "ips_verdict": decision.verdict,
        "ips_event_id": event_id,
        "pass_verified": decision.pass_verified,
        "reason": decision.reason,
        "matched_rule_id": decision.matched_rule_id,
        "matched_rule_name": decision.matched_rule_name,
        "agent_family": decision.agent_family,
        "seller_url": seller_url,
        "session_id": session_id,
        "sku": sku,
        "quantity": quantity,
        "coupon_code": coupon_code,
        "subtotal_cents": subtotal_cents,
        "discount_cents": discount_cents,
        "shipping_cents": shipping_cents,
        "tax_cents": tax_cents,
        "total_cents": total_cents,
        "currency": currency,
        "line_items": session.get("line_items").cloned().unwrap_or(Value::Null),
    });

    if decision.allow {
        CallToolResult::structured(payload)
    } else {
        CallToolResult::structured_error(payload)
    }
}

pub async fn checkout(
    commerce: &Arc<Commerce>,
    args: &Map<String, Value>,
    call_ctx: &McpToolCallContext,
) -> CallToolResult {
    let seller_url = match resolve_seller_url(args) {
        Ok(u) => u,
        Err(err_res) => return err_res,
    };
    let client = match build_http_client() {
        Ok(c) => c,
        Err(err_res) => return err_res,
    };

    let explicit_session_id = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let sku = args
        .get("sku")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let quantity = args
        .get("quantity")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .max(1);
    let coupon_code = args
        .get("coupon_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let session = if let Some(sid) = explicit_session_id {
        match fetch_acp_session(&client, &seller_url, &sid, call_ctx).await {
            Ok(s) => s,
            Err(err_res) => return err_res,
        }
    } else if let Some(sku_val) = sku.as_deref() {
        match create_acp_session(
            &client,
            &seller_url,
            sku_val,
            quantity,
            coupon_code.as_deref(),
            call_ctx,
        )
        .await
        {
            Ok(s) => s,
            Err(err_res) => return err_res,
        }
    } else {
        return structured_err(
            "Provide either session_id or sku for checkout",
            json!({ "seller_url": seller_url }),
        );
    };

    let session_id = session
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let (subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents, currency) =
        extract_acp_totals(&session);

    let inspect_ctx = ips::InspectContext {
        source: "proxy".to_owned(),
        seller_id: seller_host_from_url(&seller_url),
        protocol: "MCP".to_owned(),
        method: "POST".to_owned(),
        host: "mcp-gateway".to_owned(),
        path: "/mcp/tools/outrider_commerce_checkout".to_owned(),
        user_agent: call_ctx.user_agent.clone(),
        explicit_agent: call_ctx.explicit_agent.clone(),
        tls_ja4: None,
        price_cents: Some(total_cents),
        pass_token: call_ctx.pass_token.clone(),
        status_code: None,
        latency_ms: None,
        traffic_id: None,
        request_headers: call_ctx.request_headers.clone(),
        payload: json!({
            "tool": "outrider_commerce_checkout",
            "seller_url": seller_url,
            "session_id": session_id,
            "sku": sku,
            "quantity": quantity,
            "coupon_code": coupon_code,
            "total_cents": total_cents,
        }),
    };

    let (event_id, decision) = match ips::evaluate_and_record(commerce, &inspect_ctx) {
        Ok(res) => res,
        Err(e) => {
            return structured_err(
                format!("IPS evaluation failed: {e}"),
                json!({ "seller_url": seller_url, "session_id": session_id }),
            );
        }
    };

    if !decision.allow {
        return CallToolResult::structured_error(json!({
            "ok": false,
            "allow": false,
            "ips_verdict": decision.verdict,
            "ips_event_id": event_id,
            "pass_verified": decision.pass_verified,
            "reason": decision.reason,
            "matched_rule_id": decision.matched_rule_id,
            "matched_rule_name": decision.matched_rule_name,
            "agent_family": decision.agent_family,
            "seller_url": seller_url,
            "session_id": session_id,
            "subtotal_cents": subtotal_cents,
            "discount_cents": discount_cents,
            "shipping_cents": shipping_cents,
            "tax_cents": tax_cents,
            "total_cents": total_cents,
            "currency": currency,
        }));
    }

    let payment_token = if let Some(explicit_pt) = args.get("payment_token").filter(|v| v.is_object())
    {
        explicit_pt.clone()
    } else {
        let token_id = format!("spt_{}", id());
        let merchant_id = session
            .get("payment")
            .and_then(|p| p.get("merchant_id"))
            .and_then(Value::as_str)
            .or_else(|| session.get("seller_id").and_then(Value::as_str))
            .map(str::to_owned)
            .unwrap_or_else(|| seller_host_from_url(&seller_url));
        let expires_at = session
            .get("expires_at")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| {
                (time::OffsetDateTime::now_utc() + time::Duration::minutes(15))
                    .format(&time::format_description::well_known::Rfc3339)
                    .unwrap_or_else(|_| "2099-01-01T00:00:00Z".to_owned())
            });
        let sig_input = format!("{token_id}:{merchant_id}:{total_cents}:{currency}:{expires_at}");
        let signature = format!("{:x}", Sha256::digest(sig_input.as_bytes()));
        json!({
            "token_id": token_id,
            "merchant_id": merchant_id,
            "amount_cents": total_cents,
            "currency": currency,
            "expires_at": expires_at,
            "signature": signature,
        })
    };

    let complete_url = format!("{seller_url}/acp/checkout_sessions/{session_id}/complete");
    let complete_body = json!({
        "payment_token": payment_token,
        "buyer": args.get("buyer").cloned().unwrap_or_else(|| json!({
            "name": "Silvector MCP Buyer",
            "email": "mcp-buyer@silvector.local"
        })),
    });

    let mut req = client
        .post(&complete_url)
        .header("API-Version", "2026-04-17")
        .header("Idempotency-Key", format!("mcp-complete-{}", id()))
        .json(&complete_body);
    if !call_ctx.user_agent.is_empty() {
        req = req.header("User-Agent", &call_ctx.user_agent);
    }
    if let Some(pass) = &call_ctx.pass_token {
        req = req.header("x-silvector-pass", pass);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            return structured_err(
                format!("Failed to reach checkout completion at {complete_url}: {e}"),
                json!({
                    "seller_url": seller_url,
                    "session_id": session_id,
                    "ips_verdict": decision.verdict,
                    "ips_event_id": event_id,
                    "total_cents": total_cents,
                }),
            );
        }
    };
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let completed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    if !status.is_success() {
        let reason = completed
            .get("error")
            .or_else(|| completed.get("reason"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!(
                    "Sell-Side Gateway returned HTTP {} completing checkout",
                    status.as_u16()
                )
            });
        return CallToolResult::structured_error(json!({
            "ok": false,
            "allow": false,
            "ips_verdict": completed.get("verdict").and_then(Value::as_str).unwrap_or(&decision.verdict),
            "ips_event_id": event_id,
            "reason": reason,
            "error": reason,
            "seller_url": seller_url,
            "session_id": session_id,
            "http_status": status.as_u16(),
            "total_cents": total_cents,
            "currency": currency,
        }));
    }

    let order_id = completed
        .get("order")
        .and_then(|o| o.get("order_id"))
        .cloned()
        .or_else(|| completed.get("order_id").cloned())
        .unwrap_or(Value::Null);
    if order_id.is_null() {
        return structured_err(
            "Sell-Side Gateway completion response did not contain an order_id",
            json!({
                "seller_url": seller_url,
                "session_id": session_id,
                "ips_verdict": decision.verdict,
                "ips_event_id": event_id,
                "total_cents": total_cents,
            }),
        );
    }

    CallToolResult::structured(json!({
        "ok": true,
        "allow": true,
        "ips_verdict": decision.verdict,
        "ips_event_id": event_id,
        "pass_verified": decision.pass_verified,
        "reason": decision.reason,
        "matched_rule_id": decision.matched_rule_id,
        "matched_rule_name": decision.matched_rule_name,
        "agent_family": decision.agent_family,
        "seller_url": seller_url,
        "session_id": session_id,
        "order_id": order_id,
        "order": completed.get("order").cloned().unwrap_or(Value::Null),
        "subtotal_cents": subtotal_cents,
        "discount_cents": discount_cents,
        "shipping_cents": shipping_cents,
        "tax_cents": tax_cents,
        "total_cents": total_cents,
        "currency": currency,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        clef::engine::{ClefConfig, ClefEngine},
        commerce::db::Database,
    };

    #[test]
    fn offer_widget_tool_and_resources_advertise_sep1865_and_skybridge() {
        let tool = builtin_tool("outrider_commerce_offer_widget").expect("offer widget tool");
        let meta = tool.meta.expect("tool meta");
        assert_eq!(meta.0["ui"]["resourceUri"], COMMERCE_WIDGET_URI);
        assert_eq!(meta.0["openai/outputTemplate"], COMMERCE_SKYBRIDGE_URI);
        assert_eq!(meta.0["openai/widgetAccessible"], Value::Bool(true));

        let resources = ui_resources();
        assert_eq!(resources.len(), 2);
        assert_eq!(resources[0].uri, COMMERCE_WIDGET_URI);
        assert_eq!(resources[0].mime_type.as_deref(), Some(MCP_APP_MIME));
        assert!(resources[0].meta.as_ref().unwrap().0["ui"]["csp"].is_object());
        assert_eq!(resources[1].uri, COMMERCE_SKYBRIDGE_URI);
        assert_eq!(resources[1].mime_type.as_deref(), Some(SKYBRIDGE_MIME));

        let mcp_html = read_ui_resource(COMMERCE_WIDGET_URI).expect("mcp app resource");
        match &mcp_html.contents[0] {
            ResourceContents::TextResourceContents { text, mime_type, .. } => {
                assert_eq!(mime_type.as_deref(), Some(MCP_APP_MIME));
                assert!(text.contains("ui/initialize"));
                assert!(text.contains("ui/notifications/tool-result"));
                assert!(text.contains("tools/call"));
                assert!(text.contains("window.openai"));
            }
            _ => panic!("expected text resource contents"),
        }
    }

    #[tokio::test]
    async fn offer_widget_without_seller_url_returns_structured_error_without_fake_products() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(":memory:").unwrap();
        let clef = ClefEngine::load(ClefConfig {
            model: None,
            backend: "cpu".to_owned(),
            threads: 1,
            cache_dir: dir.path().to_path_buf(),
            workers: 1,
        })
        .await
        .unwrap();
        let (commerce, _) = Commerce::new(db, clef, dir.path(), false).unwrap();

        let args = serde_json::json!({ "seller_url": "" })
            .as_object()
            .unwrap()
            .clone();
        // Ensure explicit empty seller_url when env is unset returns structured_error with empty products
        if std::env::var_os("OUTRIDER_SELLER_URL").is_none() {
            let res = offer_widget(&commerce, &args).await;
            assert_eq!(res.is_error, Some(true));
            let sc = res.structured_content.expect("structuredContent");
            assert_eq!(sc["ok"], Value::Bool(false));
            assert_eq!(sc["products"], json!([]));
        }
    }
}
