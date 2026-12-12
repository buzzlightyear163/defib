// DEFIB engine: the live monitor. Runs for CONFIG.runMinutes, then exits so the
// workflow can start the next run. State is written to argv[2] and published to
// the `data` branch, where the site reads it.
//
// Env: DEFIB_KEY (engine wallet secret key, base58 or JSON array; without it the
//      engine only watches and never fires), RPC_URL (optional, e.g. Helius),
//      PUSH_URL (git URL with a token, set by the workflow), DRY_RUN=1 (never fires)

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58").default || require("bs58");
const { CONFIG, RULES, RPC, LAMPORTS, log, sleep, sdk, feed, isRealBuy, market, claimableLamports, claimIxs, shockIxs, send, Connection, PublicKey } = require("./lib.cjs");

const STATE_PATH = path.resolve(process.argv[2] || "state.json");
const STATE_DIR = path.dirname(STATE_PATH);
const SUPPLY = 1e9; // pump.fun mints 1,000,000,000 tokens
const now = () => Date.now();
const iso = t => new Date(t).toISOString();

function loadState() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) } catch (e) { }
  return { version: 1, shocks: [], claims: [], totals: { shocks: 0, solBought: 0, tokensBurned: 0, feesClaimedSol: 0 }, ...s };
}

function publish(state) {
  state.updated = iso(now());
  if (state.run) state.run.notes = state.run.notes.slice(-30);
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
  if (!process.env.PUSH_URL) return;
  try { execFileSync("bash", [path.join(__dirname, "publish.sh"), STATE_DIR], { stdio: "ignore", timeout: 30000 }) } catch (e) { log("publish failed", e.message.slice(0, 80)) }
}

