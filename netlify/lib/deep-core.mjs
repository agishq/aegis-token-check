// In-depth Solana token check (paid tier). Read-only, public on-chain data, no keys.
// Adds to the free check: top holders, the creator's recent coins and how they ended, the creator's buys/sells
// of this coin, who funded the launch-second buyers (bundles), and whether those snipers still hold.
// Works best with a paid RPC in SOLANA_RPC; the free public node refuses or rate-limits many of these calls.
import { checkToken, rpc, findPda, b58decode, b58 } from "./check-core.mjs";

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS3EPFLSB8n12yh6DA6xAb4";
const DAY = 86400;
const LANES = 3;                                                   // at most 3 calls at once per job: stays under the RPC plan's 10 requests a second

async function pool(items, limit, fn) {               // run fn over items, at most `limit` at a time
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); }
  }));
  return out;
}
const tx = (sig) => rpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }], 2);
const keyOf = (k) => (typeof k === "string" ? k : k.pubkey);

// The creator's latest transactions: coins they made, and their buys/sells of this coin (any exchange).
async function creatorActivity(creator, mint, deadline) {
  const sigs = (await rpc("getSignaturesForAddress", [creator, { limit: 1000 }], 2)).filter((s) => !s.err);
  const recent = sigs.length <= 80 ? sigs : [...sigs.slice(0, 40), ...sigs.slice(-40)];   // newest 40 + oldest 40 (launch, early sells)
  const txs = await pool(recent, LANES, (s) => (Date.now() < deadline ? tx(s.signature) : Promise.resolve(null)));
  const created = [], trades = [];
  let read = 0;
  txs.forEach((t, i) => {
    if (!t?.meta) return;
    read++;
    const time = t.blockTime || recent[i].blockTime;
    const keys = t.transaction.message.accountKeys.map(keyOf);
    const logs = t.meta.logMessages || [];
    const pre = t.meta.preTokenBalances || [], post = t.meta.postTokenBalances || [];
    if (logs.some((l) => l.includes(`Program ${PUMP} invoke`)) && logs.some((l) => l.startsWith("Program log: Instruction: Create"))) {
      const fresh = post.find((b) => !pre.some((p) => p.mint === b.mint) && b.mint !== "So11111111111111111111111111111111111111112");
      if (fresh && !created.some((c) => c.mint === fresh.mint)) created.push({ mint: fresh.mint, time });
    }
    const amt = (arr) => arr.filter((b) => b.owner === creator && b.mint === mint).reduce((s, b) => s + Number(b.uiTokenAmount.uiAmount || 0), 0);
    const dTok = amt(post) - amt(pre);
    const ci = keys.indexOf(creator);
    const dSol = ci >= 0 ? (t.meta.postBalances[ci] - t.meta.preBalances[ci]) / 1e9 : 0;
    if (Math.abs(dTok) > 0) trades.push({ time: time ? new Date(time * 1000).toISOString() : null, side: dTok > 0 ? "buy" : "sell", tokens: Math.abs(dTok), sol: +Math.abs(dSol).toFixed(3) });
  });
  // how did each recent coin end? (pump.fun curve: complete = graduated)
  const pdas = await Promise.all(created.map((c) => findPda([Buffer.from("bonding-curve"), b58decode(c.mint)], PUMP)));
  const accs = pdas.length ? (await rpc("getMultipleAccounts", [pdas, { encoding: "base64" }], 2)).value : [];
  const now = Date.now() / 1000;
  const coins = created.map((c, i) => {
    const d = accs[i] ? Buffer.from(accs[i].data[0], "base64") : null;
    const graduated = d && d.length > 48 ? d[48] === 1 : null;
    const realSol = d && d.length >= 40 ? Number(d.readBigUInt64LE(32)) / 1e9 : null;
    const status = graduated ? "graduated" : c.time && now - c.time > DAY ? "never graduated" : "still on the curve";
    return { mint: c.mint, launched: c.time ? new Date(c.time * 1000).toISOString() : null, status, curve_sol: realSol != null ? +realSol.toFixed(2) : null };
  });
  const oldest = recent.length ? recent[recent.length - 1].blockTime : null;
  return { total_transactions_seen: sigs.length, scanned: read, scanned_since: oldest ? new Date(oldest * 1000).toISOString() : null,
    coins_created: coins, trades_this_coin: trades.reverse() };
}

