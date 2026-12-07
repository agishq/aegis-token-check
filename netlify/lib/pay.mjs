// Payment checks for the in-depth token check. The server never holds keys or money: it only READS the
// blockchain (receipts, holder balances) and forwards x402 payments to a public facilitator that settles them.
//
// Netlify environment variables (Site configuration > Environment variables):
//   PAY_TO        your receiving wallet's PUBLIC address (required for USDC / coin payments)
//   PRICE_USDC    price per in-depth check in USDC (default 0.05)
//   COIN_MINT     your coin's mint address (optional: lets people pay with the coin, and is the default holder coin)
//   PRICE_COIN    price per in-depth check in whole coins (needed if COIN_MINT is set)
//   HOLDER_MINT   coin that unlocks free in-depth checks for holders (default COIN_MINT)
//   HOLDER_MIN    how many coins a wallet must hold (default 1)
//   HOLDER_DAILY  free in-depth checks per holder per day (default 50)
//   PAY_NETWORK   "mainnet" (default) or "devnet" for testing with fake money
//   PAY_RPC       RPC for payment checks (default: SOLANA_RPC on mainnet, the public devnet node on devnet)
//   X402_FACILITATOR  x402 facilitator URL (default: PayAI on mainnet, x402.org on devnet)
import { rpc, isAddress, b58decode } from "./check-core.mjs";
import { createPublicKey, verify as edVerify } from "node:crypto";

const E = process.env;
export const NET = E.PAY_NETWORK === "devnet" ? "devnet" : "mainnet";
const PAY_RPC = E.PAY_RPC || (NET === "devnet" ? "https://api.devnet.solana.com" : E.SOLANA_RPC || "https://api.mainnet-beta.solana.com");
const CAIP = NET === "devnet" ? "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" : "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const USDC = NET === "devnet" ? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" : "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const FACILITATOR = (E.X402_FACILITATOR || (NET === "devnet" ? "https://x402.org/facilitator" : "https://facilitator.payai.network")).replace(/\/$/, "");
const PAY_TO = isAddress(E.PAY_TO || "") ? E.PAY_TO.trim() : null;
const COIN = isAddress(E.COIN_MINT || "") ? E.COIN_MINT.trim() : null;
const HOLDER_MINT = isAddress(E.HOLDER_MINT || "") ? E.HOLDER_MINT.trim() : COIN;
const HOLDER_MIN = Number(E.HOLDER_MIN || 1);
const HOLDER_DAILY = Number(E.HOLDER_DAILY || 50);
const RECEIPT_MAX_AGE = 24 * 3600;                                     // a payment can be used within 24 hours, once

// ---- storage (Netlify Blobs). Tests can swap in a memory store with setStores().
let stores = null;
async function store(name) {
  if (!stores) { const { getStore } = await import("@netlify/blobs"); stores = (n) => getStore({ name: n, consistency: "strong" }); }
  return stores(name);
}
export function setStores(fn) { stores = fn; }

// ---- prices, in the token's smallest units
const decimalsCache = new Map([[USDC, 6]]);
async function decimals(mint) {
  if (!decimalsCache.has(mint)) {
    const a = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }], 2, PAY_RPC);
    decimalsCache.set(mint, a?.value?.data?.parsed?.info?.decimals ?? 6);
  }
  return decimalsCache.get(mint);
}
function toAtomic(amount, dec) {
  const [w, f = ""] = String(amount).split(".");
  return BigInt(w || "0") * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0");
}
export async function prices() {
  const out = [];
  if (PAY_TO) out.push({ asset: USDC, symbol: "USDC", amount: E.PRICE_USDC || "0.05", atomic: toAtomic(E.PRICE_USDC || "0.05", 6) });
  if (PAY_TO && COIN && E.PRICE_COIN) out.push({ asset: COIN, symbol: "coin", amount: E.PRICE_COIN, atomic: toAtomic(E.PRICE_COIN, await decimals(COIN)) });
  return out;
}
export const enabled = () => !!(PAY_TO || HOLDER_MINT);

