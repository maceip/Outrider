import type http from "node:http";

export interface WooCommerceOrder {
  order_id: string;
  status: string;
  currency: string;
  billing_name: string;
  billing_email: string;
  catalog_total_cents: number;
  settled_offer_cents: number;
  created_at: string;
  user_agent: string;
}

export interface StartedWooCommerceServer {
  server: http.Server;
  port: number;
  url: string;
  orders: WooCommerceOrder[];
}

export function startWooCommerceServer(options?: {
  host?: string;
  port?: number;
  withSdk?: boolean;
  silvectorUrl?: string;
}): Promise<StartedWooCommerceServer>;
