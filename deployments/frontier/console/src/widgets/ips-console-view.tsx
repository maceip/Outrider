"use client";

import type {IpsEvent, IpsRule, IpsRuleAction, IpsSourceScope} from "../lib/types";
import type {Selection} from "@heroui/react";
import type {DataGridColumn} from "@heroui-pro/react";
import type {
  ConsoleTab,
  SdkIntegrationSummary,
  SourceFilter,
  VerdictFilter,
} from "./ips-workbench-shared";

import {Code, Copy, Plus, ShieldCheck, TrashBin} from "@gravity-ui/icons";
import {
  Button,
  Chip,
  Input,
  Label,
  ScrollShadow,
  SearchField,
  TextField,
} from "@heroui/react";
import {DataGrid, EmptyState, Segment} from "@heroui-pro/react";
import {Resizable} from "@heroui-pro/react/resizable";
import {useCallback, useMemo, useState, useSyncExternalStore} from "react";

import {useCoreStore} from "../lib/core-store";

import {IpsMobileCompanion} from "./ips-mobile-companion";
import {
  actionChipColor,
  computeCorrelationInfo,
  deriveSdkIntegrations,
  formatEventTime,
  formatJsonBlock,
  formatPriceUsd,
  verdictChipColor,
  verdictLabel,
} from "./ips-workbench-shared";
import {PassesLedgerPanel} from "./passes-ledger-panel";
import {TrafficDetailPane} from "./traffic-detail-pane";
import {WireEvidencePanel} from "./wire-evidence-panel";

function subscribeViewport(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const mq = window.matchMedia("(max-width: 767px)");

  mq.addEventListener("change", cb);

  return () => mq.removeEventListener("change", cb);
}

function getIsMobileSnapshot(): boolean {
  if (typeof window === "undefined") return false;

  return window.matchMedia("(max-width: 767px)").matches;
}

function getServerIsMobileSnapshot(): boolean {
  return false;
}

