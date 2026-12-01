"use client";

import type {IpsEvent, IpsRule, IpsRuleAction, IpsSourceScope, IpsStats, TrafficHead} from "../lib/types";
import type {
  ConsoleTab,
  DissectorLens,
  SdkIntegrationSummary,
  SourceFilter,
  VerdictFilter,
} from "./ips-workbench-shared";

import {Code, Copy, Plus, ShieldCheck, TrashBin} from "@gravity-ui/icons";
import {Button, Chip, Input, Label, SearchField, TextField} from "@heroui/react";
import {EmptyState, Segment} from "@heroui-pro/react";
import {useMemo, useState} from "react";

import {PassesLedgerPanel} from "./passes-ledger-panel";
import {TrafficDetailPane} from "./traffic-detail-pane";
import {WireEvidencePanel} from "./wire-evidence-panel";
import {
  actionChipColor,
  computeCorrelationInfo,
  formatEventTime,
  formatJsonBlock,
  formatPriceUsd,
  verdictChipColor,
  verdictLabel,
} from "./ips-workbench-shared";

export interface IpsMobileCompanionProps {
  activeTab: ConsoleTab;
  agentSnippet: string;
  busyKey: string | null;
  collectorOrigin: string;
  events: IpsEvent[];
  filteredEvents: IpsEvent[];
  mcpEndpoint: string;
  onClearEvents: () => void;
  onCopyCurl: (trafficId: number) => void;
  onCopyText: (text: string, label: string) => void;
  onCreateRule: (payload: {
    action: IpsRuleAction;
    agent_pattern: string;
    host_pattern: string;
    min_price_cents: number | null;
    name: string;
    path_prefix: string;
    priority: number;
    source_scope: IpsSourceScope;
  }) => void;
  onDeleteRule: (rule: IpsRule) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectEventId: (eventId: number) => void;
  onSelectWirePacketId: (packetId: number | null) => void;
  onSourceFilterChange: (source: SourceFilter) => void;
  onSubmitRuleForm: () => void;
  onTabChange: (tab: ConsoleTab) => void;
  onTogglePinEvent: (eventId: number) => void;
  onToggleRule: (rule: IpsRule, enabled: boolean) => void;
  onVerdictFilterChange: (verdict: VerdictFilter) => void;
  pinnedEvents: IpsEvent[];
  pinnedEventIds: number[];
  pySnippet: string;
  ruleAction: IpsRuleAction;
  ruleAgent: string;
  ruleFloorUsd: string;
  ruleHost: string;
  ruleName: string;
  rulePath: string;
  ruleScope: IpsSourceScope;
  rules: IpsRule[];
  sdkIntegrations: SdkIntegrationSummary[];
  searchQuery: string;
  selectedEvent: IpsEvent | null;
  selectedWirePacketId: number | null;
  setRuleAction: (v: IpsRuleAction) => void;
  setRuleAgent: (v: string) => void;
  setRuleFloorUsd: (v: string) => void;
  setRuleHost: (v: string) => void;
  setRuleName: (v: string) => void;
  setRulePath: (v: string) => void;
  setRuleScope: (v: IpsSourceScope) => void;
  sourceFilter: SourceFilter;
  stats: IpsStats;
  statusNotice: {kind: "ok" | "err"; text: string} | null;
  traffics: TrafficHead[];
  tsSnippet: string;
  verdictFilter: VerdictFilter;
}

const SOURCE_CYCLE: SourceFilter[] = ["all", "proxy", "sdk"];
const SOURCE_LABELS: Record<SourceFilter, string> = {
  all: "Src: All",
  proxy: "Src: Proxy",
  sdk: "Src: SDK",
};

