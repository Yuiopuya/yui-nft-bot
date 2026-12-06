import { discoverFreeMints } from "./discovery";
import { NETWORKS, listNetworks } from "./chains-registry";
import { CHAINS, explorerTx, resolveChain } from "./chains";
import { getBotWallet, getWalletBalance } from "./wallet";
import {
  budgetStatusText,
  canAfford,
  getRemainingTodayWei,
  getSpentTodayWei,
  isPriceAllowed,
  recordSpend,
} from "./budget";
import { parseNftLink } from "./nft-link";
import { resolveSlug } from "./slug-resolver";
import { planRpcs, resolveRpcsForChain } from "./rpc-resolver";
import { buildLocalMintPlan, LocalMintPlan } from "./seadrop-public";
import { localPublicSnipe } from "./local-mint";
import { buildDropMint, getDrop } from "./discovery/opensea";
import {
  addScheduledMint,
  cancelScheduledMint,
  listPendingScheduled,
  listScheduled,
  updateScheduledMint,
  type ScheduledMint,
} from "./scheduled-mints";
import "dotenv/config";
import { formatEther, JsonRpcProvider, Wallet } from "ethers";
import { Telegraf, Markup } from "telegraf";
import { HttpsProxyAgent } from "https-proxy-agent";

const token = process.env.TELEGRAM_BOT_TOKEN;
const adminId = process.env.TELEGRAM_ADMIN_ID;

if (!token || !adminId) {
  throw new Error("Missing Telegram configuration: set TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_ID in .env");
}

// Muse's machine reaches the internet through an egress proxy, and
// node-fetch (used by Telegraf) does not read proxy env vars on its own.
// Pass an explicit proxy agent when HTTPS_PROXY is set, otherwise use
// the default direct agent.
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || "";
const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
const bot = new Telegraf(token, proxyAgent ? { telegram: { agent: proxyAgent as unknown as import("http").Agent } } : {});

// Admin-only: silently ignore everyone else.
bot.use(async (ctx, next) => {
  if (String(ctx.from?.id) !== adminId) {
    return;
  }
  await next();
});

// ── Pending mints awaiting confirmation ────────────────────────────────
// Stored in memory only, 5-minute expiry. Nothing is fired without a tap
// on the Fire button — /mint only prepares and shows the summary.

interface PendingMint {
  nftContract: string;
  quantity: number;
  chainKey: string;
  rpcUrls: string[];
  maxFeePerGas: bigint;
  maxPriorityFee: bigint;
  gasLimit: number;
  plan: LocalMintPlan;
  walletKey: string;
  estimatedGasWei: bigint;
  expiresAt: number;
}

const pendingMints = new Map<string, PendingMint>();

// ── Pending scheduled mints awaiting confirmation ──────────────────────
// Same 5-minute, in-memory confirmation as /mint. Confirming a schedule
// is the pre-approval for that ONE mint: contract, stage, quantity and
// max price are fixed here, and the bot fires it on its own at the stage
// start. It never schedules a discovered drop, and it never retries.
interface PendingSchedule {
  slug?: string;
  contractAddress: string;
  chainKey: string;
  label: string;
  quantity: number;
  maxPriceWei: bigint;
  stageType?: string;
  stageLabel?: string;
  fireAt: Date;
  expiresAt: number;
}

const pendingSchedules = new Map<string, PendingSchedule>();

function pendingId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function gweiToWei(gwei: number): bigint {
  return BigInt(Math.round(gwei * 1e9));
}

bot.start((ctx) => {
  return ctx.reply(
    "🤖 NFT Scout Agent is online!\n\n" +
    "Use /help to see available commands."
  );
});

bot.command("help", (ctx) => {
  return ctx.reply(
    "Available commands:\n\n" +
    "/status - Check bot status\n" +
    "/discover [chain] - Find free mints\n" +
    "/wallets - Show the minting wallet + balances\n" +
    "/budget - Show spending limits + spent today\n" +
    "/mint <link> [qty] - Prepare a public SeaDrop mint (asks before firing)\n" +
    "/schedule <link> [qty] - Schedule a mint to fire on its own at the stage start (asks before scheduling)\n" +
    "/scheduled - List scheduled auto-mints, cancel one\n" +
    "/chains - List supported networks\n" +
    "/help - Show commands"
  );
});

