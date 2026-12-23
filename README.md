# Long Tail Daily — Solana Market Recap

A **daily Solana market recap generator** for the Long Tail Hackathon
(CoinGecko API × Superteam), Analytics, Data & Media track.

Every morning (in data terms: every load), it turns live CoinGecko onchain
data into something people read and share: biggest 24h movers, volume shifts,
notable new pools, a tokenized-stocks spotlight, an auto-written recap — and a
ready-to-post X thread generated from the same numbers.

![Desktop — top of the page](screenshots/desktop-top.png)
![Desktop — full page](screenshots/desktop-full.png)
![Mobile](screenshots/mobile.png)

## What it does

- **Today's recap** — a paragraph auto-written from the live numbers (not
  hard-coded): SOL/BTC prices, the day's biggest gainer and loser, total
  trending volume, buy/sell flow, new pools, and the tokenized-stock highlight,
  plus the top gainer across all coins when a Pro key is saved.
- **Biggest movers (24h)** — top 5 gainers and top 5 losers among Solana
  trending pools, with price, 24h volume, reserve and DEX, each linked to
  Solscan.
- **Volume shifts** — total 24h volume across trending pools, top 5 pools by
  volume, and the aggregate buy/sell ratio with a split bar.
- **Notable new pools** — pools launched in the last 24h with real early
  volume (24h volume > $1,000), with age, price, volume, reserve and DEX.
- **Long tail: tokenized stocks on Solana** — pools involving a tokenized
  stock (xStocks tickers such as NVDAx, or RWA tickers such as TTWO),
  spotlighted because that is what this hackathon is about.
- **Large caps** — top 3 gainers / losers among the top 50 coins by market
  cap (stablecoins excluded).
- **Generate an X thread** — builds a numbered thread from today's recap
  (summary, gainers, losers, volume, new pools, tokenized stocks), every
  tweet guaranteed under 280 characters, with Copy per tweet and Copy all.

## Run it

No build step, no backend, no dependencies — plain HTML, CSS and vanilla JS.

```bash
# Option 1: open the file directly
open index.html

# Option 2: serve it (recommended)
python3 -m http.server 8000
# then open http://localhost:8000/
```

Deploy it anywhere static: GitHub Pages, Netlify, Vercel, or any file host.

## How CoinGecko API is used

All data comes from the CoinGecko API. Without a key it uses the public API
— no key required. With a saved Pro key it uses the Pro API
(pro-api.coingecko.com). The app calls four endpoints on every refresh
(cached for 5 minutes, see below), plus a fifth Pro-only endpoint when a key
is saved:

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/trending_pools` | Biggest movers, volume shifts, tokenized-stocks spotlight |
| `GET /onchain/networks/solana/new_pools` | Notable new pools |
| `GET /simple/price?ids=solana,bitcoin&vs_currencies=usd&include_24hr_change=true` | SOL / BTC header prices and 24h change |
| `GET /coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50` | Large-cap movers (sorted client-side by 24h change) |
| `GET /coins/top_gainers_losers?vs_currency=usd` | Top gainers/losers across all coins (Pro key only) |

CoinGecko data is attributed wherever it is shown ("Data: CoinGecko API",
linking to https://www.coingecko.com/en/api) and in the footer.

### API key (optional)

The app works without a key. If you have a CoinGecko Pro API key — for example
the complimentary Analyst key from the Long Tail Hackathon — paste it in the
**API settings** section of the page. It is stored only in your browser's
`localStorage` and sent as the `x-cg-pro-api-key` header to
`pro-api.coingecko.com`, for higher rate limits plus the Pro-only top
gainers/losers endpoint. If the key is ever rejected, the app falls back to
the public endpoints automatically. See `.env.example`. **Never commit a real key.**

### Caching and resilience

Responses are cached in `localStorage` for 5 minutes (fewer API calls, faster
repeat loads). If a refresh fails (rate limit, offline), the app shows a
friendly status message and keeps showing the last cached data instead of a
blank page. A failed live refresh never wipes what is already on screen.

### Data snapshot

The live site does not depend on the browser reaching CoinGecko directly:
`data.json` in the repo root is produced by `scripts/fetch-snapshot.py`
from the CoinGecko Pro API and refreshed every ~10 minutes (by a scheduled
workflow). The site renders the snapshot first when it is less than 60
minutes old, then tries a live refresh in the background. Visitors without
a key still see fresh data even when the public API is throttling; the
snapshot only ever contains public market data — never any API key. To
refresh it manually: `python3 scripts/fetch-snapshot.py`.

## How Solana is used

Everything in this app is Solana onchain data:

- Pools, prices, volumes and transactions come from Solana DEXes (PumpSwap,
  Raydium, Meteora, Pump.fun, …) via CoinGecko's onchain endpoints.
- Every pool links out to **Solscan** (`solscan.io/account/<pool address>`)
  so any number can be verified onchain.
- Tokenized stocks in the spotlight are Solana pools whose base or quote
  token is a tokenized equity (NVDAx, TTWO, …) — real-world assets trading
  on Solana DEXes.

No wallet connection is needed: this is a read-only data product. (The
track FAQ confirms a backend is not required — a static site calling the API,
with caching, is fine.)

## Tech

- `index.html` — structure, all sections
- `styles.css` — dark theme, responsive (mobile-first)
- `app.js` — fetch + cache + render + summary generator + X-thread generator
- No frameworks, no build step, no server code, no tracking.

## Attribution

Market data by [CoinGecko API](https://www.coingecko.com/en/api). Built for
the [Long Tail Hackathon](https://superteam.fun/earn/hackathon/long-tail)
(CoinGecko API × Superteam).

Not financial advice — do your own research.
