//! Real-time Network IPS rule evaluation and Marketplace Seller SDK ingestion.
//!
//! Both Shape 1 (VPC/Network Proxy) and Shape 2 (Marketplace Seller SDK) flow through
//! this module into persisted SQLite tables (`ips_rules`, `ips_events`, `agent_sessions`)
//! and broadcast live updates over `/__proxyfor__/commerce/events`.

use super::{
    Commerce,
    db::{id, now, now_ms},
    receipt::SignedReceipt,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpsRule {
    pub rule_id: String,
    pub name: String,
    pub enabled: bool,
    pub priority: i64,
    /// `any` | `proxy` | `sdk`
    pub source_scope: String,
    pub host_pattern: String,
    pub path_prefix: String,
    pub agent_pattern: String,
    pub min_price_cents: Option<i64>,
    /// `allow` | `alert` | `block` | `require_pass`
    pub action: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct IpsDecision {
    pub verdict: String, // ALLOW | ALERT | BLOCK | PASS_REQUIRED
    pub allow: bool,
    pub pass_verified: bool,
    pub matched_rule_id: Option<String>,
    pub matched_rule_name: Option<String>,
    pub agent_family: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct InspectContext {
    pub source: String, // "proxy" | "sdk"
    pub seller_id: String,
    pub protocol: String, // HTTP | HTTPS | MCP | SDK_HTTP | SDK_MCP | SDK_AGENT
    pub method: String,
    pub host: String,
    pub path: String,
    pub user_agent: String,
    pub explicit_agent: Option<String>,
    pub tls_ja4: Option<String>,
    pub price_cents: Option<i64>,
    pub pass_token: Option<String>,
    pub status_code: Option<i64>,
    pub latency_ms: Option<i64>,
    pub traffic_id: Option<i64>,
    pub request_headers: Value,
    pub payload: Value,
}

/// Deterministic agent classification from real HTTP headers, MCP client names, or SDK identity.
/// Never invents signals: falls back to the literal User-Agent token or "Direct HTTP Client".
pub fn classify_agent(
    user_agent: &str,
    headers: &Value,
    explicit_agent: Option<&str>,
) -> String {
    if let Some(explicit) = explicit_agent.map(str::trim).filter(|s| !s.is_empty()) {
        return explicit.to_owned();
    }
    if let Some(obj) = headers.as_object() {
        for key in ["x-agent-id", "x-silvector-agent", "x-outrider-agent", "x-shopping-agent"] {
            for (k, v) in obj {
                if k.eq_ignore_ascii_case(key)
                    && let Some(val) = v.as_str().map(str::trim).filter(|s| !s.is_empty())
                {
                    return val.to_owned();
                }
            }
        }
    }
    let ua = user_agent.trim();
    let lower = ua.to_ascii_lowercase();
    if lower.contains("chatgpt-user") || lower.contains("oai-searchbot") || lower.contains("openai")
    {
        return "OpenAI Shopping Agent".to_owned();
    }
    if lower.contains("claudebot") || lower.contains("claude-user") || lower.contains("anthropic") {
        return "Anthropic Claude Agent".to_owned();
    }
    if lower.contains("perplexity") {
        return "Perplexity Agent".to_owned();
    }
    if lower.contains("google-extended") || lower.contains("gemini") {
        return "Google Gemini Agent".to_owned();
    }
    if lower.contains("amazonbot") || lower.contains("rufus") {
        return "Amazon Shopping Agent".to_owned();
    }
    if lower.contains("mcp") || lower.contains("modelcontextprotocol") {
        return "MCP Agent Client".to_owned();
    }
    if lower.contains("langchain") || lower.contains("crewai") || lower.contains("autogen") {
        return "Agent Framework Client".to_owned();
    }
    if lower.contains("python-httpx") || lower.contains("python-requests") || lower.contains("aiohttp")
    {
        return "Python HTTP Agent".to_owned();
    }
    if lower.contains("node") || lower.contains("undici") || lower.contains("axios") {
        return "Node.js HTTP Client".to_owned();
    }
    if lower.starts_with("curl/") {
        return "curl CLI".to_owned();
    }
    if lower.contains("mozilla/") && (lower.contains("chrome/") || lower.contains("safari/") || lower.contains("firefox/")) {
        return "Web Browser".to_owned();
    }
    if !ua.is_empty() {
        return ua.chars().take(48).collect();
    }
    "Direct HTTP Client".to_owned()
}

pub fn lookup_connection_ja4(commerce: &Commerce, connection_id: &str) -> Option<String> {
    let conn = commerce.db.0.lock().ok()?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT evidence FROM fingerprint_observations WHERE connection_id=?1 AND kind='client_hello' ORDER BY rowid DESC LIMIT 1",
            [connection_id],
            |r| r.get(0),
        )
        .optional()
        .ok()?;
    let parsed: Value = serde_json::from_str(&raw?).ok()?;
    let p = parsed.get("parsed")?;
    let ver = p
        .get("tls_version")
        .and_then(Value::as_str)
        .unwrap_or("tls");
    let sni = p
        .get("sni")
        .and_then(Value::as_str)
        .unwrap_or("-");
    let cipher_count = p
        .get("cipher_suites")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let alpn = p
        .get("alpn")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
        .unwrap_or("h1");
    Some(format!("{ver}/{alpn}/c{cipher_count}/{sni}"))
}

pub fn list_rules(commerce: &Commerce) -> Result<Vec<IpsRule>> {
    let conn = commerce
        .db
        .0
        .lock()
        .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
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

pub fn upsert_rule(commerce: &Commerce, body: &Value, actor: &str) -> Result<IpsRule> {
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
        .unwrap_or_else(|| format!("rule-{}", &id()[..8]));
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
    let created_at = now();

    let rule = IpsRule {
        rule_id: rule_id.clone(),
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

    {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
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
    }

    let _ = commerce
        .db
        .admin_audit(actor, "ips.rule_upsert", &rule.rule_id, &serde_json::to_value(&rule)?);
    Ok(rule)
}

pub fn toggle_rule(commerce: &Commerce, body: &Value, actor: &str) -> Result<Value> {
    let rule_id = body
        .get("rule_id")
        .and_then(Value::as_str)
        .context("Missing rule_id")?;
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .context("Missing enabled boolean")?;
    let changed = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        conn.execute(
            "UPDATE ips_rules SET enabled=?1 WHERE rule_id=?2",
            params![i64::from(enabled), rule_id],
        )?
    };
    ensure!(changed > 0, "Unknown IPS rule '{rule_id}'");
    let _ = commerce.db.admin_audit(
        actor,
        "ips.rule_toggle",
        rule_id,
        &json!({"enabled": enabled}),
    );
    Ok(json!({"rule_id": rule_id, "enabled": enabled}))
}

pub fn delete_rule(commerce: &Commerce, body: &Value, actor: &str) -> Result<Value> {
    let rule_id = body
        .get("rule_id")
        .and_then(Value::as_str)
        .context("Missing rule_id")?;
    let changed = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        conn.execute("DELETE FROM ips_rules WHERE rule_id=?1", [rule_id])?
    };
    ensure!(changed > 0, "Unknown IPS rule '{rule_id}'");
    let _ = commerce
        .db
        .admin_audit(actor, "ips.rule_delete", rule_id, &json!({}));
    Ok(json!({"deleted": rule_id}))
}

pub fn clear_events(commerce: &Commerce, actor: &str) -> Result<Value> {
    let removed = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        conn.execute("DELETE FROM ips_events", [])?
    };
    let _ = commerce
        .db
        .admin_audit(actor, "ips.events_clear", "ips_events", &json!({"removed": removed}));
    Ok(json!({"cleared": removed}))
}

fn pattern_matches(pattern: &str, value: &str) -> bool {
    let pat = pattern.trim();
    if pat.is_empty() || pat == "*" {
        return true;
    }
    let val_lower = value.to_ascii_lowercase();
    let pat_lower = pat.to_ascii_lowercase();
    if pat_lower.contains('*') {
        let parts: Vec<&str> = pat_lower.split('*').filter(|p| !p.is_empty()).collect();
        let mut cursor = 0usize;
        for part in parts {
            let Some(pos) = val_lower[cursor..].find(part) else {
                return false;
            };
            cursor += pos + part.len();
        }
        return true;
    }
    val_lower.contains(&pat_lower)
}

fn verify_pass_token(commerce: &Commerce, token: &str) -> bool {
    let Ok(signed) = SignedReceipt::decode(token.trim()) else {
        return false;
    };
    if commerce.receipts.verify_signature(&signed).is_err() {
        return false;
    }
    let subject = signed.receipt.subject.clone();
    let bundle = signed.receipt.bundle_id.clone();
    commerce.receipts.verify(&signed, &subject, &bundle).is_ok()
}

pub fn evaluate_only(commerce: &Commerce, ctx: &InspectContext) -> Result<IpsDecision> {
    let agent_family = classify_agent(
        &ctx.user_agent,
        &ctx.request_headers,
        ctx.explicit_agent.as_deref(),
    );
    let pass_verified = ctx
        .pass_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|tok| verify_pass_token(commerce, tok));

    let rules = list_rules(commerce)?;
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        if rule.source_scope != "any" && rule.source_scope != ctx.source {
            continue;
        }
        if !pattern_matches(&rule.host_pattern, &ctx.host) {
            continue;
        }
        if !rule.path_prefix.is_empty() && !ctx.path.starts_with(&rule.path_prefix) && !pattern_matches(&rule.path_prefix, &ctx.path) {
            continue;
        }
        let agent_haystack = format!("{} {}", agent_family, ctx.user_agent);
        if !pattern_matches(&rule.agent_pattern, &agent_haystack) {
            continue;
        }
        if let Some(floor) = rule.min_price_cents {
            // Margin-floor rules only trigger when an actual price is present and falls below floor.
            match ctx.price_cents {
                Some(observed_price) if observed_price < floor => {}
                _ => continue,
            }
        }

        return Ok(match rule.action.as_str() {
            "block" => IpsDecision {
                verdict: "BLOCK".to_owned(),
                allow: false,
                pass_verified,
                matched_rule_id: Some(rule.rule_id),
                matched_rule_name: Some(rule.name.clone()),
                agent_family,
                reason: format!("Blocked by IPS rule '{}'", rule.name),
            },
            "require_pass" => {
                if pass_verified {
                    IpsDecision {
                        verdict: "ALLOW".to_owned(),
                        allow: true,
                        pass_verified: true,
                        matched_rule_id: Some(rule.rule_id),
                        matched_rule_name: Some(rule.name.clone()),
                        agent_family,
                        reason: format!("Verified Ed25519 pass for '{}'", rule.name),
                    }
                } else {
                    IpsDecision {
                        verdict: "PASS_REQUIRED".to_owned(),
                        allow: false,
                        pass_verified: false,
                        matched_rule_id: Some(rule.rule_id),
                        matched_rule_name: Some(rule.name.clone()),
                        agent_family,
                        reason: format!(
                            "Ed25519 capability pass required by rule '{}' (supply X-Silvector-Pass)",
                            rule.name
                        ),
                    }
                }
            }
            "alert" => IpsDecision {
                verdict: "ALERT".to_owned(),
                allow: true,
                pass_verified,
                matched_rule_id: Some(rule.rule_id),
                matched_rule_name: Some(rule.name.clone()),
                agent_family,
                reason: format!("Alert matched rule '{}'", rule.name),
            },
            _ => IpsDecision {
                verdict: "ALLOW".to_owned(),
                allow: true,
                pass_verified,
                matched_rule_id: Some(rule.rule_id),
                matched_rule_name: Some(rule.name.clone()),
                agent_family,
                reason: format!("Explicitly allowed by rule '{}'", rule.name),
            },
        });
    }

    Ok(IpsDecision {
        verdict: "ALLOW".to_owned(),
        allow: true,
        pass_verified,
        matched_rule_id: None,
        matched_rule_name: None,
        agent_family,
        reason: "No blocking rule matched".to_owned(),
    })
}

