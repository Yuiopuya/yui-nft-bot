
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
  total_supply?: string | null;
  max_supply?: string | null;
  active_stage?: MintStage | null;
  next_stage?: MintStage | null;
};

// A stage counts as fresh only if it started in the last 7 days or
// starts in the future. OpenSea's recently_minted list is mostly drops
// that already minted weeks ago — without this, /discover keeps showing
// old, sold-out collections like a Sep 15 presale or a Nov 24 drop that
// is already 80/80 minted.
const FRESH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RESULTS = 10;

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

export interface DropStage {
  uuid?: string;
  stage_type?: string;
  label?: string;
  price?: string;
  start_time?: string;
  end_time?: string;
  max_per_wallet?: string;
  allowlist_wallet_count?: number | null;
  max_token_supply_for_stage?: string | null;
}

export interface DropDetails {
  collection_slug: string;
  collection_name: string;
  chain: string;
  contract_address: string;
  is_minting?: boolean;
  active_stage?: DropStage | null;
  next_stage?: DropStage | null;
  stages: DropStage[];
  total_supply?: string;
  max_supply?: string;
}

export async function getDrop(slug: string): Promise<DropDetails> {
  const key = await getApiKey();
  const response = await fetch(
    `https://api.opensea.io/api/v2/drops/${encodeURIComponent(slug)}`,
    {
      headers: { "X-API-KEY": key },
      signal: AbortSignal.timeout(15000),
    }
  );
  if (response.status === 404) {
    throw new Error(`No OpenSea drop called "${slug}".`);
  }
  if (!response.ok) {
    throw new Error(`OpenSea drop lookup failed: ${response.status}`);
  }
  return (await response.json()) as DropDetails;
}

export interface BuiltMintTx {
  to: string;
  data: string;
  value: string;
  chain: string;
  stage_type?: string;
  stage_uuid?: string;
  stage_start_time?: string;
  stage_end_time?: string;
}

// Build the ready-to-sign transaction for the stage live right now.
// No wallet auth needed, only the API key. The minter in the body is the
// wallet that will receive the tokens. Returns a 422-style error when the
// minter is not on the active presale allowlist, the supply is exhausted,
// or the wallet cannot pay price + gas. The signature / calldata is built
// for the live stage only, so call this at fire time, never hours early.
export async function buildDropMint(
  slug: string,
  minter: string,
  quantity: number,
  skipBalanceCheck = false
): Promise<BuiltMintTx> {
  const key = await getApiKey();
  const response = await fetch(
    `https://api.opensea.io/api/v2/drops/${encodeURIComponent(slug)}/mint`,
    {
      method: "POST",
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      body: JSON.stringify({ minter, quantity, skip_balance_check: skipBalanceCheck }),
      signal: AbortSignal.timeout(15000),
    }
  );
  const data = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    const errors = Array.isArray(data.errors) ? data.errors.join(" ") : "";
    const code = typeof data.code === "string" ? data.code : "";
    throw new Error(
      `OpenSea build-mint failed (${response.status}${code ? ` ${code}` : ""}): ${errors || "no details"}`
    );
  }
  return data as unknown as BuiltMintTx;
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

  const now = Date.now();
  const seen = new Set<string>();
  const fresh = all.flatMap(drop => {
    if (!drop.chain || !allowedChains.has(drop.chain)) {
      return [];
    }

    const stage = drop.active_stage ?? drop.next_stage;

    if (!stage || stage.price !== "0") {
      return [];
    }

    // Ended stages are dead, however cheap they were.
    if (stage.end_time && new Date(stage.end_time).getTime() <= now) {
      return [];
    }

    // Too old to be fresh: a stage that started more than 7 days ago and
    // is still listed is a minted-out / long-running collection, not a
    // new free mint. Stages starting in the future always count as fresh.
    if (stage.start_time) {
      const startMs = new Date(stage.start_time).getTime();
      if (startMs <= now && now - startMs > FRESH_WINDOW_MS) {
        return [];
      }
    }

    // A live stage OpenSea itself flags as not minting is sold out,
    // paused, or allowlist-only — not something Kay can mint. Upcoming
    // stages (not started yet) are exempt from this check.
    const isLive = stage.start_time ? new Date(stage.start_time).getTime() <= now : false;
    if (isLive && drop.is_minting === false) {
      return [];
    }

    // Sold out on supply, when the list endpoint reports it.
    if (
      drop.total_supply !== null && drop.total_supply !== undefined &&
      drop.max_supply !== null && drop.max_supply !== undefined &&
      Number(drop.total_supply) >= Number(drop.max_supply)
    ) {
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

  // Newest first, so a fresh drop is never buried under an older one.
  fresh.sort((a, b) => new Date(b.mintDate ?? 0).getTime() - new Date(a.mintDate ?? 0).getTime());
  return fresh.slice(0, MAX_RESULTS);
}
