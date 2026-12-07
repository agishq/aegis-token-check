// Solana token safety check (read-only). Shared by the web page API (/api/check) and the AI-agent MCP endpoint (/mcp).
// Uses only public on-chain data. No keys, no wallets, never trades.
// Set SOLANA_RPC in Netlify's environment variables to use a faster RPC; defaults to the free public node.

const RPC = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";          // pump.fun bonding curve program
const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";      // PumpSwap
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS3EPFLSB8n12yh6DA6xAb4";
const TRADE_EVENT = "bddb7fd34ee661ee";
const P0 = 30 / 1_073_000_000;                                       // pump.fun curve start price (SOL per token)
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const RISKY_EXT = ["permanentDelegate", "transferHook", "transferFeeConfig", "defaultAccountState", "nonTransferable"];

export const isAddress = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());

export function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}


export function b58decode(str) {
  let n = 0n;
  for (const ch of str) { const i = B58.indexOf(ch); if (i < 0) throw new Error("bad base58"); n = n * 58n + BigInt(i); }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const ch of str) { if (ch !== "1") break; bytes.unshift(0); }
  return Buffer.from(bytes);
}

// Is a 32-byte value a valid ed25519 point? Program-derived addresses must NOT be.
const P = 2n ** 255n - 19n;
const D = (-121665n * modInv(121666n)) % P;
function modPow(b, e) { let r = 1n; b %= P; if (b < 0n) b += P; while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; } return r; }
function modInv(a) { return modPow(((a % P) + P) % P, P - 2n); }
function onCurve(bytes) {
  const b = Buffer.from(bytes); b[31] &= 0x7f;
  let y = 0n; for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i]);
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P, v = (D * y2 + 1n) % P;
  const x2 = (u * modInv(v)) % P;
  if (x2 === 0n) return true;
  return modPow(x2, (P - 1n) / 2n) === 1n;               // x^2 must be a square
}

export async function findPda(seeds, programId) {
  const { createHash } = await import("node:crypto");
  const prog = b58decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash("sha256");
    for (const sd of seeds) h.update(sd);
    h.update(Buffer.from([bump])); h.update(prog); h.update(Buffer.from("ProgramDerivedAddress"));
    const out = h.digest();
    if (!onCurve(out)) return b58(out);
  }
  throw new Error("no PDA");
}

export async function rpc(method, params, tries = 3, url = RPC) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(6000),
      });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      return j.result;
    } catch (e) {
      last = e;
      await new Promise((res) => setTimeout(res, 400 * (i + 1)));
    }
  }
  throw last;
}

export function decodeTrades(logs) {
  const out = [];
  for (const line of logs || []) {
    if (!line.startsWith("Program data: ")) continue;
    const b = Buffer.from(line.slice(14), "base64");
    if (b.length < 129 || b.subarray(0, 8).toString("hex") !== TRADE_EVENT) continue;
    out.push({
      mint: b58(b.subarray(8, 40)), sol: Number(b.readBigUInt64LE(40)) / 1e9,
      buy: b[56] === 1, user: b58(b.subarray(57, 89)), ts: Number(b.readBigInt64LE(89)),
      vsol: Number(b.readBigUInt64LE(97)) / 1e9, vtok: Number(b.readBigUInt64LE(105)) / 1e6,
    });
  }
  return out;
}

// Look at the first ~1 second of a pump.fun coin: was the curve filled by insiders, how many wallets piled in?
export async function launchCheck(mint, creator, deadline, sigAddr, maxPages = 4) {
  let before, oldest = null, pages = 0, sigs = [];
  while (pages < maxPages && Date.now() < deadline - 2500) {
    const page = await rpc("getSignaturesForAddress", [sigAddr || mint, { limit: 1000, ...(before ? { before } : {}) }]);
    pages++;
    if (!page.length) break;
    sigs = page;
    before = page[page.length - 1].signature;
    if (page.length < 1000) { oldest = page[page.length - 1]; break; }
  }
  if (!oldest) return { known: false, busy: true, reason: "Too much trading to look back to the launch in time. Fully staged launches usually have very little trading, so this is a mildly good sign." };
  const slot0 = oldest.slot;
  const early = sigs.filter((s) => !s.err && s.slot <= slot0 + 2).reverse().slice(0, maxPages > 4 ? 40 : 15);
  const txs = await Promise.all(early.map((s) =>
    rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]).catch(() => null)));
  if (!txs.some((t) => t && !t.meta?.err)) return { known: false, reason: "Couldn't read the launch transactions right now. Try again in a minute." };
  let creatorSol = 0, otherSol = 0, peakX = 1;
  const others = new Set(), buyers = new Map();
  for (const tx of txs) {
    if (!tx || tx.meta?.err) continue;
    for (const e of decodeTrades(tx.meta.logMessages)) {
      if (e.mint !== mint || !e.buy) continue;
      if (e.user === creator) creatorSol += e.sol; else { otherSol += e.sol; others.add(e.user); buyers.set(e.user, (buyers.get(e.user) || 0) + e.sol); }
      if (e.vtok) peakX = Math.max(peakX, (e.vsol / e.vtok) / P0);
    }
  }
  return {
    known: true, launch_time: oldest.blockTime ? new Date(oldest.blockTime * 1000).toISOString() : null,
    creator_buy_sol: +creatorSol.toFixed(3), other_wallets_first_second: others.size,
    other_buy_sol_first_second: +otherSol.toFixed(3), price_after_first_second_x: +peakX.toFixed(2),
    staged: peakX >= 13, pages_read: pages,
    early_buyers: [...buyers].map(([wallet, sol]) => ({ wallet, sol: +sol.toFixed(3) })),
  };
}

