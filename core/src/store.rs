//! Shared SQLite persistence for IPS rules and real captured events.
//!
//! Both `deployments/frontier/runtime` and `deployments/sdk/collector` read and write
//! the exact same SQLite schema through this module.

use crate::policy::{InspectContext, IpsDecision, IpsRule};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

pub const IPS_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS ips_rules (
 rule_id TEXT PRIMARY KEY,
 name TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN(0,1)),
 priority INTEGER NOT NULL DEFAULT 100,
 source_scope TEXT NOT NULL DEFAULT 'any',
 host_pattern TEXT NOT NULL DEFAULT '',
 path_prefix TEXT NOT NULL DEFAULT '',
 agent_pattern TEXT NOT NULL DEFAULT '',
 min_price_cents INTEGER,
 action TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ips_events (
 event_id INTEGER PRIMARY KEY AUTOINCREMENT,
 ts_ms INTEGER NOT NULL,
 source TEXT NOT NULL,
 seller_id TEXT NOT NULL DEFAULT '',
 protocol TEXT NOT NULL,
 method TEXT NOT NULL,
 host TEXT NOT NULL,
 path TEXT NOT NULL,
 agent_family TEXT NOT NULL,
 user_agent TEXT NOT NULL DEFAULT '',
 tls_ja4 TEXT,
 verdict TEXT NOT NULL,
 matched_rule_id TEXT,
 matched_rule_name TEXT,
 status_code INTEGER,
 latency_ms INTEGER,
 price_cents INTEGER,
 traffic_id INTEGER,
 pass_verified INTEGER NOT NULL DEFAULT 0 CHECK(pass_verified IN(0,1)),
 request_headers TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(request_headers)),
 payload TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload))
);
CREATE INDEX IF NOT EXISTS ips_events_ts ON ips_events(ts_ms DESC);
CREATE INDEX IF NOT EXISTS ips_events_source ON ips_events(source, event_id DESC);
";

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock before epoch")
        .as_secs() as i64
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock before epoch")
        .as_millis() as i64
}

pub fn ensure_ips_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(IPS_SCHEMA_SQL)?;
    Ok(())
}

