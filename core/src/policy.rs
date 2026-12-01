//! Canonical policy evaluation and deterministic AI shopping-agent classification.
//!
//! Imported directly by both `deployments/frontier/runtime` (network proxy + MCP gateway)
//! and `deployments/sdk/collector` (standalone Marketplace Seller SDK collector).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
    pub source: String,   // "proxy" | "sdk"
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
        for key in [
            "x-agent-id",
            "x-silvector-agent",
            "x-outrider-agent",
            "x-shopping-agent",
        ] {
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
    if lower.contains("python-httpx")
        || lower.contains("python-requests")
        || lower.contains("aiohttp")
    {
        return "Python HTTP Agent".to_owned();
    }
    if lower.contains("node") || lower.contains("undici") || lower.contains("axios") {
        return "Node.js HTTP Client".to_owned();
    }
    if lower.starts_with("curl/") {
        return "curl CLI".to_owned();
    }
    if lower.contains("mozilla/")
        && (lower.contains("chrome/") || lower.contains("safari/") || lower.contains("firefox/"))
    {
        return "Web Browser".to_owned();
    }
    if !ua.is_empty() {
        return ua.chars().take(48).collect();
    }
    "Direct HTTP Client".to_owned()
}

pub fn pattern_matches(pattern: &str, value: &str) -> bool {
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

/// Evaluate a real request/SDK context against priority-ordered IPS rules.
pub fn evaluate_against_rules(
    rules: &[IpsRule],
    ctx: &InspectContext,
    pass_verified: bool,
) -> IpsDecision {
    let agent_family = classify_agent(
        &ctx.user_agent,
        &ctx.request_headers,
        ctx.explicit_agent.as_deref(),
    );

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
        if !rule.path_prefix.is_empty()
            && !ctx.path.starts_with(&rule.path_prefix)
            && !pattern_matches(&rule.path_prefix, &ctx.path)
        {
            continue;
        }
        let agent_haystack = format!("{} {}", agent_family, ctx.user_agent);
        if !pattern_matches(&rule.agent_pattern, &agent_haystack) {
            continue;
        }
        if let Some(floor) = rule.min_price_cents {
            match ctx.price_cents {
                Some(observed_price) if observed_price < floor => {}
                _ => continue,
            }
        }

        return match rule.action.as_str() {
            "block" => IpsDecision {
                verdict: "BLOCK".to_owned(),
                allow: false,
                pass_verified,
                matched_rule_id: Some(rule.rule_id.clone()),
                matched_rule_name: Some(rule.name.clone()),
                agent_family,
                reason: format!("Blocked by Silvector IPS rule '{}'", rule.name),
            },
            "require_pass" => {
                if pass_verified {
                    IpsDecision {
                        verdict: "ALLOW".to_owned(),
                        allow: true,
                        pass_verified: true,
                        matched_rule_id: Some(rule.rule_id.clone()),
                        matched_rule_name: Some(rule.name.clone()),
                        agent_family,
                        reason: format!("Verified Ed25519 pass for '{}'", rule.name),
                    }
                } else {
                    IpsDecision {
                        verdict: "PASS_REQUIRED".to_owned(),
                        allow: false,
                        pass_verified: false,
                        matched_rule_id: Some(rule.rule_id.clone()),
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
                matched_rule_id: Some(rule.rule_id.clone()),
                matched_rule_name: Some(rule.name.clone()),
                agent_family,
                reason: format!("Alert matched rule '{}'", rule.name),
            },
            _ => IpsDecision {
                verdict: "ALLOW".to_owned(),
                allow: true,
                pass_verified,
                matched_rule_id: Some(rule.rule_id.clone()),
                matched_rule_name: Some(rule.name.clone()),
                agent_family,
                reason: format!("Explicitly allowed by rule '{}'", rule.name),
            },
        };
    }

    IpsDecision {
        verdict: "ALLOW".to_owned(),
        allow: true,
        pass_verified,
        matched_rule_id: None,
        matched_rule_name: None,
        agent_family,
        reason: "No blocking rule matched".to_owned(),
    }
}

/// Canonical JSON parser for SDK `/__proxyfor__/sdk/evaluate` and `/__proxyfor__/sdk/ingest` payloads.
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
    let request_headers = body.get("headers").cloned().unwrap_or_else(|| json!({}));
    let user_agent = body
        .get("user_agent")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            request_headers.as_object().and_then(|map| {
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
            request_headers.as_object().and_then(|map| {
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
    let payload = body.get("payload").cloned().unwrap_or_else(|| json!({}));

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
