// LongTail Scout — server
// Node 22 + Express. Proxies ALL CoinGecko calls server-side (the browser
// never talks to CoinGecko directly), with a 60s cache and polite throttling
// for the free demo API. No API key is required to run.
// If COINGECKO_API_KEY is set in .env, the Pro base URL + header are used
// and key-gated endpoints (token info, token price, top pools, OHLCV) enrich
// the memo. The key NEVER leaves the server.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

// ---------- tiny .env loader (no dependency) ----------
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();

const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.COINGECKO_API_KEY || '').trim();
const MODE = API_KEY ? 'pro' : 'demo';
const CG_BASE = API_KEY
  ? 'https://pro-api.coingecko.com/api/v3'
  : 'https://api.coingecko.com/api/v3';
const SOLANA_RPC_PRIMARY = (process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com').trim();

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '64kb' }));

// ---------- upstream fetch: 60s cache + throttle + stale-on-429 ----------
const CACHE_TTL_MS = 60_000;
const cache = new Map(); // url -> { at, status, body }
let lastCgCallAt = 0;
const CG_MIN_GAP_MS = MODE === 'pro' ? 300 : 2000; // free demo API is ~5-15 calls/min

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Attach cache metadata WITHOUT breaking arrays: object spread on an array
// turns it into a plain object (Array.isArray fails) — so arrays get a copy
// with extra properties instead.
function withMeta(body, cached, status, stale = false) {
  if (Array.isArray(body)) {
    const out = [...body];
    out._cached = cached; out._status = status; if (stale) out._stale = true;
    return out;
  }
  return { ...body, _cached: cached, _status: status, ...(stale ? { _stale: true } : {}) };
}

async function cgFetch(endpoint, { force = false } = {}) {
  const url = CG_BASE + endpoint;
  const now = Date.now();
  const hit = cache.get(url);
  if (!force && hit && now - hit.at < CACHE_TTL_MS) {
    return withMeta(hit.body, true, hit.status);
  }
  // polite throttle between upstream calls
  const gap = Date.now() - lastCgCallAt;
  if (gap < CG_MIN_GAP_MS) await sleep(CG_MIN_GAP_MS - gap);
  lastCgCallAt = Date.now();
  const headers = { Accept: 'application/json', 'User-Agent': 'LongTail-Scout/1.0' };
  if (API_KEY) headers['x-cg-pro-api-key'] = API_KEY;
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    if (hit) return withMeta(hit.body, true, hit.status, true);
    throw new Error(`Network error reaching CoinGecko (${endpoint}): ${e.message}`);
  }
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  if (res.status === 429) {
    // one retry after a pause; otherwise serve stale cache if we have it
    await sleep(6000);
    lastCgCallAt = Date.now();
    try {
      const res2 = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      const text2 = await res2.text();
      let body2; try { body2 = JSON.parse(text2); } catch { body2 = { raw: text2.slice(0, 500) }; }
      if (res2.ok) {
        cache.set(url, { at: Date.now(), status: res2.status, body: body2 });
        return withMeta(body2, false, res2.status);
      }
      if (hit) return withMeta(hit.body, true, hit.status, true);
      const err = new Error(`CoinGecko rate limit (429) on ${endpoint}. Please wait a minute and retry.`);
      err.status = 429; err.endpoint = endpoint; throw err;
    } catch (e) {
      if (e.status === 429) throw e;
      if (hit) return withMeta(hit.body, true, hit.status, true);
      throw e;
    }
  }
  if (!res.ok) {
    const err = new Error(
      body?.status?.error_message
        ? `CoinGecko ${res.status} on ${endpoint}: ${body.status.error_message}`
        : `CoinGecko ${res.status} on ${endpoint}`
    );
    err.status = res.status; err.endpoint = endpoint; err.body = body;
    throw err;
  }
  cache.set(url, { at: Date.now(), status: res.status, body });
  return withMeta(body, false, res.status);
}

// ---------- Solana public RPC (free, no key) ----------
// Public RPCs rate-limit getTokenLargestAccounts aggressively, so calls fall
// through a small list of free endpoints before giving up (never fatal).
const SOLANA_RPCS = [...new Set([
  SOLANA_RPC_PRIMARY,
  'https://solana-rpc.publicnode.com',
  'https://rpc.ankr.com/solana',
  'https://api.mainnet-beta.solana.com',
])];
async function solRpc(method, params, retries = 2, timeoutMs = 15000) {
  let lastErr = null;
  for (const rpcUrl of SOLANA_RPCS) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const j = await res.json();
        if (j.error) throw new Error(`Solana RPC ${method}: ${j.error.message || JSON.stringify(j.error)}`);
        return j.result;
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await sleep(1200 * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

async function getMintInfo(mint) {
  const acc = await solRpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
  const info = acc?.value?.data?.parsed?.info;
  if (!info || acc?.value?.data?.parsed?.type !== 'mint') {
    throw new Error('Address is not an SPL token mint (or does not exist on Solana mainnet).');
  }
  return {
    decimals: info.decimals,
    supplyRaw: info.supply,
    supply: Number(info.supply) / 10 ** info.decimals,
    mintAuthority: info.mintAuthority, // null = revoked (good)
    freezeAuthority: info.freezeAuthority, // null = revoked (good)
    isInitialized: info.isInitialized,
  };
}

// ---------- helpers ----------
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function isMint(s) { return BASE58.test(s || ''); }
function num(x) { const n = Number(x); return Number.isFinite(n) ? n : null; }
function fmtUsd(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  if (n >= 1) return '$' + n.toFixed(2);
  if (n >= 0.01) return '$' + n.toFixed(4);
  return '$' + n.toExponential(2);
}
function fmtPct(n, digits = 1) { return n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(digits) + '%'; }
function stddev(arr) {
  if (arr.length < 2) return null;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1));
}
function ageDays(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? (Date.now() - t) / 86400000 : null;
}

