"use client";

import type {IpsEvent, IpsRule, IpsRuleAction, IpsSourceScope, IpsVerdict} from "../lib/types";
import type {Selection} from "@heroui/react";
import type {DataGridColumn} from "@heroui-pro/react";

import {
  Code,
  Copy,
  Plus,
  ShieldCheck,
  TrashBin,
} from "@gravity-ui/icons";
import {
  Button,
  Card,
  Chip,
  Input,
  Label,
  ScrollShadow,
  SearchField,
  TextField,
  toast,
} from "@heroui/react";
import {DataGrid, EmptyState, Segment} from "@heroui-pro/react";
import {Resizable} from "@heroui-pro/react/resizable";
import {useCallback, useMemo, useState} from "react";

import {useCoreStore} from "../lib/core-store";

import {PassesLedgerPanel} from "./passes-ledger-panel";
import {TrafficDetailPane} from "./traffic-detail-pane";
import {WireEvidencePanel} from "./wire-evidence-panel";

type ConsoleTab = "stream" | "rules" | "wire" | "passes" | "sdk";
type SourceFilter = "all" | "proxy" | "sdk";
type VerdictFilter = "all" | "BLOCK" | "ALERT" | "ALLOW";

function formatEventTime(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");

  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatPriceUsd(cents: number | null): string {
  if (cents === null || !Number.isFinite(cents)) return "—";

  return `$${(cents / 100).toFixed(2)}`;
}

function verdictChipColor(verdict: IpsVerdict): "danger" | "warning" | "success" | "default" {
  if (verdict === "BLOCK" || verdict === "PASS_REQUIRED") return "danger";
  if (verdict === "ALERT") return "warning";
  if (verdict === "ALLOW") return "success";

  return "default";
}

function verdictLabel(verdict: IpsVerdict): string {
  if (verdict === "PASS_REQUIRED") return "PASS REQ";

  return verdict;
}

function actionChipColor(action: IpsRuleAction): "danger" | "warning" | "success" | "accent" {
  if (action === "block") return "danger";
  if (action === "require_pass") return "accent";
  if (action === "alert") return "warning";

  return "success";
}

function formatJsonBlock(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return "{}";
  }
}