export function IpsMobileCompanion({
  activeTab,
  agentSnippet,
  busyKey,
  collectorOrigin,
  events,
  filteredEvents,
  mcpEndpoint,
  onClearEvents,
  onCopyCurl,
  onCopyText,
  onCreateRule,
  onDeleteRule,
  onSearchQueryChange,
  onSelectEventId,
  onSelectWirePacketId,
  onSourceFilterChange,
  onSubmitRuleForm,
  onTabChange,
  onTogglePinEvent,
  onToggleRule,
  pinnedEventIds,
  pinnedEvents,
  pySnippet,
  ruleAction,
  ruleAgent,
  ruleFloorUsd,
  ruleHost,
  ruleName,
  rulePath,
  ruleScope,
  rules,
  sdkIntegrations,
  searchQuery,
  selectedEvent,
  selectedWirePacketId,
  setRuleAction,
  setRuleAgent,
  setRuleFloorUsd,
  setRuleHost,
  setRuleName,
  setRulePath,
  setRuleScope,
  sourceFilter,
  stats,
  statusNotice,
  traffics,
  tsSnippet,
}: IpsMobileCompanionProps) {
  const [activeLens, setActiveLens] = useState<DissectorLens>("dissection");

  const correlation = useMemo(
    () => computeCorrelationInfo(selectedEvent, traffics, rules),
    [rules, selectedEvent, traffics],
  );

  const storyHops = useMemo<IpsEvent[]>(() => {
    if (pinnedEvents.length > 0) return pinnedEvents;

    return filteredEvents.slice(0, 6);
  }, [filteredEvents, pinnedEvents]);

  const cycleSource = () => {
    const idx = SOURCE_CYCLE.indexOf(sourceFilter);
    const next = SOURCE_CYCLE[(idx + 1) % SOURCE_CYCLE.length] ?? "all";

    onSourceFilterChange(next);
  };

  const isSelectedPinned =
    selectedEvent !== null && pinnedEventIds.includes(selectedEvent.event_id);

  return (
    <div
      className="bg-background flex h-[calc(100dvh-2.25rem)] w-full flex-col overflow-hidden"
      data-testid="ips-mobile-companion"
    >
      {/* Top Pinned Correlation Story Tape (H = 56px) */}
      <div className="border-separator bg-background-secondary flex h-14 shrink-0 items-center gap-2 overflow-x-auto border-b px-3">
        {storyHops.length === 0 ? (
          <span className="text-muted font-mono text-xs">
            Story Tape · Waiting for Wire Proxy or Seller SDK traffic
          </span>
        ) : (
          storyHops.map((hop, idx) => {
            const isActive = selectedEvent?.event_id === hop.event_id;
            const isPinned = pinnedEventIds.includes(hop.event_id);

            return (
              <button
                key={hop.event_id}
                className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-mono text-xs transition-colors ${
                  isActive
                    ? "border-accent bg-surface text-foreground"
                    : "border-separator bg-surface-secondary text-muted"
                }`}
                type="button"
                onClick={() => {
                  onSelectEventId(hop.event_id);
                  if (activeTab !== "stream") onTabChange("stream");
                }}
              >
                <span className="font-semibold">
                  {`${isPinned ? "★ " : ""}#${hop.event_id}`}
                </span>
                <span className="max-w-[96px] truncate">
                  {hop.agent_family}
                </span>
                <span
                  className={
                    hop.verdict === "BLOCK" || hop.verdict === "PASS_REQUIRED"
                      ? "text-danger font-semibold"
                      : hop.verdict === "ALERT"
                        ? "text-warning font-semibold"
                        : "text-success font-semibold"
                  }
                >
                  {verdictLabel(hop.verdict)}
                </span>
                {idx < storyHops.length - 1 ? (
                  <span className="text-muted pl-0.5">→</span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      {/* Main Mobile Workspace */}
      {activeTab === "stream" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Compact Inline Search Strip */}
          <div className="border-separator bg-surface flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
            <SearchField
              aria-label="Filter live packets and SDK events"
              className="min-w-0 flex-1"
              value={searchQuery}
              onChange={onSearchQueryChange}
            >
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder="Filter host, agent, rule..." />
                <SearchField.ClearButton />
              </SearchField.Group>
            </SearchField>
            <Button
              isDisabled={events.length === 0}
              isPending={busyKey === "clear"}
              size="sm"
              variant="tertiary"
              onPress={onClearEvents}
            >
              Clear
            </Button>
          </div>

          {filteredEvents.length === 0 ? (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4">
              <EmptyState size="sm">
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
                      ? "Route HTTP/MCP traffic through the proxy or send Seller SDK events."
                      : "Clear the search filter to resume inspecting flows."}
                  </EmptyState.Description>
                </EmptyState.Header>
                {events.length === 0 ? (
                  <EmptyState.Content>
                    <div className="mt-2 flex w-full flex-col gap-2">
                      <Button
                        className="w-full"
                        size="sm"
                        variant="tertiary"
                        onPress={() =>
                          onCopyText(
                            `HTTP_PROXY=${collectorOrigin} HTTPS_PROXY=${collectorOrigin}`,
                            "proxy env",
                          )
                        }
                      >
                        <Copy className="size-3.5" />
                        Copy Proxy Env
                      </Button>
                      <Button
                        className="w-full"
                        size="sm"
                        variant="tertiary"
                        onPress={() => onTabChange("sdk")}
                      >
                        <Code className="size-3.5" />
                        Seller SDK Collector
                      </Button>
                    </div>
                  </EmptyState.Content>
                ) : null}
              </EmptyState>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Top Half: 2-line Wrapped Trace Cards (Zero horizontal table scrolling) */}
              <div className="border-separator flex h-[52%] min-h-0 flex-col divide-y overflow-y-auto border-b">
                {filteredEvents.map((ev) => {
                  const selected = selectedEvent?.event_id === ev.event_id;

                  return (
                    <button
                      key={ev.event_id}
                      className={`border-separator flex min-h-[56px] w-full flex-col justify-center gap-1 px-3 py-2 text-left transition-colors ${
                        selected ? "bg-surface-secondary" : "bg-background"
                      }`}
                      type="button"
                      onClick={() => onSelectEventId(ev.event_id)}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="text-foreground truncate font-mono text-xs font-semibold">
                          {`#${ev.event_id} · ${ev.agent_family}`}
                        </span>
                        <Chip color={verdictChipColor(ev.verdict)} size="sm" variant="soft">
                          {verdictLabel(ev.verdict)}
                        </Chip>
                      </div>
                      <div className="flex w-full items-center justify-between gap-2 font-mono text-[11px]">
                        <span className="text-muted truncate">
                          {`${ev.method} ${ev.host}${ev.path}`}
                        </span>
                        <span className="text-foreground shrink-0 tabular-nums">
                          {ev.price_cents !== null
                            ? formatPriceUsd(ev.price_cents)
                            : ev.source === "sdk"
                              ? "SDK"
                              : ev.protocol}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Bottom Half: 3-Lens Detail Sheet + Inline Blind-Spot Fix */}
              <div className="bg-surface flex h-[48%] min-h-0 flex-col overflow-hidden">
                <div className="border-separator bg-background-secondary flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
                  <Segment
                    aria-label="Mobile flow lens"
                    selectedKey={activeLens}
                    size="sm"
                    onSelectionChange={(k) => setActiveLens(String(k) as DissectorLens)}
                  >
                    <Segment.Item id="dissection">Flow</Segment.Item>
                    <Segment.Item id="headers">Headers</Segment.Item>
                    <Segment.Item id="payload">Payload</Segment.Item>
                  </Segment>

                  {selectedEvent?.traffic_id !== null && selectedEvent?.traffic_id !== undefined ? (
                    <Button
                      size="sm"
                      variant="tertiary"
                      onPress={() => onCopyCurl(selectedEvent.traffic_id!)}
                    >
                      Copy cURL
                    </Button>
                  ) : null}
                </div>

                {correlation.gapLabel && selectedEvent ? (
                  <div className="border-separator bg-surface-secondary flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
                    <span className="text-warning truncate font-mono text-[11px]">
                      {`Gap: ${correlation.gapLabel}`}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      onPress={() =>
                        onCreateRule({
                          action: "require_pass",
                          agent_pattern: selectedEvent.agent_family,
                          host_pattern: selectedEvent.host,
                          min_price_cents: null,
                          name: `Require Pass · ${selectedEvent.agent_family}`,
                          path_prefix: selectedEvent.path.split("?")[0] || "/",
                          priority: 15,
                          source_scope: selectedEvent.source,
                        })
                      }
                    >
                      Require Pass
                    </Button>
                  </div>
                ) : null}

                {selectedEvent ? (
                  <div className="min-h-0 flex-1 overflow-y-auto p-3">
                    {activeLens === "dissection" ? (
                      <dl className="grid grid-cols-[96px_1fr] gap-x-2 gap-y-1.5 font-mono text-xs">
                        <dt className="text-muted">Source</dt>
                        <dd className="text-foreground truncate">
                          {selectedEvent.source === "sdk" ? "Seller SDK" : "Wire Proxy"}
                        </dd>
                        <dt className="text-muted">Time</dt>
                        <dd className="text-foreground">{formatEventTime(selectedEvent.ts_ms)}</dd>
                        <dt className="text-muted">Seller</dt>
                        <dd className="text-foreground truncate">
                          {selectedEvent.seller_id || selectedEvent.host}
                        </dd>
                        <dt className="text-muted">User-Agent</dt>
                        <dd className="text-foreground break-all">
                          {selectedEvent.user_agent || "—"}
                        </dd>
                        <dt className="text-muted">Matched Rule</dt>
                        <dd className="text-foreground truncate">
                          {selectedEvent.matched_rule_name ?? "None (default allow)"}
                        </dd>
                        <dt className="text-muted">Pass Gate</dt>
                        <dd className="text-foreground">
                          {selectedEvent.pass_verified ? "Verified Ed25519" : "No pass"}
                        </dd>
                      </dl>
                    ) : null}

                    {activeLens === "headers" ? (
                      <pre className="text-foreground whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
                        {formatJsonBlock(selectedEvent.request_headers)}
                      </pre>
                    ) : null}

                    {activeLens === "payload" ? (
                      selectedEvent.traffic_id !== null ? (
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
                      )
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {activeTab === "rules" ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="flex flex-col gap-3">
            <div className="border-separator bg-surface flex flex-col gap-2 rounded-lg border p-3">
              <div className="text-foreground text-xs font-semibold">Quick Live Templates</div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  isPending={busyKey === "upsert-rule"}
                  size="sm"
                  variant="tertiary"
                  onPress={() =>
                    onCreateRule({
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
                    onCreateRule({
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
              <TextField value={ruleName} onChange={setRuleName}>
                <Label>Rule Name</Label>
                <Input placeholder="e.g. Block unverified quote scrapers" />
              </TextField>
              <div className="grid grid-cols-2 gap-2">
                <TextField value={ruleHost} onChange={setRuleHost}>
                  <Label>Host</Label>
                  <Input placeholder="*" />
                </TextField>
                <TextField value={rulePath} onChange={setRulePath}>
                  <Label>Path Prefix</Label>
                  <Input placeholder="/checkout" />
                </TextField>
                <TextField value={ruleAgent} onChange={setRuleAgent}>
                  <Label>Agent Match</Label>
                  <Input placeholder="Claude" />
                </TextField>
                <TextField value={ruleFloorUsd} onChange={setRuleFloorUsd}>
                  <Label>Floor USD</Label>
                  <Input placeholder="200.00" />
                </TextField>
              </div>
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
              <Segment
                aria-label="Rule scope"
                selectedKey={ruleScope}
                size="sm"
                onSelectionChange={(k) => setRuleScope(String(k) as IpsSourceScope)}
              >
                <Segment.Item id="any">Proxy + SDK</Segment.Item>
                <Segment.Item id="proxy">Proxy</Segment.Item>
                <Segment.Item id="sdk">SDK</Segment.Item>
              </Segment>
              <Button
                isPending={busyKey === "upsert-rule"}
                size="sm"
                variant="primary"
                onPress={onSubmitRuleForm}
              >
                <Plus className="size-3.5" />
                Add Live Rule
              </Button>
            </div>

            <div className="border-separator bg-surface divide-y rounded-lg border">
              {rules.length === 0 ? (
                <div className="text-muted p-3 text-xs">No IPS rules configured.</div>
              ) : (
                rules.map((rule) => (
                  <div
                    key={rule.rule_id}
                    className="border-separator flex items-center justify-between gap-2 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-foreground truncate text-xs font-semibold">
                        {rule.name}
                      </div>
                      <div className="text-muted truncate font-mono text-[11px]">
                        {rule.path_prefix || rule.host_pattern || rule.agent_pattern || rule.source_scope}
                      </div>
                    </div>
                    <Chip color={actionChipColor(rule.action)} size="sm" variant="soft">
                      {rule.action}
                    </Chip>
                    <Button
                      aria-label={`Toggle ${rule.name}`}
                      aria-pressed={rule.enabled}
                      size="sm"
                      variant={rule.enabled ? "secondary" : "tertiary"}
                      onPress={() => onToggleRule(rule, !rule.enabled)}
                    >
                      {rule.enabled ? "Enabled" : "Paused"}
                    </Button>
                    <Button
                      isIconOnly
                      aria-label={`Delete ${rule.name}`}
                      size="sm"
                      variant="ghost"
                      onPress={() => onDeleteRule(rule)}
                    >
                      <TrashBin className="size-3.5" />
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}

      {activeTab === "wire" ? (
        <div className="flex min-h-0 flex-1 overflow-y-auto">
          <WireEvidencePanel
            selectedPacketId={selectedWirePacketId}
            onSelectPacketId={onSelectWirePacketId}
          />
        </div>
      ) : null}

      {activeTab === "passes" ? (
        <div className="flex min-h-0 flex-1 overflow-y-auto">
          <PassesLedgerPanel activeBuyerAgent={selectedEvent?.agent_family ?? null} />
        </div>
      ) : null}

      {activeTab === "sdk" ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="flex flex-col gap-3">
            <div className="border-separator bg-surface divide-y rounded-lg border">
              <div className="border-separator p-3">
                <div className="text-foreground text-xs font-semibold">
                  Seller SDK &amp; Agentic Workflow Integration
                </div>
                <div className="text-muted mt-1 font-mono text-[11px]">
                  {`${stats.sdk_events} events · ${stats.unique_sellers} sellers · ${mcpEndpoint}`}
                </div>
              </div>
              {sdkIntegrations.map((row) => (
                <div
                  key={row.key}
                  className="border-separator flex items-center justify-between gap-2 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-foreground truncate font-mono text-xs font-semibold">
                      {row.sellerId}
                    </div>
                    <div className="text-muted truncate text-xs">
                      {`${row.agentFamily} · ${row.total} calls`}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="tertiary"
                    onPress={() => {
                      onSourceFilterChange("sdk");
                      onSearchQueryChange(row.agentFamily);
                      onTabChange("stream");
                    }}
                  >
                    Inspect Flows
                  </Button>
                </div>
              ))}
            </div>

            <div className="border-separator bg-surface rounded-lg border p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-foreground text-xs font-semibold">
                  Storefront API · TypeScript
                </span>
                <Button
                  size="sm"
                  variant="tertiary"
                  onPress={() => onCopyText(tsSnippet, "TypeScript snippet")}
                >
                  Copy
                </Button>
              </div>
              <pre className="text-foreground overflow-x-auto font-mono text-[11px]">
                {tsSnippet}
              </pre>
            </div>
            <div className="border-separator bg-surface rounded-lg border p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-foreground text-xs font-semibold">
                  Agentic Workflow &amp; Python
                </span>
                <Button
                  size="sm"
                  variant="tertiary"
                  onPress={() => onCopyText(`${agentSnippet}\n\n${pySnippet}`, "SDK snippets")}
                >
                  Copy
                </Button>
              </div>
              <pre className="text-foreground overflow-x-auto font-mono text-[11px]">
                {agentSnippet}
              </pre>
            </div>
          </div>
        </div>
      ) : null}

      {/* Inline Status Strip (Zero floating overlay blocking data) */}
      {statusNotice ? (
        <div
          aria-live="polite"
          className={`border-separator bg-surface shrink-0 border-t px-3 py-1 font-mono text-[11px] ${
            statusNotice.kind === "err" ? "text-danger" : "text-success"
          }`}
        >
          {statusNotice.text}
        </div>
      ) : null}

      {/* Bottom 2-Tier Persistent Thumb Ribbon (H = 88px, 44pt targets, 100% Spatial Constancy) */}
      <div className="border-separator bg-background-secondary shrink-0 border-t">
        {activeTab === "stream" ? (
          <div className="border-separator grid h-11 grid-cols-4 gap-1 border-b px-2 py-1">
            <Button
              className="h-9 min-h-[36px] px-1.5 text-[11px]"
              size="sm"
              variant="tertiary"
              onPress={cycleSource}
            >
              {SOURCE_LABELS[sourceFilter]}
            </Button>
            <Button
              className="h-9 min-h-[36px] px-1.5 text-[11px]"
              isDisabled={!selectedEvent}
              isPending={busyKey === "upsert-rule"}
              size="sm"
              variant="danger-soft"
              onPress={() => {
                if (!selectedEvent) return;
                onCreateRule({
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
              className="h-9 min-h-[36px] px-1.5 text-[11px]"
              isDisabled={!selectedEvent}
              isPending={busyKey === "upsert-rule"}
              size="sm"
              variant="secondary"
              onPress={() => {
                if (!selectedEvent) return;
                onCreateRule({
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
              className="h-9 min-h-[36px] px-1.5 text-[11px]"
              isDisabled={!selectedEvent}
              size="sm"
              variant={isSelectedPinned ? "primary" : "tertiary"}
              onPress={() => {
                if (!selectedEvent) return;
                onTogglePinEvent(selectedEvent.event_id);
              }}
            >
              {isSelectedPinned ? "Pinned" : "Pin Hop"}
            </Button>
          </div>
        ) : null}

        <div className="flex h-11 items-center overflow-x-auto px-2">
          <Segment
            aria-label="IPS console view"
            className="w-full"
            selectedKey={activeTab}
            size="sm"
            onSelectionChange={(key) => onTabChange(String(key) as ConsoleTab)}
          >
            <Segment.Item id="stream">Live IPS</Segment.Item>
            <Segment.Item id="rules">{`Rules (${rules.filter((r) => r.enabled).length})`}</Segment.Item>
            <Segment.Item id="wire">{`Wire (${traffics.length})`}</Segment.Item>
            <Segment.Item id="passes">Passes</Segment.Item>
            <Segment.Item id="sdk">Seller SDK</Segment.Item>
          </Segment>
        </div>
      </div>
    </div>
  );
}