pub fn record_event(
    commerce: &Commerce,
    ctx: &InspectContext,
    decision: &IpsDecision,
) -> Result<i64> {
    let ts_ms = now_ms();
    let event_id = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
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

        // Keep SQLite bounded to latest 1000 real events for crisp UI responsiveness.
        let _ = conn.execute(
            "DELETE FROM ips_events WHERE event_id NOT IN (SELECT event_id FROM ips_events ORDER BY event_id DESC LIMIT 1000)",
            [],
        );

        // Register real observed agents into agent_sessions for unified pass minting & telemetry.
        if !decision.agent_family.is_empty() && decision.agent_family != "Direct HTTP Client" {
            let session_id = format!(
                "{}:{}",
                ctx.source,
                decision
                    .agent_family
                    .to_ascii_lowercase()
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                    .collect::<String>()
            );
            let client_cfg = json!({
                "name": decision.agent_family,
                "user_agent": ctx.user_agent,
                "seller_id": ctx.seller_id,
                "source": ctx.source,
                "tls_ja4": ctx.tls_ja4,
            });
            let _ = conn.execute(
                "INSERT INTO agent_sessions(session_id, subject, client_config, transport, state, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(session_id) DO UPDATE SET client_config=excluded.client_config",
                params![
                    session_id,
                    decision.agent_family,
                    client_cfg.to_string(),
                    ctx.protocol,
                    if decision.pass_verified { "Entitled" } else { "Observed" },
                    now(),
                ],
            );
        }

        inserted
    };
    commerce.changed("ips.event", Some(&decision.agent_family));
    Ok(event_id)
}

