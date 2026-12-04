export const DEFAULT_WOO_URL: string;

export interface WooStoreProduct {
  id: number;
  name: string;
  sku: string;
  permalink: string;
  prices?: {
    price?: string;
    regular_price?: string;
    currency_code?: string;
  };
}

export function startWooCommerceStack(options?: {
  waitMs?: number;
}): Promise<{ url: string; products: WooStoreProduct[] }>;

export function stopWooCommerceStack(): void;

export function waitForWooCommerceReady(options?: {
  url?: string;
  waitMs?: number;
}): Promise<{ url: string; products: WooStoreProduct[] }>;
