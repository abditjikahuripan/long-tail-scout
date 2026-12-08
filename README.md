# LongTail Scout — Solana Token Due-Diligence Agent

> **Track: AI Agents** · Long Tail Hackathon — CoinGecko API × Solana (Superteam Earn), 1–15 Dec 2026.

Paste a Solana mint address (or pick a token from the watchlist) and LongTail Scout
runs a due-diligence pipeline over live CoinGecko data + Solana on-chain checks,
then writes a sourced memo: **Trust Score 0–100**, verdict **RESEARCH / CAUTION / AVOID**,
a plain-language summary, and an agent trace showing every step and endpoint.
**Every number in the memo displays the endpoint it came from.**

**Scores, verdicts and summaries are computed by LongTail Scout, not CoinGecko.**
Data by CoinGecko API.

## Pitch

Long-tail Solana tokens launch faster than anyone can research them. A trader who
finds a new mint has to check the pool, the authorities, the holders, the price
history and the peers — across three different sites — before deciding whether it
is even worth a deeper look. LongTail Scout does that in one paste: it resolves
the mint, pulls identity, liquidity, price action and comparables from CoinGecko,
verifies mint/freeze authority and supply on Solana itself, and turns it into a
single scored memo where every figure is traceable to its source endpoint.
It does not tell you to buy — it tells you what is checkable, what is risky,
and what is missing.

## Screenshots

![Home and Solana watchlist](screenshots/01-home-watchlist.png)

![Due-diligence memo for BONK — all five sections, score breakdown and agent trace](screenshots/02-memo-bonk.png)

![Due-diligence memo for CLAUDIA, a trending-pool token](screenshots/03-memo-claudia.png)

**Demo video (1:15):** [`long-tail-scout-demo.mp4`](long-tail-scout-demo.mp4) —
screen recording of the real app in pro mode (BONK 93 + CLAUDIA 83 + unknown-mint
35 scouts) with English narration.

## Quick start (no API key needed)

```bash
npm install
npm start
# open http://localhost:3000
```

Requirements: Node.js 22+. No build step, no database, no paid services.
The app runs fully in **free demo mode** against the public CoinGecko API
(`https://api.coingecko.com/api/v3`) plus the public Solana RPC.

## Optional: CoinGecko API key

Copy `.env.example` to `.env` and set `COINGECKO_API_KEY` **only if you have
your own key** (e.g. the free hackathon Analyst key). With a key the server
switches to the Pro base URL (`https://pro-api.coingecko.com/api/v3`) and
unlocks key-gated enrichment: GT Score, top pools + top-pool detail (pool age,
reserves, DEX), pool OHLCV (7d move + daily volatility from the pool's own
candles), and top holders (Analyst+) as a fallback when the public Solana RPC
rate-limits `getTokenLargestAccounts`. Without a key those fields are honestly
shown as unavailable — never fabricated. Note: the token-info endpoint does
**not** return a holder count, so no holder count is ever shown.

```bash
cp .env.example .env
# edit .env: COINGECKO_API_KEY=<your key>   (never commit .env)
```

See [`.env.example`](.env.example). `.env` is git-ignored.

## How to use

1. **Paste a mint address** — e.g. BONK `DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263` — and press *Scout this token*.
2. Or type a **name/symbol** (`jupiter`, `dogwifhat`), or click any token in the
   **Top Solana ecosystem tokens** watchlist, or any **trending Solana pool**.
3. Read the memo:
   1. **Identity & security** — name, logo, CoinGecko rank, mint/freeze authority, supply, top-10 holder share, GT Score (key mode).
   2. **Liquidity** — top pool, liquidity USD, FDV, market cap, 24h volume and trades.
   3. **Price action** — live price, 24h/7d change, daily volatility from the 7-day history, distance from ATH.
   4. **Comparables** — 3–5 tokens in the same CoinGecko category with the nearest market cap (or nearest-FDV pools when the category list has no close peer).
   5. **Verdict + plain-language summary** — what the data says, in one paragraph.
4. Expand the **Trust Score breakdown** and the **agent trace** to see exactly how
   every point was earned and which endpoint produced each number.

