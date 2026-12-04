
import { promises as fs } from "fs";
import path from "path";
import type { NFTDrop } from "./index";

type MintStage = {
  price?: string;
  stage_type?: string;
  label?: string;
  start_time?: string;
  end_time?: string;
  max_per_wallet?: string;
  price_currency_address?: string;
};

type OpenSeaDrop = {
  collection_name?: string;
  collection_slug?: string;
  chain?: string;
  contract_address?: string;
  opensea_url?: string;
  is_minting?: boolean;
  active_stage?: MintStage | null;
  next_stage?: MintStage | null;
};

const KEY_CACHE = path.join(process.cwd(), "data", "opensea-key.json");
// OpenSea's instant keys are documented to expire in 7-30 days.
// Cache for 6 days so we refresh well before expiry.
const KEY_TTL_MS = 6 * 24 * 60 * 60 * 1000;

async function getApiKey(): Promise<string> {
  const envKey = (process.env.OPENSEA_API_KEY || "").trim();
  if (envKey) return envKey;

  try {
    const raw = await fs.readFile(KEY_CACHE, "utf-8");
    const cached = JSON.parse(raw) as { key?: string; fetchedAt?: number };
    if (cached.key && cached.fetchedAt && Date.now() - cached.fetchedAt < KEY_TTL_MS) {
      return cached.key;
    }
  } catch {
    // No usable cache, fetch a fresh instant key below.
  }

  // Free instant key, no signup or card. POST /api/v2/auth/keys returns
  // a key with no auth required. Rate limited to 3 creations per hour.
  const response = await fetch("https://api.opensea.io/api/v2/auth/keys", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`OpenSea key request failed: ${response.status}`);
  }
  const data = (await response.json()) as { api_key?: string };
  if (!data.api_key) throw new Error("OpenSea did not return an API key");

  try {
    await fs.mkdir(path.dirname(KEY_CACHE), { recursive: true });
    await fs.writeFile(
      KEY_CACHE,
      JSON.stringify({ key: data.api_key, fetchedAt: Date.now() }),
      "utf-8"
    );
  } catch {
    // Cache is a convenience, not required. The key still works this run.
  }
  return data.api_key;
}

export async function fetchOpenSeaDrops(): Promise<NFTDrop[]> {
  const key = await getApiKey();

  // Upcoming alone is often empty. Check recently minted (live now) and
  // featured too, then dedupe. All three are read endpoints on the same
  // free key.
  const types = ["upcoming", "recently_minted", "featured"];
  const all: OpenSeaDrop[] = [];
  for (const type of types) {
    const response = await fetch(
      `https://api.opensea.io/api/v2/drops?type=${type}&limit=100`,
      {
        headers: { "X-API-KEY": key },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      throw new Error(`OpenSea API error: ${response.status}`);
    }

    const data = await response.json() as {
      drops?: OpenSeaDrop[];
    };
    all.push(...(data.drops ?? []));
  }

  const allowedChains = new Set([
    "ethereum",
    "base",
    "robinhood",
    "bnb"
  ]);

  const seen = new Set<string>();
  return all.flatMap(drop => {
    if (!drop.chain || !allowedChains.has(drop.chain)) {
      return [];
    }

    const stage = drop.active_stage ?? drop.next_stage;

    if (!stage || stage.price !== "0") {
      return [];
    }

    const dedupeKey = `${drop.chain}:${drop.contract_address ?? drop.collection_slug ?? drop.collection_name}`;
    if (seen.has(dedupeKey)) return [];
    seen.add(dedupeKey);

    return [{
      name: drop.collection_name ?? "Unknown collection",
      chain: drop.chain as NFTDrop["chain"],
      contractAddress: drop.contract_address,
      mintPrice: "0",
      mintDate: stage.start_time,
      mintUrl: drop.opensea_url,
      source: "OpenSea",
      verified: false
    }];
  });
}
