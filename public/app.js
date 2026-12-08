'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtUsd = (n) => {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  if (n >= 1) return '$' + n.toFixed(2);
  if (n >= 0.01) return '$' + n.toFixed(4);
  return '$' + n.toExponential(2);
};
const fmtPct = (n, d = 1) => (n == null || !Number.isFinite(n) ? '—' : (n > 0 ? '+' : '') + n.toFixed(d) + '%');
const fmtNum = (n) => (n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US'));
const srcTag = (t) => `<span class="src-tag">source: ${esc(t)}</span>`;
const pctCls = (n) => (n == null ? '' : n >= 0 ? 'up' : 'down');

async function api(path) {
  const r = await fetch(path);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

async function loadHealth() {
  try {
    const h = await api('/api/health');
    $('#modeBadge').textContent = h.mode === 'pro'
      ? '● Pro mode — CoinGecko API key configured'
      : '● Demo mode — free CoinGecko API, no key needed';
  } catch { $('#modeBadge').textContent = '● server unreachable'; }
}

async function loadWatchlist() {
  const grid = $('#watchlistGrid');
  try {
    const d = await api('/api/trending');
    const tokens = (d.solana || []).filter((t) => !['USDT', 'USDC', 'USD1'].includes(t.symbol));
    if (!tokens.length) { grid.innerHTML = '<p class="muted">No Solana tokens right now.</p>'; }
    else {
      grid.innerHTML = tokens.map((t) => `
        <button class="card" data-id="${esc(t.id)}">
          <h3>${t.image ? `<img src="${esc(t.image)}" alt="" onerror="this.remove()" style="width:22px;height:22px;border-radius:50%;vertical-align:-4px"> ` : ''}${esc(t.name)} <small>(${esc(t.symbol)})</small></h3>
          <div class="price">${fmtUsd(t.priceUsd)} <span class="${pctCls(t.change24hPct)}">${fmtPct(t.change24hPct)} / 24h</span></div>
          <div class="row"><span>Market cap</span><b>${fmtUsd(t.marketCapUsd)}</b></div>
          <div class="row"><span>Volume 24h</span><b>${fmtUsd(t.volume24hUsd)}</b></div>
          <div class="row"><span>Rank</span><b>#${t.rank ?? '—'}</b></div>
        </button>`).join('');
      grid.querySelectorAll('.card').forEach((c) => c.addEventListener('click', () => {
        runScout({ id: c.dataset.id });
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }));
    }
    const pools = d.pools || [];
    if (d.onchainAvailable && pools.length) {
      $('#poolsSection').classList.remove('hidden');
      $('#poolsGrid').innerHTML = pools.slice(0, 12).map((p) => `
        <button class="card" data-mint="${esc(p.baseMint)}">
          <h3>${esc(p.name)}</h3>
          <div class="price">${fmtUsd(p.priceUsd)} <span class="${pctCls(p.change24hPct)}">${fmtPct(p.change24hPct)} / 24h</span></div>
          <div class="row"><span>Liquidity</span><b>${fmtUsd(p.liquidityUsd)}</b></div>
          <div class="row"><span>FDV</span><b>${fmtUsd(p.fdvUsd)}</b></div>
          <div class="row"><span>Volume 24h</span><b>${fmtUsd(p.volume24hUsd)}</b></div>
          <div class="row"><span>Pool age</span><b>${p.poolAgeDays != null ? Math.floor(p.poolAgeDays) + ' days' : '—'}</b></div>
        </button>`).join('');
      document.querySelectorAll('#poolsGrid .card').forEach((c) => c.addEventListener('click', () => {
        $('#mintInput').value = c.dataset.mint;
        runScout({ mint: c.dataset.mint });
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }));
    }
  } catch (e) {
    grid.innerHTML = `<p class="muted">Could not load the watchlist: ${esc(e.message)}</p>`;
  }
}

function kv(k, v, src) {
  return `<div><div class="k">${esc(k)}</div><div class="v">${v}</div>${src ? srcTag(src) : ''}</div>`;
}

function renderMemo(d) {
  const sec = $('#memoSection');
  const vCls = d.score.verdict === 'RESEARCH' ? 'v-research' : d.score.verdict === 'CAUTION' ? 'v-caution' : 'v-avoid';
  const coin = d.coin, pool = d.pool, mi = d.mintInfo;
  const img = coin?.image ? `<img src="${esc(coin.image)}" alt="logo" onerror="this.outerHTML='🪙'">` : '<div class="logo">🪙</div>';
  const verdictNote = d.score.verdict === 'RESEARCH'
    ? 'Worth a deeper read. Still not financial advice.'
    : d.score.verdict === 'CAUTION'
      ? 'Real yellow flags — understand each one before deciding.'
      : 'The data leans negative — the safest default is to stay away.';

  const identity = `
    <h3>1 · Identity &amp; security</h3>
    <div class="kv">
      ${kv('Token', esc(d.name) + (d.symbol ? ` <small>(${esc(d.symbol)})</small>` : ''), 'GET /coins/{id} · pool name')}
      ${kv('CoinGecko rank', coin?.marketCapRank ? '#' + coin.marketCapRank : 'Not listed', 'GET /coins/{id}')}
      ${kv('Mint authority', mi ? (mi.mintAuthority ? '<span class="down">ACTIVE ⚠</span>' : '<span class="up">Revoked ✓</span>') : 'Unknown', 'Solana RPC getAccountInfo')}
      ${kv('Freeze authority', mi ? (mi.freezeAuthority ? '<span class="down">ACTIVE ⚠</span>' : '<span class="up">Revoked ✓</span>') : 'Unknown', 'Solana RPC getAccountInfo')}
      ${kv('Total supply', mi ? fmtNum(mi.supply) : '—', 'Solana RPC getAccountInfo')}
      ${kv('Top-10 holder share', d.holderConcentration ? d.holderConcentration.top10SharePct.toFixed(1) + '%' : 'Unavailable (RPC limit)', d.holderConcentration?.source || 'Solana RPC getTokenLargestAccounts')}
      ${d.keyExtras?.gtScore != null ? kv('GT Score', String(d.keyExtras.gtScore), 'GET /onchain/networks/solana/tokens/{address}/info (key mode)') : kv('GT Score', 'Needs CoinGecko API key', 'key-gated endpoint — not called in demo mode')}
      ${d.keyExtras?.holders != null ? kv('Holders (CoinGecko)', fmtNum(d.keyExtras.holders), 'GET /onchain/networks/solana/tokens/{address}/info (key mode)') : ''}
    </div>
    ${coin?.categories?.length ? `<p class="note">Categories: ${coin.categories.map(esc).join(', ')}</p>` : ''}
    ${pool ? `<p class="note">Top pool: ${esc(pool.name)} on ${esc(pool.dex || '—')} · created ${esc((pool.poolCreatedAt || '').slice(0, 10))} (${pool.poolAgeDays != null ? Math.floor(pool.poolAgeDays) + ' days ago' : '—'})</p>` : (d.keyPool ? `<p class="note">Top pool (key mode): ${esc(d.keyPool.name)} on ${esc(d.keyPool.dex || '—')} · created ${esc((d.keyPool.poolCreatedAt || '').slice(0, 10))} (${d.keyPool.poolAgeDays != null ? Math.floor(d.keyPool.poolAgeDays) + ' days ago' : '—'}) · reserves ${fmtUsd(d.keyPool.liquidityUsd)}</p>` : '<p class="note">No trending/new pool found for this mint — liquidity data below may be missing.</p>')}`;

  const liquidity = `
    <h3>2 · Liquidity</h3>
    <div class="kv">
      ${kv('Top pool', pool ? esc(pool.name) : (d.keyPool ? esc(d.keyPool.name) + ' <small>(key mode)</small>' : '—'), pool ? 'GET /onchain/networks/solana/trending_pools' : (d.keyPool ? 'GET /onchain/networks/solana/pools/{pool} (key mode)' : '—'))}
      ${kv('Liquidity (USD)', fmtUsd(pool?.liquidityUsd ?? d.keyPool?.liquidityUsd), pool ? 'trending_pools · reserve_in_usd' : (d.keyPool ? 'pool detail · reserve_in_usd (key mode)' : '—'))}
      ${kv('FDV', fmtUsd(pool?.fdvUsd ?? coin?.fdvUsd), 'trending_pools · fdv_usd')}
      ${kv('Market cap', fmtUsd(coin?.marketCapUsd ?? pool?.marketCapUsd), 'GET /coins/{id} · market_cap')}
      ${kv('Volume 24h', fmtUsd(pool?.volume24hUsd ?? coin?.volume24hUsd), 'trending_pools · volume_usd.h24')}
      ${kv('24h trades', pool?.txns24h ? fmtNum(pool.txns24h.buys + pool.txns24h.sells) + ` <small>(${fmtNum(pool.txns24h.buys)} buys / ${fmtNum(pool.txns24h.sells)} sells)</small>` : '—', 'trending_pools · transactions.h24')}
    </div>`;

  const price = `
    <h3>3 · Price action</h3>
    <div class="kv">
      ${kv('Live price', d.price.liveUsd != null ? fmtUsd(d.price.liveUsd) : '—', d.price.source || 'GET /simple/price')}
      ${kv('Change 24h', `<span class="${pctCls(d.price.change24hPct)}">${fmtPct(d.price.change24hPct)}</span>`, 'GET /coins/{id} · market_data')}
      ${kv('Change 7d', `<span class="${pctCls(d.price.change7dPct)}">${fmtPct(d.price.change7dPct)}</span>`, d.volatility.source || 'GET /coins/{id}/market_chart?days=7')}
      ${kv('Daily volatility', d.volatility.dailyPct != null ? d.volatility.dailyPct.toFixed(1) + '%' : '—', d.volatility.source || 'market_chart')}
      ${kv('All-time high', fmtUsd(coin?.athUsd), 'GET /coins/{id} · market_data')}
      ${kv('Down from ATH', fmtPct(coin?.athChangePct), 'GET /coins/{id} · market_data')}
    </div>
    <p class="note">Volatility = standard deviation of log returns from the 7-day price history${d.mode === 'pro' ? ' (pool OHLCV when a pool is available, otherwise coin price history).' : ' (in free demo mode the pool OHLCV endpoint needs an API key, so volatility comes from the coin price history instead).'}</p>`;

  const comps = d.comparables?.length ? `
    <h3>4 · Comparables — nearest by market cap</h3>
    <table class="comp-table"><thead><tr><th>Token</th><th>Price</th><th>Market cap / FDV</th><th>24h</th><th>Volume 24h</th></tr></thead>
    <tbody>${d.comparables.map((c) => `<tr>
      <td>${c.image ? `<img src="${esc(c.image)}" alt="" onerror="this.remove()">` : ''}${esc(c.name)} <small>(${esc(c.symbol || '')})</small></td>
      <td>${fmtUsd(c.priceUsd)}</td><td>${fmtUsd(c.marketCapUsd)}</td>
      <td class="${pctCls(c.change24hPct)}">${fmtPct(c.change24hPct)}</td><td>${fmtUsd(c.volume24hUsd)}</td></tr>`).join('')}</tbody></table>
    <p>${srcTag(d.comparablesSource || 'GET /coins/markets')}</p>`
    : '<h3>4 · Comparables</h3><p class="note">No comparables available for this token.</p>';

  const breakdown = `
    <h3>Trust Score breakdown — our computation, not CoinGecko's</h3>
    <table class="breakdown"><thead><tr><th>Factor</th><th>Points</th><th></th><th>Why</th></tr></thead>
    <tbody>${d.score.parts.map((p) => `<tr>
      <td><strong>${esc(p.label)}</strong><br>${srcTag(p.source)}</td>
      <td class="pts">${p.points} / ${p.max}</td>
      <td><div class="bar-track"><div class="bar-fill" style="width:${Math.round((p.points / p.max) * 100)}%"></div></div></td>
      <td>${esc(p.reason)}</td></tr>`).join('')}</tbody></table>`;

  const trace = `
    <h3>Agent trace — every step, every endpoint</h3>
    <ul class="trace">${(d.trace || []).map((t) => `<li>
      <span class="${t.status === 'ok' ? 'ok' : 'error'}">${t.status === 'ok' ? '✓' : '✗'}</span>
      <strong>${esc(t.step)}</strong><code>${esc(t.endpoint)}</code>
      <span class="muted">${esc(t.detail || '')}${t.ms ? ` · ${t.ms}ms` : ''}</span></li>`).join('')}</ul>
    <p class="note">Generated ${esc(d.generatedAt)} in ${d.tookMs}ms · mode: ${esc(d.mode)} · cached CoinGecko responses (60s) are marked in the trace.</p>`;

  sec.innerHTML = `
    <div class="memo-head">
      ${img}
      <div><h2>${esc(d.name)}</h2>
      <div class="sub">${d.symbol ? esc(d.symbol) + ' · ' : ''}${d.target.mint ? 'mint <code>' + esc(d.target.mint) + '</code>' : esc(d.target.query || '')}${d.target.poolAddress ? '<br>pool <code>' + esc(d.target.poolAddress) + '</code>' : ''}</div></div>
      <div class="score-box">
        <div class="score-num">${d.score.score}<small>/100</small></div>
        <span class="verdict ${vCls}">${d.score.verdict}</span>
        <div class="note">${esc(verdictNote)}</div>
      </div>
    </div>
    <p class="summary"><strong>Plain-language summary:</strong> ${esc(d.summary)}</p>
    ${identity}${liquidity}${price}${comps}${breakdown}${trace}
    <p class="disclaimer" style="margin-top:20px">⚠️ Scores, verdicts and summaries are computed by LongTail Scout, not CoinGecko. Data by CoinGecko API. Research only — not financial advice.</p>`;
  sec.classList.remove('hidden');
}

let scoutTimer = null;
async function runScout(params) {
  const status = $('#statusLine'), btn = $('#scoutBtn'), prog = $('#progress');
  status.className = 'status'; status.textContent = '';
  btn.disabled = true; prog.classList.remove('hidden');
  const qs = new URLSearchParams(params).toString();
  const steps = ['Resolving mint → pool…', 'Fetching CoinGecko identity…', 'Reading 7-day price history…', 'Checking Solana mint authorities…', 'Scoring…'];
  let i = 0;
  $('#progressText').textContent = steps[0];
  scoutTimer = setInterval(() => { i = Math.min(i + 1, steps.length - 1); $('#progressText').textContent = steps[i]; }, 3500);
  try {
    const d = await api('/api/scout?' + qs);
    renderMemo(d);
    status.textContent = `Memo ready — ${esc(d.name)} scored ${d.score.score}/100 (${d.score.verdict}) in ${(d.tookMs / 1000).toFixed(1)}s.`;
  } catch (e) {
    status.className = 'status err';
    status.textContent = 'Scout failed: ' + e.message;
    $('#memoSection').classList.add('hidden');
  } finally {
    clearInterval(scoutTimer);
    btn.disabled = false; prog.classList.add('hidden');
  }
}

$('#scoutForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#mintInput').value.trim();
  if (!v) return;
  // base58 32–44 chars => mint/pool address; anything else => name/symbol search
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) runScout({ mint: v });
  else runScout({ query: v });
});
document.querySelectorAll('.chip[data-mint]').forEach((c) => c.addEventListener('click', () => {
  $('#mintInput').value = c.dataset.mint; runScout({ mint: c.dataset.mint });
}));
document.querySelectorAll('.chip[data-query]').forEach((c) => c.addEventListener('click', () => {
  $('#mintInput').value = c.dataset.query; runScout({ query: c.dataset.query });
}));

loadHealth();
loadWatchlist();