pub fn evaluate_and_record(
    commerce: &Commerce,
    ctx: &InspectContext,
) -> Result<(i64, IpsDecision)> {
    let decision = evaluate_only(commerce, ctx)?;
    let event_id = record_event(commerce, ctx, &decision)?;
    Ok((event_id, decision))
}

pub fn state(commerce: &Commerce) -> Result<Value> {
    let rules = list_rules(commerce)?;
    let (events, stats) = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        let mut stmt = conn.prepare(
            "SELECT event_id, ts_ms, source, seller_id, protocol, method, host, path,
                    agent_family, user_agent, tls_ja4, verdict, matched_rule_id,
                    matched_rule_name, status_code, latency_ms, price_cents,
                    traffic_id, pass_verified, request_headers, payload
             FROM ips_events
             ORDER BY event_id DESC
             LIMIT 300",
        )?;
        let rows = stmt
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

        (
            rows,
            json!({
                "total_events": total_events,
                "proxy_events": proxy_events,
                "sdk_events": sdk_events,
                "blocked_events": blocked_events,
                "alert_events": alert_events,
                "unique_agents": unique_agents,
                "unique_sellers": unique_sellers,
            }),
        )
    };

    Ok(json!({
        "rules": rules,
        "events": events,
        "stats": stats,
    }))
}

