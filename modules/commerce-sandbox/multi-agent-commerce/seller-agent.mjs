import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startSellSideServer } from "../sell-side-gateway/server.mjs";

export const DEFAULT_SELLERS = {
  hearthStudio: {
    sellerId: "hearth-studio",
    sellerName: "Hearth & Studio Supply",
    mode: "woocommerce",
    defaultPort: 4210,
  },
  meridianAudio: {
    sellerId: "meridian-audio",
    sellerName: "Meridian Audio Supply",
    mode: "sqlite",
    defaultPort: 4211,
  },
};

async function fetchJsonDirect(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
  }
  return json;
}

export class SellerAgent {
  constructor({
    sellerId,
    sellerName,
    mode,
    url,
    gateway = null,
    tempDir = null,
    marginPolicy = {},
  }) {
    this.sellerId = sellerId;
    this.sellerName = sellerName ?? sellerId;
    this.mode = mode;
    this.url = url.replace(/\/+$/, "");
    this.gateway = gateway;
    this.tempDir = tempDir;
    this.marginPolicy = {
      minMarginFloorCents: marginPolicy.minMarginFloorCents ?? 20000,
      counterOfferMarkupCents:
        marginPolicy.counterOfferMarkupCents ??
        (sellerId.toLowerCase().includes("meridian") ? 900 : 1500),
      ...marginPolicy,
    };
  }

  async health() {
    return fetchJsonDirect(`${this.url}/health`);
  }

  async catalog() {
    return fetchJsonDirect(`${this.url}/api/catalog`);
  }

  async orders() {
    return fetchJsonDirect(`${this.url}/api/orders`);
  }

  async findOrder(orderId) {
    const data = await this.orders();
    const orders = Array.isArray(data?.orders) ? data.orders : [];
    const key = String(orderId);
    return (
      orders.find(
        (o) => String(o.order_id) === key || String(o.woo_order_id ?? "") === key,
      ) ?? null
    );
  }

  async findProduct(sku) {
    const data = await this.catalog();
    const products = Array.isArray(data?.products) ? data.products : [];
    return (
      products.find((p) => String(p.sku).toUpperCase() === String(sku).toUpperCase()) ?? null
    );
  }

  evaluateMarginPolicy({ sku, offerCents, product = null }) {
    const floor = product?.floor_cents ?? this.marginPolicy.minMarginFloorCents;
    const listPrice = product?.list_price_cents ?? offerCents;
    if (offerCents >= listPrice) {
      return {
        decision: "ACCEPT",
        floorCents: floor,
        counterOfferCents: offerCents,
      };
    }
    if (offerCents >= floor) {
      return {
        decision: "ACCEPT_AT_OFFER",
        floorCents: floor,
        counterOfferCents: offerCents,
      };
    }
    if (offerCents < Math.round(floor * 0.5)) {
      return {
        decision: "REJECT",
        floorCents: floor,
        counterOfferCents: null,
      };
    }
    return {
      decision: "COUNTER_OFFER",
      floorCents: floor,
      counterOfferCents: Math.min(listPrice, floor + this.marginPolicy.counterOfferMarkupCents),
    };
  }

  async close() {
    if (this.gateway) {
      await this.gateway.close();
    }
    if (this.tempDir) {
      await rm(this.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function connectExternalSeller({ url, expectedSellerId = null }) {
  const cleanUrl = url.replace(/\/+$/, "");
  const health = await fetchJsonDirect(`${cleanUrl}/health`);
  const sellerId = health.seller_id || expectedSellerId || "seller";
  return new SellerAgent({
    sellerId,
    sellerName: health.seller_name || sellerId,
    mode: health.mode || "external",
    url: cleanUrl,
    gateway: null,
    tempDir: null,
  });
}

export async function createSellerCluster({
  silvectorUrl,
  wooUrl = "http://127.0.0.1:4200",
  seller1Url = null,
  seller2Url = null,
  seller1Port = 0,
  seller2Port = 0,
  isolatedDb = true,
  failOpen = false,
} = {}) {
  const tempDirs = [];
  let seller1;
  let seller2;

  try {
    if (seller1Url) {
      seller1 = await connectExternalSeller({
        url: seller1Url,
        expectedSellerId: DEFAULT_SELLERS.hearthStudio.sellerId,
      });
    } else {
      let s1Temp = null;
      let s1DbPath = null;
      if (isolatedDb) {
        s1Temp = await mkdtemp(path.join(tmpdir(), "outrider-seller1-"));
        tempDirs.push(s1Temp);
        s1DbPath = path.join(s1Temp, "hearth-studio.sqlite");
      }
      const gw1 = await startSellSideServer({
        sellerId: DEFAULT_SELLERS.hearthStudio.sellerId,
        sellerName: DEFAULT_SELLERS.hearthStudio.sellerName,
        mode: "woocommerce",
        wooUrl,
        dbPath: s1DbPath,
        silvectorUrl,
        port: seller1Port,
        failOpen,
      });
      seller1 = new SellerAgent({
        sellerId: gw1.sellerId,
        sellerName: gw1.sellerName,
        mode: gw1.mode,
        url: gw1.url,
        gateway: gw1,
        tempDir: s1Temp,
      });
    }

    if (seller2Url) {
      seller2 = await connectExternalSeller({
        url: seller2Url,
        expectedSellerId: DEFAULT_SELLERS.meridianAudio.sellerId,
      });
    } else {
      let s2Temp = null;
      let s2DbPath = null;
      if (isolatedDb) {
        s2Temp = await mkdtemp(path.join(tmpdir(), "outrider-seller2-"));
        tempDirs.push(s2Temp);
        s2DbPath = path.join(s2Temp, "meridian-audio.sqlite");
      }
      const gw2 = await startSellSideServer({
        sellerId: DEFAULT_SELLERS.meridianAudio.sellerId,
        sellerName: DEFAULT_SELLERS.meridianAudio.sellerName,
        mode: "sqlite",
        dbPath: s2DbPath,
        silvectorUrl,
        port: seller2Port,
        failOpen,
      });
      seller2 = new SellerAgent({
        sellerId: gw2.sellerId,
        sellerName: gw2.sellerName,
        mode: gw2.mode,
        url: gw2.url,
        gateway: gw2,
        tempDir: s2Temp,
      });
    }
  } catch (err) {
    if (seller1) await seller1.close().catch(() => {});
    if (seller2) await seller2.close().catch(() => {});
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  return {
    seller1,
    seller2,
    sellers: [seller1, seller2],
    async close() {
      await Promise.all([seller1.close(), seller2.close()]);
    },
  };
}