// What to tell a caller who hasn't paid: every way in, in plain words and machine-readable.
export async function howToPay(url) {
  const p = await prices();
  return {
    network: NET, pay_to: PAY_TO,
    prices: p.map((x) => ({ token: x.symbol, mint: x.asset, amount: x.amount })),
    ways: [
      ...(p.length ? [{ way: "receipt", steps: `Send ${p.map((x) => `${x.amount} ${x.symbol === "USDC" ? "USDC" : `of coin ${x.asset}`}`).join(" or ")} to ${PAY_TO} on Solana ${NET}, then call again with the transaction signature as ?tx= (or "payment_tx" in MCP). Each payment unlocks one in-depth check and works for 24 hours.` }] : []),
      ...(p.length ? [{ way: "x402", steps: "x402 v2 clients: read the PAYMENT-REQUIRED header of this 402 response and retry with a PAYMENT-SIGNATURE header." }] : []),
      ...(HOLDER_MINT ? [{ way: "holder", steps: `Hold at least ${HOLDER_MIN} of ${HOLDER_MINT} and sign this exact message with that wallet (ed25519, base58 or base64 signature): "${holderMessage("<your wallet>")}". Send as holder_wallet + holder_signature. ${HOLDER_DAILY} free in-depth checks per day.` }] : []),
    ],
    resource: url,
  };
}

// ---- 1. pay first, then send the receipt (transaction signature)
export async function useReceipt(sig) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig || "")) return { ok: false, error: "That isn't a Solana transaction signature." };
  if (!PAY_TO) return { ok: false, error: "Payments aren't switched on yet." };
  const t = await rpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }], 3, PAY_RPC);
  if (!t) return { ok: false, error: `Transaction not found on Solana ${NET} yet. Wait a few seconds and try again.` };
  if (t.meta?.err) return { ok: false, error: "That transaction failed on-chain." };
  if (!t.blockTime || Date.now() / 1000 - t.blockTime > RECEIPT_MAX_AGE) return { ok: false, error: "That payment is older than 24 hours." };
  const pre = t.meta.preTokenBalances || [], post = t.meta.postTokenBalances || [];
  let match = null;
  for (const p of await prices()) {
    let got = 0n;
    for (const b of post) {
      if (b.owner !== PAY_TO || b.mint !== p.asset) continue;
      const before = pre.find((x) => x.accountIndex === b.accountIndex);
      got += BigInt(b.uiTokenAmount.amount) - BigInt(before ? before.uiTokenAmount.amount : "0");
    }
    if (got >= p.atomic) { match = p; break; }
  }
  if (!match) return { ok: false, error: `That transaction didn't send at least the price to ${PAY_TO}.` };
  const s = await store("deep-receipts");
  const claim = await s.setJSON(sig, { at: new Date().toISOString(), asset: match.asset }, { onlyIfNew: true });
  if (!claim.modified) return { ok: false, error: "That payment has already been used." };
  return { ok: true, way: "receipt", paid: `${match.amount} ${match.symbol}`, release: () => s.delete(sig) };
}