// Normalize a GeckoTerminal-style pool record into our shape.
function normPool(p) {
  const a = p.attributes || {};
  const baseId = p.relationships?.base_token?.data?.id || '';
  const quoteId = p.relationships?.quote_token?.data?.id || '';
  const [baseSym, quoteSym] = (a.name || ' / ').split(' / ');
  return {
    poolAddress: a.address,
    name: a.name,
    baseSymbol: (baseSym || '').trim(),
    quoteSymbol: (quoteSym || '').trim(),
    baseMint: baseId.replace(/^solana_/, ''),
    quoteMint: quoteId.replace(/^solana_/, ''),
    dex: p.relationships?.dex?.data?.id || null,
    priceUsd: num(a.base_token_price_usd),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
    liquidityUsd: num(a.reserve_in_usd),
    volume24hUsd: num(a.volume_usd?.h24),
    volume1hUsd: num(a.volume_usd?.h1),
    change24hPct: num(a.price_change_percentage?.h24),
    change6hPct: num(a.price_change_percentage?.h6),
    change1hPct: num(a.price_change_percentage?.h1),
    change5mPct: num(a.price_change_percentage?.m5),
    txns24h: a.transactions?.h24 || null,
    poolCreatedAt: a.pool_created_at || null,
    poolAgeDays: ageDays(a.pool_created_at),
  };
}

// On-chain pool lists are UNRELIABLE in free demo mode: CoinGecko serves
// them for a few calls, then answers 401 ("API key required") for a while,
// then serves them again (verified 2026-12-08). So pool data is treated as
// OPPORTUNISTIC enrichment: a failure here never fails a scout or the
// watchlist — the memo falls back to /coins/* market data + Solana RPC.
async function getPools(trace) {
  const t0 = Date.now();
  const [tr, nw] = await Promise.allSettled([
    cgFetch('/onchain/networks/solana/trending_pools'),
    cgFetch('/onchain/networks/solana/new_pools'),
  ]);
  const rows = [];
  for (const r of [tr, nw]) if (r.status === 'fulfilled') rows.push(...(r.value.data || []));
  const pools = rows.map(normPool);
  const ok = pools.length > 0;
  trace.push({
    step: 'Watchlist pools', endpoint: 'GET /onchain/networks/solana/trending_pools + /new_pools',
    status: ok ? 'ok' : 'error', ms: Date.now() - t0,
    detail: ok ? `${pools.length} pools (trending + new)` : 'On-chain pool endpoints refused (free-mode quota) — continuing with coin market data only.',
  });
  return { pools, onchainAvailable: ok };
}

