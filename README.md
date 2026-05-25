# JEET

> how much did you leave on the table?

Paste any Solana wallet. JEET scans its on-chain history, finds every token sold, and calculates exactly how much money was jeeted by selling before the all-time high.

**100% real on-chain data. No API keys. No signup. No wallet connection. No .env file.**

---

## Stack

- **Next.js 14** (App Router)
- **TypeScript** + **Tailwind CSS**
- Vercel-ready (one click deploy)

## Data sources (all public, all free, all key-less)

| Source | Endpoint | What |
|--------|----------|------|
| Public Solana RPC | `api.mainnet-beta.solana.com` (+ publicnode, drpc, ankr) | Signatures + transaction details |
| DexScreener | `api.dexscreener.com/latest/dex/tokens/...` | Token metadata, current price, pool address |
| GeckoTerminal | `api.geckoterminal.com/api/v2/networks/solana/pools/.../ohlcv/...` | Historical OHLCV → ATH per pool |
| CoinGecko | `api.coingecko.com/api/v3/coins/solana/market_chart/range` | SOL/USD price at swap times |

All endpoints work without an API key. If a public RPC starts rate-limiting, the code automatically rotates between the 4 RPCs round-robin.

## How the math works

For every token the wallet sold:

```
weighted_sell_price = total_usd_received / total_tokens_sold
jeeted_usd          = (ATH_price - weighted_sell_price) * tokens_sold
missed_multiplier   = ATH_price / weighted_sell_price
```

Then we sum across all tokens to get the headline number.

## Limits

To stay polite to free public RPC endpoints, each scan is capped at:

- **500 signatures** (most recent)
- **250 parsed transactions**
- **8 concurrent RPC calls** with 120 ms pacing

For very active wallets these caps may truncate the oldest history — the UI tells the user when that happens.

## Run locally

```bash
npm install
npm run dev
```

Open http://localhost:3000

## Deploy to Vercel

```bash
# option 1: drag the folder into vercel.com/new
# option 2: from CLI
npm i -g vercel
vercel
```

No environment variables to set. It just works.

## Deploy to GitHub → Vercel

```bash
git init
git add .
git commit -m "init: jeet"
gh repo create jeet --public --source=. --push
# then on vercel.com → New Project → Import the repo → Deploy
```

---

Built by [@talonsprotocol](https://x.com/talonsprotocol).