(async () => {
  const state = loadState();
  const started = now();
  state.mint = CONFIG.mint || null;
  state.wallet = CONFIG.wallet || null;
  state.rules = RULES;
  state.run = { startedAt: iso(started), endsAt: iso(started + CONFIG.runMinutes * 60e3), rpc: RPC.includes("helius") ? "helius" : RPC.replace(/^https:\/\//, "").split("/")[0], notes: [] };

  if (!CONFIG.mint) {
    state.status = "standby";
    state.run.notes.push("no mint in engine/config.json yet");
    publish(state);
    log("standby: no mint configured");
    return;
  }
  fs.writeFileSync(path.join(STATE_DIR, ".chain"), "1"); // tells the workflow to start the next run

  const mint = new PublicKey(CONFIG.mint);
  const conn = new Connection(RPC, "confirmed");
  const s = sdk(conn);

  let kp = null;
  const key = process.env.DEFIB_KEY;
  if (key && process.env.DRY_RUN !== "1") {
    kp = Keypair.fromSecretKey(key.trim().startsWith("[") ? Uint8Array.from(JSON.parse(key)) : bs58.decode(key.trim()));
    if (CONFIG.wallet && kp.publicKey.toBase58() !== CONFIG.wallet) throw new Error("DEFIB_KEY does not match config.wallet");
  } else {
    state.run.notes.push(process.env.DRY_RUN === "1" ? "dry run: watches, never fires" : "no DEFIB_KEY secret: watches, never fires");
  }
  const wallet = CONFIG.wallet || (kp && kp.publicKey.toBase58());
  state.wallet = wallet || null;
  // Without a key the run stays short, so a DEFIB_KEY secret added later is picked up
  // by the next run within about 20 minutes instead of after a full 5 h 40 min run.
  const runMinutes = kp ? CONFIG.runMinutes : Math.min(CONFIG.runMinutes, 20);
  state.run.endsAt = iso(started + runMinutes * 60e3);

  // rolling hour of trade counts per wallet (bot filter)
  const seen = []; const counts = new Map();
  const count = (w, ts) => { seen.push([ts, w]); counts.set(w, (counts.get(w) || 0) + 1) };
  const expire = () => { const cut = now() - 3600e3; while (seen.length && seen[0][0] < cut) { const [, w] = seen.shift(); counts.set(w, counts.get(w) - 1) } };

  let cursor = null, lastFeedOk = 0, lastRealBuyAt = Math.max(Date.parse(state.lastRealBuyAt || 0) || 0, started);
  let lastShockAt = Date.parse(state.lastShockAt || 0) || 0, lastTryAt = 0, lastClaimAt = Date.parse(state.lastClaimAt || 0) || 0;
  let m = null, top = state.top || null, walletLamports = 0, claimable = 0, tick = 0, lastPublish = 0, dirty = true;

  // seed the feed with the latest trades so the bot filter starts warm
  try {
    const f = await feed(CONFIG.mint, null);
    for (const t of f.trades) count(t.traderAddress, Date.parse(t.timestamp));
    cursor = f.newest; lastFeedOk = now();
  } catch (e) { log("feed seed failed", e.message) }

  const end = started + runMinutes * 60e3;
  while (now() < end) {
    const t0 = now(); tick++;
    try {
      /* trades */
      try {
        const f = await feed(CONFIG.mint, cursor);
        cursor = f.newest; lastFeedOk = now();
        for (const t of f.trades) {
          const ts = Date.parse(t.timestamp);
          if (isRealBuy(t, wallet, counts)) { if (ts > lastRealBuyAt) { lastRealBuyAt = ts; dirty = true } }
          count(t.traderAddress, ts);
        }
        expire();
      } catch (e) { if (tick % 15 === 0) log("feed", e.message.slice(0, 80)) }
      const feedOk = now() - lastFeedOk < 20e3;

      /* market */
      if (tick % 2 === 1 || !m) {
        try {
          const mk = await market(s, mint);
          if (mk.notSol) throw new Error("DEFIB must be SOL-paired, this mint is quoted in " + mk.notSol);
          m = mk;
          if (!top || m.price > top) top = m.price;
        } catch (e) { if (tick % 15 === 1) log("market", e.message.slice(0, 80)) }
      }
      if (!m) {
        if (now() - lastPublish >= 60e3) { state.status = "waiting"; state.phase = null; publish(state); lastPublish = now() }
        await sleep(CONFIG.pollMs); continue;
      }

      /* charge */
      if (tick % 5 === 1 && wallet) {
        walletLamports = await conn.getBalance(new PublicKey(wallet), "confirmed").catch(() => walletLamports);
        claimable = await claimableLamports(s, m.creator);
      }
      const reserve = CONFIG.reserveSol * LAMPORTS;
      const free = Math.max(0, walletLamports - reserve);
      const armL = Math.max(RULES.minArmSol, m.poolSol * RULES.armPctOfPool / 100) * LAMPORTS;
      const capL = m.poolSol * RULES.maxShockPctOfPool / 100 * LAMPORTS;
      const quietMs = now() - Math.max(lastRealBuyAt, lastShockAt);
      const fromTop = top ? (1 - m.price / top) * 100 : 0;

      /* claim: on a timer, or right away when the claim is what stands between us and armed */
      const claimDue = claimable >= CONFIG.minClaimSol * LAMPORTS && (now() - lastClaimAt >= CONFIG.claimEverySec * 1e3 || (free < armL && free + claimable >= armL));
      if (kp && claimDue && now() - lastTryAt > 15e3) {
        try {
          const before = walletLamports;
          const sig = await send(conn, kp, await claimIxs(s, kp.publicKey, mint), 200000);
          walletLamports = await conn.getBalance(kp.publicKey, "confirmed");
          const got = Math.max(0, walletLamports - before) / LAMPORTS;
          lastClaimAt = now(); claimable = 0;
          state.claims.push({ at: iso(lastClaimAt), sol: +got.toFixed(6), tx: sig }); state.claims = state.claims.slice(-200);
          state.totals.feesClaimedSol = +(state.totals.feesClaimedSol + got).toFixed(6);
          log(`claimed ${got.toFixed(4)} SOL`, sig); dirty = true;
        } catch (e) { lastTryAt = now(); state.run.notes.push("claim: " + e.message.slice(0, 140)); log("claim failed", e.message) }
        continue;
      }

      /* fire */
      const armed = free >= armL;
      const cooled = now() - lastShockAt >= RULES.cooldownSec * 1e3 && now() - lastTryAt > 15e3;
      let why = null;
      if (armed && cooled) {
        if (feedOk && quietMs >= RULES.flatlineSec * 1e3) why = "flatline";
        else if (fromTop >= RULES.stepPct) why = "step";
      }
      if (why && kp) {
        state.status = "firing"; state.firingSince = iso(now()); publish(state);
        const budget = Math.floor(Math.min(free, capL));
        const priceBefore = m.price, quietS = Math.round(quietMs / 1000), dropPct = +fromTop.toFixed(2);
        try {
          const { ixs, tokens } = await shockIxs(s, kp.publicKey, mint, budget, m.phase);
          const sig = await send(conn, kp, ixs, m.phase === "curve" ? 220000 : 320000);
          const tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
          const spent = tx ? (tx.meta.preBalances[0] - tx.meta.postBalances[0] - tx.meta.fee) / LAMPORTS : budget / LAMPORTS;
          lastShockAt = now();
          m = await market(s, mint).catch(() => m);
          top = m.price;
          const burned = Number(tokens) / 1e6;
          const shock = { n: state.totals.shocks + 1, at: iso(lastShockAt), why, phase: m.phase, sol: +spent.toFixed(6), burned: +burned.toFixed(2), priceBefore, priceAfter: m.price, move: +((m.price / priceBefore - 1) * 100).toFixed(2), quietS, dropPct, tx: sig };
          state.shocks.push(shock); state.shocks = state.shocks.slice(-500);
          state.totals.shocks++; state.totals.solBought = +(state.totals.solBought + spent).toFixed(6); state.totals.tokensBurned = +(state.totals.tokensBurned + burned).toFixed(2);
          state.totals.burnedPct = +(state.totals.tokensBurned / SUPPLY * 100).toFixed(4);
          walletLamports = await conn.getBalance(kp.publicKey, "confirmed").catch(() => walletLamports);
          log(`SHOCK ${shock.n} (${why}): ${spent.toFixed(4)} SOL -> ${burned.toFixed(0)} DEFIB burned`, sig);
        } catch (e) {
          lastTryAt = now();
          state.run.notes.push(`shock (${why}): ` + e.message.slice(0, 160)); state.run.notes = state.run.notes.slice(-30);
          log("shock failed", e.message);
        }
        dirty = true;
      }

      /* status for the site */
      state.status = !kp ? "watching" : armed ? "armed" : "charging";
      state.phase = m.phase; state.price = m.price; state.poolSol = +m.poolSol.toFixed(4); state.top = top; state.fromTopPct = +fromTop.toFixed(2);
      state.lastRealBuyAt = iso(lastRealBuyAt); state.lastShockAt = lastShockAt ? iso(lastShockAt) : null; state.lastClaimAt = lastClaimAt ? iso(lastClaimAt) : null;
      state.feedOk = feedOk; state.quietS = Math.round(quietMs / 1000);
      state.charge = { walletSol: +(walletLamports / LAMPORTS).toFixed(6), freeSol: +(free / LAMPORTS).toFixed(6), claimableSol: +(claimable / LAMPORTS).toFixed(6), armSol: +(armL / LAMPORTS).toFixed(4), maxShockSol: +(capL / LAMPORTS).toFixed(4) };
      if (dirty || now() - lastPublish >= CONFIG.publishEverySec * 1e3) { publish(state); lastPublish = now(); dirty = false }
    } catch (e) { log("tick", e.message.slice(0, 140)) }
    await sleep(Math.max(200, CONFIG.pollMs - (now() - t0)));
  }
  publish(state);
  log("run done");
})().catch(e => { console.error(e); process.exit(1) });