// ---------- scoring (OUR computation — never CoinGecko's) ----------
function computeScore(ctx) {
  const parts = [];
  const add = (label, pts, max, reason, source) => parts.push({ label, points: pts, max, reason, source });
  // 1. Authorities — 25
  if (ctx.mintInfo) {
    const mintOk = ctx.mintInfo.mintAuthority === null;
    const freezeOk = ctx.mintInfo.freezeAuthority === null;
    add('Mint & freeze authority', (mintOk ? 13 : 0) + (freezeOk ? 12 : 0), 25,
      mintOk && freezeOk ? 'Both authorities revoked — supply cannot be inflated or frozen.'
        : mintOk ? 'Mint authority revoked, but freeze authority still active.'
        : freezeOk ? 'Freeze authority revoked, but mint authority still active — new supply can be minted.'
        : 'Both mint and freeze authorities still active — issuer can mint more or freeze holders.',
      'Solana RPC getAccountInfo');
  } else {
    // mintInfo is null: either the RPC could not be reached, or the address
    // is not an SPL token mint at all (getMintInfo throws a distinct error
    // for that case) — say which one, never blame the RPC when it answered.
    const notMint = ctx.mintError && /not an SPL token mint/i.test(ctx.mintError);
    add('Mint & freeze authority', 12, 25,
      notMint ? 'Not an SPL token mint on Solana mainnet — scored neutral, verify manually.'
        : 'Solana RPC unreachable — scored neutral, verify manually.',
      'Solana RPC getAccountInfo');
  }
  // 2. Liquidity — 20. Pool reserves when available; otherwise 24h trading
  // volume as an honest proxy (labelled as such in the reason + source).
  const liq = ctx.pool?.liquidityUsd;
  if (liq != null) {
    if (liq >= 1e6) add('Liquidity depth', 20, 20, `Deep pool liquidity (${fmtUsd(liq)}) — large sells move price less.`, 'GET /onchain/networks/solana/trending_pools · reserve_in_usd');
    else if (liq >= 250e3) add('Liquidity depth', 15, 20, `Solid pool liquidity (${fmtUsd(liq)}).`, 'GET /onchain/networks/solana/trending_pools · reserve_in_usd');
    else if (liq >= 50e3) add('Liquidity depth', 10, 20, `Thin pool liquidity (${fmtUsd(liq)}) — exits may slip.`, 'GET /onchain/networks/solana/trending_pools · reserve_in_usd');
    else if (liq >= 10e3) add('Liquidity depth', 5, 20, `Very thin pool liquidity (${fmtUsd(liq)}) — high slippage risk.`, 'GET /onchain/networks/solana/trending_pools · reserve_in_usd');
    else add('Liquidity depth', 0, 20, `Almost no pool liquidity (${fmtUsd(liq)}) — may be untradeable.`, 'GET /onchain/networks/solana/trending_pools · reserve_in_usd');
  } else if (ctx.fallbackVolume != null) {
    const v = ctx.fallbackVolume;
    // When a key-mode top pool exists, its single-pool reserve IS known and
    // shown in the memo — but it is deliberately not used for scoring (one
    // pool is not representative; the coin aggregate is). Say that plainly
    // instead of claiming "no pool reserve data".
    const kr = ctx.keyPoolReserves;
    const why = kr != null
      ? `Top-pool reserve (${fmtUsd(kr)}) is a single pool — not used for scoring; scored from 24h volume instead (${fmtUsd(v)} traded`
      : `No pool reserve data — scored from 24h volume instead (${fmtUsd(v)} traded`;
    if (v >= 10e6) add('Liquidity depth', 20, 20, `${why}).`, 'GET /coins/{id} · total_volume (proxy)');
    else if (v >= 1e6) add('Liquidity depth', 15, 20, `${why}).`, 'GET /coins/{id} · total_volume (proxy)');
    else if (v >= 100e3) add('Liquidity depth', 10, 20, `${why}).`, 'GET /coins/{id} · total_volume (proxy)');
    else if (v >= 10e3) add('Liquidity depth', 5, 20, `${why}, thin).`, 'GET /coins/{id} · total_volume (proxy)');
    else add('Liquidity depth', 0, 20, `${why}, almost none).`, 'GET /coins/{id} · total_volume (proxy)');
  } else add('Liquidity depth', 5, 20, 'No pool liquidity or volume data available.', 'GET /onchain/networks/solana/trending_pools');
  // 3. Volume health — 15
  const vol = ctx.pool?.volume24hUsd, fdv = ctx.pool?.fdvUsd;
  // Volume/FDV comes from the pool when one was found, else from the coin's
  // own market data — label the source honestly.
  const volSrc = ctx.pool?.poolAddress
    ? 'GET /onchain/networks/solana/trending_pools'
    : 'GET /coins/{id} · market_data (total_volume / FDV)';
  if (vol == null || fdv == null || fdv <= 0) add('Volume vs size', 5, 15, 'Volume data missing — scored neutral.', volSrc);
  else {
    const r = vol / fdv;
    if (r >= 0.05) add('Volume vs size', 15, 15, `24h volume is ${(r * 100).toFixed(1)}% of FDV — actively traded.`, volSrc);
    else if (r >= 0.02) add('Volume vs size', 11, 15, `24h volume is ${(r * 100).toFixed(1)}% of FDV.`, volSrc);
    else if (r >= 0.005) add('Volume vs size', 7, 15, `24h volume is only ${(r * 100).toFixed(1)}% of FDV — quiet market.`, volSrc);
    else add('Volume vs size', 3, 15, `24h volume is ${(r * 100).toFixed(2)}% of FDV — barely traded.`, volSrc);
  }
  // 4. Price stability — 15
  const chg = ctx.change7dPct ?? ctx.pool?.change24hPct;
  const vola = ctx.volatilityDailyPct;
  let pts = 8, why;
  if (chg == null) { pts = 8; why = 'No 7d price history — scored neutral.'; }
  else if (Math.abs(chg) <= 20) { pts = 15; why = `7d move ${fmtPct(chg)} — comparatively calm for a long-tail token.`; }
  else if (Math.abs(chg) <= 40) { pts = 10; why = `7d move ${fmtPct(chg)} — choppy.`; }
  else if (Math.abs(chg) <= 70) { pts = 5; why = `7d move ${fmtPct(chg)} — very volatile.`; }
  else { pts = 0; why = `7d move ${fmtPct(chg)} — extreme swing, likely a pump or a dump.`; }
  if (vola != null && vola > 15) { pts = Math.max(0, pts - 5); why += ` Daily volatility ${vola.toFixed(1)}% is high.`; }
  add('Price stability (7d)', pts, 15, why, ctx.volatilitySource || 'GET /coins/{id}/market_chart');
  // 5. Holder concentration — 10
  const hc = ctx.holderConcentration;
  // Source is RPC normally, or the CoinGecko top-holders fallback (key mode).
  const hcSrc = hc?.source || 'Solana RPC getTokenLargestAccounts';
  if (!hc) add('Holder concentration', 5, 10, 'Top-holder data unavailable (public RPC limit) — scored neutral.', hcSrc);
  else if (hc.top10SharePct <= 20) add('Holder concentration', 10, 10, `Top 10 holders own ${hc.top10SharePct.toFixed(1)}% — well spread.`, hcSrc);
  else if (hc.top10SharePct <= 40) add('Holder concentration', 6, 10, `Top 10 holders own ${hc.top10SharePct.toFixed(1)}%.`, hcSrc);
  else if (hc.top10SharePct <= 60) add('Holder concentration', 3, 10, `Top 10 holders own ${hc.top10SharePct.toFixed(1)}% — concentrated.`, hcSrc);
  else add('Holder concentration', 0, 10, `Top 10 holders own ${hc.top10SharePct.toFixed(1)}% — a few wallets can dump the price.`, hcSrc);
  // 6. Listing & age — 15
  let lp = 0; const bits = [];
  if (ctx.coin) { lp += 7; bits.push('listed on CoinGecko'); }
  const age = ctx.pool?.poolAgeDays;
  if (age != null && age >= 90) { lp += 8; bits.push(`pool is ${Math.floor(age)} days old`); }
  else if (age != null && age >= 30) { lp += 5; bits.push(`pool is ${Math.floor(age)} days old`); }
  else if (age != null && age >= 7) { lp += 2; bits.push(`pool is ${Math.floor(age)} days old`); }
  else if (age != null) { lp += 0; bits.push(`pool is only ${age.toFixed(1)} days old`); }
  if (ctx.gtScore != null) { lp += 0; bits.push(`GT Score ${ctx.gtScore} (CoinGecko, key mode)`); }
  add('Listing & track record', lp, 15, bits.length ? bits.join('; ') + '.' : 'Not listed on CoinGecko and no pool age known.', 'GET /coins/{id} + pool data');
  const total = parts.reduce((s, p) => s + p.points, 0);
  const verdict = total >= 70 ? 'RESEARCH' : total >= 40 ? 'CAUTION' : 'AVOID';
  return { score: total, verdict, parts };
}