bot.command("status", (ctx) => {
  const wallet = getBotWallet();
  const discovery = process.env.OPENSEA_API_KEY ? "CONFIGURED" : "NOT CONFIGURED (no OPENSEA_API_KEY)";
  const scheduled = listPendingScheduled().length;
  return ctx.reply(
    "🟢 Bot online\n" +
    `Wallet: ${wallet ? `CONFIGURED (${wallet.address})` : "NOT CONFIGURED"}\n` +
    `Minting: ${wallet ? "ENABLED (confirm before every fire)" : "DISABLED (no wallet)"}\n` +
    `Discovery: ${discovery}\n` +
    `Scheduled auto-mints: ${scheduled} pending\n` +
    `Network: Base (default, per-link chain wins)\n` +
    `Spent today: ${formatEther(getSpentTodayWei())} ETH | Remaining: ${formatEther(getRemainingTodayWei())} ETH`
  );
});

bot.command("wallets", async (ctx) => {
  const wallet = getBotWallet();
  if (!wallet) {
    return ctx.reply(
      "🔒 No wallet signer configured.\n\n" +
      "Set WALLET_PRIVATE_KEY in the .env file on the machine running the bot, then restart it.\n" +
      "Use a fresh dedicated wallet, funded with only what you intend to spend. Never send a private key over Telegram."
    );
  }

  const lines: string[] = [`🔑 Minting wallet: ${wallet.address}`, ""];
  for (const chain of CHAINS) {
    const balance = await getWalletBalance(wallet.address, chain.rpc.public[0]);
    lines.push(
      `${chain.name}: ${balance === null ? "balance unavailable" : `${Number(formatEther(balance)).toFixed(6)} ${chain.nativeSymbol}`}`
    );
  }
  lines.push("", "Key is loaded from .env only — it is never shown here.");
  return ctx.reply(lines.join("\n"));
});

bot.command("budget", (ctx) => ctx.reply(budgetStatusText()));

bot.command("chains", (ctx) => {
  return ctx.reply(
    "🌐 Supported network registry:\n\n" +
    listNetworks() +
    "\n\nMinting via Telegram is enabled for Ethereum / Base / Robinhood (SeaDrop). BNB / Solana / Bitcoin are still planned only."
  );
});

bot.command("discover", async (ctx) => {
  const text = (ctx.message as unknown as { text?: string })?.text ?? "";
  const args = text.split(" ");
  const chain = args[1]?.toLowerCase();

  if (chain && !(chain in NETWORKS)) {
    return ctx.reply(
      "Unknown network. Use /chains to see available networks."
    );
  }

  let drops;

  try {
    drops = await discoverFreeMints(
      chain as keyof typeof NETWORKS | undefined
    );
  } catch (error) {
    console.error("Discovery failed:", error);
    return ctx.reply(
      "⚠️ Discovery is temporarily unavailable. Try again later."
    );
  }

  if (drops.length === 0) {
    return ctx.reply(
      "🔎 No fresh free mints right now.\n" +
      "Discovery is live — it only lists drops whose free stage started in the last 7 days or starts soon, and skips old or sold-out ones. Try again later, or send me a mint link directly with /mint or /schedule."
    );
  }

  return ctx.reply(
    drops.map(drop =>
      `🎨 ${drop.name}\n` +
      `Chain: ${drop.chain}\n` +
      `Reported price: 0 (eligibility unverified)\n` +
      `Contract: ${drop.contractAddress ?? "Unknown"}\n` +
      `Mint date: ${drop.mintDate ?? "Unknown"}\n` +
      `Mint link: ${drop.mintUrl ?? "Unavailable"}\n` +
      `Source: ${drop.source}`
    ).join("\n\n")
  );
});

