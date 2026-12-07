// Per-IP rate limits and a short result cache, both kept in Netlify Blobs.
// Protects the monthly RPC budget: one looping bot can't burn it, and many bots asking about
// the same coin share one answer for 60 seconds.
export const FREE_PER_MIN = 10;
export const FREE_PER_DAY = 1000;                                   // per IP, resets 00:00 UTC; the paid tier isn't counted
export const DEEP_PER_MIN = 2;
const CACHE_MS = 60_000;

let factory = null;
async function store(name) {
  if (!factory) { const { getStore } = await import("@netlify/blobs"); factory = (n) => getStore({ name: n, consistency: "strong" }); }
  return factory(name);
}
export function setLimitStores(fn) { factory = fn; }

export function clientIp(req, context) {
  return (context?.ip || req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for")?.split(",")[0] || "unknown").trim();
}

// Count one use for this IP in the current window (a minute, or a UTC day). Fails open if storage is down
// (better than blocking everyone).
export async function hit(kind, ip, limit, windowSec = 60) {
  const minute = Math.floor(Date.now() / (windowSec * 1000));
  const retryAfter = windowSec - Math.floor((Date.now() / 1000) % windowSec);
  const per = windowSec === 86400 ? "day" : "minute";
  try {
    const s = await store("rate-limits");
    const key = `${kind}/${minute}/${ip.replace(/[^0-9a-fA-F.:]/g, "_")}`;
    // Each use claims a numbered slot; a slot can only be claimed once, so requests arriving
    // at the same instant can't both slip in. The count is just a hint for where to start.
    const hint = (await s.get(`${key}/count`, { type: "json" }))?.n || 0;
    for (let i = hint; i < limit; i++) {
      const c = await s.setJSON(`${key}/slot${i}`, 1, { onlyIfNew: true });
      if (c.modified) { await s.setJSON(`${key}/count`, { n: i + 1 }); return { ok: true, limit, per, left: limit - i - 1, retryAfter }; }
    }
    return { ok: false, limit, per, retryAfter };
  } catch {
    return { ok: true, limit, per, left: null, retryAfter };
  }
}

// Free checks: 10 a minute AND 1,000 a day per IP.
export async function freeHit(ip) {
  const m = await hit("free", ip, FREE_PER_MIN, 60);
  if (!m.ok) return m;
  return hit("freeday", ip, FREE_PER_DAY, 86400);
}

const wait = (sec) => sec >= 3600 ? `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min (00:00 UTC)` : `${sec} seconds`;

export function limitMessage(kind, r) {
  return kind === "free"
    ? `Free limit reached: ${r.limit} checks a ${r.per} from your connection. Try again in ${wait(r.retryAfter)}, or use the in-depth check (paid in USDC, or free for coin holders): /api/deep, or the deep_check_solana_token tool.`
    : `In-depth limit reached: ${r.limit} a minute from your connection. Try again in ${r.retryAfter} seconds. Your payment wasn't used.`;
}

// Same coin asked again within 60 seconds? Serve the saved answer instead of asking Solana again.
export async function cached(key, fn) {
  let s = null;
  try {
    s = await store("check-cache");
    const hitv = await s.get(key, { type: "json" });
    if (hitv && Date.now() - hitv.at < CACHE_MS) return { ...hitv.r, cached_for_seconds: Math.round((Date.now() - hitv.at) / 1000) };
  } catch {}
  const r = await fn();
  if (s && r?.ok && !r.partial) await s.setJSON(key, { at: Date.now(), r }).catch(() => {});
  return r;
}