export function IpsConsoleView() {
  const isMobile = useSyncExternalStore(
    subscribeViewport,
    getIsMobileSnapshot,
    getServerIsMobileSnapshot,
  );

  const {copyTrafficCurl, mutate, refresh, snapshot, status, traffics} = useCoreStore();

  const [activeTab, setActiveTab] = useState<ConsoleTab>("stream");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEventId, setSelectedEventId] = useState<number | null>(null);
  const [pinnedEventIds, setPinnedEventIds] = useState<number[]>([]);
  const [selectedWirePacketId, setSelectedWirePacketId] = useState<number | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{kind: "ok" | "err"; text: string} | null>(
    null,
  );

  // Rule authoring form state
  const [ruleName, setRuleName] = useState("");
  const [ruleAction, setRuleAction] = useState<IpsRuleAction>("block");
  const [ruleScope, setRuleScope] = useState<IpsSourceScope>("any");
  const [ruleHost, setRuleHost] = useState("");
  const [rulePath, setRulePath] = useState("");
  const [ruleAgent, setRuleAgent] = useState("");
  const [ruleFloorUsd, setRuleFloorUsd] = useState("");

  const ipsState = snapshot?.ips;
  const events = useMemo<IpsEvent[]>(() => ipsState?.events ?? [], [ipsState]);
  const rules = useMemo<IpsRule[]>(() => ipsState?.rules ?? [], [ipsState]);
  const stats = ipsState?.stats ?? {
    alert_events: 0,
    blocked_events: 0,
    proxy_events: 0,
    sdk_events: 0,
    total_events: 0,
    unique_agents: 0,
    unique_sellers: 0,
  };

  const listenAddr = status?.listen_addr ?? "127.0.0.1:8080";
  const collectorOrigin = `http://${listenAddr}`;
  const mcpEndpoint = status?.mcp_endpoint ?? `${collectorOrigin}/mcp`;

  const filteredEvents = useMemo<IpsEvent[]>(() => {
    const q = searchQuery.trim().toLowerCase();

    return events.filter((ev) => {
      if (sourceFilter !== "all" && ev.source !== sourceFilter) return false;
      if (verdictFilter === "BLOCK" && ev.verdict !== "BLOCK" && ev.verdict !== "PASS_REQUIRED") {
        return false;
      }
      if (verdictFilter === "ALERT" && ev.verdict !== "ALERT") return false;
      if (verdictFilter === "ALLOW" && ev.verdict !== "ALLOW") return false;
      if (!q) return true;

      const haystack = [
        String(ev.event_id),
        ev.source,
        ev.seller_id,
        ev.protocol,
        ev.method,
        ev.host,
        ev.path,
        ev.agent_family,
        ev.user_agent,
        ev.verdict,
        ev.matched_rule_name ?? "",
        ev.tls_ja4 ?? "",
      ]
        .join(" ")
        .toLowerCase();

      return haystack.includes(q);
    });
  }, [events, searchQuery, sourceFilter, verdictFilter]);

  const selectedEvent = useMemo<IpsEvent | null>(() => {
    if (selectedEventId !== null) {
      const exact = filteredEvents.find((ev) => ev.event_id === selectedEventId);

      if (exact) return exact;
    }

    return filteredEvents[0] ?? null;
  }, [filteredEvents, selectedEventId]);

  const pinnedEvents = useMemo<IpsEvent[]>(() => {
    const byId = new Map(events.map((ev) => [ev.event_id, ev]));

    return pinnedEventIds
      .map((id) => byId.get(id))
      .filter((ev): ev is IpsEvent => ev !== undefined);
  }, [events, pinnedEventIds]);

  const selectedKeys = useMemo<Set<string>>(
    () => (selectedEvent ? new Set([String(selectedEvent.event_id)]) : new Set()),
    [selectedEvent],
  );

  const correlation = useMemo(
    () => computeCorrelationInfo(selectedEvent, traffics, rules),
    [rules, selectedEvent, traffics],
  );

  const handleTogglePinEvent = useCallback((eventId: number) => {
    setPinnedEventIds((prev) =>
      prev.includes(eventId) ? prev.filter((id) => id !== eventId) : [eventId, ...prev].slice(0, 8),
    );
  }, []);

  const handleCopyText = useCallback(async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setStatusNotice({kind: "ok", text: `Copied ${label}`});
    } catch {
      setStatusNotice({kind: "err", text: `Could not copy ${label}`});
    }
  }, []);

  const handleClearEvents = useCallback(async () => {
    setBusyKey("clear");
    try {
      await mutate("/ips/events/clear", {});
      setSelectedEventId(null);
      setPinnedEventIds([]);
      await refresh();
      setStatusNotice({kind: "ok", text: "Cleared IPS event buffer"});
    } catch (err) {
      setStatusNotice({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to clear events",
      });
    } finally {
      setBusyKey(null);
    }
  }, [mutate, refresh]);

  const handleCreateRule = useCallback(
    async (payload: {
      name: string;
      action: IpsRuleAction;
      source_scope: IpsSourceScope;
      host_pattern: string;
      path_prefix: string;
      agent_pattern: string;
      min_price_cents: number | null;
      priority: number;
    }) => {
      setBusyKey("upsert-rule");
      try {
        await mutate("/ips/rules/upsert", {
          action: payload.action,
          agent_pattern: payload.agent_pattern,
          enabled: true,
          host_pattern: payload.host_pattern,
          min_price_cents: payload.min_price_cents,
          name: payload.name,
          path_prefix: payload.path_prefix,
          priority: payload.priority,
          source_scope: payload.source_scope,
        });
        await refresh();
        setStatusNotice({kind: "ok", text: `Rule active: ${payload.name}`});
      } catch (err) {
        setStatusNotice({
          kind: "err",
          text: err instanceof Error ? err.message : "Failed to create rule",
        });
      } finally {
        setBusyKey(null);
      }
    },
    [mutate, refresh],
  );

  const handleToggleRule = useCallback(
    async (rule: IpsRule, enabled: boolean) => {
      setBusyKey(`toggle-${rule.rule_id}`);
      try {
        await mutate("/ips/rules/toggle", {enabled, rule_id: rule.rule_id});
        await refresh();
        setStatusNotice({kind: "ok", text: `${enabled ? "Enabled" : "Paused"} rule: ${rule.name}`});
      } catch (err) {
        setStatusNotice({
          kind: "err",
          text: err instanceof Error ? err.message : "Failed to toggle rule",
        });
      } finally {
        setBusyKey(null);
      }
    },
    [mutate, refresh],
  );

  const handleDeleteRule = useCallback(
    async (rule: IpsRule) => {
      setBusyKey(`del-${rule.rule_id}`);
      try {
        await mutate("/ips/rules/delete", {rule_id: rule.rule_id});
        await refresh();
        setStatusNotice({kind: "ok", text: `Deleted rule: ${rule.name}`});
      } catch (err) {
        setStatusNotice({
          kind: "err",
          text: err instanceof Error ? err.message : "Failed to delete rule",
        });
      } finally {
        setBusyKey(null);
      }
    },
    [mutate, refresh],
  );

  const handleSubmitRuleForm = useCallback(async () => {
    const trimmedName = ruleName.trim();

    if (!trimmedName) {
      setStatusNotice({kind: "err", text: "Enter a rule name"});

      return;
    }

    const parsedUsd = ruleFloorUsd.trim() ? Number(ruleFloorUsd.trim()) : NaN;
    const minPriceCents =
      Number.isFinite(parsedUsd) && parsedUsd > 0 ? Math.round(parsedUsd * 100) : null;

    await handleCreateRule({
      action: ruleAction,
      agent_pattern: ruleAgent.trim(),
      host_pattern: ruleHost.trim(),
      min_price_cents: minPriceCents,
      name: trimmedName,
      path_prefix: rulePath.trim(),
      priority: 25,
      source_scope: ruleScope,
    });
    setRuleName("");
    setRuleHost("");
    setRulePath("");
    setRuleAgent("");
    setRuleFloorUsd("");
  }, [handleCreateRule, ruleAction, ruleAgent, ruleFloorUsd, ruleHost, ruleName, rulePath, ruleScope]);

  const handleRowSelectionChange = useCallback((keys: Selection) => {
    if (keys === "all") return;
    const first = Array.from(keys)[0];

    if (first !== undefined) {
      setSelectedEventId(Number(first));
    }
  }, []);

  const streamColumns = useMemo<DataGridColumn<IpsEvent>[]>(
    () => [
      {
        accessorKey: "event_id",
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">{`#${item.event_id}`}</span>
        ),
        header: "No.",
        id: "event_id",
        isRowHeader: true,
        minWidth: 52,
        width: 58,
      },
      {
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {formatEventTime(item.ts_ms)}
          </span>
        ),
        header: "Time",
        id: "time",
        minWidth: 92,
        width: 98,
      },
      {
        cell: (item) => (
          <span className="text-foreground font-mono text-xs uppercase">
            {item.source === "sdk" ? "SDK" : item.protocol}
          </span>
        ),
        header: "Src",
        id: "source",
        minWidth: 58,
        width: 66,
      },
      {
        cell: (item) => (
          <Chip color={verdictChipColor(item.verdict)} size="sm" variant="soft">
            {verdictLabel(item.verdict)}
          </Chip>
        ),
        header: "Verdict",
        id: "verdict",
        minWidth: 86,
        width: 94,
      },
      {
        cell: (item) => (
          <span className="text-foreground font-mono text-xs font-semibold">{item.method}</span>
        ),
        header: "Method",
        id: "method",
        minWidth: 62,
        width: 68,
      },
      {
        cell: (item) => (
          <span
            className="text-foreground block truncate font-mono text-xs"
            title={`${item.host}${item.path}`}
          >
            {`${item.host}${item.path}`}
          </span>
        ),
        header: "Endpoint",
        id: "endpoint",
        minWidth: 210,
      },
      {
        cell: (item) => (
          <span
            className="text-foreground block truncate text-xs font-medium"
            title={item.user_agent || item.agent_family}
          >
            {item.agent_family}
          </span>
        ),
        header: "Agent",
        id: "agent",
        minWidth: 144,
        width: 168,
      },
      {
        cell: (item) => (
          <span className="text-foreground font-mono text-xs tabular-nums">
            {formatPriceUsd(item.price_cents)}
          </span>
        ),
        header: "Quote",
        id: "price",
        minWidth: 72,
        width: 80,
      },
      {
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {item.status_code ?? "—"}
          </span>
        ),
        header: "HTTP",
        id: "status",
        minWidth: 54,
        width: 60,
      },
      {
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {item.latency_ms !== null ? `${item.latency_ms}ms` : "—"}
          </span>
        ),
        header: "RTT",
        id: "latency",
        minWidth: 58,
        width: 66,
      },
    ],
    [],
  );

  const rulesColumns = useMemo<DataGridColumn<IpsRule>[]>(
    () => [
      {
        accessorKey: "name",
        cell: (rule) => (
          <span className="text-foreground block truncate text-xs font-semibold">{rule.name}</span>
        ),
        header: "Policy Rule",
        id: "name",
        isRowHeader: true,
        minWidth: 190,
      },
      {
        cell: (rule) => (
          <Chip color={actionChipColor(rule.action)} size="sm" variant="soft">
            {rule.action}
          </Chip>
        ),
        header: "Action",
        id: "action",
        minWidth: 96,
        width: 106,
      },
      {
        cell: (rule) => (
          <span className="text-muted font-mono text-xs uppercase">{rule.source_scope}</span>
        ),
        header: "Scope",
        id: "scope",
        minWidth: 68,
        width: 78,
      },
      {
        cell: (rule) => (
          <span className="text-foreground block truncate font-mono text-xs">
            {[rule.host_pattern, rule.path_prefix].filter(Boolean).join("") || "*"}
          </span>
        ),
        header: "Target",
        id: "target",
        minWidth: 130,
      },
      {
        cell: (rule) => (
          <span className="text-muted block truncate font-mono text-xs">
            {rule.agent_pattern || "*"}
          </span>
        ),
        header: "Agent",
        id: "agent",
        minWidth: 110,
      },
      {
        cell: (rule) => (
          <span className="text-foreground font-mono text-xs tabular-nums">
            {formatPriceUsd(rule.min_price_cents)}
          </span>
        ),
        header: "Floor",
        id: "floor",
        minWidth: 78,
        width: 86,
      },
      {
        cell: (rule) => (
          <div className="flex items-center justify-end gap-1.5">
            <Button
              aria-label={`Toggle ${rule.name}`}
              aria-pressed={rule.enabled}
              isPending={busyKey === `toggle-${rule.rule_id}`}
              size="sm"
              variant={rule.enabled ? "secondary" : "tertiary"}
              onPress={() => void handleToggleRule(rule, !rule.enabled)}
            >
              {rule.enabled ? "Enabled" : "Paused"}
            </Button>
            <Button
              isIconOnly
              aria-label={`Delete ${rule.name}`}
              isPending={busyKey === `del-${rule.rule_id}`}
              size="sm"
              variant="ghost"
              onPress={() => void handleDeleteRule(rule)}
            >
              <TrashBin className="size-3.5" />
            </Button>
          </div>
        ),
        header: "Controls",
        id: "controls",
        minWidth: 132,
        width: 140,
      },
    ],
    [busyKey, handleDeleteRule, handleToggleRule],
  );

  const sdkIntegrations = useMemo<SdkIntegrationSummary[]>(
    () => deriveSdkIntegrations(events),
    [events],
  );

  const sdkColumns = useMemo<DataGridColumn<SdkIntegrationSummary>[]>(
    () => [
      {
        accessorKey: "sellerId",
        cell: (row) => (
          <span className="text-foreground block truncate font-mono text-xs font-semibold">
            {row.sellerId}
          </span>
        ),
        header: "Seller Storefront",
        id: "sellerId",
        isRowHeader: true,
        minWidth: 170,
      },
      {
        cell: (row) => (
          <Chip color="default" size="sm" variant="soft">
            {row.protocol}
          </Chip>
        ),
        header: "Proto",
        id: "protocol",
        minWidth: 92,
        width: 102,
      },
      {
        cell: (row) => (
          <span className="text-foreground block truncate text-xs">{row.agentFamily}</span>
        ),
        header: "Agent / Workflow",
        id: "agentFamily",
        minWidth: 150,
      },
      {
        cell: (row) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {formatEventTime(row.lastTsMs)}
          </span>
        ),
        header: "Last Seen",
        id: "lastSeen",
        minWidth: 96,
        width: 104,
      },
      {
        cell: (row) => (
          <span className="text-foreground font-mono text-xs font-semibold tabular-nums">
            {row.total}
          </span>
        ),
        header: "Calls",
        id: "calls",
        minWidth: 64,
        width: 72,
      },
      {
        cell: (row) => (
          <span
            className={`font-mono text-xs font-semibold tabular-nums ${
              row.blocked > 0 ? "text-danger" : "text-foreground"
            }`}
          >
            {row.blocked}
          </span>
        ),
        header: "Blocked",
        id: "blocked",
        minWidth: 72,
        width: 80,
      },
      {
        cell: (row) => (
          <span className="text-foreground font-mono text-xs tabular-nums">
            {formatPriceUsd(row.lastPriceCents)}
          </span>
        ),
        header: "Last Quote",
        id: "lastQuote",
        minWidth: 84,
        width: 92,
      },
      {
        cell: (row) => (
          <Button
            size="sm"
            variant="tertiary"
            onPress={() => {
              setSourceFilter("sdk");
              setSearchQuery(row.agentFamily);
              setActiveTab("stream");
            }}
          >
            Inspect Flows
          </Button>
        ),
        header: "Action",
        id: "action",
        minWidth: 118,
        width: 126,
      },
    ],
    [],
  );

  const agentSnippet = `import { SilvectorSellerClient, wrapShoppingAgentFetch, wrapMcpTool } from "@silvector/seller-sdk";

const silvector = new SilvectorSellerClient({
  collectorUrl: "${collectorOrigin}",
  sellerId: "your-marketplace-store",
  mode: "enforce",
});

// Instrument your shopping/concierge agent or MCP tools in 1 line:
const agentFetch = wrapShoppingAgentFetch(silvector, { agentId: "store-pricing-agent" });
export const getQuote = wrapMcpTool(silvector, "get_quote", quoteHandler);`;

  const tsSnippet = `import { createSilvectorSellerMiddleware } from "@silvector/seller-sdk";

// Drop into Express, Next.js, or any marketplace seller API:
app.use("/api/commerce", createSilvectorSellerMiddleware({
  collectorUrl: "${collectorOrigin}",
  sellerId: "your-marketplace-store",
  mode: "enforce", // "observe" | "enforce"
}));`;

  const pySnippet = `from silvector_seller import SilvectorSellerClient, silvector_asgi_middleware

client = SilvectorSellerClient(
    collector_url="${collectorOrigin}",
    seller_id="your-marketplace-store",
    mode="enforce",
)
app.add_middleware(silvector_asgi_middleware(client))`;

  if (isMobile) {
    return (
      <IpsMobileCompanion
        activeTab={activeTab}
        agentSnippet={agentSnippet}
        busyKey={busyKey}
        collectorOrigin={collectorOrigin}
        events={events}
        filteredEvents={filteredEvents}
        mcpEndpoint={mcpEndpoint}
        pinnedEventIds={pinnedEventIds}
        pinnedEvents={pinnedEvents}
        pySnippet={pySnippet}
        ruleAction={ruleAction}
        ruleAgent={ruleAgent}
        ruleFloorUsd={ruleFloorUsd}
        ruleHost={ruleHost}
        ruleName={ruleName}
        rulePath={rulePath}
        ruleScope={ruleScope}
        rules={rules}
        sdkIntegrations={sdkIntegrations}
        searchQuery={searchQuery}
        selectedEvent={selectedEvent}
        selectedWirePacketId={selectedWirePacketId}
        setRuleAction={setRuleAction}
        setRuleAgent={setRuleAgent}
        setRuleFloorUsd={setRuleFloorUsd}
        setRuleHost={setRuleHost}
        setRuleName={setRuleName}
        setRulePath={setRulePath}
        setRuleScope={setRuleScope}
        sourceFilter={sourceFilter}
        stats={stats}
        statusNotice={statusNotice}
        traffics={traffics}
        tsSnippet={tsSnippet}
        verdictFilter={verdictFilter}
        onClearEvents={() => void handleClearEvents()}
        onCopyCurl={(tid) => void copyTrafficCurl(tid)}
        onCopyText={(t, lbl) => void handleCopyText(t, lbl)}
        onCreateRule={(p) => void handleCreateRule(p)}
        onDeleteRule={(r) => void handleDeleteRule(r)}
        onSearchQueryChange={setSearchQuery}
        onSelectEventId={setSelectedEventId}
        onSelectWirePacketId={setSelectedWirePacketId}
        onSourceFilterChange={setSourceFilter}
        onSubmitRuleForm={() => void handleSubmitRuleForm()}
        onTabChange={setActiveTab}
        onTogglePinEvent={handleTogglePinEvent}
        onToggleRule={(r, en) => void handleToggleRule(r, en)}
        onVerdictFilterChange={setVerdictFilter}
      />
    );
  }

  const isSelectedPinned =
    selectedEvent !== null && pinnedEventIds.includes(selectedEvent.event_id);

  return (
    <div
      className="bg-background flex h-[calc(100dvh-2.25rem)] min-h-0 w-full flex-col overflow-hidden"
      data-testid="ips-desktop-workbench"
    >
      {/* Geometry B Ribbon Row 1: Primary Mode Switcher + Inline Counters & Non-Overlapping Status (H = 36px) */}
      <div className="border-separator bg-background-secondary flex h-9 shrink-0 items-center justify-between gap-3 border-b px-3">
        <Segment
          aria-label="IPS console view"
          selectedKey={activeTab}
          size="sm"
          onSelectionChange={(key) => setActiveTab(String(key) as ConsoleTab)}
        >
          <Segment.Item id="stream">Live IPS</Segment.Item>
          <Segment.Item id="rules">{`Rules (${rules.filter((r) => r.enabled).length})`}</Segment.Item>
          <Segment.Item id="wire">{`Raw Wire (${traffics.length})`}</Segment.Item>
          <Segment.Item id="passes">Passes</Segment.Item>
          <Segment.Item id="sdk">Seller SDK</Segment.Item>
        </Segment>

        <div className="flex min-w-0 items-center gap-4">
          {statusNotice ? (
            <span
              aria-live="polite"
              className={`max-w-xs truncate font-mono text-xs ${
                statusNotice.kind === "err" ? "text-danger" : "text-success"
              }`}
            >
              {statusNotice.text}
            </span>
          ) : null}

          <div className="flex shrink-0 items-baseline gap-3 font-mono text-xs tabular-nums">
            <span className="text-muted">
              Wire <strong className="text-foreground font-semibold">{stats.proxy_events}</strong>
            </span>
            <span className="text-muted">
              SDK <strong className="text-foreground font-semibold">{stats.sdk_events}</strong>
            </span>
            <span className="text-muted">
              Blocked <strong className="text-danger font-semibold">{stats.blocked_events}</strong>
            </span>
            <span className="text-muted">
              Agents <strong className="text-foreground font-semibold">{stats.unique_agents}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* TAB 1: LIVE IPS FULL-BLEED SHEET + LOCKED ACTION RAIL + HORIZONTAL RESIZABLE DISSECTOR */}
      {activeTab === "stream" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Geometry B Ribbon Row 2: Locked Filter & Selection Action Rail (H = 40px, 100% Spatial Constancy) */}
          <div className="border-separator bg-surface flex h-10 shrink-0 items-center justify-between gap-2 border-b px-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <SearchField
                aria-label="Filter live packets and SDK events"
                className="w-56 shrink-0"
                value={searchQuery}
                onChange={setSearchQuery}
              >
                <SearchField.Group>
                  <SearchField.SearchIcon />
                  <SearchField.Input placeholder="Filter host, agent, rule..." />
                  <SearchField.ClearButton />
                </SearchField.Group>
              </SearchField>

              <Segment
                aria-label="Filter by source"
                className="shrink-0"
                selectedKey={sourceFilter}
                size="sm"
                onSelectionChange={(k) => setSourceFilter(String(k) as SourceFilter)}
              >
                <Segment.Item id="all">All</Segment.Item>
                <Segment.Item id="proxy">Wire Proxy</Segment.Item>
                <Segment.Item id="sdk">Seller SDK</Segment.Item>
              </Segment>

              <Segment
                aria-label="Filter by verdict"
                className="shrink-0"
                selectedKey={verdictFilter}
                size="sm"
                onSelectionChange={(k) => setVerdictFilter(String(k) as VerdictFilter)}
              >
                <Segment.Item id="all">All Verdicts</Segment.Item>
                <Segment.Item id="BLOCK">Blocked</Segment.Item>
                <Segment.Item id="ALERT">Alerts</Segment.Item>
                <Segment.Item id="ALLOW">Allowed</Segment.Item>
              </Segment>
            </div>

            {/* Locked Fixed-Coordinate Selection Action Controls (Always Mounted) */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                isDisabled={!selectedEvent}
                isPending={busyKey === "upsert-rule"}
                size="sm"
                variant="danger-soft"
                onPress={() => {
                  if (!selectedEvent) return;
                  void handleCreateRule({
                    action: "block",
                    agent_pattern: selectedEvent.agent_family,
                    host_pattern: selectedEvent.host,
                    min_price_cents: null,
                    name: `Block ${selectedEvent.agent_family} on ${selectedEvent.host}`,
                    path_prefix: "",
                    priority: 20,
                    source_scope: "any",
                  });
                }}
              >
                Block Agent
              </Button>
              <Button
                isDisabled={!selectedEvent}
                isPending={busyKey === "upsert-rule"}
                size="sm"
                variant="secondary"
                onPress={() => {
                  if (!selectedEvent) return;
                  void handleCreateRule({
                    action: "require_pass",
                    agent_pattern: "",
                    host_pattern: selectedEvent.host,
                    min_price_cents: null,
                    name: `Require pass on ${selectedEvent.path.split("?")[0]}`,
                    path_prefix: selectedEvent.path.split("?")[0] || "/",
                    priority: 15,
                    source_scope: "any",
                  });
                }}
              >
                Require Pass
              </Button>
              <Button
                isDisabled={!selectedEvent || selectedEvent.traffic_id === null}
                size="sm"
                variant="tertiary"
                onPress={() => {
                  if (selectedEvent?.traffic_id !== null && selectedEvent?.traffic_id !== undefined) {
                    void copyTrafficCurl(selectedEvent.traffic_id);
                  }
                }}
              >
                Copy cURL
              </Button>
              <Button
                isDisabled={events.length === 0}
                isPending={busyKey === "clear"}
                size="sm"
                variant="ghost"
                onPress={() => void handleClearEvents()}
              >
                Clear Buffer
              </Button>
            </div>
          </div>

          {filteredEvents.length === 0 ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <div className="border-border bg-surface max-w-2xl rounded-lg border p-6">
                <EmptyState size="md">
                  <EmptyState.Header>
                    <EmptyState.Media variant="icon">
                      <ShieldCheck />
                    </EmptyState.Media>
                    <EmptyState.Title>
                      {events.length === 0
                        ? "Listening for Real Network & SDK Traffic"
                        : "No Flows Match Display Filter"}
                    </EmptyState.Title>
                    <EmptyState.Description>
                      {events.length === 0
                        ? "Zero synthetic rows. Route real HTTP/HTTPS/MCP traffic through the proxy or point your Marketplace Seller SDK at this collector."
                        : "Clear or relax your search filter to inspect captured flows."}
                    </EmptyState.Description>
                  </EmptyState.Header>
                  {events.length === 0 ? (
                    <EmptyState.Content>
                      <div className="border-border mt-3 divide-y rounded-lg border text-left">
                        <div className="border-border flex items-center justify-between gap-3 px-3 py-2">
                          <div className="min-w-0">
                            <div className="text-muted text-xs">Shape 1 · VPC / Network Proxy</div>
                            <code className="text-foreground block truncate font-mono text-xs">
                              {collectorOrigin}
                            </code>
                          </div>
                          <Button
                            size="sm"
                            variant="tertiary"
                            onPress={() =>
                              void handleCopyText(
                                `HTTP_PROXY=${collectorOrigin} HTTPS_PROXY=${collectorOrigin}`,
                                "proxy env",
                              )
                            }
                          >
                            <Copy className="size-3.5" />
                            Copy Env
                          </Button>
                        </div>

                        <div className="border-border flex items-center justify-between gap-3 px-3 py-2">
                          <div className="min-w-0">
                            <div className="text-muted text-xs">Shape 2 · Marketplace Seller SDK Collector</div>
                            <code className="text-foreground block truncate font-mono text-xs">
                              {`${collectorOrigin}/__proxyfor__/sdk/evaluate`}
                            </code>
                          </div>
                          <Button
                            size="sm"
                            variant="tertiary"
                            onPress={() => setActiveTab("sdk")}
                          >
                            <Code className="size-3.5" />
                            SDK Snippets
                          </Button>
                        </div>
                      </div>
                    </EmptyState.Content>
                  ) : null}
                </EmptyState>
              </div>
            </div>
          ) : (
            <Resizable className="min-h-0 flex-1" orientation="vertical">
              {/* Top Pane: Full-Bleed Packet & SDK Event Stream */}
              <Resizable.Panel className="min-h-0 overflow-hidden" defaultSize={58} minSize={28}>
                <ScrollShadow className="h-full overflow-auto">
                  <DataGrid
                    aria-label="Live IPS packet and SDK flow stream"
                    columns={streamColumns}
                    contentClassName="w-full min-w-[780px]"
                    data={filteredEvents}
                    getRowId={(item) => String(item.event_id)}
                    selectedKeys={selectedKeys}
                    selectionBehavior="replace"
                    selectionMode="single"
                    variant="secondary"
                    onRowAction={(key) => setSelectedEventId(Number(key))}
                    onSelectionChange={handleRowSelectionChange}
                  />
                </ScrollShadow>
              </Resizable.Panel>

              <Resizable.Handle aria-label="Resize packet dissector" variant="secondary" />

              {/* Bottom Pane: Pinned Correlation Strip + Horizontal Resizable 3-Pane Dissector */}
              <Resizable.Panel
                className="border-separator bg-surface flex min-h-0 flex-col overflow-hidden border-t"
                defaultSize={42}
                minSize={24}
              >
                {selectedEvent ? (
                  <div className="flex h-full flex-col overflow-hidden">
                    {/* Pinned Cross-Buffer Correlation & Epistemic Gap Strip (H = 34px) */}
                    <div className="border-separator bg-background-secondary flex min-h-8 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b px-3 py-1">
                      <div className="flex min-w-0 items-center gap-2 font-mono text-xs">
                        <span className="text-foreground truncate font-semibold">
                          {`#${selectedEvent.event_id} · ${selectedEvent.method} ${selectedEvent.host}${selectedEvent.path}`}
                        </span>
                        <Chip color={verdictChipColor(selectedEvent.verdict)} size="sm" variant="soft">
                          {verdictLabel(selectedEvent.verdict)}
                        </Chip>
                        {correlation.wireFrame ? (
                          <Button
                            size="sm"
                            variant="tertiary"
                            onPress={() => {
                              setSelectedWirePacketId(correlation.wireFrame!.id);
                              setActiveTab("wire");
                            }}
                          >
                            {`Wire #${correlation.wireFrame.id}`}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant={isSelectedPinned ? "primary" : "tertiary"}
                          onPress={() => handleTogglePinEvent(selectedEvent.event_id)}
                        >
                          {isSelectedPinned ? "Pinned" : `Pin #${selectedEvent.event_id}`}
                        </Button>

                        {pinnedEvents.map((hop) => (
                          <button
                            key={hop.event_id}
                            className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${
                              hop.event_id === selectedEvent.event_id
                                ? "border-accent text-foreground"
                                : "border-separator text-muted"
                            }`}
                            type="button"
                            onClick={() => setSelectedEventId(hop.event_id)}
                          >
                            {`#${hop.event_id} ${hop.agent_family.split(" ")[0]}`}
                          </button>
                        ))}
                      </div>

                      {correlation.gapLabel ? (
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="text-warning font-mono text-[11px]">
                            {correlation.gapLabel}
                          </span>
                          <Button
                            isPending={busyKey === "upsert-rule"}
                            size="sm"
                            variant="secondary"
                            onPress={() =>
                              void handleCreateRule({
                                action: "block",
                                agent_pattern: selectedEvent.agent_family,
                                host_pattern: selectedEvent.host,
                                min_price_cents: null,
                                name: `Enforce block · ${selectedEvent.agent_family}`,
                                path_prefix: selectedEvent.path.split("?")[0] || "/",
                                priority: 15,
                                source_scope: selectedEvent.source,
                              })
                            }
                          >
                            Close Gap Rule
                          </Button>
                        </div>
                      ) : null}
                    </div>

                    {/* Horizontal Resizable 3-Pane Dissector */}
                    <Resizable className="min-h-0 flex-1" orientation="horizontal">
                      <Resizable.Panel className="min-h-0 overflow-hidden" defaultSize={28} minSize={18}>
                        <ScrollShadow className="flex h-full flex-col gap-2 overflow-y-auto p-3">
                          <div className="text-foreground text-xs font-semibold">
                            Flow &amp; Agent Dissection
                          </div>
                          <dl className="grid grid-cols-[100px_1fr] gap-x-2 gap-y-1.5 font-mono text-xs">
                            <dt className="text-muted">Source</dt>
                            <dd className="text-foreground truncate">
                              {selectedEvent.source === "sdk" ? "Seller SDK" : "VPC Proxy"}
                            </dd>
                            {selectedEvent.seller_id ? (
                              <>
                                <dt className="text-muted">Seller</dt>
                                <dd className="text-foreground truncate">{selectedEvent.seller_id}</dd>
                              </>
                            ) : null}
                            <dt className="text-muted">Agent</dt>
                            <dd className="text-foreground truncate">{selectedEvent.agent_family}</dd>
                            <dt className="text-muted">User-Agent</dt>
                            <dd className="text-foreground break-all">
                              {selectedEvent.user_agent || "—"}
                            </dd>
                            {selectedEvent.tls_ja4 ? (
                              <>
                                <dt className="text-muted">TLS JA4</dt>
                                <dd className="text-foreground break-all">{selectedEvent.tls_ja4}</dd>
                              </>
                            ) : null}
                            <dt className="text-muted">Matched Rule</dt>
                            <dd className="text-foreground truncate">
                              {selectedEvent.matched_rule_name ?? "None (default allow)"}
                            </dd>
                            <dt className="text-muted">Pass Gate</dt>
                            <dd className="text-foreground">
                              {selectedEvent.pass_verified ? "Verified Ed25519" : "No pass presented"}
                            </dd>
                            {selectedEvent.price_cents !== null ? (
                              <>
                                <dt className="text-muted">Quote Price</dt>
                                <dd className="text-foreground font-semibold">
                                  {formatPriceUsd(selectedEvent.price_cents)}
                                </dd>
                              </>
                            ) : null}
                          </dl>
                        </ScrollShadow>
                      </Resizable.Panel>

                      <Resizable.Handle aria-label="Resize headers column" variant="secondary" />

                      <Resizable.Panel className="min-h-0 overflow-hidden" defaultSize={34} minSize={20}>
                        <ScrollShadow className="flex h-full flex-col gap-2 overflow-y-auto p-3">
                          <div className="text-foreground text-xs font-semibold">
                            Request Headers
                          </div>
                          <pre className="text-foreground whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
                            {formatJsonBlock(selectedEvent.request_headers)}
                          </pre>
                        </ScrollShadow>
                      </Resizable.Panel>

                      <Resizable.Handle aria-label="Resize payload column" variant="secondary" />

                      <Resizable.Panel className="min-h-0 overflow-hidden" defaultSize={38} minSize={20}>
                        <ScrollShadow className="flex h-full flex-col gap-2 overflow-y-auto p-3">
                          <div className="text-foreground text-xs font-semibold">
                            {selectedEvent.traffic_id !== null
                              ? `Captured Wire Frame #${selectedEvent.traffic_id}`
                              : "SDK Event Payload"}
                          </div>
                          {selectedEvent.traffic_id !== null ? (
                            <TrafficDetailPane
                              selectedHead={correlation.wireFrame}
                              selectedId={selectedEvent.traffic_id}
                            />
                          ) : (
                            <pre className="text-foreground whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
                              {formatJsonBlock(selectedEvent.payload)}
                            </pre>
                          )}
                        </ScrollShadow>
                      </Resizable.Panel>
                    </Resizable>
                  </div>
                ) : null}
              </Resizable.Panel>
            </Resizable>
          )}
        </div>
      ) : null}

      {/* TAB 2: REAL SQLITE IPS POLICY RULES (Hairline Surface + Columnar DataGrid) */}
      {activeTab === "rules" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="border-separator bg-surface shrink-0 border-b p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-foreground text-sm font-semibold">Create Live IPS Rule</h2>
                <p className="text-muted text-xs">
                  Enforced in real time across Shape 1 (VPC Proxy HTTP/HTTPS) and Shape 2 (Seller SDK).
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  isPending={busyKey === "upsert-rule"}
                  size="sm"
                  variant="tertiary"
                  onPress={() =>
                    void handleCreateRule({
                      action: "block",
                      agent_pattern: "",
                      host_pattern: "",
                      min_price_cents: 20000,
                      name: "Enforce $200 Checkout Margin Floor",
                      path_prefix: "/checkout",
                      priority: 10,
                      source_scope: "sdk",
                    })
                  }
                >
                  + $200 Floor Rule
                </Button>
                <Button
                  isPending={busyKey === "upsert-rule"}
                  size="sm"
                  variant="tertiary"
                  onPress={() =>
                    void handleCreateRule({
                      action: "require_pass",
                      agent_pattern: "",
                      host_pattern: "",
                      min_price_cents: null,
                      name: "Require Pass on Checkout",
                      path_prefix: "/checkout",
                      priority: 20,
                      source_scope: "any",
                    })
                  }
                >
                  + Pass Gate Rule
                </Button>
                <Button
                  isPending={busyKey === "upsert-rule"}
                  size="sm"
                  variant="tertiary"
                  onPress={() =>
                    void handleCreateRule({
                      action: "alert",
                      agent_pattern: "Agent",
                      host_pattern: "",
                      min_price_cents: null,
                      name: "Alert on Shopping Agents",
                      path_prefix: "",
                      priority: 50,
                      source_scope: "any",
                    })
                  }
                >
                  + Agent Alert Rule
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <TextField value={ruleName} onChange={setRuleName}>
                <Label>Rule Name</Label>
                <Input placeholder="e.g. Block unverified quote scrapers" />
              </TextField>

              <TextField value={ruleHost} onChange={setRuleHost}>
                <Label>Host Match (optional)</Label>
                <Input placeholder="e.g. api.mystore.com or *" />
              </TextField>

              <TextField value={rulePath} onChange={setRulePath}>
                <Label>Path Prefix (optional)</Label>
                <Input placeholder="e.g. /api/checkout or /mcp" />
              </TextField>

              <TextField value={ruleAgent} onChange={setRuleAgent}>
                <Label>Agent / User-Agent Match (optional)</Label>
                <Input placeholder="e.g. OpenAI, Claude, Perplexity, curl" />
              </TextField>

              <TextField value={ruleFloorUsd} onChange={setRuleFloorUsd}>
                <Label>Min Margin Floor USD (optional)</Label>
                <Input placeholder="e.g. 199.00" />
              </TextField>

              <div className="flex flex-col gap-1.5">
                <Label>Action</Label>
                <Segment
                  aria-label="Rule action"
                  selectedKey={ruleAction}
                  size="sm"
                  onSelectionChange={(k) => setRuleAction(String(k) as IpsRuleAction)}
                >
                  <Segment.Item id="block">Block</Segment.Item>
                  <Segment.Item id="require_pass">Pass</Segment.Item>
                  <Segment.Item id="alert">Alert</Segment.Item>
                  <Segment.Item id="allow">Allow</Segment.Item>
                </Segment>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <Segment
                aria-label="Rule scope"
                selectedKey={ruleScope}
                size="sm"
                onSelectionChange={(k) => setRuleScope(String(k) as IpsSourceScope)}
              >
                <Segment.Item id="any">Proxy + SDK</Segment.Item>
                <Segment.Item id="proxy">Wire Proxy Only</Segment.Item>
                <Segment.Item id="sdk">Seller SDK Only</Segment.Item>
              </Segment>

              <Button
                isPending={busyKey === "upsert-rule"}
                size="sm"
                variant="primary"
                onPress={() => void handleSubmitRuleForm()}
              >
                <Plus className="size-3.5" />
                Add Live Rule
              </Button>
            </div>
          </div>

          <ScrollShadow className="min-h-0 flex-1 overflow-auto">
            {rules.length === 0 ? (
              <div className="text-muted p-4 text-xs">
                No IPS rules configured yet. Traffic flows in passive observe mode until you add a rule above.
              </div>
            ) : (
              <DataGrid
                aria-label="Active IPS policy rules"
                columns={rulesColumns}
                contentClassName="w-full min-w-[760px]"
                data={rules}
                getRowId={(r) => r.rule_id}
                variant="secondary"
              />
            )}
          </ScrollShadow>
        </div>
      ) : null}

      {/* TAB 3: RAW WIRE CAPTURE */}
      {activeTab === "wire" ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <WireEvidencePanel
            selectedPacketId={selectedWirePacketId}
            onSelectPacketId={setSelectedWirePacketId}
          />
        </div>
      ) : null}

      {/* TAB 4: SCOPED ED25519 PASSES LEDGER */}
      {activeTab === "passes" ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <PassesLedgerPanel activeBuyerAgent={selectedEvent?.agent_family ?? null} />
        </div>
      ) : null}

      {/* TAB 5: DEPLOYMENT 2 — MARKETPLACE SELLER SDK INTEGRATION (Flat Hairline Sections + DataGrid) */}
      {activeTab === "sdk" ? (
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto">
          <div className="border-separator bg-surface flex flex-col border-b">
            <div className="border-separator flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <div>
                <h2 className="text-foreground text-sm font-semibold">
                  Seller SDK &amp; Agentic Workflow Integration
                </h2>
                <p className="text-muted mt-0.5 text-xs">
                  Pulls from the same shared silvector-core engine as the Frontier Runtime. Zero MITM proxy or TLS certs required.
                </p>
              </div>
              <Chip color="success" size="sm" variant="soft">
                {`${stats.sdk_events} SDK events · ${stats.unique_sellers} sellers`}
              </Chip>
            </div>

            <div className="border-separator grid grid-cols-1 divide-y md:grid-cols-3 md:divide-x md:divide-y-0">
              <div className="border-separator px-4 py-2.5">
                <div className="text-muted text-[11px]">SDK Evaluate (Enforce Mode)</div>
                <code className="text-foreground mt-0.5 block truncate font-mono text-xs">
                  {`${collectorOrigin}/__proxyfor__/sdk/evaluate`}
                </code>
              </div>
              <div className="border-separator px-4 py-2.5">
                <div className="text-muted text-[11px]">SDK Ingest (Observe Mode)</div>
                <code className="text-foreground mt-0.5 block truncate font-mono text-xs">
                  {`${collectorOrigin}/__proxyfor__/sdk/ingest`}
                </code>
              </div>
              <div className="border-separator px-4 py-2.5">
                <div className="text-muted text-[11px]">Frontier MCP Gateway</div>
                <code className="text-foreground mt-0.5 block truncate font-mono text-xs">
                  {mcpEndpoint}
                </code>
              </div>
            </div>
          </div>

          {/* Live Connected Seller Apps & Agentic Workflows Table (Columnar DataGrid) */}
          <div className="border-separator border-b">
            <div className="border-separator bg-background-secondary flex items-center justify-between gap-2 border-b px-4 py-2">
              <h3 className="text-foreground text-xs font-semibold">
                {`Live Connected Seller Apps & Agentic Workflows (${sdkIntegrations.length})`}
              </h3>
              <span className="text-muted font-mono text-[11px]">
                silvector-core SQLite ledger
              </span>
            </div>

            {sdkIntegrations.length === 0 ? (
              <div className="p-4">
                <p className="text-muted text-xs">
                  No SDK apps connected yet. Instrument your storefront or run the live traffic harness:
                </p>
                <code className="text-foreground mt-1.5 block overflow-x-auto font-mono text-[11px]">
                  {`SILVECTOR_URL=${collectorOrigin} node deployments/sdk/examples/live-marketplace-seller/run-live-traffic.mjs`}
                </code>
              </div>
            ) : (
              <DataGrid
                aria-label="Connected seller apps and agentic workflows"
                columns={sdkColumns}
                contentClassName="w-full min-w-[780px]"
                data={sdkIntegrations}
                getRowId={(r) => r.key}
                variant="secondary"
              />
            )}
          </div>

          {/* SDK Quickstarts (Single-level hairline grid) */}
          <div className="border-separator grid grid-cols-1 divide-y lg:grid-cols-3 lg:divide-x lg:divide-y-0">
            <div className="border-separator bg-surface p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-foreground text-xs font-semibold">
                  Storefront API · TypeScript
                </span>
                <Button
                  size="sm"
                  variant="tertiary"
                  onPress={() => void handleCopyText(tsSnippet, "TypeScript snippet")}
                >
                  <Copy className="size-3.5" />
                  Copy
                </Button>
              </div>
              <pre className="border-border bg-background-secondary text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                {tsSnippet}
              </pre>
            </div>

            <div className="border-separator bg-surface p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-foreground text-xs font-semibold">
                  Agentic Workflow &amp; MCP Tools
                </span>
                <Button
                  size="sm"
                  variant="tertiary"
                  onPress={() => void handleCopyText(agentSnippet, "Agent SDK snippet")}
                >
                  <Copy className="size-3.5" />
                  Copy
                </Button>
              </div>
              <pre className="border-border bg-background-secondary text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                {agentSnippet}
              </pre>
            </div>

            <div className="border-separator bg-surface p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-foreground text-xs font-semibold">
                  FastAPI / ASGI · Python
                </span>
                <Button
                  size="sm"
                  variant="tertiary"
                  onPress={() => void handleCopyText(pySnippet, "Python snippet")}
                >
                  <Copy className="size-3.5" />
                  Copy
                </Button>
              </div>
              <pre className="border-border bg-background-secondary text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                {pySnippet}
              </pre>
            </div>
          </div>
        </ScrollShadow>
      ) : null}
    </div>
  );
}