pub fn parse_sdk_context(body: &Value) -> InspectContext {
    let seller_id = body
        .get("seller_id")
        .and_then(Value::as_str)
        .unwrap_or("marketplace-seller")
        .trim()
        .to_owned();
    let protocol = body
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("SDK_HTTP")
        .to_ascii_uppercase();
    let method = body
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("POST")
        .to_ascii_uppercase();
    let host = body
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or(&seller_id)
        .to_owned();
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("/")
        .to_owned();
    let request_headers = body
        .get("headers")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let user_agent = body
        .get("user_agent")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            request_headers
                .as_object()
                .and_then(|map| {
                    map.iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
                        .and_then(|(_, v)| v.as_str())
                        .map(str::to_owned)
                })
        })
        .unwrap_or_default();
    let explicit_agent = body
        .get("agent_id")
        .or_else(|| body.get("agent_name"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let pass_token = body
        .get("pass_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            request_headers
                .as_object()
                .and_then(|map| {
                    map.iter()
                        .find(|(k, _)| {
                            k.eq_ignore_ascii_case("x-silvector-pass")
                                || k.eq_ignore_ascii_case("x-outrider-pass")
                        })
                        .and_then(|(_, v)| v.as_str())
                        .map(str::to_owned)
                })
        });
    let price_cents = body.get("price_cents").and_then(Value::as_i64);
    let status_code = body.get("status_code").and_then(Value::as_i64);
    let latency_ms = body.get("latency_ms").and_then(Value::as_i64);
    let payload = body
        .get("payload")
        .cloned()
        .unwrap_or_else(|| json!({}));

    InspectContext {
        source: "sdk".to_owned(),
        seller_id,
        protocol,
        method,
        host,
        path,
        user_agent,
        explicit_agent,
        tls_ja4: None,
        price_cents,
        pass_token,
        status_code,
        latency_ms,
        traffic_id: None,
        request_headers,
        payload,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        clef::engine::{ClefConfig, ClefEngine},
        commerce::db::Database,
    };

    #[tokio::test]
    async fn ips_rules_enforce_block_margin_floor_and_ed25519_pass() {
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

        // 1. Add a real margin-floor rule for checkout quotes under $200.00
        let rule = upsert_rule(
            &commerce,
            &json!({
                "name": "Block below-floor checkout quotes",
                "source_scope": "sdk",
                "path_prefix": "/api/checkout",
                "min_price_cents": 20000,
                "action": "block",
                "priority": 10
            }),
            "test",
        )
        .unwrap();
        assert_eq!(rule.action, "block");

        // Below floor ($150.00) -> BLOCK
        let low = parse_sdk_context(&json!({
            "seller_id": "acme-marketplace",
            "host": "shop.acme.example",
            "path": "/api/checkout/quote",
            "user_agent": "ChatGPT-User/1.0",
            "price_cents": 15000
        }));
        let (_, decision_low) = evaluate_and_record(&commerce, &low).unwrap();
        assert_eq!(decision_low.verdict, "BLOCK");
        assert!(!decision_low.allow);
        assert_eq!(decision_low.agent_family, "OpenAI Shopping Agent");

        // Above floor ($249.00) -> ALLOW
        let ok = parse_sdk_context(&json!({
            "seller_id": "acme-marketplace",
            "host": "shop.acme.example",
            "path": "/api/checkout/quote",
            "user_agent": "ChatGPT-User/1.0",
            "price_cents": 24900
        }));
        let (_, decision_ok) = evaluate_and_record(&commerce, &ok).unwrap();
        assert_eq!(decision_ok.verdict, "ALLOW");
        assert!(decision_ok.allow);

        // 2. Add a require_pass rule and verify real Ed25519 pass unlocks it
        upsert_rule(
            &commerce,
            &json!({
                "name": "Require pass for ClaudeBot on /mcp",
                "source_scope": "any",
                "path_prefix": "/mcp",
                "agent_pattern": "Claude",
                "action": "require_pass",
                "priority": 5
            }),
            "test",
        )
        .unwrap();

        let no_pass = parse_sdk_context(&json!({
            "seller_id": "acme-marketplace",
            "path": "/mcp/tools/checkout",
            "user_agent": "ClaudeBot/1.0"
        }));
        let (_, d_denied) = evaluate_and_record(&commerce, &no_pass).unwrap();
        assert_eq!(d_denied.verdict, "PASS_REQUIRED");
        assert!(!d_denied.allow);

        // Issue a real Ed25519 capability pass
        commerce.register_local_tools().unwrap();
        crate::commerce::bundler::put_bundle(
            &commerce.db,
            &crate::commerce::bundler::Bundle {
                bundle_id: "seller-checkout".to_owned(),
                title: "Seller Checkout Pass".to_owned(),
                items: vec!["outrider_session_evidence".to_owned()],
                rules: json!({}),
            },
            "test",
        )
        .unwrap();
        let signed = commerce
            .receipts
            .issue("Anthropic Claude Agent", "seller-checkout", 5, now() + 3600, "test")
            .unwrap();
        let token = signed.encode().unwrap();

        let with_pass = parse_sdk_context(&json!({
            "seller_id": "acme-marketplace",
            "path": "/mcp/tools/checkout",
            "user_agent": "ClaudeBot/1.0",
            "pass_token": token
        }));
        let (_, d_allowed) = evaluate_and_record(&commerce, &with_pass).unwrap();
        assert_eq!(d_allowed.verdict, "ALLOW");
        assert!(d_allowed.allow);
        assert!(d_allowed.pass_verified);

        let st = state(&commerce).unwrap();
        assert_eq!(st["stats"]["total_events"].as_i64(), Some(4));
        assert_eq!(st["stats"]["blocked_events"].as_i64(), Some(2));
    }
}