// ---------- API ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, mode: MODE, keyConfigured: Boolean(API_KEY), cacheTtlSeconds: 60, time: new Date().toISOString() });
});

app.get('/api/trending', async (req, res) => {
  const trace = [];
  try {
    const { pools, onchainAvailable } = await getPools(trace);
    // Reliable watchlist: top Solana-ecosystem tokens by market cap
    // (free endpoint, always available). Stablecoins filtered out client-side.
    let solana = [];
    try {
      const t0 = Date.now();
      const mk = await cgFetch('/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=12&page=1');
      solana = (Array.isArray(mk) ? mk : []).map((r) => ({
        id: r.id, name: r.name, symbol: (r.symbol || '').toUpperCase(), image: r.image,
        priceUsd: r.current_price, marketCapUsd: r.market_cap, change24hPct: r.price_change_percentage_24h,
        volume24hUsd: r.total_volume, rank: r.market_cap_rank,
      }));
      trace.push({ step: 'Solana watchlist', endpoint: 'GET /coins/markets?category=solana-ecosystem', status: 'ok', ms: Date.now() - t0, detail: `${solana.length} tokens` });
    } catch (e) {
      trace.push({ step: 'Solana watchlist', endpoint: 'GET /coins/markets?category=solana-ecosystem', status: 'error', ms: 0, detail: e.message });
    }
    res.json({ mode: MODE, pools, onchainAvailable, solana, count: pools.length, generatedAt: new Date().toISOString(), trace });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, endpoint: e.endpoint || 'CoinGecko', trace });
  }
});

