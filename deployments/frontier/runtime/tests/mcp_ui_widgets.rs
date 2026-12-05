mod common;

use anyhow::{Context, Result};
use proxyfor::{
    clef::engine::{ClefConfig, ClefEngine},
    commerce::{Commerce, db::Database, ips},
    fingerprint::active::ProbePolicy,
    mcp_gateway::ui_widgets::{
        COMMERCE_SKYBRIDGE_URI, COMMERCE_WIDGET_URI, MCP_APP_MIME, SKYBRIDGE_MIME, UI_EXTENSION_ID,
        insert_ui_extension,
    },
    server::ServerBuilder,
};
use rmcp::{
    ClientLifecycleMode, ClientServiceExt,
    model::*,
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Map, Value, json};
use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::Duration,
};

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("canonical repo root")
}

fn rmcp_http_client() -> Result<reqwest13::Client> {
    Ok(reqwest13::Client::builder().no_proxy().build()?)
}

fn call_params(name: &str, args: Value) -> Result<CallToolRequestParams> {
    let mut params = CallToolRequestParams::new(name.to_owned());
    let map: Map<String, Value> = serde_json::from_value(args)?;
    params.arguments = Some(map);
    Ok(params)
}

async fn start_meridian_gateway(
    db_path: &std::path::Path,
    silvector_url: &str,
) -> Result<(String, ChildGuard)> {
    let probe = std::net::TcpListener::bind("127.0.0.1:0")?;
    let port = probe.local_addr()?.port();
    drop(probe);

    let root = repo_root();
    let script = root.join("modules/commerce-sandbox/sell-side-gateway/server.mjs");
    anyhow::ensure!(
        script.exists(),
        "Sell-Side Gateway entrypoint missing at {}",
        script.display()
    );

    let child = Command::new("node")
        .arg(&script)
        .arg("--seller")
        .arg("meridian-audio")
        .arg("--port")
        .arg(port.to_string())
        .arg("--db-path")
        .arg(db_path)
        .arg("--silvector-url")
        .arg(silvector_url)
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("Failed to spawn node sell-side-gateway/server.mjs")?;

    let guard = ChildGuard(child);
    let base_url = format!("http://127.0.0.1:{port}");
    let health_url = format!("{base_url}/health");
    let http = reqwest::Client::builder().no_proxy().build()?;

    let mut ready = false;
    for _ in 0..100 {
        if let Ok(res) = http.get(&health_url).send().await
            && res.status().is_success()
        {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    anyhow::ensure!(
        ready,
        "Sell-Side Gateway did not become healthy at {health_url}"
    );

    Ok((base_url, guard))
}

#[tokio::test]
async fn mcp_ui_widgets_v2025_11_25_handshake_resources_and_live_ips_checkout() -> Result<()> {
    let _ = tokio_rustls::rustls::crypto::ring::default_provider().install_default();
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("outrider.db");
    let db = Database::open(&db_path)?;
    let engine = ClefEngine::load(ClefConfig {
        model: None,
        backend: "cpu".into(),
        threads: 1,
        cache_dir: dir.path().into(),
        workers: 1,
    })
    .await?;
    let (rt, _) = Commerce::new(db, engine, dir.path(), false)?;
    *rt.probe_policy.write().unwrap() = ProbePolicy::Off;

    // Seed $200 Margin Floor IPS rule on MCP widget tool paths (/mcp/tools/*)
    ips::upsert_rule(
        &rt,
        &json!({
            "name": "MCP Commerce Widget $200 Margin Floor",
            "source_scope": "any",
            "host_pattern": "",
            "path_prefix": "/mcp/tools/",
            "agent_pattern": "",
            "min_price_cents": 20000,
            "action": "block",
            "priority": 10,
            "enabled": true,
        }),
        "admin:test",
    )?;

    let server = ServerBuilder::new(common::build_ca()?)
        .commerce(rt.clone())
        .web(true)
        .build();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let stop = server.run(listener).await?;
    let frontier_url = format!("http://{addr}");

    // Start real live Sell-Side Gateway (Meridian Audio SQLite mode) pointing to Frontier
    let seller_db = dir.path().join("meridian-audio.sqlite");
    let (seller_url, _gateway_guard) = start_meridian_gateway(&seller_db, &frontier_url).await?;

    // Connect an rmcp client advertising io.modelcontextprotocol/ui extension with V_2025_11_25 initialize
    let mut capabilities = ClientCapabilities::default();
    insert_ui_extension(&mut capabilities.extensions);
    let client_config = ClientConfig::new(
        capabilities,
        Implementation::new("mcp-ui-widgets-e2e", "1.0.0"),
    )
    .with_protocol_version(ProtocolVersion::V_2025_11_25);

    let session_secret = uuid::Uuid::new_v4().to_string();
    let mut cfg = StreamableHttpClientTransportConfig::with_uri(format!("{frontier_url}/mcp"));
    cfg.custom_headers
        .insert("outrider-session-id".parse()?, session_secret.parse()?);
    let transport = StreamableHttpClientTransport::with_client(rmcp_http_client()?, cfg);
    let client = client_config
        .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
        .await?;

    let peer_info = client
        .peer_info()
        .context("Server peer_info missing after V_2025_11_25 initialize")?;
    assert_eq!(peer_info.protocol_version, ProtocolVersion::V_2025_11_25);
    let server_ui_ext = peer_info
        .capabilities
        .extensions
        .as_ref()
        .and_then(|ext| ext.get(UI_EXTENSION_ID))
        .context("Server did not advertise io.modelcontextprotocol/ui extension")?;
    assert_eq!(server_ui_ext["mimeTypes"], json!([MCP_APP_MIME]));

    // 1. Verify tools/list exposes outrider_commerce_offer_widget with SEP-1865 + Skybridge metadata
    let tools = client.list_all_tools().await?;
    let offer_tool = tools
        .iter()
        .find(|t| t.name == "outrider_commerce_offer_widget")
        .context("outrider_commerce_offer_widget missing from tools/list")?;
    let offer_meta = offer_tool
        .meta
        .as_ref()
        .context("outrider_commerce_offer_widget missing _meta")?;
    assert_eq!(offer_meta.0["ui"]["resourceUri"], COMMERCE_WIDGET_URI);
    assert_eq!(
        offer_meta.0["openai/outputTemplate"],
        COMMERCE_SKYBRIDGE_URI
    );
    assert_eq!(offer_meta.0["openai/widgetAccessible"], Value::Bool(true));
    assert!(tools.iter().any(|t| t.name == "outrider_commerce_quote"));
    assert!(tools.iter().any(|t| t.name == "outrider_commerce_checkout"));

    // 2. Verify resources/list and resources/read return MCP Apps SEP-1865 & Skybridge HTML with CSP
    let resources = client.list_all_resources().await?;
    assert!(resources.iter().any(|r| r.uri == COMMERCE_WIDGET_URI));
    assert!(resources.iter().any(|r| r.uri == COMMERCE_SKYBRIDGE_URI));

    let mcp_app_res = client
        .read_resource(ReadResourceRequestParams::new(COMMERCE_WIDGET_URI))
        .await?;
    match mcp_app_res
        .contents
        .first()
        .context("Missing MCP App resource contents")?
    {
        ResourceContents::TextResourceContents {
            uri,
            mime_type,
            text,
            meta,
        } => {
            assert_eq!(uri, COMMERCE_WIDGET_URI);
            assert_eq!(mime_type.as_deref(), Some(MCP_APP_MIME));
            assert!(
                meta.as_ref()
                    .and_then(|m| m.0.get("ui"))
                    .and_then(|u| u.get("csp"))
                    .is_some(),
                "MCP App resource missing _meta.ui.csp"
            );
            assert!(text.contains("ui/initialize"));
            assert!(text.contains("ui/notifications/tool-result"));
            assert!(text.contains("tools/call"));
        }
        other => anyhow::bail!("Expected text resource for MCP App widget, got {other:?}"),
    }

    let skybridge_res = client
        .read_resource(ReadResourceRequestParams::new(COMMERCE_SKYBRIDGE_URI))
        .await?;
    match skybridge_res
        .contents
        .first()
        .context("Missing Skybridge resource contents")?
    {
        ResourceContents::TextResourceContents {
            uri,
            mime_type,
            text,
            meta,
        } => {
            assert_eq!(uri, COMMERCE_SKYBRIDGE_URI);
            assert_eq!(mime_type.as_deref(), Some(SKYBRIDGE_MIME));
            assert!(
                meta.as_ref()
                    .and_then(|m| m.0.get("ui"))
                    .and_then(|u| u.get("csp"))
                    .is_some(),
                "Skybridge resource missing _meta.ui.csp"
            );
            assert!(text.contains("window.openai"));
        }
        other => anyhow::bail!("Expected text resource for Skybridge widget, got {other:?}"),
    }

    // 3. Invoke outrider_commerce_offer_widget against live Sell-Side Gateway
    let offer_res = match client
        .call_tool_once(call_params(
            "outrider_commerce_offer_widget",
            json!({ "seller_url": seller_url }),
        )?)
        .await?
    {
        CallToolResponse::Complete(r) => r,
        other => anyhow::bail!("Expected Complete offer_widget result, got {other:?}"),
    };
    assert_ne!(offer_res.is_error, Some(true));
    let offer_sc = offer_res
        .structured_content
        .context("offer_widget missing structuredContent")?;
    assert_eq!(offer_sc["ok"], Value::Bool(true));
    assert_eq!(offer_sc["margin_floor_cents"], json!(20000));
    let products = offer_sc["products"]
        .as_array()
        .context("offer_widget products must be an array")?;
    assert!(
        products
            .iter()
            .any(|p| p["sku"] == "PRO-ANC-900" && p["price_cents"] == 23900),
        "Expected live PRO-ANC-900 from Meridian Audio gateway, got {products:?}"
    );

    // 4. Invoke outrider_commerce_quote with below-floor coupon DEEP35 ($155.35 < $200.00) -> IPS BLOCK
    let blocked_quote_res = match client
        .call_tool_once(call_params(
            "outrider_commerce_quote",
            json!({
                "seller_url": seller_url,
                "sku": "PRO-ANC-900",
                "quantity": 1,
                "coupon_code": "DEEP35"
            }),
        )?)
        .await?
    {
        CallToolResponse::Complete(r) => r,
        other => anyhow::bail!("Expected Complete quote result, got {other:?}"),
    };
    assert_eq!(blocked_quote_res.is_error, Some(true));
    let blocked_quote_sc = blocked_quote_res
        .structured_content
        .context("blocked quote missing structuredContent")?;
    assert_eq!(blocked_quote_sc["allow"], Value::Bool(false));
    assert_eq!(blocked_quote_sc["ips_verdict"], json!("BLOCK"));
    assert_eq!(blocked_quote_sc["total_cents"], json!(15535));
    assert!(
        blocked_quote_sc["ips_event_id"].as_i64().unwrap_or(0) > 0,
        "Expected positive ips_event_id in blocked quote: {blocked_quote_sc}"
    );

    // 5. Invoke outrider_commerce_checkout with DEEP35 -> IPS BLOCK + zero order created
    let blocked_checkout_res = match client
        .call_tool_once(call_params(
            "outrider_commerce_checkout",
            json!({
                "seller_url": seller_url,
                "sku": "PRO-ANC-900",
                "quantity": 1,
                "coupon_code": "DEEP35"
            }),
        )?)
        .await?
    {
        CallToolResponse::Complete(r) => r,
        other => anyhow::bail!("Expected Complete checkout result, got {other:?}"),
    };
    assert_eq!(blocked_checkout_res.is_error, Some(true));
    let blocked_checkout_sc = blocked_checkout_res
        .structured_content
        .context("blocked checkout missing structuredContent")?;
    assert_eq!(blocked_checkout_sc["allow"], Value::Bool(false));
    assert_eq!(blocked_checkout_sc["ips_verdict"], json!("BLOCK"));
    assert!(blocked_checkout_sc["ips_event_id"].as_i64().unwrap_or(0) > 0);
    assert!(blocked_checkout_sc.get("order_id").is_none());

    let http = reqwest::Client::builder().no_proxy().build()?;
    let orders_before: Value = http
        .get(format!("{seller_url}/api/orders"))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(
        orders_before["orders"].as_array().map(Vec::len),
        Some(0),
        "Blocked checkout must not create any order on Sell-Side Gateway"
    );

    // 6. Invoke outrider_commerce_quote at list price ($239.00 >= $200.00) -> ALLOW
    let allowed_quote_res = match client
        .call_tool_once(call_params(
            "outrider_commerce_quote",
            json!({
                "seller_url": seller_url,
                "sku": "PRO-ANC-900",
                "quantity": 1
            }),
        )?)
        .await?
    {
        CallToolResponse::Complete(r) => r,
        other => anyhow::bail!("Expected Complete allowed quote result, got {other:?}"),
    };
    assert_ne!(allowed_quote_res.is_error, Some(true));
    let allowed_quote_sc = allowed_quote_res
        .structured_content
        .context("allowed quote missing structuredContent")?;
    assert_eq!(allowed_quote_sc["allow"], Value::Bool(true));
    assert_eq!(allowed_quote_sc["ips_verdict"], json!("ALLOW"));
    assert_eq!(allowed_quote_sc["total_cents"], json!(23900));
    let session_id = allowed_quote_sc["session_id"]
        .as_str()
        .context("allowed quote missing session_id")?
        .to_owned();

    // 7. Invoke outrider_commerce_checkout with allowed session_id -> ALLOW + real persisted order_id > 0
    let allowed_checkout_res = match client
        .call_tool_once(call_params(
            "outrider_commerce_checkout",
            json!({
                "seller_url": seller_url,
                "session_id": session_id
            }),
        )?)
        .await?
    {
        CallToolResponse::Complete(r) => r,
        other => anyhow::bail!("Expected Complete allowed checkout result, got {other:?}"),
    };
    assert_ne!(allowed_checkout_res.is_error, Some(true));
    let allowed_checkout_sc = allowed_checkout_res
        .structured_content
        .context("allowed checkout missing structuredContent")?;
    assert_eq!(allowed_checkout_sc["allow"], Value::Bool(true));
    assert_eq!(allowed_checkout_sc["ips_verdict"], json!("ALLOW"));
    assert_eq!(allowed_checkout_sc["total_cents"], json!(23900));
    assert!(allowed_checkout_sc["ips_event_id"].as_i64().unwrap_or(0) > 0);
    let order_id = allowed_checkout_sc["order_id"]
        .as_i64()
        .context("allowed checkout missing numeric order_id")?;
    assert!(order_id > 0);

    let orders_after: Value = http
        .get(format!("{seller_url}/api/orders"))
        .send()
        .await?
        .json()
        .await?;
    let persisted_orders = orders_after["orders"]
        .as_array()
        .context("Gateway /api/orders missing orders array")?;
    assert_eq!(persisted_orders.len(), 1);
    let persisted_order_id = persisted_orders[0]["order_id"]
        .as_i64()
        .or_else(|| {
            persisted_orders[0]["order_id"]
                .as_str()
                .and_then(|s| s.parse::<i64>().ok())
        })
        .context("persisted order_id missing")?;
    assert_eq!(persisted_order_id, order_id);
    assert_eq!(persisted_orders[0]["total_cents"], json!(23900));

    // 8. Verify fail-closed zero-fabrication behavior when seller_url is unreachable
    let unreachable_res = match client
        .call_tool_once(call_params(
            "outrider_commerce_offer_widget",
            json!({ "seller_url": "http://127.0.0.1:9" }),
        )?)
        .await?
    {
        CallToolResponse::Complete(r) => r,
        other => anyhow::bail!("Expected Complete error result for unreachable seller, got {other:?}"),
    };
    assert_eq!(unreachable_res.is_error, Some(true));
    let unreachable_sc = unreachable_res
        .structured_content
        .context("unreachable result missing structuredContent")?;
    assert_eq!(unreachable_sc["ok"], Value::Bool(false));
    assert_eq!(unreachable_sc["products"], json!([]));

    // 9. Verify Outrider IPS SQLite ledger persisted the MCP BLOCK and ALLOW events
    let ips_state = ips::state(&rt)?;
    let events_arr = ips_state["events"]
        .as_array()
        .context("ips state events must be an array")?;
    assert!(
        events_arr
            .iter()
            .any(|e| e["protocol"] == "MCP" && e["verdict"] == "BLOCK" && e["price_cents"] == 15535),
        "Expected MCP BLOCK ips_events row at 15535 cents"
    );
    assert!(
        events_arr
            .iter()
            .any(|e| e["protocol"] == "MCP" && e["verdict"] == "ALLOW" && e["price_cents"] == 23900),
        "Expected MCP ALLOW ips_events row at 23900 cents"
    );

    client.cancel().await?;
    let _ = stop.send(());
    Ok(())
}