export async function checkToken(mintRaw, opts = {}) {
  const mint = (mintRaw || "").trim();
  if (!isAddress(mint)) return { ok: false, error: "That doesn't look like a Solana token address." };
  const deadline = Date.now() + (opts.deadlineMs || 9000);
  const info = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
  const parsed = info?.value?.data?.parsed;
  if (!info?.value || !parsed || parsed.type !== "mint") return { ok: false, error: "No Solana token found at that address." };
  const m = parsed.info;
  const supply = Number(m.supply) / 10 ** m.decimals;
  const extensions = (m.extensions || []).map((x) => x.extension);
  const checks = [];
  const add = (level, title, detail) => checks.push({ level, title, detail });
  let score = 100;

  // 1. can the creator print more or freeze holders?
  if (m.mintAuthority) { score -= 40; add("bad", "Can print more tokens", "A wallet can still create new tokens and dilute holders."); }
  else add("good", "Supply is fixed", "Nobody can create more tokens.");
  if (m.freezeAuthority) { score -= 40; add("bad", "Can freeze wallets", "A wallet can freeze holders so they can't sell."); }
  else add("good", "No freeze power", "Nobody can freeze holders' tokens.");
  const risky = extensions.filter((x) => RISKY_EXT.includes(x));
  if (risky.length) { score -= 20; add("warn", "Special token rules", `Token-2022 features that can limit or tax transfers: ${risky.join(", ")}.`); }

  // 2. holders (skipping the pump.fun curve / PumpSwap pool, which hold tokens for trading)
  let largest = [], holdersKnown = true;
  try { largest = (await rpc("getTokenLargestAccounts", [mint], 2))?.value || []; }
  catch (e) { holdersKnown = false; }                 // the free public node often refuses this call
  const accs = largest.length ? (await rpc("getMultipleAccounts", [largest.map((a) => a.address), { encoding: "jsonParsed" }])).value : [];
  const owners = accs.map((a) => a?.data?.parsed?.info?.owner || null);
  const ownerInfo = owners.length ? (await rpc("getMultipleAccounts", [owners.map((o) => o || mint), { encoding: "base64" }])).value : [];
  let curve = null, pool = false;
  const holders = [];
  largest.forEach((a, i) => {
    const prog = ownerInfo[i]?.owner;
    const amt = Number(a.uiAmount || 0);
    if (prog === PUMP) {
      const d = Buffer.from(ownerInfo[i].data[0], "base64");
      curve = { account: owners[i], tokens: amt, complete: d.length > 48 ? d[48] === 1 : null,
        creator: d.length >= 81 ? b58(d.subarray(49, 81)) : null,
        real_sol: d.length >= 40 ? Number(d.readBigUInt64LE(32)) / 1e9 : null };
    } else if (prog === PUMP_AMM) pool = true;
    else if (amt > 0) holders.push({ owner: owners[i], pct: supply ? (100 * amt) / supply : 0 });
  });
  if (!curve) {
    const pda = await findPda([Buffer.from("bonding-curve"), b58decode(mint)], PUMP);
    const acc = (await rpc("getAccountInfo", [pda, { encoding: "base64" }]))?.value;
    if (acc && acc.owner === PUMP) {
      const d = Buffer.from(acc.data[0], "base64");
      curve = { account: pda, complete: d.length > 48 ? d[48] === 1 : null,
        creator: d.length >= 81 ? b58(d.subarray(49, 81)) : null,
        real_sol: d.length >= 40 ? Number(d.readBigUInt64LE(32)) / 1e9 : null };
    }
  }
  const top1 = holders[0]?.pct || 0;
  const top10 = holders.slice(0, 10).reduce((s, h) => s + h.pct, 0);
  if (!holdersKnown) add("info", "Holders not checked", "The free Solana node refused the top-holders lookup. Try again in a minute.");
  else if (top1 > 20) { score -= 25; add("bad", "One wallet holds a lot", `The biggest holder has ${top1.toFixed(1)}% of all tokens.`); }
  else if (top1 > 10) { score -= 15; add("warn", "Big single holder", `The biggest holder has ${top1.toFixed(1)}% of all tokens.`); }
  else add("good", "No giant holder", `The biggest holder has ${top1.toFixed(1)}%.`);
  if (!holdersKnown) {}
  else if (top10 > 40) { score -= 15; add("warn", "Top 10 hold a lot", `The 10 biggest holders have ${top10.toFixed(1)}% together.`); }
  else add("good", "Spread out", `The 10 biggest holders have ${top10.toFixed(1)}% together.`);

  // 3. pump.fun-specific: creator and launch
  let pump = null;
  if (curve || mint.endsWith("pump")) {
    pump = { is_pump_fun: true, graduated: curve ? !!curve.complete || pool : pool,
      curve_progress_pct: curve?.real_sol != null && !curve.complete ? Math.min(100, (100 * curve.real_sol) / 85).toFixed(0) : null,
      creator: curve?.creator || null };
    if (pump.creator) {
      const held = await rpc("getTokenAccountsByOwner", [pump.creator, { mint }, { encoding: "jsonParsed" }]).catch(() => null);
      const amt = (held?.value || []).reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
      pump.creator_holds_pct = supply ? +((100 * amt) / supply).toFixed(2) : null;
      if (pump.creator_holds_pct > 10) { score -= 15; add("warn", "Creator holds a lot", `The creator still holds ${pump.creator_holds_pct}% and could sell it.`); }
      else add("info", "Creator's share", `The creator holds ${pump.creator_holds_pct}% now.`);
      try {
        pump.launch = await launchCheck(mint, pump.creator, deadline, curve?.account, opts.maxPages || 4);
        if (!opts.keepBuyers) { delete pump.launch.early_buyers; delete pump.launch.pages_read; }
      } catch (e) { pump.launch = { known: false, reason: "couldn't read the launch right now" }; }
      const L = pump.launch;
      if (L.known) {
        if (L.staged) { score -= 60; add("bad", "Staged launch", `The price was already ${L.price_after_first_second_x}x in the first second. Insiders bought the curve before anyone else could. In our research, half the "100x" coins looked like this.`); }
        else add("good", "Normal launch", `Price was ${L.price_after_first_second_x}x after the first second.`);
        if (L.other_wallets_first_second >= 10) { score -= 15; add("warn", "Bundled first second", `${L.other_wallets_first_second} other wallets bought in the launch second. Often one person using many wallets.`); }
        else add("info", "First-second buyers", `${L.other_wallets_first_second} other wallets bought in the launch second.`);
        if (L.creator_buy_sol >= 10) add("info", "Big creator buy", `The creator bought ${L.creator_buy_sol} SOL at launch.`);
      } else add("info", "Launch not checked", L.reason);
    }
  }

  score = Math.max(0, score);
  const partial = !holdersKnown || (pump && pump.launch && !pump.launch.known);
  const verdict = (score >= 75 ? "Lower risk" : score >= 45 ? "Medium risk" : "High risk") + (partial ? " (partial check)" : "");
  return {
    ok: true, mint, verdict, score, partial,
    supply, decimals: m.decimals, token_program: info.value.owner === TOKEN22 ? "Token-2022" : "SPL Token",
    mint_authority: m.mintAuthority || null, freeze_authority: m.freezeAuthority || null, extensions,
    ...(opts.keepBuyers ? { top_holders: holdersKnown ? holders.slice(0, 10).map((h) => ({ wallet: h.owner, pct: +h.pct.toFixed(2) })) : null, holders_known: holdersKnown, curve_account: curve?.account || null } : {}),
    top_holder_pct: holdersKnown ? +top1.toFixed(2) : null, top10_pct: holdersKnown ? +top10.toFixed(2) : null, pump_fun: pump, checks,
    note: "A risk score from public on-chain data, not a guarantee or financial advice. A coin can pass every check and still go to zero. Stablecoins like USDC keep mint/freeze power on purpose.",
    checked_at: new Date().toISOString(),
  };
}
