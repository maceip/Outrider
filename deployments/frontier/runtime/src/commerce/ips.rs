//! Real-time Network IPS rule evaluation and Marketplace Seller SDK ingestion
//! for the Frontier Runtime (`deployments/frontier/runtime`).
//!
//! All policy evaluation, agent classification, and SQLite IPS persistence are delegated
//! directly to the shared `silvector-core` crate (`core/`), keeping Frontier and the
//! standalone SDK Collector 100% behaviorally identical.

use super::{
    Commerce,
    db::now,
    receipt::SignedReceipt,
};
use anyhow::{Context, Result};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

pub use silvector_core::{
    InspectContext, IpsDecision, IpsRule, classify_agent, parse_sdk_context,
};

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
    let ver = p.get("tls_version").and_then(Value::as_str).unwrap_or("tls");
    let sni = p.get("sni").and_then(Value::as_str).unwrap_or("-");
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
    silvector_core::list_rules(&conn)
}

pub fn upsert_rule(commerce: &Commerce, body: &Value, actor: &str) -> Result<IpsRule> {
    let rule = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        silvector_core::upsert_rule(&conn, body)?
    };
    let _ = commerce.db.admin_audit(
        actor,
        "ips.rule_upsert",
        &rule.rule_id,
        &serde_json::to_value(&rule)?,
    );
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
    {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        silvector_core::toggle_rule(&conn, rule_id, enabled)?;
    }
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
    {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        silvector_core::delete_rule(&conn, rule_id)?;
    }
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
        silvector_core::clear_events(&conn)?
    };
    let _ = commerce.db.admin_audit(
        actor,
        "ips.events_clear",
        "ips_events",
        &json!({"removed": removed}),
    );
    Ok(json!({"cleared": removed}))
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
    let pass_verified = ctx
        .pass_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|tok| verify_pass_token(commerce, tok));
    let rules = list_rules(commerce)?;
    Ok(silvector_core::evaluate_against_rules(
        &rules,
        ctx,
        pass_verified,
    ))
}

pub fn record_event(
    commerce: &Commerce,
    ctx: &InspectContext,
    decision: &IpsDecision,
) -> Result<i64> {
    let event_id = {
        let conn = commerce
            .db
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        let inserted = silvector_core::record_event(&conn, ctx, decision)?;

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
    let conn = commerce
        .db
        .0
        .lock()
        .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
    silvector_core::query_state(&conn)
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