// ── /schedule ─────────────────────────────────────────────────────────
// Usage: /schedule <opensea link | slug | 0x contract> [quantity]
// Schedules ONE mint Kay sent, to fire on its own at the stage start.
// Works for any OpenSea stage — GTD / FCFS signed presale and public —
// because at fire time the bot asks OpenSea for the signed calldata for
// the live stage. A contract address with no slug falls back to the
// on-chain public SeaDrop drop, fired at its start time.

bot.command("schedule", async (ctx) => {
  const text = (ctx.message as unknown as { text?: string })?.text ?? "";
  const args = text.split(/\s+/).slice(1);

  if (args.length === 0) {
    return ctx.reply(
      "Usage: /schedule <opensea link | slug | 0x contract> [quantity]\n" +
      "Example: /schedule hold-me-by-movsum 1\n\n" +
      "This schedules ONE mint you send, to fire on its own when its stage starts. " +
      "It never schedules a discovered drop."
    );
  }

  const wallet = getBotWallet();
  if (!wallet) {
    return ctx.reply(
      "🔒 No wallet signer configured — scheduled minting is disabled.\n\n" +
      "Set WALLET_PRIVATE_KEY in .env on the machine running the bot, then restart it."
    );
  }

  const quantity = args[1] ? Math.floor(Number(args[1])) : 1;
  if (!Number.isFinite(quantity) || quantity < 1 || quantity > 10) {
    return ctx.reply("Quantity must be 1–10 for Telegram scheduled mints. Use the CLI wizard for larger quantities.");
  }

  let chainKey = (process.env.CHAIN || "base").toLowerCase();
  let contractAddress: string;
  let label: string;
  let slug: string | undefined;
  try {
    const parsed = parseNftLink(args[0]);
    if (parsed.chainHint && resolveChain(parsed.chainHint)) {
      chainKey = parsed.chainHint;
    }
    if (parsed.kind === "address") {
      contractAddress = parsed.value;
      label = parsed.value;
    } else {
      slug = parsed.value;
      const apiKey = (process.env.OPENSEA_API_KEY || "").trim();
      const info = await resolveSlug(slug, apiKey || undefined, chainKey);
      contractAddress = info.contractAddress;
      label = info.name || slug;
      if (info.chain && resolveChain(info.chain)) chainKey = info.chain;
    }
  } catch (err: unknown) {
    return ctx.reply(`❌ Could not resolve that target: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Find the stage to fire at: the live stage, or the next one starting.
  let stageType: string | undefined;
  let stageLabel: string | undefined;
  let fireAt: Date;
  let maxPriceWei: bigint;
  try {
    if (!slug) throw new Error("no slug");
    const drop = await getDrop(slug);
    const now = Date.now();
    const stages = [...(drop.stages ?? [])].sort(
      (a, b) => new Date(a.start_time ?? 0).getTime() - new Date(b.start_time ?? 0).getTime()
    );
    const live = stages.find(
      (s) =>
        s.start_time && s.end_time &&
        new Date(s.start_time).getTime() <= now &&
        now < new Date(s.end_time).getTime()
    );
    const next = stages.find((s) => s.start_time && new Date(s.start_time).getTime() > now);
    const stage = live ?? next;
    if (!stage || !stage.start_time) {
      return ctx.reply(`❌ No live or upcoming stage found for ${label}. Check the drop page.`);
    }
    stageType = stage.stage_type;
    stageLabel = stage.label;
    fireAt = live ? new Date() : new Date(stage.start_time);
    maxPriceWei = BigInt(stage.price ?? "0");
    if (stage.max_per_wallet && quantity > Number(stage.max_per_wallet)) {
      return ctx.reply(`❌ This stage allows only ${stage.max_per_wallet} per wallet — ${quantity} would revert.`);
    }
  } catch (err: unknown) {
    if (!slug) {
      // Address-only target: use the on-chain public drop's start time.
      const { urls: candidateRpcs } = resolveRpcsForChain(chainKey, []);
      const plan = await planRpcs(candidateRpcs, resolveChain(chainKey)?.chainId ?? 8453);
      if (plan.urls.length === 0 || !plan.verified) {
        return ctx.reply(`❌ No usable RPC endpoint verified for ${chainKey}.`);
      }
      const mintPlan = await buildLocalMintPlan(plan.urls[0], contractAddress, quantity);
      if (!mintPlan) {
        return ctx.reply(`❌ No SeaDrop public drop readable for ${contractAddress} on ${chainKey}.`);
      }
      fireAt = new Date(mintPlan.drop.startTime * 1000);
      maxPriceWei = mintPlan.value / BigInt(quantity);
      stageType = "public_sale";
      stageLabel = "Public sale";
    } else {
      return ctx.reply(`❌ Could not read that drop's stages: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (fireAt.getTime() < Date.now() - 60_000) {
    return ctx.reply("❌ That stage has already ended. Nothing to schedule.");
  }

  const id = pendingId();
  pendingSchedules.set(id, {
    slug,
    contractAddress,
    chainKey,
    label,
    quantity,
    maxPriceWei,
    stageType,
    stageLabel,
    fireAt,
    expiresAt: Date.now() + 5 * 60_000,
  });

  return ctx.reply(
    `Schedule this auto-mint?\n\n` +
    `🎨 ${label}\n` +
    `Contract: ${contractAddress}\n` +
    `Chain: ${chainKey}\n` +
    `Wallet: ${wallet.address}\n` +
    `Stage: ${stageLabel ?? stageType ?? "unknown"} (${stageType ?? "?"})\n` +
    `Quantity: ${quantity}\n` +
    `Max price: ${formatEther(maxPriceWei)} ETH per NFT\n` +
    `Fires at: ${fireAt.toISOString()}\n\n` +
    `Confirming schedules this ONE mint. It will fire on its own at that time, ` +
    `with no further tap from you. It will not fire if the price is higher than ` +
    `this, if the wallet is not eligible, or if the stage is sold out. ` +
    `This expires in 5 minutes.`,
    Markup.inlineKeyboard([
      Markup.button.callback("✅ Schedule it", `schedule:confirm:${id}`),
      Markup.button.callback("❌ Cancel", `schedule:cancel:${id}`),
    ])
  );
});

bot.action(/schedule:(confirm|cancel):(.+)/, async (ctx) => {
  const action = ctx.match[1];
  const id = ctx.match[2];
  const pending = pendingSchedules.get(id);

  await ctx.answerCbQuery().catch(() => undefined);

  if (!pending) {
    return ctx.editMessageText("❌ That schedule request expired or was already handled. Send /schedule again.").catch(() => undefined);
  }
  if (Date.now() > pending.expiresAt) {
    pendingSchedules.delete(id);
    return ctx.editMessageText("❌ That schedule request expired (5 min). Send /schedule again.").catch(() => undefined);
  }
  if (action === "cancel") {
    pendingSchedules.delete(id);
    return ctx.editMessageText("Cancelled — nothing was scheduled.").catch(() => undefined);
  }

  pendingSchedules.delete(id);
  const saved = addScheduledMint({
    slug: pending.slug,
    contractAddress: pending.contractAddress,
    chain: pending.chainKey,
    label: pending.label,
    quantity: pending.quantity,
    maxPriceWei: pending.maxPriceWei.toString(),
    stageType: pending.stageType,
    stageLabel: pending.stageLabel,
    fireAt: pending.fireAt.toISOString(),
  });
  return ctx.editMessageText(
    `✅ Scheduled — ${pending.label} x${pending.quantity}\n` +
    `Stage: ${pending.stageLabel ?? pending.stageType ?? "?"}\n` +
    `Fires at: ${pending.fireAt.toISOString()}\n` +
    `Max price: ${formatEther(pending.maxPriceWei)} ETH per NFT\n` +
    `Schedule id: ${saved.id}\n\n` +
    `See /scheduled to list or cancel it.`
  ).catch(() => undefined);
});

bot.command("scheduled", async (ctx) => {
  const items = listScheduled().filter((m) => m.status === "pending" || m.status === "failed");
  if (items.length === 0) {
    return ctx.reply("No scheduled auto-mints. Send /schedule <link> [qty] to add one.");
  }
  const lines = items.map(
    (m) =>
      `• ${m.label} x${m.quantity} — ${m.stageLabel ?? m.stageType ?? "?"} — fires ${m.fireAt} — ${m.status}${m.lastError ? ` (${m.lastError})` : ""} — id ${m.id}`
  );
  const pending = items.filter((m) => m.status === "pending");
  return ctx.reply(
    "📅 Scheduled auto-mints:\n\n" + lines.join("\n"),
    pending.length > 0
      ? Markup.inlineKeyboard(
          pending.slice(0, 5).map((m) => [Markup.button.callback(`❌ Cancel ${m.label} (${m.id})`, `scheduled:cancel:${m.id}`)])
        )
      : undefined
  );
});

bot.action(/scheduled:cancel:(.+)/, async (ctx) => {
  const id = ctx.match[1];
  await ctx.answerCbQuery().catch(() => undefined);
  if (cancelScheduledMint(id)) {
    return ctx.editMessageText(`Cancelled scheduled mint ${id}.`).catch(() => undefined);
  }
  return ctx.editMessageText(`❌ No scheduled mint with id ${id}.`).catch(() => undefined);
});

// ── Scheduled-mint firing loop ──────────────────────────────────────────
// Runs every 20 seconds. Fires due scheduled mints one at a time, exactly
// once: on success the record is marked fired, on failure it is marked
// failed and never retried, so a bad stage cannot double-mint.
async function fireScheduledMint(mint: ScheduledMint): Promise<void> {
  const wallet = getBotWallet();
  const walletKey = (process.env.WALLET_PRIVATE_KEY || "").trim();
  if (!wallet || !walletKey) {
    updateScheduledMint(mint.id, { status: "failed", lastError: "no wallet configured at fire time" });
    await bot.telegram.sendMessage(adminId as string, `❌ Scheduled mint ${mint.label} failed: no wallet configured.`).catch(() => undefined);
    return;
  }

  try {
    const chainProfile = resolveChain(mint.chain);
    if (!chainProfile) throw new Error(`unknown chain ${mint.chain}`);
    const { urls: candidateRpcs } = resolveRpcsForChain(mint.chain, []);
    const plan = await planRpcs(candidateRpcs, chainProfile.chainId);
    if (plan.urls.length === 0 || !plan.verified) throw new Error(`no usable RPC for ${chainProfile.name}`);
    const rpcUrl = plan.urls[0];
    const provider = new JsonRpcProvider(rpcUrl);
    const signer = new Wallet(walletKey.startsWith("0x") ? walletKey : `0x${walletKey}`, provider);

    let to: string;
    let data: string;
    let value: bigint;
    if (mint.slug) {
      const built = await buildDropMint(mint.slug, wallet.address, mint.quantity);
      to = built.to;
      data = built.data;
      value = BigInt(built.value);
    } else {
      const mintPlan = await buildLocalMintPlan(rpcUrl, mint.contractAddress, mint.quantity);
      if (!mintPlan) throw new Error("no SeaDrop public drop readable at fire time");
      to = mintPlan.to;
      data = mintPlan.data;
      value = mintPlan.value;
    }

    if (value > BigInt(mint.maxPriceWei) * BigInt(mint.quantity)) {
      throw new Error(`price ${formatEther(value)} ETH is above the approved max ${formatEther(BigInt(mint.maxPriceWei))} ETH per NFT`);
    }

    const fee = await provider.getFeeData();
    const maxFeePerGas = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
    const maxPriorityFee = fee.maxPriorityFeePerGas ?? 0n;
    const gasLimit = 250_000;
    const estimatedGasWei = BigInt(gasLimit) * maxFeePerGas;
    if (!canAfford(value, estimatedGasWei)) {
      throw new Error(`does not fit today's budget: ${formatEther(value)} ETH mint + ~${formatEther(estimatedGasWei)} ETH gas`);
    }
    const balance = await provider.getBalance(wallet.address).catch(() => null);
    if (balance !== null && balance < value + estimatedGasWei) {
      throw new Error(`wallet underfunded: balance ${formatEther(balance)} ETH, needs ${formatEther(value + estimatedGasWei)} ETH`);
    }

    const tx = await signer.sendTransaction({
      to,
      data,
      value,
      gasLimit,
      maxFeePerGas: maxFeePerGas > 0n ? maxFeePerGas : undefined,
      maxPriorityFeePerGas: maxPriorityFee > 0n ? maxPriorityFee : undefined,
      type: 2,
      chainId: chainProfile.chainId,
    });
    recordSpend(value + estimatedGasWei);
    updateScheduledMint(mint.id, { status: "fired", txHash: tx.hash });
    await bot.telegram.sendMessage(
      adminId as string,
      `✅ Scheduled mint fired — ${mint.label} x${mint.quantity}\n` +
      `Tx: ${tx.hash}\n${explorerTx(chainProfile.chainId, tx.hash)}\n\n` +
      budgetStatusText()
    ).catch(() => undefined);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    updateScheduledMint(mint.id, { status: "failed", lastError: message });
    await bot.telegram.sendMessage(adminId as string, `❌ Scheduled mint ${mint.label} failed and will not retry: ${message}`).catch(() => undefined);
  }
}

setInterval(() => {
  const due = listPendingScheduled().filter((m) => new Date(m.fireAt).getTime() <= Date.now());
  void (async () => {
    for (const mint of due) {
      await fireScheduledMint(mint);
    }
  })();
}, 20_000);

// ── /mint ───────────────────────────────────────────────────────────────
// Usage: /mint <opensea link | slug | 0x contract> [quantity]
// Quantity defaults to 1. Fire-now only in v1 — if the stage has not opened
// yet the bot reports its start time instead of waiting.

bot.command("mint", async (ctx) => {
  const text = (ctx.message as unknown as { text?: string })?.text ?? "";
  const args = text.split(/\s+/).slice(1);

  if (args.length === 0) {
    return ctx.reply("Usage: /mint <opensea link | slug | 0x contract> [quantity]\nExample: /mint 0x1234… 1");
  }

  const wallet = getBotWallet();
  if (!wallet) {
    return ctx.reply(
      "🔒 No wallet signer configured — minting is disabled.\n\n" +
      "Set WALLET_PRIVATE_KEY in .env on the machine running the bot, then restart it."
    );
  }
  // The key itself is never sent to Telegram, logged, or stored anywhere
  // except the process memory that loaded it from .env. We only pass it to
  // the local signer at fire time, inside localPublicSnipe.
  const walletKey = (process.env.WALLET_PRIVATE_KEY || "").trim();
  if (!walletKey) {
    return ctx.reply("🔒 Wallet key could not be loaded from .env.");
  }

  const quantity = args[1] ? Math.floor(Number(args[1])) : 1;
  if (!Number.isFinite(quantity) || quantity < 1 || quantity > 10) {
    return ctx.reply("Quantity must be 1–10 for Telegram mints. Use the CLI wizard for larger quantities.");
  }

  // Resolve link → contract (+ chain hint)
  let chainKey = (process.env.CHAIN || "base").toLowerCase();
  let nftContract: string;
  let label: string;
  try {
    const parsed = parseNftLink(args[0]);
    if (parsed.chainHint && resolveChain(parsed.chainHint)) {
      chainKey = parsed.chainHint;
    }
    if (parsed.kind === "address") {
      nftContract = parsed.value;
      label = parsed.value;
    } else {
      const apiKey = (process.env.OPENSEA_API_KEY || "").trim();
      const info = await resolveSlug(parsed.value, apiKey || undefined, chainKey);
      nftContract = info.contractAddress;
      label = info.name || parsed.value;
      if (info.chain && resolveChain(info.chain)) chainKey = info.chain;
    }
  } catch (err: unknown) {
    return ctx.reply(`❌ Could not resolve that target: ${err instanceof Error ? err.message : String(err)}`);
  }

  const chainProfile = resolveChain(chainKey);
  if (!chainProfile) {
    return ctx.reply(`❌ Unknown chain "${chainKey}". Use /chains to see supported networks.`);
  }

  // RPCs — same resolver + chain-id check as the CLI wizard
  const { urls: candidateRpcs } = resolveRpcsForChain(chainKey, []);
  const plan = await planRpcs(candidateRpcs, chainProfile.chainId);
  if (plan.urls.length === 0 || !plan.verified) {
    return ctx.reply(`❌ No usable RPC endpoint verified for ${chainProfile.name}. Check RPC_URL_${chainKey.toUpperCase()} in .env.`);
  }
  const rpcUrls = plan.urls;

  // Build the mint from on-chain SeaDrop state
  const mintPlan = await buildLocalMintPlan(rpcUrls[0], nftContract, quantity);
  if (!mintPlan) {
    return ctx.reply(
      `❌ No SeaDrop public drop readable for ${nftContract} on ${chainProfile.name}.\n` +
      "Either it isn't a SeaDrop collection, or it keeps its drop config on the token contract."
    );
  }

  const drop = mintPlan.drop;
  const startsAt = new Date(drop.startTime * 1000);
  const endsAt = new Date(drop.endTime * 1000);
  const now = Date.now();
  if (now < startsAt.getTime()) {
    return ctx.reply(
      `⏰ This public stage has not opened yet.\n` +
      `Opens: ${startsAt.toISOString()}\n` +
      `Telegram mints are fire-now only in v1 — use the CLI wizard to wait for the stage, or try /mint again when it is live.`
    );
  }
  if (now >= endsAt.getTime()) {
    return ctx.reply("❌ This public stage has already ended on-chain.");
  }
  if (drop.maxTotalMintableByWallet > 0 && quantity > drop.maxTotalMintableByWallet) {
    return ctx.reply(`❌ This drop allows only ${drop.maxTotalMintableByWallet} per wallet — ${quantity} would revert.`);
  }

  // Budget gates — free-only by default, daily cap enforced
  if (!isPriceAllowed(drop.mintPrice)) {
    return ctx.reply(
      `❌ Mint price ${formatEther(drop.mintPrice)} ETH per NFT exceeds the cap.\n` +
      budgetStatusText() +
      `\nRaise MAX_MINT_PRICE_ETH in .env if you want to allow paid mints.`
    );
  }

  // Gas — env defaults, with a live base-fee floor check
  const provider = new JsonRpcProvider(rpcUrls[0]);
  let baseFeeGwei: number | null = null;
  try {
    const fee = await provider.getFeeData();
    const wei = fee.gasPrice ?? fee.maxFeePerGas;
    baseFeeGwei = wei === null || wei === undefined ? null : Number(wei) / 1e9;
  } catch {
    baseFeeGwei = null;
  }
  const envMaxFee = Number(process.env.MAX_FEE_PER_GAS || (chainKey === "ethereum" ? 80 : 2));
  const envPriority = Number(process.env.MAX_PRIORITY_FEE || (chainKey === "ethereum" ? 5 : 0.05));
  let maxFeeGwei = envMaxFee;
  if (baseFeeGwei !== null && envMaxFee < baseFeeGwei) {
    maxFeeGwei = Math.ceil((baseFeeGwei * 2 + envPriority) * 1000) / 1000;
  }
  const priorityGwei = Math.min(envPriority, maxFeeGwei);
  const maxFeePerGas = gweiToWei(maxFeeGwei);
  const maxPriorityFee = gweiToWei(priorityGwei);
  const gasLimit = parseInt(process.env.GAS_LIMIT || "0", 10) || 250_000;
  const estimatedGasWei = BigInt(gasLimit) * maxFeePerGas;

  if (!canAfford(mintPlan.value, estimatedGasWei)) {
    return ctx.reply(
      `❌ This mint does not fit today's budget.\n` +
      `Cost: ${formatEther(mintPlan.value)} ETH mint + ~${formatEther(estimatedGasWei)} ETH gas (at ceiling)\n` +
      budgetStatusText()
    );
  }

  // Balance check — nodes reserve gasLimit × maxFee + value upfront
  const balance = await provider.getBalance(wallet.address).catch(() => null);
  const required = estimatedGasWei + mintPlan.value;
  if (balance !== null && balance < required) {
    return ctx.reply(
      `❌ Wallet underfunded for this mint.\n` +
      `Balance: ${formatEther(balance)} ${chainProfile.nativeSymbol}\n` +
      `Needs (gas ceiling + price): ${formatEther(required)} ${chainProfile.nativeSymbol}\n` +
      `Wallet: ${wallet.address}`
    );
  }

  // Store pending mint and ask for confirmation — nothing fires yet
  const id = pendingId();
  pendingMints.set(id, {
    nftContract,
    quantity,
    chainKey,
    rpcUrls,
    maxFeePerGas,
    maxPriorityFee,
    gasLimit,
    plan: mintPlan,
    walletKey: walletKey.startsWith("0x") ? walletKey : `0x${walletKey}`,
    estimatedGasWei,
    expiresAt: Date.now() + 5 * 60_000,
  });

  return ctx.reply(
    `Ready to mint — confirm to fire:\n\n` +
    `🎨 ${label}\n` +
    `Contract: ${nftContract}\n` +
    `Chain: ${chainProfile.name} (${chainProfile.chainId})\n` +
    `Wallet: ${wallet.address}\n` +
    `Quantity: ${quantity} per wallet\n` +
    `Price: ${formatEther(drop.mintPrice)} × ${quantity} = ${formatEther(mintPlan.value)} ${chainProfile.nativeSymbol}\n` +
    `Gas: ${maxFeeGwei} / ${priorityGwei} gwei · limit ${gasLimit}\n` +
    `Window: live until ${endsAt.toISOString()}\n` +
    `Est. total at ceiling: ${formatEther(mintPlan.value + estimatedGasWei)} ${chainProfile.nativeSymbol}\n\n` +
    `This expires in 5 minutes. Nothing is sent until you tap Fire.`,
    Markup.inlineKeyboard([
      Markup.button.callback("✅ Fire", `mint:fire:${id}`),
      Markup.button.callback("❌ Cancel", `mint:cancel:${id}`),
    ])
  );
});

bot.action(/mint:(fire|cancel):(.+)/, async (ctx) => {
  const action = ctx.match[1];
  const id = ctx.match[2];
  const pending = pendingMints.get(id);

  await ctx.answerCbQuery().catch(() => undefined);

  if (!pending) {
    return ctx.editMessageText("❌ That mint request expired or was already handled. Send /mint again.").catch(() => undefined);
  }
  if (Date.now() > pending.expiresAt) {
    pendingMints.delete(id);
    return ctx.editMessageText("❌ That mint request expired (5 min). Send /mint again.").catch(() => undefined);
  }
  if (action === "cancel") {
    pendingMints.delete(id);
    return ctx.editMessageText("Aborted — nothing was sent.").catch(() => undefined);
  }

  pendingMints.delete(id);
  await ctx.editMessageText("🚀 Firing…").catch(() => undefined);

  try {
    const result = await localPublicSnipe({
      nftContract: pending.nftContract,
      quantity: pending.quantity,
      walletKeys: [pending.walletKey],
      rpcUrls: pending.rpcUrls,
      maxFeePerGas: pending.maxFeePerGas,
      maxPriorityFee: pending.maxPriorityFee,
      gasLimit: pending.gasLimit,
      targetStart: null,
      plan: pending.plan,
    });

    // Record the spend conservatively at ceiling, so the daily cap
    // cannot be bypassed by a cheap receipt.
    recordSpend(pending.plan.value + pending.estimatedGasWei);

    if (result.accepted === 0) {
      return ctx.reply(
        `❌ Rejected by every RPC — nothing was broadcast.\n` +
        `Check the bot logs for the rejection reason, then try /mint again with a higher max fee.`
      );
    }

    const chainProfile = resolveChain(pending.chainKey);
    const chainId = chainProfile?.chainId ?? 8453;
    const links = result.txHashes.map((h) => explorerTx(chainId, h)).join("\n");
    return ctx.reply(
      `✅ Mint fired — ${result.accepted} accepted, ${result.rejected} rejected.\n\n` +
      result.txHashes.map((h) => `Tx: ${h}`).join("\n") +
      `\n\n${links}\n\n` +
      budgetStatusText()
    );
  } catch (err: unknown) {
    console.error("Telegram mint failed:", err);
    return ctx.reply(`❌ Mint failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

bot.launch()
  .then(() => console.log("NFT Scout Agent running"))
  .catch(console.error);

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
