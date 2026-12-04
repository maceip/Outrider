export interface BuyerMissionOutcome {
  persona: string;
  agentName: string;
  sku: string;
  offerCents: number;
  checkoutStatus: number;
  ipsVerdict: string | null;
  checkoutText: string;
  observedResponses: Array<{
    url: string;
    status: number;
    ipsHeader: string | null;
  }>;
}

export function runBuyerBrowserMission(options?: {
  proxyUrl?: string;
  storefrontUrl?: string;
  persona?: "openai" | "claude" | "perplexity" | "gemini" | "browser";
  sku?: string;
  offerCents?: number;
  passToken?: string | null;
  headless?: boolean;
  keepOpenMs?: number;
}): Promise<BuyerMissionOutcome>;
