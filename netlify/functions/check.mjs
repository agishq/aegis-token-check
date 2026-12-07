// Web page API: GET /api/check?mint=<token address>
// Free: 10 checks a minute and 1,000 a day per IP. Answers are shared for 60 s (Netlify CDN + a saved copy).
import { checkToken } from "../lib/check-core.mjs";
import { freeHit, clientIp, limitMessage, cached } from "../lib/limits.mjs";
import { howToPay } from "../lib/pay.mjs";

const base = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" };
const noStore = { "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "no-store" };

export default async (req, context) => {
  const u = new URL(req.url);
  const mint = (u.searchParams.get("mint") || "").trim();
  const lim = await freeHit(clientIp(req, context));
  if (!lim.ok) {
    return new Response(JSON.stringify({ ok: false, error: limitMessage("free", lim), retry_after_seconds: lim.retryAfter,
      how_to_pay: await howToPay(`${u.origin}/api/deep?mint=${encodeURIComponent(mint)}`).catch(() => null) }),
      { status: 429, headers: { ...base, ...noStore, "Retry-After": String(lim.retryAfter) } });
  }
  try {
    const r = await cached(`free/${mint}`, () => checkToken(mint));
    const cache = r.ok && !r.partial
      ? { "Cache-Control": "public, max-age=30", "Netlify-CDN-Cache-Control": "public, s-maxage=60" }   // shared answer for 60 s
      : noStore;
    return new Response(JSON.stringify(r), { status: r.ok ? 200 : 400, headers: { ...base, ...cache } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: "The Solana node is busy right now. Try again in a minute." }), { status: 503, headers: { ...base, ...noStore } });
  }
};

export const config = { path: "/api/check" };
