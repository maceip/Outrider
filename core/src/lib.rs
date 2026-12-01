//! Silvector Core — single source of truth for agent fingerprinting, IPS policy evaluation,
//! and SQLite telemetry storage shared across both the Frontier Runtime and SDK deployments.

pub mod policy;
pub mod store;

pub use policy::{
    InspectContext, IpsDecision, IpsRule, classify_agent, evaluate_against_rules,
    parse_sdk_context, pattern_matches,
};
pub use store::{
    IPS_SCHEMA_SQL, clear_events, delete_rule, ensure_ips_schema, list_rules, now_ms, now_secs,
    query_state, record_event, toggle_rule, upsert_rule,
};

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;

    #[test]
    fn shared_core_enforces_margin_floor_and_persists_state() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_ips_schema(&conn).unwrap();

        let rule = upsert_rule(
            &conn,
            &json!({
                "name": "Block below-$200 quotes",
                "source_scope": "sdk",
                "path_prefix": "/api/checkout",
                "min_price_cents": 20000,
                "action": "block",
                "priority": 10
            }),
        )
        .unwrap();
        assert_eq!(rule.action, "block");

        let rules = list_rules(&conn).unwrap();
        let low_ctx = parse_sdk_context(&json!({
            "seller_id": "meridian-marketplace.shop",
            "path": "/api/checkout",
            "user_agent": "ClaudeBot/1.0",
            "price_cents": 14900
        }));
        let low_decision = evaluate_against_rules(&rules, &low_ctx, false);
        assert_eq!(low_decision.verdict, "BLOCK");
        assert!(!low_decision.allow);
        assert_eq!(low_decision.agent_family, "Anthropic Claude Agent");
        record_event(&conn, &low_ctx, &low_decision).unwrap();

        let high_ctx = parse_sdk_context(&json!({
            "seller_id": "meridian-marketplace.shop",
            "path": "/api/checkout",
            "user_agent": "ChatGPT-User/1.0",
            "price_cents": 24900
        }));
        let high_decision = evaluate_against_rules(&rules, &high_ctx, false);
        assert_eq!(high_decision.verdict, "ALLOW");
        assert!(high_decision.allow);
        record_event(&conn, &high_ctx, &high_decision).unwrap();

        let state = query_state(&conn).unwrap();
        assert_eq!(state["stats"]["total_events"].as_i64(), Some(2));
        assert_eq!(state["stats"]["blocked_events"].as_i64(), Some(1));
        assert_eq!(state["stats"]["unique_agents"].as_i64(), Some(2));
    }
}
