// Scheduled auto-mints, persisted so a bot restart does not lose them.
//
// A scheduled mint is ALWAYS a mint Kay sent first. Scheduling it is her
// pre-approval for that one specific mint: contract, stage, quantity and
// max price are fixed at schedule time, and the bot will not fire anything
// else, will not mint a discovered drop, and will not retry after a failure.
// data/ is git-ignored — never commit it.

import fs from "fs";
import path from "path";

const DATA_FILE = path.resolve(process.cwd(), "data", "scheduled-mints.json");

export type ScheduledMintStatus = "pending" | "fired" | "failed" | "cancelled";

export interface ScheduledMint {
  id: string;
  slug?: string;
  contractAddress: string;
  chain: string;
  label: string;
  quantity: number;
  maxPriceWei: string;
  stageType?: string;
  stageLabel?: string;
  fireAt: string;
  createdAt: string;
  status: ScheduledMintStatus;
  lastError?: string;
  txHash?: string;
}

function loadAll(): ScheduledMint[] {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) as ScheduledMint[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveAll(items: ScheduledMint[]): void {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(items, null, 2), "utf8");
  } catch {
    // persistence is best-effort; the in-memory list still applies this run
  }
}

export function listScheduled(): ScheduledMint[] {
  return loadAll();
}

export function listPendingScheduled(): ScheduledMint[] {
  return loadAll().filter((m) => m.status === "pending");
}

export function addScheduledMint(
  mint: Omit<ScheduledMint, "id" | "createdAt" | "status">
): ScheduledMint {
  const items = loadAll();
  const full: ScheduledMint = {
    ...mint,
    id: Math.random().toString(36).slice(2, 10),
    createdAt: new Date().toISOString(),
    status: "pending",
  };
  items.push(full);
  saveAll(items);
  return full;
}

export function updateScheduledMint(
  id: string,
  patch: Partial<ScheduledMint>
): ScheduledMint | null {
  const items = loadAll();
  const item = items.find((m) => m.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  saveAll(items);
  return item;
}

export function cancelScheduledMint(id: string): boolean {
  const item = updateScheduledMint(id, { status: "cancelled" });
  return item !== null;
}