app.get('/api/scout', async (req, res) => {
  const { mint, pool, query, id } = req.query;
  const trace = [];
  const tStart = Date.now();
  try {
    if (!mint && !pool && !query && !id) {
      return res.status(400).json({ error: 'Provide ?mint=<solana mint address>, ?pool=<pool address>, ?id=<coingecko id>, or ?query=<token name/symbol>.' });
    }
    if (mint && !isMint(String(mint))) {
      return res.status(400).json({ error: 'That does not look like a Solana mint address (base58, 32–44 chars).' });
    }

    // 1) Pools (trending + new) — opportunistic in free mode (see getPools).
    const { pools } = await getPools(trace);
    let targetPool = null;
    let targetMint = mint ? String(mint) : null;
    let coinId = id ? String(id) : null;
    if (pool) {
      targetPool = pools.find((p) => p.poolAddress === String(pool)) || null;
      if (targetPool) targetMint = targetPool.baseMint;
      trace.push({ step: 'Resolve pool address', endpoint: 'pool list (cached)', status: targetPool ? 'ok' : 'error', ms: 0, detail: targetPool ? `${targetPool.name}` : 'Pool address not in trending/new pools (pool detail needs an API key).' });
    } else if (targetMint) {
      targetPool = pools.find((p) => p.baseMint === targetMint) || null;
      trace.push({ step: 'Resolve mint → pool', endpoint: 'pool list scan (trending + new)', status: targetPool ? 'ok' : 'error', ms: 0, detail: targetPool ? `${targetPool.name} — ${targetPool.poolAddress}` : 'Mint not found in trending/new pools. Continuing with Solana RPC + name search only.' });
    }

    // 2) CoinGecko coin identity.
    // First: mint → coin id via the full coin list (works for any listed token,
    // even when it has no trending pool). Fallback: name/symbol search.
    let coin = null;
    if (targetMint) {
      const t0 = Date.now();
      try {
        const list = await cgFetch('/coins/list?include_platform=true');
        const hit = (Array.isArray(list) ? list : []).find((c) => c?.platforms?.solana === targetMint);
        trace.push({ step: 'Mint → CoinGecko id', endpoint: 'GET /coins/list?include_platform=true', status: hit ? 'ok' : 'error', ms: Date.now() - t0, detail: hit ? `${hit.name} (${hit.symbol}) → id ${hit.id}` : 'Mint not in the CoinGecko coin list (unlisted long-tail token)' });
        if (hit) coinId = hit.id;
      } catch (e) {
        trace.push({ step: 'Mint → CoinGecko id', endpoint: 'GET /coins/list?include_platform=true', status: 'error', ms: Date.now() - t0, detail: e.message });
      }
    }
    if (!coinId) {
      const symbol = targetPool?.baseSymbol || null;
      if (query || symbol) {
        const q = query ? String(query) : symbol;
        const t0 = Date.now();
        try {
          const s = await cgFetch(`/search?query=${encodeURIComponent(q)}`);
          const hit = (s.coins || []).find((c) => c.symbol?.toUpperCase() === q.toUpperCase()) || (s.coins || [])[0];
          trace.push({ step: 'Search token', endpoint: `GET /search?query=${q}`, status: hit ? 'ok' : 'error', ms: Date.now() - t0, detail: hit ? `${hit.name} (${hit.symbol}) → id ${hit.id}` : 'No match' });
          if (hit) coinId = hit.id;
        } catch (e) {
          trace.push({ step: 'Search token', endpoint: 'GET /search', status: 'error', ms: Date.now() - t0, detail: e.message });
        }
      }
    }
    if (coinId) {
      {
        const t1 = Date.now();
        try {
          const c = await cgFetch(`/coins/${encodeURIComponent(coinId)}?localization=false&tickers=false&community_data=false&developer_data=false`);
          coin = {
            id: c.id, name: c.name, symbol: (c.symbol || '').toUpperCase(),
            image: c.image?.large || c.image?.small || null,
            categories: c.categories || [],
            marketCapRank: c.market_cap_rank ?? null,
            marketCapUsd: num(c.market_data?.market_cap?.usd),
            fdvUsd: num(c.market_data?.fully_diluted_valuation?.usd),
            volume24hUsd: num(c.market_data?.total_volume?.usd),
            priceUsd: num(c.market_data?.current_price?.usd),
            change24hPct: num(c.market_data?.price_change_percentage_24h),
            change7dPct: num(c.market_data?.price_change_percentage_7d),
            athUsd: num(c.market_data?.ath?.usd),
            athChangePct: num(c.market_data?.ath_change_percentage?.usd),
            totalSupply: num(c.market_data?.total_supply),
            circulatingSupply: num(c.market_data?.circulating_supply),
            platformsSolana: c.platforms?.solana || null,
            homepage: (c.links?.homepage || []).filter(Boolean)[0] || null,
          };
          trace.push({ step: 'Coin detail', endpoint: `GET /coins/${coinId}`, status: 'ok', ms: Date.now() - t1, detail: `${coin.name} — rank #${coin.marketCapRank ?? '—'}, categories: ${(coin.categories || []).slice(0, 3).join(', ') || 'none'}` });
          if (!targetMint && coin.platformsSolana) {
            targetMint = coin.platformsSolana;
            targetPool = pools.find((p) => p.baseMint === targetMint) || targetPool;
            trace.push({ step: 'Mint from CoinGecko', endpoint: 'GET /coins/{id} → platforms.solana', status: 'ok', ms: 0, detail: targetMint });
          }
          if (targetMint && coin.platformsSolana && coin.platformsSolana !== targetMint) {
            trace.push({ step: 'Mint cross-check', endpoint: 'GET /coins/{id} → platforms.solana', status: 'error', ms: 0, detail: `CoinGecko lists a different Solana mint (${coin.platformsSolana}) — treating coin data as related, not identical.` });
          }
        } catch (e) {
          trace.push({ step: 'Coin detail', endpoint: `GET /coins/${coinId}`, status: 'error', ms: Date.now() - t1, detail: e.message });
        }
      }
    }

    // 3) Live price + 7d history (volatility) for listed coins.
    let change7dPct = coin?.change7dPct ?? null;
    let volatilityDailyPct = null, volatilitySource = 'GET /coins/{id}/market_chart';
    let livePriceUsd = coin?.priceUsd ?? targetPool?.priceUsd ?? null;
    let livePriceSource = coin?.priceUsd != null ? 'GET /coins/{id} · market_data'
      : targetPool?.priceUsd != null ? 'GET /onchain/networks/solana/trending_pools · base_token_price_usd' : null;
    if (coinId) {
      try {
        const t0 = Date.now();
        const mc = await cgFetch(`/coins/${encodeURIComponent(coinId)}/market_chart?vs_currency=usd&days=7`);
        const prices = (mc.prices || []).map((p) => p[1]).filter((v) => v > 0);
        if (prices.length > 5) {
          change7dPct = ((prices[prices.length - 1] / prices[0]) - 1) * 100;
          const rets = [];
          for (let i = 1; i < prices.length; i++) rets.push(Math.log(prices[i] / prices[i - 1]));
          const sd = stddev(rets);
          if (sd != null) volatilityDailyPct = sd * 100 * Math.sqrt(24); // hourly points → dailyised
        }
        trace.push({ step: '7d price history', endpoint: `GET /coins/${coinId}/market_chart?days=7`, status: 'ok', ms: Date.now() - t0, detail: `${prices.length} points, 7d ${fmtPct(change7dPct)}` });
      } catch (e) {
        trace.push({ step: '7d price history', endpoint: 'GET /coins/{id}/market_chart', status: 'error', ms: 0, detail: e.message });
      }
      try {
        const t0 = Date.now();
        const sp = await cgFetch(`/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=usd&include_24hr_change=true`);
        if (sp[coinId]?.usd) { livePriceUsd = sp[coinId].usd; livePriceSource = 'GET /simple/price'; }
        trace.push({ step: 'Live price', endpoint: 'GET /simple/price', status: 'ok', ms: Date.now() - t0, detail: `live $${livePriceUsd}` });
      } catch (e) {
        trace.push({ step: 'Live price', endpoint: 'GET /simple/price', status: 'error', ms: 0, detail: e.message });
      }
    }
    if (volatilityDailyPct == null && targetPool) {
      volatilitySource = 'pool price_change (no OHLCV available)';
    }

    // 4) Comparables — nearest market caps in the same CoinGecko category.
    // /coins/{id} returns category DISPLAY names ("Solana Ecosystem") while
    // /coins/markets wants the category id ("solana-ecosystem"), so resolve
    // names via /coins/categories first; prefer a Solana category when present.
    let comparables = [], comparablesSource = null;
    if (coin?.categories?.length) {
      try {
        const t0 = Date.now();
        const cats = await cgFetch('/coins/categories?order=market_cap_desc');
        const byName = new Map((Array.isArray(cats) ? cats : []).map((c) => [String(c.name).toLowerCase(), c.id]));
        const ordered = [...coin.categories].sort((a, b) =>
          (String(b).toLowerCase().includes('solana') ? 1 : 0) - (String(a).toLowerCase().includes('solana') ? 1 : 0));
        let catId = null, catName = null;
        for (const name of ordered) {
          if (byName.has(String(name).toLowerCase())) { catId = byName.get(String(name).toLowerCase()); catName = name; break; }
        }
        if (catId) {
          // per_page=250: page 1 is the 250 largest in the category, which
          // reaches far enough down the cap table for a genuine nearest-cap
          // match. If even the closest is >10x away in market cap, the
          // category list is the wrong peer set — fall back to nearest-FDV pools.
          const mk = await cgFetch(`/coins/markets?vs_currency=usd&category=${encodeURIComponent(catId)}&order=market_cap_desc&per_page=250&page=1`);
          const rows = (Array.isArray(mk) ? mk : []).filter((r) => r.id !== coinId && r.market_cap);
          rows.sort((a, b) => Math.abs(Math.log(a.market_cap / (coin.marketCapUsd || 1))) - Math.abs(Math.log(b.market_cap / (coin.marketCapUsd || 1))));
          const nearest = rows[0] ? Math.abs(Math.log(rows[0].market_cap / (coin.marketCapUsd || 1))) : Infinity;
          if (nearest <= Math.log(10)) {
            comparables = rows.slice(0, 5).map((r) => ({ id: r.id, name: r.name, symbol: (r.symbol || '').toUpperCase(), image: r.image, priceUsd: r.current_price, marketCapUsd: r.market_cap, change24hPct: r.price_change_percentage_24h, volume24hUsd: r.total_volume }));
            comparablesSource = `GET /coins/markets?category=${catId}`;
            trace.push({ step: 'Comparables', endpoint: comparablesSource, status: 'ok', ms: Date.now() - t0, detail: `${comparables.length} nearest-cap tokens in “${catName}” (closest within ${(Math.exp(nearest)).toFixed(1)}x)` });
          } else {
            trace.push({ step: 'Comparables', endpoint: comparablesSource, status: 'error', ms: Date.now() - t0, detail: `Nearest in “${catName}” is ${(Math.exp(nearest)).toFixed(0)}x away — using nearest-FDV pools instead` });
          }
        } else {
          trace.push({ step: 'Comparables', endpoint: 'GET /coins/categories', status: 'error', ms: Date.now() - t0, detail: `No market category id matched: ${coin.categories.join(', ')}` });
        }
      } catch (e) {
        trace.push({ step: 'Comparables', endpoint: 'GET /coins/markets', status: 'error', ms: 0, detail: e.message });
      }
    }
    if (!comparables.length && targetPool) {
      const others = pools.filter((p) => p.poolAddress !== targetPool.poolAddress && p.fdvUsd)
        .sort((a, b) => Math.abs(Math.log(a.fdvUsd / (targetPool.fdvUsd || 1))) - Math.abs(Math.log(b.fdvUsd / (targetPool.fdvUsd || 1))))
        .slice(0, 5)
        .map((p) => ({ id: p.poolAddress, name: p.name, symbol: p.baseSymbol, priceUsd: p.priceUsd, marketCapUsd: p.fdvUsd, change24hPct: p.change24hPct, volume24hUsd: p.volume24hUsd, pool: true }));
      comparables = others;
      comparablesSource = 'GET /onchain/networks/solana/trending_pools (nearest FDV)';
      trace.push({ step: 'Comparables', endpoint: comparablesSource, status: 'ok', ms: 0, detail: `${comparables.length} nearest-FDV trending pools (token not in a CoinGecko category)` });
    }

    // 5) Solana RPC — mint authority, freeze authority, supply, holders.
    // Both RPC calls launch in parallel; holder data is best-effort.
    let mintInfo = null, holderConcentration = null, mintError = null;
    if (targetMint) {
      const t0 = Date.now();
      const mintP = getMintInfo(targetMint).catch((e) => { throw e; });
      const holdersP = solRpc('getTokenLargestAccounts', [targetMint], 0, 8000)
        .then((r) => r?.value || [])
        .catch(() => null);
      try {
        mintInfo = await mintP;
        trace.push({ step: 'Mint security', endpoint: 'Solana RPC getAccountInfo', status: 'ok', ms: Date.now() - t0, detail: `mint authority ${mintInfo.mintAuthority ? 'ACTIVE' : 'revoked'}, freeze authority ${mintInfo.freezeAuthority ? 'ACTIVE' : 'revoked'}, supply ${mintInfo.supply.toLocaleString()}` });
      } catch (e) {
        mintError = e.message;
        trace.push({ step: 'Mint security', endpoint: 'Solana RPC getAccountInfo', status: 'error', ms: Date.now() - t0, detail: e.message });
      }
      if (mintInfo) {
        const accounts = await holdersP;
        if (accounts?.length && mintInfo.supply) {
          const top10 = accounts.slice(0, 10).reduce((s, a) => s + Number(a.uiAmount || 0), 0);
          holderConcentration = {
            top10SharePct: (top10 / mintInfo.supply) * 100,
            top10Count: Math.min(10, accounts.length),
            largestSinglePct: (Number(accounts[0].uiAmount || 0) / mintInfo.supply) * 100,
          };
          trace.push({ step: 'Holder concentration', endpoint: 'Solana RPC getTokenLargestAccounts', status: 'ok', ms: 0, detail: `top 10 hold ${holderConcentration.top10SharePct.toFixed(1)}%` });
        } else {
          trace.push({ step: 'Holder concentration', endpoint: 'Solana RPC getTokenLargestAccounts', status: 'error', ms: 0, detail: 'public RPC rate-limited — skipped, scored neutral' });
        }
      }
    } else {
      trace.push({ step: 'Mint security', endpoint: 'Solana RPC getAccountInfo', status: 'error', ms: 0, detail: 'No mint address resolved, so on-chain checks were skipped.' });
    }

    // 6) KEY MODE enrichment (only when COINGECKO_API_KEY is set).
    // These endpoints return 401 in free demo mode — verified 2026-12-08.
    let gtScore = null, keyExtras = null, keyPool = null;
    if (API_KEY && targetMint) {
      try {
        const t0 = Date.now();
        const info = await cgFetch(`/onchain/networks/solana/tokens/${targetMint}/info`);
        const attr = info?.data?.attributes || {};
        // GT Score arrives as a long float (e.g. 56.90120129870131) — round
        // to 1 decimal for display. Scoring only notes its presence.
        const g = num(attr.gt_score);
        gtScore = g == null ? null : Math.round(g * 10) / 10;
        const holders = num(attr.holder_count ?? info?.data?.attributes?.holders);
        keyExtras = { gtScore, holders: holders ?? null, description: attr.description || null, websites: attr.websites || [], twitter: attr.twitter_handle || null };
        trace.push({ step: 'Token info (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}/info', status: 'ok', ms: Date.now() - t0, detail: `GT Score ${gtScore ?? '—'}, holders ${holders ?? '—'}` });
      } catch (e) {
        trace.push({ step: 'Token info (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}/info', status: 'error', ms: 0, detail: e.message });
      }
      let topPools = [];
      try {
        const t0 = Date.now();
        const tp = await cgFetch(`/onchain/networks/solana/tokens/${targetMint}?include=top_pools`);
        topPools = (tp?.data?.relationships?.top_pools?.data || []).slice(0, 3).map((p) => p.id);
        trace.push({ step: 'Top pools (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}?include=top_pools', status: 'ok', ms: Date.now() - t0, detail: `${topPools.length} top pools` });
        if (topPools.length && !targetPool) {
          keyExtras = { ...(keyExtras || {}), topPoolIds: topPools };
        }
      } catch (e) {
        trace.push({ step: 'Top pools (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}?include=top_pools', status: 'error', ms: 0, detail: e.message });
      }
      // Top-pool detail (key mode): when the token has no trending/new pool,
      // the first top pool gives the token's real on-chain history (pool age)
      // and a displayable pool. Its reserves/volume are NOT used for the
      // liquidity/volume score — for listed tokens the coin-level aggregates
      // (total volume, FDV) are the honest market-wide numbers; one pool's
      // reserves would understate a token that trades on many venues.
      if (topPools.length && !targetPool) {
        try {
          const t0 = Date.now();
          const pid = String(topPools[0]).replace(/^solana_/, '');
          const pd = await cgFetch(`/onchain/networks/solana/pools/${pid}`);
          const a = pd?.data?.attributes || {};
          const created = a.pool_created_at ? new Date(a.pool_created_at) : null;
          keyPool = {
            poolAddress: pid,
            name: a.name || a.pool_name || null,
            dex: pd?.data?.relationships?.dex?.data?.id || null,
            baseMint: targetMint,
            priceUsd: num(a.base_token_price_usd),
            liquidityUsd: num(a.reserve_in_usd),
            volume24hUsd: num(a.volume_usd?.h24),
            fdvUsd: num(a.fdv_usd),
            change24hPct: num(a.price_change_percentage?.h24),
            poolCreatedAt: a.pool_created_at || null,
            poolAgeDays: created ? (Date.now() - created.getTime()) / 86400000 : null,
          };
          keyExtras = { ...(keyExtras || {}), topPools: [keyPool] };
          trace.push({ step: 'Top pool detail (key mode)', endpoint: 'GET /onchain/networks/solana/pools/{pool}', status: 'ok', ms: Date.now() - t0, detail: `${keyPool.name || pid} on ${keyPool.dex || '—'} · created ${keyPool.poolCreatedAt ? keyPool.poolCreatedAt.slice(0, 10) : '—'} · reserves ${fmtUsd(keyPool.liquidityUsd)}` });
        } catch (e) {
          trace.push({ step: 'Top pool detail (key mode)', endpoint: 'GET /onchain/networks/solana/pools/{pool}', status: 'error', ms: 0, detail: e.message });
        }
      }
      // Pool OHLCV 7d (key mode): trending pool, or the top pool found above.
      const ohlcvPool = targetPool || keyPool;
      if (ohlcvPool) {
        try {
          const t0 = Date.now();
          // limit=8 daily candles: 8 closes span 7 days (first → last close).
          // NOTE (bug fixed 2026-12-08): the API returns candles NEWEST-first;
          // rows must be sorted oldest-first before computing the 7d change,
          // or the change comes out inverted (verified on CLAUDIA: -7.4% wrong
          // vs +8.4% correct, market_chart +86% over the same week incl. Dec 1 dip).
          const ohlcv = await cgFetch(`/onchain/networks/solana/pools/${ohlcvPool.poolAddress}/ohlcv/day?limit=8`);
          const rows = (ohlcv?.data?.attributes?.ohlcv_list || []).slice().sort((a, b) => a[0] - b[0]);
          if (rows.length > 2) {
            const closes = rows.map((r) => Number(r[4])).filter((v) => v > 0);
            const rets = [];
            for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
            const sd = stddev(rets);
            if (sd != null) { volatilityDailyPct = sd * 100; volatilitySource = 'GET /onchain/networks/solana/pools/{pool}/ohlcv/day'; }
            change7dPct = ((closes[closes.length - 1] / closes[0]) - 1) * 100;
          }
          const firstDay = rows.length ? new Date(rows[0][0] * 1000).toISOString().slice(0, 10) : '—';
          const lastDay = rows.length ? new Date(rows[rows.length - 1][0] * 1000).toISOString().slice(0, 10) : '—';
          trace.push({ step: 'Pool OHLCV 7d (key mode)', endpoint: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/day', status: 'ok', ms: Date.now() - t0, detail: `${rows.length} daily candles, ${firstDay} → ${lastDay}` });
        } catch (e) {
          trace.push({ step: 'Pool OHLCV 7d (key mode)', endpoint: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/day', status: 'error', ms: 0, detail: e.message });
        }
      }
      // Top holders (key mode, Analyst+): FALLBACK ONLY when the public
      // Solana RPC could not return getTokenLargestAccounts. Same scoring
      // bands as the RPC path; the source is labelled in trace + memo.
      if (!holderConcentration) {
        try {
          const t0 = Date.now();
          const th = await cgFetch(`/onchain/networks/solana/tokens/${targetMint}/top_holders`);
          const hs = th?.data?.attributes?.holders || [];
          if (hs.length) {
            const top10 = hs.slice(0, 10).reduce((s, h) => s + Number(h.percentage || 0), 0);
            holderConcentration = {
              top10SharePct: top10,
              top10Count: Math.min(10, hs.length),
              largestSinglePct: Number(hs[0].percentage || 0),
              source: 'GET /onchain/networks/solana/tokens/{address}/top_holders (CoinGecko, key mode)',
            };
            trace.push({ step: 'Top holders (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}/top_holders', status: 'ok', ms: Date.now() - t0, detail: `top 10 hold ${top10.toFixed(1)}% (fallback — Solana RPC rate-limited)` });
          } else {
            trace.push({ step: 'Top holders (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}/top_holders', status: 'error', ms: Date.now() - t0, detail: 'No holders returned' });
          }
        } catch (e) {
          trace.push({ step: 'Top holders (key mode)', endpoint: 'GET /onchain/networks/solana/tokens/{address}/top_holders', status: 'error', ms: 0, detail: e.message });
        }
      }
    }

    // 7) Score + verdict (OUR math — see README "How the Trust Score works").
    // If no trending pool was found, fall back to the coin's own volume/FDV
    // for the volume factor; liquidity itself stays pool-only (honest gap).
    // Pool AGE may still come from the key-mode top pool (real on-chain
    // history), but its reserves/volume never replace coin aggregates.
    const scoringPool = targetPool ? { ...targetPool }
      : coin ? { liquidityUsd: null, volume24hUsd: coin.volume24hUsd ?? null, fdvUsd: coin.fdvUsd ?? null, poolAgeDays: keyPool?.poolAgeDays ?? null } : null;
    const score = computeScore({ pool: scoringPool, coin, mintInfo, mintError, holderConcentration, change7dPct, volatilityDailyPct, volatilitySource, gtScore, keyPoolReserves: keyPool?.liquidityUsd ?? null, fallbackVolume: coin?.volume24hUsd ?? null });

    const name = coin?.name || targetPool?.name?.split(' / ')[0] || (targetMint ? targetMint.slice(0, 8) + '…' : 'Unknown token');
    const summary = buildSummary({ name, score, pool: targetPool, keyPool, coin, mintInfo, change7dPct, livePriceUsd });

    res.json({
      mode: MODE,
      target: { mint: targetMint, poolAddress: targetPool?.poolAddress || null, query: query ? String(query) : null },
      name, symbol: coin?.symbol || targetPool?.baseSymbol || null,
      coin, pool: targetPool, keyPool, mintInfo, holderConcentration, keyExtras,
      price: { liveUsd: livePriceUsd, source: livePriceSource, change24hPct: coin?.change24hPct ?? targetPool?.change24hPct ?? null, change7dPct },
      volatility: { dailyPct: volatilityDailyPct, source: volatilitySource },
      comparables, comparablesSource,
      score, summary,
      generatedAt: new Date().toISOString(),
      tookMs: Date.now() - tStart,
      trace,
    });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, endpoint: e.endpoint || 'CoinGecko', trace });
  }
});

function buildSummary({ name, score, pool, keyPool, coin, mintInfo, change7dPct, livePriceUsd }) {
  const lines = [];
  lines.push(`${name} scores ${score.score}/100 — verdict ${score.verdict}.`);
  if (livePriceUsd != null) lines.push(`It trades around $${livePriceUsd} per token.`);
  if (change7dPct != null) lines.push(`Over the last 7 days it moved ${fmtPct(change7dPct)}.`);
  if (pool?.liquidityUsd != null) lines.push(`Its top pool holds ${fmtUsd(pool.liquidityUsd)} of liquidity with ${fmtUsd(pool.volume24hUsd)} traded in 24h.`);
  else if (keyPool?.liquidityUsd != null) lines.push(`Its top pool (${keyPool.name}) holds ${fmtUsd(keyPool.liquidityUsd)} of liquidity.`);
  if (mintInfo) {
    lines.push(mintInfo.mintAuthority
      ? 'The mint authority is still active, so new tokens can be created — that is the biggest structural risk here.'
      : 'The mint authority is revoked, so the supply cannot be inflated.');
    if (mintInfo.freezeAuthority) lines.push('The freeze authority is still active, so holders’ tokens could be frozen.');
  }
  if (score.verdict === 'RESEARCH') lines.push('Nothing in the data rules it out — it is worth a deeper read before any decision.');
  else if (score.verdict === 'CAUTION') lines.push('There are real yellow flags — only proceed if you understand each one above.');
  else lines.push('The data leans negative — the safest default is to stay away unless you can disprove a specific flag.');
  lines.push('This is research, not financial advice.');
  return lines.join(' ');
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`LongTail Scout running on http://localhost:${PORT} (mode: ${MODE}${API_KEY ? ' — CoinGecko key configured' : ' — free demo, no key'})`);
});