// Who sent each launch-second buyer its first SOL? Shared funders = likely one person with many wallets.
async function funderOf(wallet) {
  const sigs = await rpc("getSignaturesForAddress", [wallet, { limit: 1000 }], 2);
  if (!sigs.length || sigs.length === 1000) return { wallet, funder: null, reason: sigs.length ? "old or very busy wallet" : "no history" };
  const t = await tx(sigs[sigs.length - 1].signature);
  if (!t?.meta) return { wallet, funder: null, reason: "couldn't read" };
  const keys = t.transaction.message.accountKeys.map(keyOf);
  const wi = keys.indexOf(wallet);
  let best = null, drop = 0;
  keys.forEach((k, i) => {
    const d = t.meta.preBalances[i] - t.meta.postBalances[i];
    if (k !== wallet && d > drop) { drop = d; best = k; }
  });
  const got = wi >= 0 ? t.meta.postBalances[wi] - t.meta.preBalances[wi] : 0;
  return { wallet, funder: got > 0 ? best : null, funded_sol: got > 0 ? +(got / 1e9).toFixed(3) : null,
    first_seen: t.blockTime ? new Date(t.blockTime * 1000).toISOString() : null };
}

async function ataOf(owner, mint, tokenProgram) {
  return findPda([b58decode(owner), b58decode(tokenProgram), b58decode(mint)], ATA_PROGRAM);
}

