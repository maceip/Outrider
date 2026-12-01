//! Standalone Silvector Seller SDK Collector (`silvector-collector`).
//!
//! Pulls directly from `silvector-core` (`core/`) so Marketplace Seller SDK deployments
//! evaluate the exact same policy rules, agent fingerprints, and SQLite ledger as the
//! full Frontier Runtime — with zero MITM proxy or TLS certificate requirements.

use anyhow::{Context, Result};
use bytes::Bytes;
use clap::Parser;
use http_body_util::{BodyExt, Full, Limited, combinators::BoxBody};
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::{
    rt::{TokioExecutor, TokioIo},
    server::conn::auto,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::net::TcpListener;

#[derive(Parser, Debug)]
#[command(name = "silvector-collector", about = "Lightweight Silvector SDK Collector backed by silvector-core")]
struct Cli {
    /// Listening address for the SDK Collector API
    #[arg(short, long, default_value = "127.0.0.1:8095")]
    listen: SocketAddr,

    /// Path to SQLite database (can point to the same DB used by Frontier Runtime)
    #[arg(long, default_value = ":memory:")]
    db: PathBuf,
}

type HttpResponse = Response<BoxBody<Bytes, anyhow::Error>>;

fn json_res(status: u16, value: Value) -> HttpResponse {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("access-control-allow-origin", "*")
        .header("access-control-allow-methods", "GET,POST,OPTIONS")
        .header(
            "access-control-allow-headers",
            "Content-Type,Authorization,X-Silvector-Key,X-Silvector-Pass",
        )
        .body(
            Full::new(Bytes::from(value.to_string()))
                .map_err(|never| match never {})
                .boxed(),
        )
        .expect("valid HTTP response")
}

async fn handle(
    db: Arc<Mutex<Connection>>,
    listen_addr: SocketAddr,
    req: Request<Incoming>,
) -> Result<HttpResponse, std::convert::Infallible> {
    let method = req.method().as_str().to_owned();
    let path = req.uri().path().to_owned();

    if method == "OPTIONS" {
        return Ok(json_res(200, json!({"ok": true})));
    }

    if method == "GET" && (path == "/__proxyfor__/sdk/health" || path == "/health") {
        return Ok(json_res(
            200,
            json!({
                "ok": true,
                "service": "silvector-seller-sdk-collector",
                "mode": "standalone-sdk-collector",
                "core": "silvector-core",
                "version": env!("CARGO_PKG_VERSION"),
                "listen_addr": listen_addr.to_string(),
            }),
        ));
    }

    if method == "GET" && (path == "/__proxyfor__/sdk/state" || path == "/state") {
        let res = db
            .lock()
            .map_err(|_| anyhow::anyhow!("db lock poisoned"))
            .and_then(|conn| silvector_core::query_state(&conn));
        return Ok(match res {
            Ok(v) => json_res(200, v),
            Err(e) => json_res(500, json!({"error": format!("{e:#}")})),
        });
    }

    if method != "POST" {
        return Ok(json_res(405, json!({"error": "Method not allowed"})));
    }

    let bytes = match Limited::new(req.into_body(), 512 * 1024).collect().await {
        Ok(b) => b.to_bytes(),
        Err(e) => return Ok(json_res(413, json!({"error": e.to_string()}))),
    };
    let body: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => return Ok(json_res(400, json!({"error": e.to_string()}))),
    };

    if path == "/__proxyfor__/sdk/rules" || path == "/rules" {
        let res = db
            .lock()
            .map_err(|_| anyhow::anyhow!("db lock poisoned"))
            .and_then(|conn| silvector_core::upsert_rule(&conn, &body));
        return Ok(match res {
            Ok(rule) => json_res(200, serde_json::to_value(rule).unwrap_or_else(|_| json!({}))),
            Err(e) => json_res(422, json!({"error": format!("{e:#}")})),
        });
    }

    if path == "/__proxyfor__/sdk/evaluate" || path == "/evaluate" {
        let ctx = silvector_core::parse_sdk_context(&body);
        let res = db
            .lock()
            .map_err(|_| anyhow::anyhow!("db lock poisoned"))
            .and_then(|conn| {
                let rules = silvector_core::list_rules(&conn)?;
                let decision = silvector_core::evaluate_against_rules(&rules, &ctx, false);
                let event_id = silvector_core::record_event(&conn, &ctx, &decision)?;
                Ok((event_id, decision))
            });
        return Ok(match res {
            Ok((event_id, d)) => json_res(
                200,
                json!({
                    "event_id": event_id,
                    "verdict": d.verdict,
                    "allow": d.allow,
                    "pass_verified": d.pass_verified,
                    "matched_rule_id": d.matched_rule_id,
                    "matched_rule_name": d.matched_rule_name,
                    "agent_family": d.agent_family,
                    "reason": d.reason,
                }),
            ),
            Err(e) => json_res(500, json!({"error": format!("{e:#}")})),
        });
    }

    if path == "/__proxyfor__/sdk/ingest" || path == "/ingest" {
        let items: Vec<&Value> = if let Some(arr) = body.get("events").and_then(Value::as_array) {
            arr.iter().collect()
        } else {
            vec![&body]
        };
        let res = db
            .lock()
            .map_err(|_| anyhow::anyhow!("db lock poisoned"))
            .and_then(|conn| {
                let rules = silvector_core::list_rules(&conn)?;
                let mut results = Vec::with_capacity(items.len());
                for item in items {
                    let ctx = silvector_core::parse_sdk_context(item);
                    let decision = silvector_core::evaluate_against_rules(&rules, &ctx, false);
                    let event_id = silvector_core::record_event(&conn, &ctx, &decision)?;
                    results.push(json!({
                        "event_id": event_id,
                        "verdict": decision.verdict,
                        "allow": decision.allow,
                        "agent_family": decision.agent_family,
                        "matched_rule_id": decision.matched_rule_id,
                    }));
                }
                Ok(results)
            });
        return Ok(match res {
            Ok(results) => json_res(200, json!({"accepted": results.len(), "results": results})),
            Err(e) => json_res(500, json!({"error": format!("{e:#}")})),
        });
    }

    Ok(json_res(404, json!({"error": "Unknown collector endpoint"})))
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let conn = if cli.db.as_os_str() == ":memory:" {
        Connection::open_in_memory()?
    } else {
        if let Some(parent) = cli.db.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        Connection::open(&cli.db)?
    };
    conn.execute_batch("PRAGMA journal_mode=WAL;")?;
    silvector_core::ensure_ips_schema(&conn)?;
    let db = Arc::new(Mutex::new(conn));

    let listener = TcpListener::bind(cli.listen)
        .await
        .with_context(|| format!("Failed to bind SDK collector on {}", cli.listen))?;
    let bound = listener.local_addr()?;
    println!("Silvector SDK Collector (silvector-core) listening at http://{bound}");

    loop {
        let (stream, _) = listener.accept().await?;
        let db = db.clone();
        tokio::spawn(async move {
            let _ = auto::Builder::new(TokioExecutor::new())
                .serve_connection(
                    TokioIo::new(stream),
                    service_fn(move |req| handle(db.clone(), bound, req)),
                )
                .await;
        });
    }
}
