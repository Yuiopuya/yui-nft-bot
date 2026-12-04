// Spending controls for the Telegram bot.
//
// Defaults are deliberately tight, matching Kay's hunter rule:
// free mints only, ask-first for anything paid.
//
//   MAX_MINT_PRICE_ETH   — max mint price per NFT, default 0 (free only)
//   MAX_SPEND_PER_DAY_ETH — max mint price + estimated gas per day, default 0.02
//
// Spend is tracked per calendar day (UTC) and persisted to data/budget.json
// so a restart does not reset the cap. data/ is git-ignored — never commit it.

import { formatEther, parseEther } from "ethers";
import fs from "fs";
import path from "path";

const DATA_FILE = path.resolve(process.cwd(), "data", "budget.json");

export interface BudgetLimits {
  maxMintPriceWei: bigint;
  maxSpendPerDayWei: bigint;
}

export function getBudgetLimits(): BudgetLimits {
  const maxPrice = Number(process.env.MAX_MINT_PRICE_ETH || "0");
  const maxDay = Number(process.env.MAX_SPEND_PER_DAY_ETH || "0.02");
  return {
    maxMintPriceWei: parseEther(Number.isFinite(maxPrice) && maxPrice > 0 ? String(maxPrice) : "0"),
    maxSpendPerDayWei: parseEther(Number.isFinite(maxDay) && maxDay > 0 ? String(maxDay) : "0.02"),
  };
}

interface BudgetState {
  date: string; // YYYY-MM-DD UTC
  spentWei: string;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function loadState(): BudgetState {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) as BudgetState;
    if (raw.date === today()) return raw;
  } catch {
    // missing / corrupt / yesterday — start fresh
  }
  return { date: today(), spentWei: "0" };
}

function saveState(state: BudgetState): void {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(state), "utf8");
  } catch {
    // persistence is best-effort; in-memory tracking still applies for this run
  }
}

let state = loadState();

export function getSpentTodayWei(): bigint {
  if (state.date !== today()) {
    state = { date: today(), spentWei: "0" };
  }
  return BigInt(state.spentWei);
}

export function getRemainingTodayWei(): bigint {
  const limits = getBudgetLimits();
  const remaining = limits.maxSpendPerDayWei - getSpentTodayWei();
  return remaining > 0n ? remaining : 0n;
}

/** True when this mint price is allowed by the per-NFT cap. */
export function isPriceAllowed(mintPriceWei: bigint): boolean {
  return mintPriceWei <= getBudgetLimits().maxMintPriceWei;
}

/**
 * True when mint price + estimated gas fits in today's remaining budget.
 * Estimated gas is passed in as wei so the caller decides the gas math.
 */
export function canAfford(mintPriceWei: bigint, estimatedGasWei: bigint): boolean {
  return mintPriceWei + estimatedGasWei <= getRemainingTodayWei();
}

export function recordSpend(amountWei: bigint): void {
  if (state.date !== today()) {
    state = { date: today(), spentWei: "0" };
  }
  state.spentWei = (BigInt(state.spentWei) + amountWei).toString();
  saveState(state);
}

export function budgetStatusText(): string {
  const limits = getBudgetLimits();
  return (
    `💰 Budget\n` +
    `Max mint price: ${formatEther(limits.maxMintPriceWei)} ETH per NFT\n` +
    `Daily cap: ${formatEther(limits.maxSpendPerDayWei)} ETH (mint + gas)\n` +
    `Spent today: ${formatEther(getSpentTodayWei())} ETH\n` +
    `Remaining today: ${formatEther(getRemainingTodayWei())} ETH`
  );
}
