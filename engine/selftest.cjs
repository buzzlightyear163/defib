// Self-test: runs the engine's moves against mainnet without signing or sending
// anything, on real pump.fun coins created with create_v2 (Token-2022):
//  1. the trade feed and the real-buy filter, on a live coin
//  2. the market read, on the curve and on PumpSwap
//  3. the creator-fee claim, built for a real SOL-paired coin's creator
//  4. a shock on the curve: buy exactly N tokens + burn N, one transaction
//  5. a shock on PumpSwap after migration: same, one transaction
// Writes the result to argv[2].

const fs = require("node:fs");
const { SystemProgram } = require("@solana/web3.js");
const { TOKEN_2022_PROGRAM_ID } = require("@solana/spl-token");
const { RPC, LAMPORTS, getJSON, sdk, feed, isRealBuy, market, claimIxs, claimableLamports, shockIxs, simulate, Connection, PublicKey } = require("./lib.cjs");

const OUT = process.argv[2] || "selftest.json";
const JUP = "https://lite-api.jup.ag";
const GRADUATED_DEFAULT = "3yEaiiDXzAsvSkEpoksMH6UPMhoMym1bwDTfqyd4pump"; // a create_v2 coin on PumpSwap
const BUDGET = 0.05 * LAMPORTS;

const pick = logs => (logs || []).filter(l => /Instruction:|failed|error|exceeded/i.test(l)).map(l => l.replace("Program log: Instruction: ", "")).slice(0, 24);

async function payerFor(conn, mint, min) {
  // a wallet that traded this coin lately and holds enough SOL to pay for the simulated buy
  const r = await getJSON(`https://datapi.jup.ag/v1/txs/${mint}?dir=desc&limit=100`);
  const tried = new Set();
  for (const t of r.txs || []) {
    if (tried.has(t.traderAddress) || tried.size > 25) continue;
    tried.add(t.traderAddress);
    const pk = new PublicKey(t.traderAddress);
    const acc = await conn.getAccountInfo(pk).catch(() => null);
    if (acc && acc.owner.equals(SystemProgram.programId) && acc.lamports > min) return pk;
  }
  return null;
}

async function shockTest(s, mint, phaseWanted) {
  const m = await market(s, mint);
  if (m.notSol) return { ok: null, skipped: `not SOL-paired (${m.notSol.slice(0, 6)}…)` };
  if (m.phase !== phaseWanted) return { ok: null, skipped: `coin is on ${m.phase}` };
  const payer = await payerFor(s.conn, mint.toBase58(), BUDGET + 0.1 * LAMPORTS);
  if (!payer) return { ok: null, skipped: "no funded trader to simulate with" };
  const { ixs, tokens, spend } = await shockIxs(s, payer, mint, BUDGET, m.phase);
  const sim = await simulate(s.conn, payer, ixs, m.phase === "curve" ? 220000 : 320000);
  const logs = pick(sim.logs);
  return {
    ok: !sim.err && logs.some(l => /^Buy/.test(l)) && logs.some(l => /BurnChecked/.test(l)),
    err: sim.err, phase: m.phase, mint: mint.toBase58(), payer: payer.toBase58(),
    budgetSol: BUDGET / LAMPORTS, spendSol: spend / LAMPORTS, tokensBoughtAndBurned: Number(tokens) / 1e6,
    priceSol: m.price, poolSol: +m.poolSol.toFixed(3), units: sim.unitsConsumed, logs
  };
}

(async () => {
  const conn = new Connection(RPC, "confirmed");
  const s = sdk(conn);
  const out = { at: new Date().toISOString(), rpc: RPC.includes("helius") ? "helius" : RPC };

  // candidates: trending pump.fun coins made with create_v2 (Token-2022)
  let list = [];
  for (const u of [`${JUP}/tokens/v2/toptrending/5m?limit=100`, `${JUP}/tokens/v2/toptrending/1h?limit=100`, `${JUP}/tokens/v2/recent`]) {
    try { list = list.concat(await getJSON(u)) } catch (e) { }
  }
  const t22 = [...new Map(list.filter(t => t.id.endsWith("pump") && t.tokenProgram === TOKEN_2022_PROGRAM_ID.toBase58()).map(t => [t.id, t])).values()];
  const busy = t => (t.stats5m?.numBuys || 0) + (t.stats1h?.numTraders || 0);
  const onCurve = t22.filter(t => t.launchpad === "pump.fun" && !t.graduatedPool).sort((a, b) => busy(b) - busy(a));
  const graduated = [GRADUATED_DEFAULT, ...t22.filter(t => t.graduatedPool).sort((a, b) => busy(b) - busy(a)).map(t => t.id)];
  out.candidates = { token2022: t22.length, onCurve: onCurve.length, graduated: graduated.length - 1 };

  // 1. feed + filter
  try {
    const mint = graduated[0];
    const f = await feed(mint, null);
    const counts = new Map(); for (const t of f.trades) counts.set(t.traderAddress, (counts.get(t.traderAddress) || 0) + 1);
    const real = f.trades.filter(t => isRealBuy(t, "-", counts));
    out.feed = { ok: f.trades.length > 0, mint, trades: f.trades.length, realBuys: real.length, newestAt: f.trades.at(-1)?.timestamp };
  } catch (e) { out.feed = { ok: false, error: e.message } }

  // 2 + 4. the curve
  out.curve = { ok: null, skipped: "no Token-2022 coin on the curve in the trending lists" };
  for (const t of onCurve.slice(0, 8)) {
    try {
      const r = await shockTest(s, new PublicKey(t.id), "curve");
      if (r.ok === null) continue;
      out.curve = { coin: t.symbol, ...r };
      if (r.ok) break;
    } catch (e) { out.curve = { ok: false, coin: t.symbol, error: e.message } }
  }

  // 2 + 5. PumpSwap
  out.pumpswap = { ok: null, skipped: "no graduated Token-2022 coin" };
  for (const id of graduated.slice(0, 5)) {
    try {
      const r = await shockTest(s, new PublicKey(id), "amm");
      if (r.ok === null) continue;
      out.pumpswap = { coin: id === GRADUATED_DEFAULT ? "BEAT" : id, ...r };
      if (r.ok) break;
    } catch (e) { out.pumpswap = { ok: false, coin: id, error: e.message } }
  }

  // 3. claim, for a creator who is a plain wallet with fees waiting (the engine wallet will be one)
  out.claim = { ok: null, skipped: "no plain-wallet creator with fees waiting" };
  for (const t of [...onCurve.slice(0, 15), ...t22.filter(t => t.graduatedPool).slice(0, 15)]) {
    try {
      const mint = new PublicKey(t.id);
      const bc = await s.pump.fetchBondingCurve(mint);
      const acc = await conn.getAccountInfo(bc.creator);
      if (!acc || !acc.owner.equals(SystemProgram.programId) || acc.lamports < 0.01 * LAMPORTS) continue;
      const waiting = await claimableLamports(s, bc.creator);
      if (waiting < 0.001 * LAMPORTS) continue;
      const sim = await simulate(conn, bc.creator, await claimIxs(s, bc.creator, mint), 200000);
      out.claim = { ok: !sim.err, err: sim.err, coin: t.symbol, graduated: bc.complete, creator: bc.creator.toBase58(), waitingSol: waiting / LAMPORTS, units: sim.unitsConsumed, logs: pick(sim.logs) };
      if (!sim.err) break;
    } catch (e) { out.claim = { ok: false, coin: t.symbol, error: e.message } }
  }

  out.ok = [out.feed, out.curve, out.pumpswap, out.claim].every(x => x.ok !== false);
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
})();
