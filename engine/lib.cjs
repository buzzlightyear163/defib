// DEFIB engine library. Shared by defib.cjs (the live monitor) and
// selftest.cjs (simulation against mainnet, nothing signed or sent).
//
// The idea: $DEFIB's creator fees charge the engine wallet. The engine reads
// every trade. When real buyers go quiet (flatline) or the price drops a step
// from its last top, it fires one shock: a buy of $DEFIB for exactly N tokens
// and a burn of exactly those N tokens, in the same transaction. It never sells.

const fs = require("node:fs");
const path = require("node:path");
const BN = require("bn.js");
const { Connection, PublicKey, VersionedTransaction, TransactionMessage, ComputeBudgetProgram } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, createBurnCheckedInstruction } = require("@solana/spl-token");
const { OnlinePumpSdk, PUMP_SDK, getBuyTokenAmountFromSolAmount, canonicalPumpPoolPda } = require("@pump-fun/pump-sdk");
const { OnlinePumpAmmSdk, PUMP_AMM_SDK } = require("@pump-fun/pump-swap-sdk");

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
const RULES = CONFIG.rules;
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const DATAPI = "https://datapi.jup.ag/v1";
const RPC = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
const LAMPORTS = 1e9;
const DECIMALS = 6;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, opts = {}, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { accept: "application/json", "user-agent": "defib-engine", ...(opts.headers || {}) }, signal: AbortSignal.timeout(8000) });
      if (r.status === 429) { last = new Error("429"); await sleep(1500 * (i + 1)); continue }
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 120)}`);
      return await r.json();
    } catch (e) { last = e; await sleep(600) }
  }
  throw last || new Error("fetch failed");
}

function sdk(conn) {
  return { conn, pump: new OnlinePumpSdk(conn), amm: new OnlinePumpAmmSdk(conn) };
}

/* ---------- 1. the trade feed ---------- */
// Jupiter's public trade feed for one coin: type, size in SOL, trader, MEV and
// bundler tags. Same source the site reads, so the site and the engine agree.
// Returns new trades oldest-first, plus the newest action id to continue from.
async function feed(mint, sinceAction) {
  const out = [];
  let q = "", newest = null;
  for (let page = 0; page < 6; page++) {
    const r = await getJSON(`${DATAPI}/txs/${mint}?dir=desc&limit=100${q}`, {}, 2);
    const txs = r.txs || [];
    if (!newest && txs[0]) newest = txs[0].actionId;
    let reached = false;
    for (const t of txs) {
      if (sinceAction && BigInt(t.actionId) <= BigInt(sinceAction)) { reached = true; break }
      out.push(t);
    }
    if (reached || !sinceAction || !r.next || !txs.length) break;
    q = `&offset=${r.next}&offsetTs=${encodeURIComponent(txs[txs.length - 1].timestamp)}`;
  }
  return { trades: out.reverse(), newest: newest || sinceAction };
}

// A real buy: a buy of at least minRealBuySol, not MEV, not a bundle, not a bot
// that trades more than botTradesPerHour times an hour, and not the engine itself.
function isRealBuy(t, wallet, counts) {
  if (t.type !== "buy") return false;
  if (t.traderAddress === wallet) return false;
  if (t.isMev) return false;
  if ((t.holderTags || []).includes("bundler")) return false;
  if ((t.nativeVolume || 0) < RULES.minRealBuySol) return false;
  if ((counts.get(t.traderAddress) || 0) >= RULES.botTradesPerHour) return false;
  return true;
}

/* ---------- 2. the market, read on-chain ---------- */
// Price in SOL per token, the pool's SOL (what the arm level and the shock cap
// are measured against), and the phase: on the curve or on PumpSwap.
async function market(s, mint) {
  const bc = await s.pump.fetchBondingCurve(mint);
  const quoteMint = bc.quoteMint && !bc.quoteMint.equals(PublicKey.default) ? bc.quoteMint : WSOL;
  if (!quoteMint.equals(WSOL)) return { phase: bc.complete ? "amm" : "curve", notSol: quoteMint.toBase58() };
  if (!bc.complete) {
    const vq = bc.virtualQuoteReserves.toNumber() / LAMPORTS, vt = bc.virtualTokenReserves.toNumber() / 10 ** DECIMALS;
    return { phase: "curve", price: vq / vt, poolSol: vq, creator: bc.creator, bc };
  }
  const poolKey = canonicalPumpPoolPda(mint);
  const info = await s.conn.getAccountInfo(poolKey);
  if (!info) throw new Error("curve complete but no PumpSwap pool yet");
  const pool = PUMP_AMM_SDK.decodePool(info);
  // raw token-account amounts (u64 at byte 64, same layout for Token and Token-2022)
  const [b, q] = await s.conn.getMultipleAccountsInfo([pool.poolBaseTokenAccount, pool.poolQuoteTokenAccount], "confirmed");
  if (!b || !q) throw new Error("pool vaults not found");
  const base = Number(b.data.readBigUInt64LE(64)) / 10 ** DECIMALS, quote = Number(q.data.readBigUInt64LE(64)) / LAMPORTS;
  return { phase: "amm", price: quote / base, poolSol: quote, creator: pool.coinCreator, poolKey, pool };
}

/* ---------- 3. the charge ---------- */
async function claimableLamports(s, creator) {
  try { return (await s.pump.getCreatorVaultBalanceBothPrograms(creator)).toNumber() } catch (e) { return 0 }
}

// Same claim pump.fun's own button does: sweep the curve's and the pool's
// creator vaults, then collect into the creator wallet (the engine wallet).
async function claimIxs(s, wallet, mint) {
  const ixs = [];
  const bc = await s.pump.fetchBondingCurve(mint);
  ixs.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: wallet, mint, creator: bc.creator, quoteMint: WSOL, quoteTokenProgram: TOKEN_PROGRAM_ID }));
  if (bc.complete) {
    const info = await s.conn.getAccountInfo(canonicalPumpPoolPda(mint));
    if (info) {
      const pool = PUMP_AMM_SDK.decodePool(info);
      ixs.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: wallet, mint, coinCreator: pool.coinCreator, quoteMint: WSOL, quoteTokenProgram: TOKEN_PROGRAM_ID }));
    }
  }
  ixs.push(...await s.pump.collectCoinCreatorFeeInstructions(wallet, wallet));
  return ixs;
}

/* ---------- 4. the shock: buy exactly N tokens, burn exactly N tokens ---------- */
// Exact-out buys on both venues, so the burn amount is known when the
// transaction is built and nothing is left in the wallet afterwards.
async function shockIxs(s, user, mint, budgetLamports, phase) {
  const slip = CONFIG.slippagePct;
  const spend = Math.floor(budgetLamports / (1 + slip / 100)); // worst case stays inside the budget
  let ixs, tokens;
  if (phase === "curve") {
    const [global, feeConfig, st] = await Promise.all([
      s.pump.fetchGlobal(), s.pump.fetchFeeConfig().catch(() => null), s.pump.fetchBuyState(mint, user, TOKEN_2022_PROGRAM_ID)
    ]);
    tokens = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount: new BN(spend), quoteMint: WSOL });
    tokens = tokens.muln(99).divn(100); // 1% margin for trades landing first
    ixs = await PUMP_SDK.buyInstructions({ global, bondingCurveAccountInfo: st.bondingCurveAccountInfo, bondingCurve: st.bondingCurve, associatedUserAccountInfo: st.associatedUserAccountInfo, mint, user, amount: tokens, solAmount: new BN(spend), slippage: slip, tokenProgram: TOKEN_2022_PROGRAM_ID });
  } else {
    const st = await s.amm.swapSolanaState(canonicalPumpPoolPda(mint), user);
    // constant product with the pool's vault balances and a fee allowance;
    // vault balances include waiting fees, so this can only under-estimate tokens
    const B = BigInt(st.poolBaseAmount.toString()), Q = BigInt(st.poolQuoteAmount.toString());
    const qIn = BigInt(Math.floor(spend * (1 - 0.0125)));
    let out = B * qIn / (Q + qIn);
    out = out * 99n / 100n;
    tokens = new BN(out.toString());
    ixs = await PUMP_AMM_SDK.buyInstructions(st, tokens, new BN(budgetLamports));
  }
  if (tokens.lten(0)) throw new Error("shock too small for one token");
  const ata = getAssociatedTokenAddressSync(mint, user, true, TOKEN_2022_PROGRAM_ID);
  ixs.push(createBurnCheckedInstruction(ata, mint, user, BigInt(tokens.toString()), DECIMALS, [], TOKEN_2022_PROGRAM_ID));
  return { ixs, tokens: BigInt(tokens.toString()), spend };
}

function buildTx(payer, blockhash, ixs, cu = 300000, microLamports = 200000) {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports }), ...ixs] }).compileToV0Message();
  return new VersionedTransaction(msg);
}

async function send(conn, kp, ixs, cu) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = buildTx(kp.publicKey, blockhash, ixs, cu); tx.sign([kp]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error("tx failed " + JSON.stringify(res.value.err) + " " + sig);
  return sig;
}

async function simulate(conn, payer, ixs, cu) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  return (await conn.simulateTransaction(buildTx(payer, blockhash, ixs, cu), { sigVerify: false, replaceRecentBlockhash: true })).value;
}

module.exports = { CONFIG, RULES, WSOL, DATAPI, RPC, LAMPORTS, DECIMALS, log, sleep, getJSON, sdk, feed, isRealBuy, market, claimableLamports, claimIxs, shockIxs, send, simulate, Connection, PublicKey };
