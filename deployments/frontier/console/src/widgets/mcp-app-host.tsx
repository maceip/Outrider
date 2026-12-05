"use client";

import type {InspectorRequestResponse, McpToolDescriptor} from "./inspector-explorer";

import {Button, Chip, Surface} from "@heroui/react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";

export type McpUiBridgeMode = "sep-1865" | "skybridge";

export interface McpUiTarget {
  mcpAppUri: string | null;
  skybridgeUri: string | null;
}

export interface McpAppHostProps {
  connectionId: string;
  tool: McpToolDescriptor;
  toolArgs: Record<string, unknown>;
  toolResultRaw: string | null;
  mutate: <T = unknown>(path: string, body: unknown) => Promise<T>;
  onRefreshState: () => Promise<void>;
  onToolResultUpdate?: (resultJson: string) => void;
}

interface JsonRpcIncoming {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractMcpUiTarget(tool: McpToolDescriptor | null): McpUiTarget {
  const meta = tool?._meta;

  if (!isRecord(meta)) {
    return {mcpAppUri: null, skybridgeUri: null};
  }
  const uiObj = isRecord(meta.ui) ? meta.ui : null;
  const mcpAppUri =
    uiObj && typeof uiObj.resourceUri === "string" && uiObj.resourceUri.trim().length > 0
      ? uiObj.resourceUri.trim()
      : null;
  const rawTemplate = meta["openai/outputTemplate"];
  const skybridgeUri =
    typeof rawTemplate === "string" && rawTemplate.trim().length > 0 ? rawTemplate.trim() : null;

  return {mcpAppUri, skybridgeUri};
}

export function hasMcpUiMeta(tool: McpToolDescriptor | null): boolean {
  const {mcpAppUri, skybridgeUri} = extractMcpUiTarget(tool);

  return Boolean(mcpAppUri || skybridgeUri);
}

function parseToolResultPayload(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);

    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/</g, "\\u003c");
}