Example results (live, 8 Dec 2026, **with the free hackathon Analyst key**): BONK **93/100 RESEARCH**,
Jupiter **86/100 RESEARCH**, CLAUDIA (trending pool) **83/100 RESEARCH**,
an unknown mint **35/100 AVOID**.
In free demo mode (no key) the same scouts score BONK 87, Jupiter 83, CLAUDIA 72,
unknown 35 — the key adds GT Score, top-pool detail (pool age + reserves),
pool OHLCV (real 7d move + volatility) and top holders as a fallback when the
public Solana RPC rate-limits. **Demo video below was recorded in pro mode with
the free hackathon Analyst key** (BONK 93, CLAUDIA 83, unknown mint 35); the
screenshots above show the same key-mode memos.

## How the Trust Score works

Fixed weights, shown with every memo. The score is **our computation** — CoinGecko
only supplies raw data.

| Factor | Max | What it measures | Source |
|---|---|---|---|
| Mint & freeze authority | 25 | Revoked authorities score full marks; active ones score 0 | Solana RPC `getAccountInfo` |
| Liquidity depth | 20 | Pool reserves in USD when the mint's pool is in the trending/new list; otherwise 24h volume as a labelled proxy. A key-mode top-pool reserve is shown in the memo but never used for this score (one pool is not representative — the coin aggregate is) | `trending_pools` · `reserve_in_usd`, else `/coins/{id}` · `total_volume` |
| Volume vs size | 15 | 24h volume as % of FDV | `trending_pools` · `volume_usd` / `fdv_usd`, else `/coins/{id}` · `total_volume` / FDV |
| Price stability (7d) | 15 | 7-day move + daily volatility (std dev of log returns) | Pool OHLCV (key mode), else `/coins/{id}/market_chart?days=7` |
| Holder concentration | 10 | Share owned by the top 10 wallets (neutral 5/10 when neither source answers) | Solana RPC `getTokenLargestAccounts`, fallback CoinGecko `top_holders` (key mode) |
| Listing & track record | 15 | Listed on CoinGecko (+7) + pool age (+0–8; trending pool, or key-mode top pool) | `/coins/{id}` + pool data |

**Verdict:** ≥ 70 RESEARCH · 40–69 CAUTION · < 40 AVOID.
Research only — not financial advice.

## How CoinGecko API is used

All CoinGecko calls are proxied server-side (`server.js`); the browser never
talks to CoinGecko. Responses are cached for 60 seconds and upstream calls are
throttled, with clear messages (and stale-cache fallback) on rate limits.

| Endpoint | Role in the product | Free demo (no key) |
|---|---|---|
| `GET /onchain/networks/solana/trending_pools` + `/new_pools` | Watchlist pools; resolve a mint → pool; liquidity, FDV, volume, pool age | ⚠️ **Unreliable** — CoinGecko serves these for a few calls, then answers 401 for a while, then serves them again (verified 8 Dec 2026). Treated as opportunistic enrichment; a failure never breaks a memo. Reliable with a key (Pro base URL). |
| `GET /coins/list?include_platform=true` | Resolve any mint → CoinGecko id (backbone of mint lookup) | ✅ Works |
| `GET /coins/{id}` | Identity, logo, categories, market cap, FDV, volume, ATH, Solana mint cross-check | ✅ Works |
| `GET /coins/{id}/market_chart?vs_currency=usd&days=7` | 7d change + realised volatility | ✅ Works |
| `GET /simple/price` | Live price | ✅ Works |
| `GET /search?query=` | Name/symbol lookup | ✅ Works |
| `GET /search/trending` | Trending discovery | ✅ Works |
| `GET /coins/markets?category=` | Watchlist (Solana ecosystem) + nearest-cap comparables | ✅ Works |
| `GET /coins/categories` | Map category display names → ids for `/coins/markets` | ✅ Works |
| `GET /onchain/simple/networks/solana/token_price/{address}` | Live token price (key mode) | 🔑 401 without key |
| `GET /onchain/networks/solana/tokens/{address}/info` | GT Score, description, websites, Twitter handle (key mode). The endpoint does **not** return a holder count. | 🔑 401 without key |
| `GET /onchain/networks/solana/tokens/{address}?include=top_pools` | Top pools (key mode) | 🔑 401 without key |
| `GET /onchain/networks/solana/pools/{pool}` | Top-pool detail (key mode): pool name, DEX, reserves, volume, FDV, creation date → pool age | 🔑 401 without key |
| `GET /onchain/networks/solana/tokens/{address}/top_holders` | Top-10 holder shares (key mode, Analyst+); fallback when Solana RPC rate-limits | 🔑 404 without key |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/day` | Pool OHLCV volatility (key mode) | 🔑 401 without key |

Verified live with `curl` on 8 Dec 2026 from the public demo API. The key-gated
rows are implemented in `server.js` (key-mode enrichment) but are never called
without a key, and the UI labels them as requiring a key instead of inventing values.

## How Solana is used

Solana is not just a label — the security half of the memo comes from Solana itself:

- **Mint authority / freeze authority / supply / decimals** via the public Solana
  RPC `getAccountInfo` (parsed mint account). A still-active mint authority means
  new supply can be created; a still-active freeze authority means holders can
  be frozen. Both revoked is the strongest structural signal in the score (25 pts).
- **Top-10 holder concentration** via `getTokenLargestAccounts` (best-effort across
  several free public RPC endpoints; scored neutral when the public RPC rate-limits).
- **All token data is Solana on-chain data**: every scout starts from a Solana mint
  address or a Solana pool, and pool/FDV/liquidity figures are Solana-pool figures
  from CoinGecko's on-chain endpoints.

## Architecture

```
browser (static HTML/CSS/JS, no build step)
   │  /api/trending  /api/scout  /api/health
   ▼
