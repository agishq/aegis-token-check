// In-depth check: GET or POST /api/deep?mint=<token>
// Unlock it one of three ways (see netlify/lib/pay.mjs):
//   x402:    PAYMENT-SIGNATURE header (agents pay USDC automatically)
//   receipt: ?tx=<signature of a payment to PAY_TO>   (or JSON body {"tx": ...})
//   holder:  ?holder_wallet=...&holder_signature=...  (signed message; free daily checks for coin holders)
// With none of these it answers 402 Payment Required with all the options.
import { isAddress } from "../lib/check-core.mjs";
import { deepCheck } from "../lib/deep-core.mjs";
import { DEEP_PER_MIN, clientIp, hit, limitMessage, cached } from "../lib/limits.mjs";
import { enabled, howToPay, x402Required, encodeHeader, useX402, useReceipt, useHolder, holderMessage } from "../lib/pay.mjs";

const H = { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, payment-signature, x-holder-wallet, x-holder-signature",
  "Access-Control-Expose-Headers": "payment-required, payment-response", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...H, ...extra } });

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: H });
  const u = new URL(req.url);
  let body = {};
  if (req.method === "POST") { try { body = await req.json(); } catch {} }
  const arg = (k) => (body[k] ?? u.searchParams.get(k) ?? "").toString().trim();
  const mint = arg("mint");
  const resource = `${u.origin}/api/deep?mint=${encodeURIComponent(mint)}`;

  // helper for the website's holder button: which message to sign
  if (u.searchParams.has("holder_message")) return json({ message: holderMessage(arg("holder_wallet") || "<your wallet>") });
  if (!isAddress(mint)) return json({ ok: false, error: "Add ?mint=<token address>." }, 400);
  if (!enabled()) return json({ ok: false, error: "In-depth checks aren't switched on yet. The free check is at /api/check." }, 503);

  let access;
  try {
    const x402 = req.headers.get("payment-signature");
    const tx = arg("tx") || arg("payment_tx");
    const wallet = arg("holder_wallet") || req.headers.get("x-holder-wallet") || "";
    const sig = arg("holder_signature") || req.headers.get("x-holder-signature") || "";
    if (x402 || tx || wallet || sig) {                      // limit checked BEFORE any payment is used
      const lim = await hit("deep", clientIp(req, context), DEEP_PER_MIN);
      if (!lim.ok) return json({ ok: false, error: limitMessage("deep", lim), retry_after_seconds: lim.retryAfter }, 429, { "Retry-After": String(lim.retryAfter) });
    }
    if (x402) access = await useX402(x402, resource);
    else if (tx) access = await useReceipt(tx);
    else if (wallet || sig) access = await useHolder(wallet, sig);
    else {
      const reqd = await x402Required(resource);
      return json({ ok: false, error: "Payment required for the in-depth check.", how_to_pay: await howToPay(resource) }, 402,
        reqd.accepts.length ? { "PAYMENT-REQUIRED": encodeHeader(reqd) } : {});
    }
  } catch (e) {
    return json({ ok: false, error: "Couldn't check the payment right now (Solana node busy). Nothing was used up; try again." }, 503);
  }
  if (!access.ok) {
    const reqd = access.required;
    return json({ ok: false, error: access.error, how_to_pay: await howToPay(resource).catch(() => null) }, 402,
      reqd?.accepts?.length ? { "PAYMENT-REQUIRED": encodeHeader({ ...reqd, error: access.error }) } : {});
  }

  const paidHeaders = access.settlement ? { "PAYMENT-RESPONSE": encodeHeader(access.settlement) } : {};
  try {
    const r = await cached(`deep/${mint}`, () => deepCheck(mint));
    if (!r.ok) { await access.release?.(); return json(r, 400); }
    // parts couldn't be read: don't use up the payment, so the same receipt / holder pass can be retried
    const kept = r.partial && access.release ? (await access.release().catch(() => null), true) : false;
    return json({ ...r, access: { way: access.way, paid: access.paid, left_today: access.left_today != null && kept ? access.left_today + 1 : access.left_today,
      not_used_up: kept || undefined, retry: kept ? "Some parts couldn't be read right now, so this payment wasn't used up. Call again with the same payment for a full check." : undefined } }, 200, paidHeaders);
  } catch (e) {
    await access.release?.().catch(() => {});                 // receipts and holder checks aren't used up by a failed check
    return json({ ok: false, error: "The Solana node is busy right now. Your payment wasn't used up; try again in a minute." +
      (access.way === "x402" ? ` (x402 payments settle up front; retry with ?tx=${access.settlement?.transaction || "<the settled transaction>"} to use it.)` : "") }, 503, paidHeaders);
  }
};

export const config = { path: "/api/deep" };
