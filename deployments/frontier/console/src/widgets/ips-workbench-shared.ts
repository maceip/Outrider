import type {
  IpsEvent,
  IpsRule,
  IpsRuleAction,
  IpsVerdict,
  TrafficHead,
} from "../lib/types";

export type ConsoleTab = "stream" | "rules" | "wire" | "passes" | "sdk";
export type SourceFilter = "all" | "proxy" | "sdk";
export type VerdictFilter = "all" | "BLOCK" | "ALERT" | "ALLOW";
export type DissectorLens = "dissection" | "headers" | "payload";

export interface SdkIntegrationSummary {
  key: string;
  sellerId: string;
  agentFamily: string;
  protocol: string;
  total: number;
  blocked: number;
  lastPriceCents: number | null;
  lastTsMs: number;
}

export interface EventCorrelationInfo {
  wireFrame: TrafficHead | null;
  matchedRule: IpsRule | null;
  gapLabel: string | null;
  needsRuleEnforcement: boolean;
}

export function formatEventTime(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");

  return `${hh}:${mm}:${ss}.${ms}`;
}

export function formatPriceUsd(cents: number | null): string {
  if (cents === null || !Number.isFinite(cents)) return "—";

  return `$${(cents / 100).toFixed(2)}`;
}

export function verdictChipColor(verdict: IpsVerdict): "danger" | "warning" | "success" | "default" {
  if (verdict === "BLOCK" || verdict === "PASS_REQUIRED") return "danger";
  if (verdict === "ALERT") return "warning";
  if (verdict === "ALLOW") return "success";

  return "default";
}

export function verdictLabel(verdict: IpsVerdict): string {
  if (verdict === "PASS_REQUIRED") return "PASS REQ";

  return verdict;
}

export function actionChipColor(action: IpsRuleAction): "danger" | "warning" | "success" | "accent" {
  if (action === "block") return "danger";
  if (action === "require_pass") return "accent";
  if (action === "alert") return "warning";

  return "success";
}

export function formatJsonBlock(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return "{}";
  }
}

export function deriveSdkIntegrations(events: IpsEvent[]): SdkIntegrationSummary[] {
  const byKey = new Map<string, SdkIntegrationSummary>();

  for (const ev of events) {
    if (ev.source !== "sdk") continue;
    const sellerId = ev.seller_id || ev.host || "marketplace-seller";
    const key = `${sellerId}::${ev.agent_family}::${ev.protocol}`;
    const existing = byKey.get(key);
    const isBlocked = ev.verdict === "BLOCK" || ev.verdict === "PASS_REQUIRED";

    if (!existing) {
      byKey.set(key, {
        agentFamily: ev.agent_family,
        blocked: isBlocked ? 1 : 0,
        key,
        lastPriceCents: ev.price_cents,
        lastTsMs: ev.ts_ms,
        protocol: ev.protocol,
        sellerId,
        total: 1,
      });
    } else {
      existing.total += 1;
      if (isBlocked) existing.blocked += 1;
      if (ev.ts_ms > existing.lastTsMs) {
        existing.lastTsMs = ev.ts_ms;
        if (ev.price_cents !== null) existing.lastPriceCents = ev.price_cents;
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => b.lastTsMs - a.lastTsMs);
}

export function computeCorrelationInfo(
  event: IpsEvent | null,
  traffics: TrafficHead[],
  rules: IpsRule[],
): EventCorrelationInfo {
  if (!event) {
    return {
      gapLabel: null,
      matchedRule: null,
      needsRuleEnforcement: false,
      wireFrame: null,
    };
  }

  const wireFrame =
    event.traffic_id !== null
      ? (traffics.find((frame) => frame.id === event.traffic_id) ?? null)
      : null;

  const matchedRule =
    event.matched_rule_id !== null
      ? (rules.find((rule) => rule.rule_id === event.matched_rule_id) ?? null)
      : null;

  if (!event.pass_verified && !matchedRule) {
    return {
      gapLabel:
        event.source === "sdk" && wireFrame === null
          ? "No Pass · Unjoined Wire · No Rule"
          : "No Pass · Default Allow Gap",
      matchedRule,
      needsRuleEnforcement: true,
      wireFrame,
    };
  }

  if (!event.pass_verified && event.verdict === "ALERT") {
    return {
      gapLabel: "Alert Only · No Hard Enforcement",
      matchedRule,
      needsRuleEnforcement: true,
      wireFrame,
    };
  }

  return {
    gapLabel: null,
    matchedRule,
    needsRuleEnforcement: false,
    wireFrame,
  };
}