function injectSkybridgeShim(
  html: string,
  initialInput: Record<string, unknown>,
  initialOutput: Record<string, unknown> | null,
): string {
  const shim = `<script>
(function () {
  var pending = new Map();
  var nextId = 10000;
  function sendRpc(method, params) {
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      pending.set(id, { resolve: resolve, reject: reject });
      window.parent.postMessage({ jsonrpc: "2.0", id: id, method: method, params: params }, "*");
    });
  }
  window.addEventListener("message", function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && pending.has(msg.id)) {
      var entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || "Tool call failed"));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "openai/set_globals" && msg.params && typeof msg.params === "object") {
      if (msg.params.toolInput !== undefined) window.openai.toolInput = msg.params.toolInput;
      if (msg.params.toolOutput !== undefined) window.openai.toolOutput = msg.params.toolOutput;
      window.dispatchEvent(new CustomEvent("openai:set_globals", { detail: msg.params }));
    }
  });
  window.openai = {
    toolInput: ${escapeInlineJson(initialInput)},
    toolOutput: ${escapeInlineJson(initialOutput)},
    widgetState: null,
    setWidgetState: function (next) {
      window.openai.widgetState = next;
      window.parent.postMessage({ jsonrpc: "2.0", method: "openai/setWidgetState", params: next }, "*");
    },
    callTool: function (name, args) {
      return sendRpc("tools/call", { name: name, arguments: args || {} });
    },
    sendFollowUpMessage: function (payload) {
      window.parent.postMessage({ jsonrpc: "2.0", method: "openai/sendFollowUpMessage", params: payload }, "*");
      return Promise.resolve();
    },
    requestCheckout: function (payload) {
      return sendRpc("tools/call", { name: "outrider_commerce_checkout", arguments: payload || {} });
    }
  };
})();
</script>`;

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n${shim}`);
  }

  return `${shim}\n${html}`;
}

export function McpAppHost({
  connectionId,
  mutate,
  onRefreshState,
  onToolResultUpdate,
  tool,
  toolArgs,
  toolResultRaw,
}: McpAppHostProps) {
  const target = useMemo(() => extractMcpUiTarget(tool), [tool]);
  const [selectedMode, setSelectedMode] = useState<McpUiBridgeMode | null>(null);

  const activeMode: McpUiBridgeMode = useMemo(() => {
    if (selectedMode === "skybridge" && target.skybridgeUri) return "skybridge";
    if (selectedMode === "sep-1865" && target.mcpAppUri) return "sep-1865";

    return target.mcpAppUri ? "sep-1865" : "skybridge";
  }, [selectedMode, target.mcpAppUri, target.skybridgeUri]);

  const activeUri = activeMode === "skybridge" ? target.skybridgeUri : target.mcpAppUri;

  const [resourceState, setResourceState] = useState<{
    key: string;
    html: string | null;
    mimeType: string | null;
    error: string | null;
  }>({
    error: null,
    html: null,
    key: "",
    mimeType: null,
  });

  const [lastWidgetAction, setLastWidgetAction] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeReadyRef = useRef(false);

  const parsedToolResult = useMemo(() => parseToolResultPayload(toolResultRaw), [toolResultRaw]);
  const parsedStructuredOutput = useMemo(() => {
    if (!parsedToolResult) return null;
    if (isRecord(parsedToolResult.structuredContent)) {
      return parsedToolResult.structuredContent;
    }

    return null;
  }, [parsedToolResult]);

  const latestArgsRef = useRef(toolArgs);
  const latestResultRef = useRef(parsedToolResult);
  const latestOutputRef = useRef(parsedStructuredOutput);

  useEffect(() => {
    latestArgsRef.current = toolArgs;
    latestResultRef.current = parsedToolResult;
    latestOutputRef.current = parsedStructuredOutput;
  }, [parsedStructuredOutput, parsedToolResult, toolArgs]);

  const resourceKey = `${connectionId}:${activeUri ?? ""}`;
  const isLoadedForKey = resourceState.key === resourceKey;

  const postToIframe = useCallback((payload: unknown) => {
    const win = iframeRef.current?.contentWindow;

    if (!win) return;
    win.postMessage(payload, "*");
  }, []);

  const pushGlobalsToIframe = useCallback(() => {
    postToIframe({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: {arguments: latestArgsRef.current},
    });
    if (latestResultRef.current) {
      postToIframe({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: latestResultRef.current,
      });
    }
    if (activeMode === "skybridge") {
      postToIframe({
        jsonrpc: "2.0",
        method: "openai/set_globals",
        params: {
          toolInput: latestArgsRef.current,
          toolOutput: latestOutputRef.current,
        },
      });
    }
  }, [activeMode, postToIframe]);

  useEffect(() => {
    if (!activeUri) return;
    let cancelled = false;
    const reqKey = `${connectionId}:${activeUri}`;

    bridgeReadyRef.current = false;

    void (async () => {
      try {
        const res = await mutate<InspectorRequestResponse>("/inspector/request", {
          connection_id: connectionId,
          method: "resources/read",
          params: {uri: activeUri},
        });

        if (cancelled) return;
        if (res.kind !== "response" || !isRecord(res.result) || !Array.isArray(res.result.contents)) {
          setResourceState({
            error: `Failed to load UI resource ${activeUri}`,
            html: null,
            key: reqKey,
            mimeType: null,
          });

          return;
        }
        const first = res.result.contents[0];

        if (!isRecord(first) || typeof first.text !== "string") {
          setResourceState({
            error: `UI resource ${activeUri} did not return HTML text content`,
            html: null,
            key: reqKey,
            mimeType: null,
          });

          return;
        }
        setResourceState({
          error: null,
          html: first.text,
          key: reqKey,
          mimeType: typeof first.mimeType === "string" ? first.mimeType : null,
        });
        await onRefreshState();
      } catch (err) {
        if (cancelled) return;
        setResourceState({
          error: err instanceof Error ? err.message : `Failed to load ${activeUri}`,
          html: null,
          key: reqKey,
          mimeType: null,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeUri, connectionId, mutate, onRefreshState]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) {
        return;
      }
      const msg = event.data as JsonRpcIncoming | null;

      if (!isRecord(msg) || typeof msg.method !== "string") {
        return;
      }

      if (msg.method === "ui/initialize") {
        bridgeReadyRef.current = true;
        if (msg.id !== undefined) {
          postToIframe({
            id: msg.id,
            jsonrpc: "2.0",
            result: {
              hostCapabilities: {
                openLinks: {},
                serverTools: {},
              },
              hostContext: {
                displayMode: "inline",
                theme: "dark",
              },
              hostInfo: {
                name: "Silvector MCP Inspector Host",
                version: "1.0.0",
              },
              protocolVersion: "2026-01-26",
            },
          });
        }
        pushGlobalsToIframe();

        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        bridgeReadyRef.current = true;
        pushGlobalsToIframe();

        return;
      }

      if (msg.method === "tools/call") {
        const params = isRecord(msg.params) ? msg.params : {};
        const calledName = typeof params.name === "string" ? params.name : "";
        const calledArgs = isRecord(params.arguments) ? params.arguments : {};

        if (!calledName) {
          if (msg.id !== undefined) {
            postToIframe({
              error: {code: -32602, message: "Missing tool name"},
              id: msg.id,
              jsonrpc: "2.0",
            });
          }

          return;
        }

        setLastWidgetAction(`tools/call -> ${calledName}`);
        void (async () => {
          try {
            const res = await mutate<InspectorRequestResponse>("/inspector/request", {
              connection_id: connectionId,
              method: "tools/call",
              params: {
                arguments: calledArgs,
                name: calledName,
              },
            });

            if (res.kind === "error") {
              if (msg.id !== undefined) {
                const errObj = isRecord(res.result) ? res.result : {message: "MCP error"};

                postToIframe({
                  error: {
                    code: -32603,
                    message:
                      typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj),
                  },
                  id: msg.id,
                  jsonrpc: "2.0",
                });
              }
            } else {
              if (msg.id !== undefined) {
                postToIframe({
                  id: msg.id,
                  jsonrpc: "2.0",
                  result: res.result,
                });
              }
              if (onToolResultUpdate) {
                onToolResultUpdate(JSON.stringify(res.result ?? null, null, 2));
              }
            }
            await onRefreshState();
          } catch (err) {
            if (msg.id !== undefined) {
              postToIframe({
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : "Widget tool call failed",
                },
                id: msg.id,
                jsonrpc: "2.0",
              });
            }
          }
        })();

        return;
      }

      if (msg.method === "openai/setWidgetState") {
        setLastWidgetAction("openai/setWidgetState");
      } else if (msg.method === "openai/sendFollowUpMessage") {
        setLastWidgetAction("openai/sendFollowUpMessage");
      }
    };

    window.addEventListener("message", handleMessage);

    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [connectionId, mutate, onRefreshState, onToolResultUpdate, postToIframe, pushGlobalsToIframe]);

  useEffect(() => {
    if (!bridgeReadyRef.current) return;
    pushGlobalsToIframe();
  }, [parsedToolResult, pushGlobalsToIframe, toolArgs]);

  const renderedSrcDoc = useMemo(() => {
    if (!isLoadedForKey || !resourceState.html) return null;
    if (activeMode === "skybridge" || resourceState.mimeType === "text/html+skybridge") {
      return injectSkybridgeShim(resourceState.html, {}, null);
    }

    return resourceState.html;
  }, [activeMode, isLoadedForKey, resourceState.html, resourceState.mimeType]);

  if (!activeUri) {
    return null;
  }

  return (
    <Surface className="flex flex-col gap-2.5 rounded-lg p-3" data-testid="mcp-app-host" variant="secondary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-foreground truncate font-mono text-xs font-medium">
            {activeUri}
          </span>
          <Chip color="accent" size="sm" variant="soft">
            {activeMode === "skybridge" ? "OpenAI Skybridge" : "MCP Apps (SEP-1865)"}
          </Chip>
        </div>

        {target.mcpAppUri && target.skybridgeUri ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant={activeMode === "sep-1865" ? "primary" : "tertiary"}
              onPress={() => setSelectedMode("sep-1865")}
            >
              SEP-1865
            </Button>
            <Button
              size="sm"
              variant={activeMode === "skybridge" ? "primary" : "tertiary"}
              onPress={() => setSelectedMode("skybridge")}
            >
              Skybridge
            </Button>
          </div>
        ) : null}
      </div>

      {lastWidgetAction ? (
        <div className="text-muted font-mono text-[11px]">{`Bridge activity: ${lastWidgetAction}`}</div>
      ) : null}

      {isLoadedForKey && resourceState.error ? (
        <div className="text-danger rounded-md border border-danger/30 bg-danger/10 p-2.5 font-mono text-xs">
          {resourceState.error}
        </div>
      ) : renderedSrcDoc ? (
        <iframe
          key={`${connectionId}:${activeMode}:${activeUri}`}
          ref={iframeRef}
          className="border-separator bg-background h-[460px] w-full rounded-lg border"
          data-testid="mcp-app-iframe"
          sandbox="allow-scripts"
          srcDoc={renderedSrcDoc}
          title={`MCP App Widget (${tool.name})`}
          onLoad={() => {
            pushGlobalsToIframe();
          }}
        />
      ) : (
        <div className="text-muted py-6 text-center font-mono text-xs">
          Loading sandboxed UI resource...
        </div>
      )}
    </Surface>
  );
}
