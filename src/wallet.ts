// Telegram-bot wallet — single dedicated hot wallet.
//
// The key comes from the environment ONLY:
//   WALLET_PRIVATE_KEY=0x...
//
// It is never:
// - asked for or accepted over Telegram
// - logged, printed, or sent anywhere
// - written to disk by this code
//
// If the variable is missing or invalid, the bot still starts, but minting
// stays disabled and /wallets says so. That is deliberate — a missing wallet
// must fail closed, never fall back to another key.
//
// Use a fresh, dedicated wallet funded with only what you intend to spend.
// Do not reuse a main wallet here.

import { JsonRpcProvider, Wallet } from "ethers";

export interface BotWallet {
  address: string;
  /** The signer, bound to a provider when one is supplied. */
  getSigner(provider?: JsonRpcProvider): Wallet;
}

function loadPrivateKey(): string | null {
  const raw = (process.env.WALLET_PRIVATE_KEY || "").trim();
  if (!raw) return null;
  return raw.startsWith("0x") ? raw : `0x${raw}`;
}

export function getBotWallet(): BotWallet | null {
  const key = loadPrivateKey();
  if (!key) return null;
  try {
    const wallet = new Wallet(key);
    return {
      address: wallet.address,
      getSigner(provider?: JsonRpcProvider) {
        return provider ? new Wallet(key, provider) : new Wallet(key);
      },
    };
  } catch {
    return null;
  }
}

export function isWalletConfigured(): boolean {
  return getBotWallet() !== null;
}

/** Read-only balance check — needs no key, only the address. */
export async function getWalletBalance(
  address: string,
  rpcUrl: string
): Promise<bigint | null> {
  try {
    const provider = new JsonRpcProvider(rpcUrl);
    return await provider.getBalance(address);
  } catch {
    return null;
  }
}
