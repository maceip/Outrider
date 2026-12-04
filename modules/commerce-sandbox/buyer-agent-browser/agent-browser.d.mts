export interface BuyerMissionOutcome {
  persona: string;
  agentName: string;
  sku: string;
  couponCode: string | null;
  cartTotalCents: number;
  checkoutStatus: number;
  ipsVerdict: string | null;
  orderId: number | null;
  orderNumber: string | null;
  checkoutResponse: Record<string, unknown>;
  pageUrl: string;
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
  couponCode?: string | null;
  passToken?: string | null;
  headless?: boolean;
  keepOpenMs?: number;
}): Promise<BuyerMissionOutcome>;
