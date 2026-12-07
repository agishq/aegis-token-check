// MCP endpoint for AI agents (Streamable HTTP, stateless, JSON responses): POST /mcp
// Tool: check_solana_token(mint) -> risk score + reasons. Free, read-only.
import { checkToken } from "../lib/check-core.mjs";
import { deepCheck } from "../lib/deep-core.mjs";
import { freeHit, DEEP_PER_MIN, clientIp, hit, limitMessage, cached } from "../lib/limits.mjs";
import { enabled, howToPay, useReceipt, useHolder } from "../lib/pay.mjs";

let SELF = "https://aegishq.netlify.app";                             // replaced by the real address on each request
const SERVER = { name: "aegis-token-check", version: "1.1.0" };
const TOOL = {
  name: "check_solana_token",
  title: "Solana token safety check",
  description: "Checks a Solana token (including pump.fun coins) for common risks using public on-chain data: " +
    "can more be minted, can wallets be frozen, risky Token-2022 rules, big holders, creator's share, and whether the " +
    "pump.fun launch was staged (insiders filled the curve in the first second) or bundled. Returns a 0-100 score, " +
    "a verdict and plain-English reasons. A risk score, not financial advice or a guarantee.",
  inputSchema: { type: "object", properties: { mint: { type: "string", description: "The token's mint address (base58)" } }, required: ["mint"] },
  annotations: { readOnlyHint: true, openWorldHint: true },
};
const DEEP = {
  name: "deep_check_solana_token",
  title: "In-depth Solana token check (paid)",
  description: "Everything in check_solana_token plus: the top 10 holders, the creator's recent pump.fun launches and how they ended, " +
    "the creator's buys and sells of this coin, which launch-second buyers were funded by the same wallet (bundles) or by the creator, " +
    "and whether those snipers still hold. Paid: send the price in USDC (or the project coin) to the payment address, then pass the " +
    "transaction signature as payment_tx (one check per payment). Coin holders can instead pass holder_wallet + holder_signature. " +
    "Call without payment to get the current price and address. x402 clients can use the HTTP endpoint /api/deep instead.",
  inputSchema: { type: "object", properties: {
    mint: { type: "string", description: "The token's mint address (base58)" },
    payment_tx: { type: "string", description: "Signature of your payment transaction (optional)" },
    holder_wallet: { type: "string", description: "Your wallet, if using holder access (optional)" },
    holder_signature: { type: "string", description: "Signature of the holder message by holder_wallet (optional)" },
  }, required: ["mint"] },
  annotations: { readOnlyHint: true, openWorldHint: true },
};
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, mcp-session-id, mcp-protocol-version", "Access-Control-Allow-Methods": "POST, OPTIONS" };

const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

const text = (id, t, isError = false, structuredContent) => reply(id, { content: [{ type: "text", text: t }], ...(structuredContent ? { structuredContent } : {}), ...(isError ? { isError } : {}) });

async function deepCall(id, a, ip) {
  const resource = `${SELF}/api/deep`;
  if (a.payment_tx || a.holder_wallet || a.holder_signature) {       // limit checked BEFORE any payment is used
    const lim = await hit("deep", ip, DEEP_PER_MIN);
    if (!lim.ok) return text(id, limitMessage("deep", lim), true, { ok: false, error: limitMessage("deep", lim), retry_after_seconds: lim.retryAfter });
  }
  let access;
  try {
    if (a.payment_tx) access = await useReceipt(String(a.payment_tx).trim());
    else if (a.holder_wallet || a.holder_signature) access = await useHolder(String(a.holder_wallet || "").trim(), String(a.holder_signature || "").trim());
    else {
      const how = await howToPay(resource);
      return text(id, ["Payment needed for the in-depth check.", ...how.ways.map((w) => `- ${w.way}: ${w.steps}`)].join("\n"), true, { ok: false, how_to_pay: how });
    }
  } catch { return text(id, "Couldn't check the payment right now (Solana node busy). Nothing was used up; try again.", true); }
  if (!access.ok) return text(id, access.error, true, { ok: false, error: access.error });
  try {
    const r = await cached(`deep/${String(a.mint || "").trim()}`, () => deepCheck(a.mint));
    if (!r.ok) { await access.release?.(); return text(id, r.error, true); }
    const lines = [`${r.verdict} (score ${r.score}/100, in-depth) for ${r.mint}`, ...r.checks.map((c) => `- [${c.level}] ${c.title}: ${c.detail}`),
      ...(r.top_holders?.length ? ["Top holders: " + r.top_holders.map((h) => `${h.wallet} ${h.pct}%`).join(", ")] : []), r.note];
    const kept = r.partial && access.release ? (await access.release().catch(() => null), true) : false;
    if (kept) lines.push("Some parts couldn't be read right now, so this payment wasn't used up. Call again with the same payment for a full check.");
    return text(id, lines.join("\n"), false, { ...r, access: { way: access.way, paid: access.paid, left_today: access.left_today, not_used_up: kept || undefined } });
  } catch {
    await access.release?.().catch(() => {});
    return text(id, "The Solana node is busy right now. Your payment wasn't used up; try again in a minute.", true);
  }
}

async function handle(msg, ip) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null;                       // notifications get no reply
  if (method === "initialize")
    return reply(id, { protocolVersion: params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: SERVER,
      instructions: "Call check_solana_token with a token mint address before buying or recommending a Solana token." });
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: enabled() ? [TOOL, DEEP] : [TOOL] });
  if (method === "tools/call") {
    if (params?.name === DEEP.name && enabled()) return deepCall(id, params.arguments || {}, ip);
    if (params?.name !== TOOL.name) return fail(id, -32602, `Unknown tool: ${params?.name}`);
    try {
      const lim = await freeHit(ip);
      if (!lim.ok) return text(id, limitMessage("free", lim), true, { ok: false, error: limitMessage("free", lim), retry_after_seconds: lim.retryAfter });
      const mint = String(params?.arguments?.mint || "").trim();
      const r = await cached(`free/${mint}`, () => checkToken(mint));
      if (!r.ok) return reply(id, { content: [{ type: "text", text: r.error }], isError: true });
      const lines = [`${r.verdict} (score ${r.score}/100) for ${r.mint}`, ...r.checks.map((c) => `- [${c.level}] ${c.title}: ${c.detail}`), r.note];
      return reply(id, { content: [{ type: "text", text: lines.join("\n") }], structuredContent: r });
    } catch (e) {
      return reply(id, { content: [{ type: "text", text: "The Solana node is busy right now. Try again in a minute." }], isError: true });
    }
  }
  return fail(id, -32601, `Method not found: ${method}`);
}

export default async (req, context) => {
  const ip = clientIp(req, context);
  SELF = new URL(req.url).origin;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: H });
  if (req.method !== "POST") return new Response(JSON.stringify(fail(null, -32000, "Use POST with JSON-RPC (MCP Streamable HTTP).")), { status: 405, headers: H });
  let body;
  try { body = await req.json(); } catch { return new Response(JSON.stringify(fail(null, -32700, "Parse error")), { status: 400, headers: H }); }
  const out = Array.isArray(body) ? (await Promise.all(body.map((m) => handle(m, ip)))).filter(Boolean) : await handle(body, ip);
  if (out === null || (Array.isArray(out) && !out.length)) return new Response(null, { status: 202, headers: H });
  return new Response(JSON.stringify(out), { status: 200, headers: H });
};

export const config = { path: "/mcp" };