pub fn list_rules(conn: &Connection) -> Result<Vec<IpsRule>> {
    let mut stmt = conn.prepare(
        "SELECT rule_id, name, enabled, priority, source_scope, host_pattern, path_prefix,
                agent_pattern, min_price_cents, action, created_at
         FROM ips_rules
         ORDER BY priority ASC, created_at ASC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(IpsRule {
                rule_id: r.get(0)?,
                name: r.get(1)?,
                enabled: r.get::<_, i64>(2)? != 0,
                priority: r.get(3)?,
                source_scope: r.get(4)?,
                host_pattern: r.get(5)?,
                path_prefix: r.get(6)?,
                agent_pattern: r.get(7)?,
                min_price_cents: r.get(8)?,
                action: r.get(9)?,
                created_at: r.get(10)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn upsert_rule(conn: &Connection, body: &Value) -> Result<IpsRule> {
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .context("Missing rule name")?
        .to_owned();
    let action = body
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("alert")
        .to_ascii_lowercase();
    ensure!(
        matches!(action.as_str(), "allow" | "alert" | "block" | "require_pass"),
        "Invalid IPS action '{action}' (expected allow, alert, block, or require_pass)"
    );
    let source_scope = body
        .get("source_scope")
        .and_then(Value::as_str)
        .unwrap_or("any")
        .to_ascii_lowercase();
    ensure!(
        matches!(source_scope.as_str(), "any" | "proxy" | "sdk"),
        "Invalid source_scope '{source_scope}' (expected any, proxy, or sdk)"
    );
    let rule_id = body
        .get("rule_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("rule-{}", &uuid::Uuid::new_v4().to_string()[..8]));
    let enabled = body.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let priority = body.get("priority").and_then(Value::as_i64).unwrap_or(100);
    let host_pattern = body
        .get("host_pattern")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let path_prefix = body
        .get("path_prefix")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let agent_pattern = body
        .get("agent_pattern")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let min_price_cents = body.get("min_price_cents").and_then(Value::as_i64);
    let created_at = now_secs();

    let rule = IpsRule {
        rule_id,
        name,
        enabled,
        priority,
        source_scope,
        host_pattern,
        path_prefix,
        agent_pattern,
        min_price_cents,
        action,
        created_at,
    };

    conn.execute(
        "INSERT INTO ips_rules (
            rule_id, name, enabled, priority, source_scope, host_pattern,
            path_prefix, agent_pattern, min_price_cents, action, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(rule_id) DO UPDATE SET
            name=excluded.name,
            enabled=excluded.enabled,
            priority=excluded.priority,
            source_scope=excluded.source_scope,
            host_pattern=excluded.host_pattern,
            path_prefix=excluded.path_prefix,
            agent_pattern=excluded.agent_pattern,
            min_price_cents=excluded.min_price_cents,
            action=excluded.action",
        params![
            rule.rule_id,
            rule.name,
            i64::from(rule.enabled),
            rule.priority,
            rule.source_scope,
            rule.host_pattern,
            rule.path_prefix,
            rule.agent_pattern,
            rule.min_price_cents,
            rule.action,
            rule.created_at,
        ],
    )?;

    Ok(rule)
}

pub fn toggle_rule(conn: &Connection, rule_id: &str, enabled: bool) -> Result<()> {
    let changed = conn.execute(
        "UPDATE ips_rules SET enabled=?1 WHERE rule_id=?2",
        params![i64::from(enabled), rule_id],
    )?;
    ensure!(changed > 0, "Unknown IPS rule '{rule_id}'");
    Ok(())
}

pub fn delete_rule(conn: &Connection, rule_id: &str) -> Result<()> {
    let changed = conn.execute("DELETE FROM ips_rules WHERE rule_id=?1", [rule_id])?;
    ensure!(changed > 0, "Unknown IPS rule '{rule_id}'");
    Ok(())
}

pub fn clear_events(conn: &Connection) -> Result<usize> {
    Ok(conn.execute("DELETE FROM ips_events", [])?)
}

pub fn record_event(
    conn: &Connection,
    ctx: &InspectContext,
    decision: &IpsDecision,
) -> Result<i64> {
    let ts_ms = now_ms();
    conn.execute(
        "INSERT INTO ips_events (
            ts_ms, source, seller_id, protocol, method, host, path,
            agent_family, user_agent, tls_ja4, verdict, matched_rule_id,
            matched_rule_name, status_code, latency_ms, price_cents,
            traffic_id, pass_verified, request_headers, payload
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7,
            ?8, ?9, ?10, ?11, ?12,
            ?13, ?14, ?15, ?16,
            ?17, ?18, ?19, ?20
        )",
        params![
            ts_ms,
            ctx.source,
            ctx.seller_id,
            ctx.protocol,
            ctx.method,
            ctx.host,
            ctx.path,
            decision.agent_family,
            ctx.user_agent,
            ctx.tls_ja4,
            decision.verdict,
            decision.matched_rule_id,
            decision.matched_rule_name,
            ctx.status_code,
            ctx.latency_ms,
            ctx.price_cents,
            ctx.traffic_id,
            i64::from(decision.pass_verified),
            ctx.request_headers.to_string(),
            ctx.payload.to_string(),
        ],
    )?;
    let inserted = conn.last_insert_rowid();

    let _ = conn.execute(
        "DELETE FROM ips_events WHERE event_id NOT IN (SELECT event_id FROM ips_events ORDER BY event_id DESC LIMIT 1000)",
        [],
    );

    Ok(inserted)
}

pub fn query_state(conn: &Connection) -> Result<Value> {
    let rules = list_rules(conn)?;
    let mut stmt = conn.prepare(
        "SELECT event_id, ts_ms, source, seller_id, protocol, method, host, path,
                agent_family, user_agent, tls_ja4, verdict, matched_rule_id,
                matched_rule_name, status_code, latency_ms, price_cents,
                traffic_id, pass_verified, request_headers, payload
         FROM ips_events
         ORDER BY event_id DESC
         LIMIT 300",
    )?;
    let events = stmt
        .query_map([], |r| {
            let req_headers_str: String = r.get(19)?;
            let payload_str: String = r.get(20)?;
            Ok(json!({
                "event_id": r.get::<_, i64>(0)?,
                "ts_ms": r.get::<_, i64>(1)?,
                "source": r.get::<_, String>(2)?,
                "seller_id": r.get::<_, String>(3)?,
                "protocol": r.get::<_, String>(4)?,
                "method": r.get::<_, String>(5)?,
                "host": r.get::<_, String>(6)?,
                "path": r.get::<_, String>(7)?,
                "agent_family": r.get::<_, String>(8)?,
                "user_agent": r.get::<_, String>(9)?,
                "tls_ja4": r.get::<_, Option<String>>(10)?,
                "verdict": r.get::<_, String>(11)?,
                "matched_rule_id": r.get::<_, Option<String>>(12)?,
                "matched_rule_name": r.get::<_, Option<String>>(13)?,
                "status_code": r.get::<_, Option<i64>>(14)?,
                "latency_ms": r.get::<_, Option<i64>>(15)?,
                "price_cents": r.get::<_, Option<i64>>(16)?,
                "traffic_id": r.get::<_, Option<i64>>(17)?,
                "pass_verified": r.get::<_, i64>(18)? != 0,
                "request_headers": serde_json::from_str::<Value>(&req_headers_str).unwrap_or_else(|_| json!({})),
                "payload": serde_json::from_str::<Value>(&payload_str).unwrap_or_else(|_| json!({})),
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let total_events: i64 = conn.query_row("SELECT COUNT(*) FROM ips_events", [], |r| r.get(0))?;
    let proxy_events: i64 = conn.query_row("SELECT COUNT(*) FROM ips_events WHERE source='proxy'", [], |r| r.get(0))?;
    let sdk_events: i64 = conn.query_row("SELECT COUNT(*) FROM ips_events WHERE source='sdk'", [], |r| r.get(0))?;
    let blocked_events: i64 = conn.query_row(
        "SELECT COUNT(*) FROM ips_events WHERE verdict IN ('BLOCK', 'PASS_REQUIRED')",
        [],
        |r| r.get(0),
    )?;
    let alert_events: i64 = conn.query_row("SELECT COUNT(*) FROM ips_events WHERE verdict='ALERT'", [], |r| r.get(0))?;
    let unique_agents: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT agent_family) FROM ips_events",
        [],
        |r| r.get(0),
    )?;
    let unique_sellers: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT seller_id) FROM ips_events WHERE seller_id != ''",
        [],
        |r| r.get(0),
    )?;

    Ok(json!({
        "rules": rules,
        "events": events,
        "stats": {
            "total_events": total_events,
            "proxy_events": proxy_events,
            "sdk_events": sdk_events,
            "blocked_events": blocked_events,
            "alert_events": alert_events,
            "unique_agents": unique_agents,
            "unique_sellers": unique_sellers,
        },
    }))
}