export function IpsConsoleView() {
  const {copyTrafficCurl, mutate, refresh, snapshot, status, traffics} = useCoreStore();

  const [activeTab, setActiveTab] = useState<ConsoleTab>("stream");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEventId, setSelectedEventId] = useState<number | null>(null);
  const [selectedWirePacketId, setSelectedWirePacketId] = useState<number | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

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

  const selectedKeys = useMemo<Set<string>>(
    () => (selectedEvent ? new Set([String(selectedEvent.event_id)]) : new Set()),
    [selectedEvent],
  );

  const handleCopyText = useCallback(async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Copied ${label}`);
    } catch {
      toast.danger(`Could not copy ${label}`);
    }
  }, []);

  const handleClearEvents = useCallback(async () => {
    setBusyKey("clear");
    try {
      await mutate("/ips/events/clear", {});
      setSelectedEventId(null);
      await refresh();
      toast.success("Cleared IPS event buffer");
    } catch (err) {
      toast.danger(err instanceof Error ? err.message : "Failed to clear events");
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
      priority?: number;
    }) => {
      if (!payload.name.trim()) {
        toast.danger("Enter a rule name");

        return;
      }
      setBusyKey("upsert-rule");
      try {
        await mutate("/ips/rules/upsert", payload);
        await refresh();
        toast.success(`Rule active: ${payload.name}`);
      } catch (err) {
        toast.danger(err instanceof Error ? err.message : "Failed to save IPS rule");
      } finally {
        setBusyKey(null);
      }
    },
    [mutate, refresh],
  );

  const handleSubmitRuleForm = useCallback(async () => {
    const parsedFloor = ruleFloorUsd.trim()
      ? Math.round(Number.parseFloat(ruleFloorUsd.trim()) * 100)
      : null;

    if (ruleFloorUsd.trim() && (parsedFloor === null || !Number.isFinite(parsedFloor) || parsedFloor <= 0)) {
      toast.danger("Margin floor must be a valid USD amount");

      return;
    }

    await handleCreateRule({
      action: ruleAction,
      agent_pattern: ruleAgent.trim(),
      host_pattern: ruleHost.trim(),
      min_price_cents: parsedFloor,
      name: ruleName.trim(),
      path_prefix: rulePath.trim(),
      source_scope: ruleScope,
    });
    setRuleName("");
    setRuleHost("");
    setRulePath("");
    setRuleAgent("");
    setRuleFloorUsd("");
  }, [handleCreateRule, ruleAction, ruleAgent, ruleFloorUsd, ruleHost, ruleName, rulePath, ruleScope]);

  const handleToggleRule = useCallback(
    async (rule: IpsRule, nextEnabled: boolean) => {
      setBusyKey(`toggle-${rule.rule_id}`);
      try {
        await mutate("/ips/rules/toggle", {enabled: nextEnabled, rule_id: rule.rule_id});
        await refresh();
      } catch (err) {
        toast.danger(err instanceof Error ? err.message : "Failed to toggle rule");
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
        toast.success(`Deleted rule: ${rule.name}`);
      } catch (err) {
        toast.danger(err instanceof Error ? err.message : "Failed to delete rule");
      } finally {
        setBusyKey(null);
      }
    },
    [mutate, refresh],
  );

  const streamColumns = useMemo<DataGridColumn<IpsEvent>[]>(
    () => [
      {
        accessorKey: "event_id",
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">#{item.event_id}</span>
        ),
        header: "No.",
        id: "event_id",
        isRowHeader: true,
        minWidth: 56,
        width: 64,
      },
      {
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {formatEventTime(item.ts_ms)}
          </span>
        ),
        header: "Time",
        id: "time",
        minWidth: 96,
        width: 102,
      },
      {
        cell: (item) => (
          <span className="text-foreground font-mono text-xs uppercase">
            {item.source === "sdk" ? "SDK" : item.protocol}
          </span>
        ),
        header: "Source",
        id: "source",
        minWidth: 68,
        width: 76,
      },
      {
        cell: (item) => (
          <Chip color={verdictChipColor(item.verdict)} size="sm" variant="soft">
            {verdictLabel(item.verdict)}
          </Chip>
        ),
        header: "Verdict",
        id: "verdict",
        minWidth: 92,
        width: 98,
      },
      {
        cell: (item) => (
          <span className="text-foreground font-mono text-xs font-semibold">{item.method}</span>
        ),
        header: "Method",
        id: "method",
        minWidth: 66,
        width: 72,
      },
      {
        cell: (item) => (
          <span className="text-foreground block truncate font-mono text-xs" title={`${item.host}${item.path}`}>
            {item.host}
            {item.path}
          </span>
        ),
        header: "Endpoint",
        id: "endpoint",
        minWidth: 210,
      },
      {
        cell: (item) => (
          <span className="text-foreground block truncate text-xs font-medium" title={item.user_agent || item.agent_family}>
            {item.agent_family}
          </span>
        ),
        header: "Agent Fingerprint",
        id: "agent",
        minWidth: 148,
        width: 170,
      },
      {
        cell: (item) => (
          <span className="text-foreground font-mono text-xs tabular-nums">
            {formatPriceUsd(item.price_cents)}
          </span>
        ),
        header: "Quote",
        id: "price",
        minWidth: 74,
        width: 82,
      },
      {
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {item.status_code ?? "—"}
          </span>
        ),
        header: "HTTP",
        id: "status",
        minWidth: 56,
        width: 62,
      },
      {
        cell: (item) => (
          <span className="text-muted font-mono text-xs tabular-nums">
            {item.latency_ms !== null ? `${item.latency_ms}ms` : "—"}
          </span>
        ),
        header: "RTT",
        id: "latency",
        minWidth: 62,
        width: 70,
      },
    ],
    [],
  );

  const handleRowSelectionChange = useCallback((keys: Selection) => {
    if (keys === "all") return;
    const first = Array.from(keys)[0];

    if (first !== undefined) {
      setSelectedEventId(Number(first));
    }
  }, []);

  const agentSnippet = `import { SilvectorSellerClient, wrapShoppingAgentFetch, wrapMcpTool } from "@silvector/seller-sdk";

const silvector = new SilvectorSellerClient({
  collectorUrl: "${collectorOrigin}",
  sellerId: "your-marketplace-store",
  mode: "enforce",
});

// Instrument your shopping/concierge agent or MCP tools in 1 line:
const agentFetch = wrapShoppingAgentFetch(silvector, { agentId: "store-pricing-agent" });
export const getQuote = wrapMcpTool(silvector, "get_quote", quoteHandler);`;

  const sdkIntegrations = useMemo(() => {
    const byKey = new Map<
      string,
      {
        key: string;
        sellerId: string;
        agentFamily: string;
        protocol: string;
        total: number;
        blocked: number;
        lastPriceCents: number | null;
        lastTsMs: number;
      }
    >();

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
  }, [events]);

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

  return (
    <div className="bg-background flex h-[calc(100vh-5.5rem)] min-h-[600px] w-full flex-col overflow-hidden">
      {/* Top IPS Telemetry & Navigation Bar */}
      <div className="border-separator bg-background-secondary flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-2.5">
        <Segment
          aria-label="IPS console view"
          selectedKey={activeTab}
          size="sm"
          onSelectionChange={(key) => setActiveTab(String(key) as ConsoleTab)}
        >
          <Segment.Item id="stream">Live IPS</Segment.Item>
          <Segment.Item id="rules">Rules ({rules.filter((r) => r.enabled).length})</Segment.Item>
          <Segment.Item id="wire">Raw Wire ({traffics.length})</Segment.Item>
          <Segment.Item id="passes">Passes</Segment.Item>
          <Segment.Item id="sdk">Seller SDK</Segment.Item>
        </Segment>

        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-baseline gap-1.5">
            <span className="text-muted text-xs">Wire</span>
            <span className="text-foreground font-mono text-sm font-semibold tabular-nums">
              {stats.proxy_events}
            </span>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-muted text-xs">SDK</span>
            <span className="text-foreground font-mono text-sm font-semibold tabular-nums">
              {stats.sdk_events}
            </span>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-muted text-xs">Blocked</span>
            <span className="text-danger font-mono text-sm font-semibold tabular-nums">
              {stats.blocked_events}
            </span>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-muted text-xs">Agents</span>
            <span className="text-foreground font-mono text-sm font-semibold tabular-nums">
              {stats.unique_agents}
            </span>
          </div>
        </div>
      </div>

      {/* TAB 1: LIVE IPS PACKET & SDK STREAM */}
      {activeTab === "stream" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Wireshark-style Display Filter Bar */}
          <div className="border-separator bg-surface flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <SearchField
                aria-label="Filter live packets and SDK events"
                className="w-full max-w-md"
                value={searchQuery}
                onChange={setSearchQuery}
              >
                <SearchField.Group>
                  <SearchField.SearchIcon />
                  <SearchField.Input placeholder="Filter by host, path, agent, seller, or rule..." />
                  <SearchField.ClearButton />
                </SearchField.Group>
              </SearchField>

              <Segment
                aria-label="Filter by source"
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

            <Button
              isDisabled={events.length === 0}
              isPending={busyKey === "clear"}
              size="sm"
              variant="tertiary"
              onPress={() => void handleClearEvents()}
            >
              Clear Buffer
            </Button>
          </div>

          {filteredEvents.length === 0 ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <Card className="max-w-2xl p-6">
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
                      <div className="mt-3 flex w-full flex-col gap-2 text-left">
                        <div className="border-border bg-surface-secondary flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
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

                        <div className="border-border bg-surface-secondary flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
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
              </Card>
            </div>
          ) : (
            <Resizable className="min-h-0 flex-1" orientation="vertical">
              {/* Top Pane: Live Packet & Event Stream */}
              <Resizable.Panel className="min-h-0 overflow-hidden" defaultSize={56} minSize={28}>
                <ScrollShadow className="h-full overflow-auto">
                  <DataGrid
                    aria-label="Live IPS packet and SDK flow stream"
                    columns={streamColumns}
                    contentClassName="min-w-[880px]"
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

              {/* Bottom Pane: Packet & Agent Fingerprint Dissector */}
              <Resizable.Panel className="border-separator bg-surface min-h-0 overflow-hidden border-t" defaultSize={44} minSize={24}>
                {selectedEvent ? (
                  <div className="flex h-full flex-col overflow-hidden">
                    <div className="border-separator bg-background-secondary flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="text-foreground truncate font-mono text-xs font-semibold">
                          {`#${selectedEvent.event_id} · ${selectedEvent.method} ${selectedEvent.host}${selectedEvent.path}`}
                        </span>
                        <Chip color={verdictChipColor(selectedEvent.verdict)} size="sm" variant="soft">
                          {verdictLabel(selectedEvent.verdict)}
                        </Chip>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          isPending={busyKey === "upsert-rule"}
                          size="sm"
                          variant="danger-soft"
                          onPress={() =>
                            void handleCreateRule({
                              action: "block",
                              agent_pattern: selectedEvent.agent_family,
                              host_pattern: selectedEvent.host,
                              min_price_cents: null,
                              name: `Block ${selectedEvent.agent_family} on ${selectedEvent.host}`,
                              path_prefix: "",
                              priority: 20,
                              source_scope: "any",
                            })
                          }
                        >
                          Block Agent
                        </Button>
                        <Button
                          isPending={busyKey === "upsert-rule"}
                          size="sm"
                          variant="secondary"
                          onPress={() =>
                            void handleCreateRule({
                              action: "require_pass",
                              agent_pattern: "",
                              host_pattern: selectedEvent.host,
                              min_price_cents: null,
                              name: `Require pass on ${selectedEvent.path.split("?")[0]}`,
                              path_prefix: selectedEvent.path.split("?")[0] || "/",
                              priority: 15,
                              source_scope: "any",
                            })
                          }
                        >
                          Require Pass
                        </Button>
                        {selectedEvent.traffic_id !== null ? (
                          <Button
                            size="sm"
                            variant="tertiary"
                            onPress={() => void copyTrafficCurl(selectedEvent.traffic_id!)}
                          >
                            Copy cURL
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 overflow-hidden lg:grid-cols-3">
                      {/* Column 1: Fingerprint & Policy Dissection */}
                      <ScrollShadow className="border-separator flex flex-col gap-2 overflow-y-auto border-b p-3 lg:border-r lg:border-b-0">
                        <div className="text-muted text-xs font-semibold uppercase tracking-wide">
                          Flow & Agent Dissection
                        </div>
                        <dl className="grid grid-cols-[110px_1fr] gap-x-2 gap-y-1.5 font-mono text-xs">
                          <dt className="text-muted">Source</dt>
                          <dd className="text-foreground truncate">
                            {selectedEvent.source === "sdk" ? "Marketplace Seller SDK" : "VPC Network Proxy"}
                          </dd>
                          {selectedEvent.seller_id ? (
                            <>
                              <dt className="text-muted">Seller ID</dt>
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
                            {selectedEvent.pass_verified ? "Verified Ed25519 Pass" : "No pass presented"}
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

                      {/* Column 2: Headers */}
                      <ScrollShadow className="border-separator flex flex-col gap-2 overflow-y-auto border-b p-3 lg:border-r lg:border-b-0">
                        <div className="text-muted text-xs font-semibold uppercase tracking-wide">
                          Request Headers
                        </div>
                        <pre className="text-foreground whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
                          {formatJsonBlock(selectedEvent.request_headers)}
                        </pre>
                      </ScrollShadow>

                      {/* Column 3: Payload / Wire Detail */}
                      <ScrollShadow className="flex flex-col gap-2 overflow-y-auto p-3">
                        <div className="text-muted text-xs font-semibold uppercase tracking-wide">
                          {selectedEvent.traffic_id !== null
                            ? `Captured Wire Frame #${selectedEvent.traffic_id}`
                            : "SDK Event Payload"}
                        </div>
                        {selectedEvent.traffic_id !== null ? (
                          <TrafficDetailPane
                            selectedHead={
                              traffics.find((t) => t.id === selectedEvent.traffic_id) ?? null
                            }
                            selectedId={selectedEvent.traffic_id}
                          />
                        ) : (
                          <pre className="text-foreground whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
                            {formatJsonBlock(selectedEvent.payload)}
                          </pre>
                        )}
                      </ScrollShadow>
                    </div>
                  </div>
                ) : null}
              </Resizable.Panel>
            </Resizable>
          )}
        </div>
      ) : null}

      {/* TAB 2: REAL SQLITE IPS POLICY RULES */}
      {activeTab === "rules" ? (
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mx-auto flex max-w-6xl flex-col gap-4">
            <Card className="p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-foreground text-sm font-semibold">Create Live IPS Rule</h2>
                  <p className="text-muted text-xs">
                    Enforced in real time across both Shape 1 (VPC Proxy HTTP/HTTPS) and Shape 2 (Seller SDK).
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
            </Card>

            <Card className="p-4">
              <h3 className="text-foreground mb-3 text-sm font-semibold">
                Active Policy Table ({rules.length})
              </h3>
              {rules.length === 0 ? (
                <p className="text-muted text-xs">
                  No IPS rules configured yet. Traffic flows in passive observe mode until you add a rule above.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {rules.map((rule) => (
                    <div
                      key={rule.rule_id}
                      className="border-border bg-surface-secondary flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-foreground truncate text-xs font-semibold">
                            {rule.name}
                          </span>
                          <Chip color={actionChipColor(rule.action)} size="sm" variant="soft">
                            {rule.action}
                          </Chip>
                        </div>
                        <div className="text-muted mt-0.5 truncate font-mono text-[11px]">
                          {[
                            `scope:${rule.source_scope}`,
                            rule.host_pattern ? `host:${rule.host_pattern}` : null,
                            rule.path_prefix ? `path:${rule.path_prefix}` : null,
                            rule.agent_pattern ? `agent:${rule.agent_pattern}` : null,
                            rule.min_price_cents !== null
                              ? `floor:${formatPriceUsd(rule.min_price_cents)}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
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
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </ScrollShadow>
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

      {/* TAB 5: DEPLOYMENT 2 — MARKETPLACE SELLER SDK INTEGRATION */}
      {activeTab === "sdk" ? (
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mx-auto flex max-w-6xl flex-col gap-4">
            <Card className="p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-foreground text-sm font-semibold">
                    Seller SDK &amp; Agentic Workflow Integration
                  </h2>
                  <p className="text-muted mt-1 text-xs">
                    Pulls from the same shared silvector-core engine as the Frontier Runtime. Drop into a seller API, MCP tool server, or shopping agent—zero MITM proxy or TLS certs required.
                  </p>
                </div>
                <Chip color="success" size="sm" variant="soft">
                  {`${stats.sdk_events} SDK events · ${stats.unique_sellers} sellers`}
                </Chip>
              </div>

              <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-3">
                <div className="border-border bg-surface-secondary rounded-lg border p-2.5">
                  <div className="text-muted text-[11px]">SDK Evaluate (Enforce Mode)</div>
                  <code className="text-foreground mt-1 block truncate font-mono text-xs">
                    {`${collectorOrigin}/__proxyfor__/sdk/evaluate`}
                  </code>
                </div>
                <div className="border-border bg-surface-secondary rounded-lg border p-2.5">
                  <div className="text-muted text-[11px]">SDK Ingest (Observe Mode)</div>
                  <code className="text-foreground mt-1 block truncate font-mono text-xs">
                    {`${collectorOrigin}/__proxyfor__/sdk/ingest`}
                  </code>
                </div>
                <div className="border-border bg-surface-secondary rounded-lg border p-2.5">
                  <div className="text-muted text-[11px]">Frontier MCP Gateway</div>
                  <code className="text-foreground mt-1 block truncate font-mono text-xs">
                    {mcpEndpoint}
                  </code>
                </div>
              </div>
            </Card>

            {/* Live Connected Seller Apps & Agentic Workflows (100% real SQLite SDK events) */}
            <Card className="p-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="text-foreground text-sm font-semibold">
                  Live Connected Seller Apps &amp; Agentic Workflows ({sdkIntegrations.length})
                </h3>
                <span className="text-muted font-mono text-xs">
                  Backed by silvector-core SQLite ledger
                </span>
              </div>

              {sdkIntegrations.length === 0 ? (
                <div className="border-border bg-surface-secondary rounded-lg border p-3">
                  <p className="text-muted text-xs">
                    No SDK apps connected yet. Instrument your storefront or run the real-traffic harness:
                  </p>
                  <code className="text-foreground mt-1.5 block overflow-x-auto font-mono text-[11px]">
                    {`SILVECTOR_URL=${collectorOrigin} node deployments/sdk/examples/live-marketplace-seller/run-live-traffic.mjs`}
                  </code>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {sdkIntegrations.map((row) => (
                    <div
                      key={row.key}
                      className="border-border bg-surface-secondary flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-foreground truncate font-mono text-xs font-semibold">
                            {row.sellerId}
                          </span>
                          <Chip color="default" size="sm" variant="soft">
                            {row.protocol}
                          </Chip>
                        </div>
                        <div className="text-muted mt-0.5 truncate text-xs">
                          {`${row.agentFamily} · Last seen ${formatEventTime(row.lastTsMs)}`}
                        </div>
                      </div>

                      <div className="flex items-center gap-4">
                        <div className="text-right">
                          <div className="text-muted text-[11px]">Calls</div>
                          <div className="text-foreground font-mono text-xs font-semibold tabular-nums">
                            {row.total}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-muted text-[11px]">Blocked</div>
                          <div
                            className={`font-mono text-xs font-semibold tabular-nums ${
                              row.blocked > 0 ? "text-danger" : "text-foreground"
                            }`}
                          >
                            {row.blocked}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-muted text-[11px]">Last Quote</div>
                          <div className="text-foreground font-mono text-xs font-semibold tabular-nums">
                            {formatPriceUsd(row.lastPriceCents)}
                          </div>
                        </div>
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
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <Card className="p-4">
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
                <pre className="border-border bg-surface-secondary text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                  {tsSnippet}
                </pre>
              </Card>

              <Card className="p-4">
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
                <pre className="border-border bg-surface-secondary text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                  {agentSnippet}
                </pre>
              </Card>

              <Card className="p-4">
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
                <pre className="border-border bg-surface-secondary text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                  {pySnippet}
                </pre>
              </Card>
            </div>
          </div>
        </ScrollShadow>
      ) : null}
    </div>
  );
}
