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
import "dotenv/config";
import { formatEther, JsonRpcProvider } from "ethers";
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
    "/chains - List supported networks\n" +
    "/help - Show commands"
  );
});

bot.command("status", (ctx) => {
  const wallet = getBotWallet();
  const discovery = process.env.OPENSEA_API_KEY ? "CONFIGURED" : "NOT CONFIGURED (no OPENSEA_API_KEY)";
  return ctx.reply(
    "🟢 Bot online\n" +
    `Wallet: ${wallet ? `CONFIGURED (${wallet.address})` : "NOT CONFIGURED"}\n` +
    `Minting: ${wallet ? "ENABLED (confirm before every fire)" : "DISABLED (no wallet)"}\n` +
    `Discovery: ${discovery}\n` +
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
      "🔎 No free mints found in the current discovery data.\n" +
      "Live discovery sources are not connected yet."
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