export async function deepCheck(mintRaw) {
  const start = Date.now(), deadline = start + 9200;
  const mint0 = (mintRaw || "").trim();
  // find the pump.fun creator straight from the curve account so its history can load alongside the basic check
  let early = null;
  try {
    const pda = await findPda([Buffer.from("bonding-curve"), b58decode(mint0)], PUMP);
    const acc = (await rpc("getAccountInfo", [pda, { encoding: "base64" }], 2))?.value;
    const d = acc && acc.owner === PUMP ? Buffer.from(acc.data[0], "base64") : null;
    if (d && d.length >= 81) { const cr = b58(d.subarray(49, 81)); early = creatorActivity(cr, mint0, deadline - 1500).then((r) => ({ cr, r }), () => ({ cr, r: { error: "couldn't read the creator's history right now" } })); }
  } catch {}
  const base = await checkToken(mintRaw, { deadlineMs: 6500, maxPages: 20, keepBuyers: true });
  if (!base.ok) return base;
  const mint = base.mint, add = (level, title, detail) => base.checks.push({ level, title, detail, deep: true });
  let score = base.score;
  const creator = base.pump_fun?.creator;
  const L = base.pump_fun?.launch;
  const buyers = (L?.early_buyers || []).sort((a, b) => b.sol - a.sol).slice(0, 15);
  const tokenProgram = base.token_program === "Token-2022" ? TOKEN22 : TOKEN;

  const [act, funders, holds] = await Promise.all([
    !creator ? null : early ? early.then((e) => (e.cr === creator ? e.r : creatorActivity(creator, mint, deadline - 1000)))
      : creatorActivity(creator, mint, deadline - 1000).catch(() => ({ error: "couldn't read the creator's history right now" })),
    pool(buyers, LANES, (b) => (Date.now() < deadline - 800 ? funderOf(b.wallet) : Promise.resolve(null))),
    (async () => {
      if (!buyers.length) return [];
      const atas = await Promise.all(buyers.map((b) => ataOf(b.wallet, mint, tokenProgram)));
      const accs = (await rpc("getMultipleAccounts", [atas, { encoding: "jsonParsed" }], 2)).value;
      return accs.map((a) => Number(a?.data?.parsed?.info?.tokenAmount?.uiAmount || 0));
    })().catch(() => null),
  ]);

  // creator history
  if (act && !act.error) {
    const made = act.coins_created, grads = made.filter((c) => c.status === "graduated").length;
    const dead = made.filter((c) => c.status === "never graduated").length;
    if (made.length >= 5 && grads === 0) { score -= 20; add("bad", "Serial launcher", `In their last ${act.scanned} transactions the creator launched ${made.length} pump.fun coins; ${dead} never graduated and none did.`); }
    else if (made.length > 1) add("info", "Creator's other coins", `Creator launched ${made.length} pump.fun coins recently: ${grads} graduated, ${dead} never did.`);
    else add("info", "Creator's other coins", `No other recent pump.fun launches found in their last ${act.scanned} transactions.`);
    const sells = act.trades_this_coin.filter((t) => t.side === "sell");
    if (sells.length) {
      const sol = sells.reduce((s, t) => s + t.sol, 0);
      add("warn", "Creator has sold", `The creator sold ${sells.length} time(s) for about ${sol.toFixed(2)} SOL, first on ${sells[0].time?.slice(0, 16).replace("T", " ")} UTC.`);
    } else if (act.total_transactions_seen <= 80 && act.scanned === act.total_transactions_seen) add("good", "Creator hasn't sold", "No sells of this coin by the creator in their transaction history.");
    else add("info", "Creator sells", `No creator sells in the ${act.scanned} transactions read (of ${act.total_transactions_seen}${act.total_transactions_seen >= 1000 ? "+" : ""}; older ones not read).`);
  } else if (creator) add("info", "Creator history not checked", act?.error || "Not enough time.");

  // bundles
  const fr = (funders || []).filter(Boolean);
  const byFunder = new Map();
  for (const f of fr) if (f.funder) byFunder.set(f.funder, [...(byFunder.get(f.funder) || []), f.wallet]);
  const clusters = [...byFunder].filter(([, w]) => w.length >= 2).map(([funder, wallets]) => ({ funder, wallets, funder_is_creator: funder === creator }));
  const byCreator = fr.filter((f) => f.funder && f.funder === creator).length;
  if (byCreator) { score -= 30; add("bad", "Creator funded early buyers", `${byCreator} of the launch-second buyers got their first SOL from the creator's wallet.`); }
  const biggest = clusters.reduce((m, c) => Math.max(m, c.wallets.length), 0);
  if (biggest >= 3) { score -= 20; add("bad", "Bundled wallets", `${biggest} launch-second buyers were funded by the same wallet. Usually one person (an exchange can also fund many wallets).`); }
  else if (biggest === 2) add("warn", "Two linked buyers", "Two launch-second buyers were funded by the same wallet.");
  else if (fr.length) add("good", "No shared funders", `Checked ${fr.length} launch-second buyers; none shared a funding wallet.`);

  // snipers still holding
  let sniperPct = null;
  if (holds && buyers.length && base.supply) {
    const held = holds.reduce((s, x) => s + x, 0);
    sniperPct = +((100 * held) / base.supply).toFixed(2);
    const still = holds.filter((x) => x > 0).length;
    if (sniperPct > 10) { score -= 15; add("warn", "Snipers still hold a lot", `${still} of ${buyers.length} launch-second buyers still hold ${sniperPct}% of supply and could sell.`); }
    else add("info", "Snipers", `${still} of ${buyers.length} launch-second buyers still hold, ${sniperPct}% of supply together.`);
  }

  score = Math.max(0, score);
  const partial = base.partial || !!act?.error;
  return {
    ...base, tier: "in-depth", score, partial,
    verdict: (score >= 75 ? "Lower risk" : score >= 45 ? "Medium risk" : "High risk") + (partial ? " (partial check)" : ""),
    creator_history: act, launch_buyers: buyers.map((b, i) => ({ ...b, funder: fr.find((f) => f?.wallet === b.wallet)?.funder || null,
      still_holds: holds ? holds[i] : null })), bundles: clusters, snipers_hold_pct: sniperPct,
    took_ms: Date.now() - start,
  };
}