Express server (server.js, Node 22)
   ├─ CoinGecko proxy: 60s cache, throttling, 429 retry + stale fallback
   ├─ Pipeline: pools → mint→id → coin → price history → comparables
   │             → Solana RPC checks → key-mode enrichment → score
   └─ .env (optional COINGECKO_API_KEY, SOLANA_RPC_URL, PORT) — never committed
```

```
long-tail-scout/
├── server.js            # Express server + CoinGecko proxy + scout pipeline + scoring
├── package.json         # npm install && npm start
├── .env.example         # optional key config (no real key)
├── .gitignore           # node_modules, .env
├── public/
│   ├── index.html       # UI (attribution + disclaimer on every data screen)
│   ├── styles.css
│   └── app.js           # watchlist + memo rendering (every number shows its source)
└── screenshots/         # real screenshots of the running app
```

## Compliance notes

- **Attribution:** "Data by CoinGecko API" appears in the header, the footer, and
  the memo itself.
- **Our scores, not CoinGecko's:** the UI and this README state that Trust Scores,
  verdicts and summaries are computed by LongTail Scout. GT Score (a real CoinGecko
  field) is only shown in key mode and labelled as such.
- **No fabricated data:** unavailable figures are shown as unavailable with the
  reason (e.g. "Needs CoinGecko API key", "public RPC rate-limited"), never invented.
- **No secrets in the repo:** `.env` is git-ignored; only `.env.example` (no real key)
  is committed. The browser never sees any key.
- **Original work:** built from scratch for this hackathon (1–15 Dec 2026); not a
  reskin of any Builder Kit recipe. What is original here, not in the kit
  recipes: a full **agent trace** where every number in the memo is labelled
  with the exact endpoint that produced it; a fixed-weight **6-factor Trust
  Score** with a published rubric; **dual-source 7d verification** (pool OHLCV
  vs coin market_chart, both shown with sources when they disagree); and an
  **honest-gap design** — figures that cannot be verified are shown as
  unavailable with the reason, never invented.

## Limitations (honest)

- The free demo CoinGecko API rate-limits aggressively (~5–15 calls/min); a full
  scout takes ~10–45s because the server throttles politely. With an Analyst key
  it is much faster.
- On-chain pool endpoints flap between 200 and 401 in free mode (see table above);
  the product is designed to degrade gracefully, but pool-only tokens are scouted
  best when the endpoints answer or with a key. With a key they are stable.
- The public Solana RPC rate-limits `getTokenLargestAccounts`, so holder
  concentration is often unavailable from the RPC and scored neutral — unless a
  key is set, in which case CoinGecko `top_holders` fills it in (labelled in the
  memo and trace).
- Pool OHLCV and the coin's `market_chart` can disagree on the 7d move (verified
  on CLAUDIA, 8 Dec 2026: market_chart +86% vs pool OHLCV about −3%): the
  market chart uses hourly points and caught an intraday dip on 1 Dec, while the
  pool OHLCV uses daily closes. Both numbers stay visible in the agent trace
  with their sources; the memo's 7d move comes from the pool OHLCV when a pool
  is available.

## Team

Built by [@abditjikahuripan](https://github.com/abditjikahuripan) (X: @AbdieTjikahurip)
for the Long Tail hackathon, AI Agents track. Submission deadline 15 Dec 2026 23:59 UTC.