// ---- 2. x402 (agents pay automatically; the facilitator pays the network fee and submits the payment)
let feePayer = null;
async function facilitatorFeePayer() {
  if (feePayer) return feePayer;
  const r = await fetch(`${FACILITATOR}/supported`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
  const k = (r.kinds || []).find((k) => k.x402Version === 2 && k.scheme === "exact" && k.network === CAIP);
  feePayer = k?.extra?.feePayer || null;
  return feePayer;
}
export async function x402Required(url, error = "Payment required for the in-depth check") {
  let fp = null;
  try { fp = await facilitatorFeePayer(); } catch {}
  const accepts = fp ? (await prices()).map((p) => ({ scheme: "exact", network: CAIP, amount: p.atomic.toString(), asset: p.asset,
    payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { feePayer: fp } })) : [];
  return { x402Version: 2, error, resource: { url, description: "In-depth Solana token safety check", mimeType: "application/json" }, accepts };
}
const b64json = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
export const encodeHeader = b64json;

export async function useX402(header, url) {
  let payload;
  try { payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")); } catch { return { ok: false, error: "Bad PAYMENT-SIGNATURE header." }; }
  const reqd = await x402Required(url);
  const a = payload?.accepted || {};
  const req = reqd.accepts.find((r) => r.scheme === a.scheme && r.network === a.network && r.asset === a.asset && r.payTo === a.payTo && r.amount === a.amount);
  if (!req) return { ok: false, error: "The payment doesn't match any accepted price.", required: reqd };
  const call = (path) => fetch(`${FACILITATOR}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: req }), signal: AbortSignal.timeout(20000) }).then((r) => r.json());
  const v = await call("verify");
  if (!v.isValid) return { ok: false, error: `Payment not valid: ${v.invalidReason || "unknown"}`, required: reqd };
  const s = await call("settle");
  if (!s.success) return { ok: false, error: `Payment didn't settle: ${s.errorReason || "unknown"}`, required: reqd, settlement: s };
  // mark the settled transaction as used, so it can't also be sent later as a ?tx= receipt
  const rs = await store("deep-receipts");
  if (s.transaction) await rs.setJSON(s.transaction, { at: new Date().toISOString(), asset: req.asset, via: "x402" }, { onlyIfNew: true });
  return { ok: true, way: "x402", paid: `${req.amount} units of ${req.asset}`, settlement: s,
    release: s.transaction ? () => rs.delete(s.transaction) : undefined };
}

// ---- 3. holders: sign a message (free, moves nothing), balance checked on-chain, daily allowance
export const today = () => new Date().toISOString().slice(0, 10);
export const holderMessage = (wallet, date = today()) => `Aegis token check: in-depth access\nWallet: ${wallet}\nDate: ${date}`;

function sigBytes(s) {
  if (/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(s)) { try { const b = b58decode(s); if (b.length === 64) return b; } catch {} }
  const b = Buffer.from(s, "base64");
  return b.length === 64 ? b : null;
}
export function verifySignature(wallet, message, sig) {
  const sb = sigBytes(sig || "");
  if (!sb || !isAddress(wallet)) return false;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b58decode(wallet).toString("base64url") }, format: "jwk" });
  return edVerify(null, Buffer.from(message, "utf8"), key, sb);
}

export async function useHolder(wallet, sig) {
  if (!HOLDER_MINT) return { ok: false, error: "Holder access isn't switched on yet." };
  if (!isAddress(wallet || "")) return { ok: false, error: "holder_wallet isn't a Solana address." };
  const date = today();
  if (!verifySignature(wallet, holderMessage(wallet, date), sig)) return { ok: false, error: `Signature doesn't match. Sign exactly: "${holderMessage(wallet, date)}" (date is today in UTC).` };
  const accs = await rpc("getTokenAccountsByOwner", [wallet, { mint: HOLDER_MINT }, { encoding: "jsonParsed" }], 3, PAY_RPC);
  const held = (accs?.value || []).reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
  if (held < HOLDER_MIN) return { ok: false, error: `This wallet holds ${held} of the coin; at least ${HOLDER_MIN} is needed.` };
  const s = await store("deep-holders");
  const key = `${date}/${wallet}`;
  const used = (await s.get(key, { type: "json" }))?.used || 0;
  if (used >= HOLDER_DAILY) return { ok: false, error: `Today's ${HOLDER_DAILY} free in-depth checks are used up. They reset at 00:00 UTC.` };
  await s.setJSON(key, { used: used + 1 });
  return { ok: true, way: "holder", left_today: HOLDER_DAILY - used - 1, release: async () => s.setJSON(key, { used }) };
}
