import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

// ===== CONFIG =====
const RPC_ENDPOINTS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
  'https://solana.drpc.org',
  'https://rpc.ankr.com/solana'
];

const DEXSCREENER_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens/';
const GECKOTERMINAL_BASE = 'https://api.geckoterminal.com/api/v2';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const STABLE_OR_QUOTE = new Set([SOL_MINT, USDC_MINT, USDT_MINT]);

// CHUNKED SCAN MODE: each request scans up to CHUNK_SIZE tx then returns a cursor.
// Frontend can call again with the cursor to continue.
const CHUNK_SIZE = 1000;        // tx per request
const RPC_CONCURRENCY = 12;     // concurrent individual RPC calls
const RPC_PACING_MS = 60;       // small pacing between waves
const HARD_TIMEOUT_MS = 55_000; // serverless function timeout safeguard

// ===== TYPES =====
type Signature = { signature: string; blockTime: number | null; err: any };

type ParsedSwap = {
  signature: string;
  ts: number;
  tokenMint: string;
  tokenAmount: number;
  quoteMint: string;
  quoteAmount: number;
  side: 'buy' | 'sell';
};

type TokenAgg = {
  mint: string;
  symbol?: string;
  name?: string;
  logo?: string;
  bought: number;
  sold: number;
  spentUsd: number;
  receivedUsd: number;
  weightedBuyPriceUsd: number;
  weightedSellPriceUsd: number;
  athPriceUsd: number;
  athTs?: number;
  currentPriceUsd: number;
  jeetedUsd: number;
  jeetedMultiplier: number;
  realizedPnlUsd: number;
  trades: number;
  firstSwapTs: number;
};

// ===== RPC helper with round-robin + failover =====
let rpcCounter = 0;
function nextRpc(): string {
  const url = RPC_ENDPOINTS[rpcCounter % RPC_ENDPOINTS.length];
  rpcCounter++;
  return url;
}

async function rpcCall(url: string, method: string, params: any[]): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    cache: 'no-store'
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(`RPC: ${j.error.message}`);
  return j.result;
}

// Try every RPC until one succeeds (used for critical sequential calls like signature pagination)
async function rpc<T = any>(method: string, params: any[]): Promise<T> {
  let lastErr: any = null;
  for (let i = 0; i < RPC_ENDPOINTS.length * 2; i++) {
    const url = nextRpc();
    try {
      return await rpcCall(url, method, params);
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw lastErr ?? new Error('all rpc failed');
}

// Single attempt with one fallback — used for high-volume tx fetches where we accept occasional misses
async function rpcSoft(method: string, params: any[]): Promise<any> {
  for (let i = 0; i < 2; i++) {
    const url = nextRpc();
    try {
      return await rpcCall(url, method, params);
    } catch {}
  }
  return null;
}

function isValidSolanaAddress(addr: string): boolean {
  if (typeof addr !== 'string') return false;
  const a = addr.trim();
  if (a.length < 32 || a.length > 44) return false;
  return /^[1-9A-HJ-NP-Za-km-z]+$/.test(a);
}

// Fetch a single chunk of signatures starting from `before` cursor (or newest if not provided).
// Returns the signatures plus a nextCursor (the signature to pass as `before` next time).
async function fetchSignaturesChunk(address: string, before: string | undefined, limit: number): Promise<{ sigs: Signature[]; nextCursor?: string; reachedEnd: boolean }> {
  const batch: Signature[] = await rpc('getSignaturesForAddress', [
    address,
    { limit, before }
  ]);
  if (!batch || batch.length === 0) {
    return { sigs: [], reachedEnd: true };
  }
  const reachedEnd = batch.length < limit;
  const nextCursor = reachedEnd ? undefined : batch[batch.length - 1].signature;
  return { sigs: batch.filter((s) => !s.err), nextCursor, reachedEnd };
}

// Quickly probe total signature count by paginating signatures-only (cheap call).
// Capped at 10 iterations = 10K sigs to avoid burning time on huge wallets.
async function probeTotalSignatures(address: string, deadline: number): Promise<{ approxTotal: number; exact: boolean }> {
  let count = 0;
  let before: string | undefined;
  for (let i = 0; i < 10; i++) {
    if (Date.now() > deadline) return { approxTotal: count, exact: false };
    const batch: Signature[] = await rpc('getSignaturesForAddress', [
      address, { limit: 1000, before }
    ]);
    if (!batch || batch.length === 0) return { approxTotal: count, exact: true };
    count += batch.length;
    if (batch.length < 1000) return { approxTotal: count, exact: true };
    before = batch[batch.length - 1].signature;
  }
  return { approxTotal: count, exact: false };
}

// ===== ROBUST swap parser =====
function parseTxToSwap(tx: any, owner: string): ParsedSwap | null {
  if (!tx || !tx.meta || tx.meta.err) return null;

  const pre = tx.meta.preTokenBalances ?? [];
  const post = tx.meta.postTokenBalances ?? [];

  // Sum net change per (owner, mint). We trust the 'owner' field directly.
  const changes = new Map<string, number>(); // mint -> ui amount delta

  const accumulate = (entries: any[], sign: 1 | -1) => {
    for (const e of entries) {
      if (e.owner !== owner) continue;
      const ui = e.uiTokenAmount?.uiAmount;
      const uiStr = e.uiTokenAmount?.uiAmountString;
      const amt = uiStr != null ? Number(uiStr) : ui != null ? Number(ui) : 0;
      if (!isFinite(amt) || amt === 0 && sign === 1) {} // allow 0 in post (account drained)
      const cur = changes.get(e.mint) ?? 0;
      changes.set(e.mint, cur + sign * amt);
    }
  };

  // post - pre = net change. We add post and subtract pre.
  accumulate(post, 1);
  accumulate(pre, -1);

  // Native SOL change. We need to find owner index in accountKeys (handles both string and parsed forms).
  const msg = tx.transaction?.message;
  let accountKeys: string[] = [];
  if (msg?.accountKeys) {
    accountKeys = msg.accountKeys.map((k: any) => typeof k === 'string' ? k : (k?.pubkey ?? ''));
  }
  // include loaded addresses from v0 lookup tables
  const loaded = tx.meta?.loadedAddresses;
  if (loaded) {
    accountKeys = [...accountKeys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
  }

  const ownerIdx = accountKeys.indexOf(owner);
  if (ownerIdx >= 0 && tx.meta.preBalances && tx.meta.postBalances) {
    const preSol = tx.meta.preBalances[ownerIdx] ?? 0;
    const postSol = tx.meta.postBalances[ownerIdx] ?? 0;
    let solDelta = (postSol - preSol) / 1e9;
    // if owner is fee payer (index 0), add fee back so we ignore network fee
    if (ownerIdx === 0 && tx.meta.fee) {
      solDelta += tx.meta.fee / 1e9;
    }
    if (Math.abs(solDelta) > 0.000001) {
      const cur = changes.get(SOL_MINT) ?? 0;
      changes.set(SOL_MINT, cur + solDelta);
    }
  }

  // Filter meaningful changes
  const entries = Array.from(changes.entries())
    .filter(([, amt]) => Math.abs(amt) > 1e-9)
    .map(([mint, amount]) => ({ mint, amount }));

  if (entries.length < 2) return null;

  const quoteSide = entries.filter((e) => STABLE_OR_QUOTE.has(e.mint));
  const tokenSide = entries.filter((e) => !STABLE_OR_QUOTE.has(e.mint));

  if (quoteSide.length === 0 || tokenSide.length === 0) return null;

  // pick largest absolute movement on each side
  const token = tokenSide.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
  const quote = quoteSide.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];

  // signs must be opposite (one side received, other side gave)
  if (Math.sign(token.amount) === Math.sign(quote.amount)) return null;

  return {
    signature: tx.transaction.signatures[0],
    ts: tx.blockTime ?? 0,
    tokenMint: token.mint,
    tokenAmount: Math.abs(token.amount),
    quoteMint: quote.mint,
    quoteAmount: Math.abs(quote.amount),
    side: token.amount > 0 ? 'buy' : 'sell'
  };
}

async function fetchSwaps(signatures: Signature[], owner: string, deadline: number): Promise<{ swaps: ParsedSwap[]; scannedTx: number; timedOut: boolean }> {
  const swaps: ParsedSwap[] = [];
  let scannedTx = 0;
  let timedOut = false;

  for (let i = 0; i < signatures.length; i += RPC_CONCURRENCY) {
    if (Date.now() > deadline) { timedOut = true; break; }

    const slice = signatures.slice(i, i + RPC_CONCURRENCY);
    const results = await Promise.allSettled(
      slice.map((s) =>
        rpcSoft('getTransaction', [
          s.signature,
          { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }
        ])
      )
    );
    scannedTx += slice.length;

    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        const parsed = parseTxToSwap(r.value, owner);
        if (parsed) swaps.push(parsed);
      }
    }

    if (i + RPC_CONCURRENCY < signatures.length) {
      await new Promise((r) => setTimeout(r, RPC_PACING_MS));
    }
  }
  return { swaps, scannedTx, timedOut };
}

// ===== SOL price via CoinGecko public market_chart (no key) =====
// Fallback to a constant if endpoint unavailable.
type PricePoint = { unixTime: number; value: number };

async function fetchSolPriceSeries(fromTs: number, toTs: number): Promise<PricePoint[]> {
  // CoinGecko public market_chart/range endpoint, no key required for keyless usage
  const url = `https://api.coingecko.com/api/v3/coins/solana/market_chart/range?vs_currency=usd&from=${fromTs}&to=${toTs}`;
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return [];
    const j = await res.json();
    const prices: Array<[number, number]> = j?.prices ?? [];
    return prices.map(([ms, v]) => ({ unixTime: Math.floor(ms / 1000), value: v }));
  } catch {
    return [];
  }
}

function priceAt(series: PricePoint[], ts: number, fallback = 0): number {
  if (!series.length) return fallback;
  let best = series[0];
  let bestDiff = Math.abs(best.unixTime - ts);
  for (const p of series) {
    const d = Math.abs(p.unixTime - ts);
    if (d < bestDiff) { best = p; bestDiff = d; }
  }
  return best.value || fallback;
}

// ===== DexScreener (no key) =====
type DexInfo = {
  symbol?: string;
  name?: string;
  logo?: string;
  priceUsd?: number;
  pairCreatedAt?: number;
  pairAddress?: string;
};

async function fetchDexInfo(mints: string[]): Promise<Record<string, DexInfo>> {
  const out: Record<string, DexInfo> = {};
  for (let i = 0; i < mints.length; i += 30) {
    const slice = mints.slice(i, i + 30);
    const url = DEXSCREENER_TOKENS + slice.join(',');
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) continue;
      const j = await res.json();
      const pairs = j?.pairs ?? [];
      const byMint: Record<string, any> = {};
      for (const p of pairs) {
        // only consider solana pairs
        if (p.chainId !== 'solana') continue;
        const mint = p.baseToken?.address;
        if (!mint || !slice.includes(mint)) continue;
        const liq = p.liquidity?.usd ?? 0;
        if (!byMint[mint] || liq > (byMint[mint].liquidity?.usd ?? 0)) {
          byMint[mint] = p;
        }
      }
      for (const mint of slice) {
        const p = byMint[mint];
        if (!p) continue;
        out[mint] = {
          symbol: p.baseToken?.symbol,
          name: p.baseToken?.name,
          logo: p.info?.imageUrl,
          priceUsd: p.priceUsd ? Number(p.priceUsd) : undefined,
          pairCreatedAt: p.pairCreatedAt ? Math.floor(p.pairCreatedAt / 1000) : undefined,
          pairAddress: p.pairAddress
        };
      }
    } catch {}
  }
  return out;
}

// ===== ATH via GeckoTerminal public OHLCV (no key) =====
// Strategy: fetch OHLCV at multiple resolutions, take the highest 'high' value seen.
// We need a pool address — pass it in from DexScreener data.
async function fetchAth(poolAddress: string, fromTs: number): Promise<{ priceUsd: number; ts: number } | null> {
  if (!poolAddress) return null;
  const now = Math.floor(Date.now() / 1000);
  const span = now - fromTs;

  // Pick coarsest timeframe that covers the span in <=1000 candles, then also pull finer for recent
  // GeckoTerminal supports: day, hour, minute (with aggregate 1/4/5/12/15)
  const queries: Array<{ tf: string; aggregate: number; before?: number }> = [];
  if (span > 100 * 24 * 3600) {
    queries.push({ tf: 'day', aggregate: 1 });
  } else if (span > 10 * 24 * 3600) {
    queries.push({ tf: 'hour', aggregate: 4 });
  } else if (span > 24 * 3600) {
    queries.push({ tf: 'hour', aggregate: 1 });
  } else {
    queries.push({ tf: 'minute', aggregate: 15 });
  }

  let bestPrice = 0;
  let bestTs = 0;

  for (const q of queries) {
    const url = `${GECKOTERMINAL_BASE}/networks/solana/pools/${poolAddress}/ohlcv/${q.tf}?aggregate=${q.aggregate}&limit=1000&currency=usd&token=base`;
    try {
      const res = await fetch(url, {
        headers: { 'accept': 'application/json;version=20230302' },
        cache: 'no-store'
      });
      if (!res.ok) continue;
      const j = await res.json();
      // OHLCV format: [timestamp, open, high, low, close, volume]
      const list: Array<[number, number, number, number, number, number]> = j?.data?.attributes?.ohlcv_list ?? [];
      for (const row of list) {
        const [ts, , high] = row;
        if (high > bestPrice && ts >= fromTs - 3600) {
          bestPrice = high;
          bestTs = ts;
        }
      }
    } catch {}
  }

  if (bestPrice > 0) return { priceUsd: bestPrice, ts: bestTs };
  return null;
}

// ===== aggregation =====
async function aggregate(swaps: ParsedSwap[], dex: Record<string, DexInfo>, solSeries: Array<{ unixTime: number; value: number }>): Promise<TokenAgg[]> {
  const map = new Map<string, TokenAgg>();

  for (const s of swaps) {
    if (!map.has(s.tokenMint)) {
      map.set(s.tokenMint, {
        mint: s.tokenMint,
        bought: 0,
        sold: 0,
        spentUsd: 0,
        receivedUsd: 0,
        weightedBuyPriceUsd: 0,
        weightedSellPriceUsd: 0,
        athPriceUsd: 0,
        currentPriceUsd: 0,
        jeetedUsd: 0,
        jeetedMultiplier: 0,
        realizedPnlUsd: 0,
        trades: 0,
        firstSwapTs: s.ts
      });
    }
    const agg = map.get(s.tokenMint)!;
    agg.trades += 1;
    if (s.ts < agg.firstSwapTs || agg.firstSwapTs === 0) agg.firstSwapTs = s.ts;

    let quoteUsd = 0;
    if (s.quoteMint === USDC_MINT || s.quoteMint === USDT_MINT) {
      quoteUsd = s.quoteAmount;
    } else if (s.quoteMint === SOL_MINT) {
      const solPx = priceAt(solSeries, s.ts);
      quoteUsd = s.quoteAmount * solPx;
    }

    if (s.side === 'buy') {
      agg.bought += s.tokenAmount;
      agg.spentUsd += quoteUsd;
    } else {
      agg.sold += s.tokenAmount;
      agg.receivedUsd += quoteUsd;
    }
  }

  const results: TokenAgg[] = [];
  for (const agg of map.values()) {
    const info = dex[agg.mint];
    agg.symbol = info?.symbol;
    agg.name = info?.name;
    agg.logo = info?.logo;
    agg.currentPriceUsd = info?.priceUsd ?? 0;
    if (agg.sold > 0 && agg.receivedUsd > 0) {
      agg.weightedSellPriceUsd = agg.receivedUsd / agg.sold;
    }
    if (agg.bought > 0 && agg.spentUsd > 0) {
      agg.weightedBuyPriceUsd = agg.spentUsd / agg.bought;
    }
    agg.realizedPnlUsd = agg.receivedUsd - (agg.weightedBuyPriceUsd * Math.min(agg.sold, agg.bought));
    results.push(agg);
  }

  // ATH lookup only for tokens that have a sell event
  const sellTokens = results.filter((r) => r.sold > 0 && r.weightedSellPriceUsd > 0);

  // GeckoTerminal public limit is ~10-30 req/min — process with limited concurrency
  const ATH_CONCURRENCY = 4;
  for (let i = 0; i < sellTokens.length; i += ATH_CONCURRENCY) {
    const slice = sellTokens.slice(i, i + ATH_CONCURRENCY);
    await Promise.all(slice.map(async (r) => {
      const info = dex[r.mint];
      const pairAddress = info?.pairAddress;
      const fromTs = Math.max(r.firstSwapTs - 3600, 0);

      let ath: { priceUsd: number; ts: number } | null = null;
      if (pairAddress) {
        ath = await fetchAth(pairAddress, fromTs);
      }

      if (ath && ath.priceUsd > 0) {
        r.athPriceUsd = ath.priceUsd;
        r.athTs = ath.ts;
      } else if (r.currentPriceUsd > 0) {
        // fallback: at minimum the current price (so jeet is recognized if price went up since sell)
        r.athPriceUsd = Math.max(r.currentPriceUsd, r.weightedSellPriceUsd);
      } else {
        r.athPriceUsd = r.weightedSellPriceUsd;
      }
      if (r.athPriceUsd > r.weightedSellPriceUsd) {
        r.jeetedUsd = (r.athPriceUsd - r.weightedSellPriceUsd) * r.sold;
        r.jeetedMultiplier = r.athPriceUsd / r.weightedSellPriceUsd;
      } else {
        r.jeetedUsd = 0;
        r.jeetedMultiplier = 1;
      }
    }));
    // pacing between waves
    if (i + ATH_CONCURRENCY < sellTokens.length) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  return results;
}

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  const deadline = startedAt + HARD_TIMEOUT_MS;

  try {
    const body = await req.json();
    const { address, cursor: incomingCursor, alreadyScanned = 0, totalSignatures: knownTotal } = body;

    if (!isValidSolanaAddress(address)) {
      return NextResponse.json({ error: 'Invalid Solana address' }, { status: 400 });
    }

    const trimmed = address.trim();

    // First request: probe total. Continuation request: trust knownTotal.
    let totalSignatures = knownTotal as number | undefined;
    let totalIsExact = true;
    if (typeof totalSignatures !== 'number') {
      const probe = await probeTotalSignatures(trimmed, deadline - 5000);
      totalSignatures = probe.approxTotal;
      totalIsExact = probe.exact;
    }

    if (totalSignatures === 0) {
      return NextResponse.json({
        address: trimmed,
        tokens: [],
        swaps: [],
        scanned: { scannedTx: 0, totalSignatures: 0, totalIsExact: true, done: true },
        cursor: undefined,
        message: 'No transactions found for this wallet.'
      });
    }

    // Pull one chunk of signatures starting at the incoming cursor
    const chunk = await fetchSignaturesChunk(trimmed, incomingCursor, CHUNK_SIZE);

    if (chunk.sigs.length === 0) {
      return NextResponse.json({
        address: trimmed,
        tokens: [],
        swaps: [],
        scanned: { scannedTx: alreadyScanned, totalSignatures, totalIsExact, done: true },
        cursor: undefined,
        message: alreadyScanned === 0 ? 'No transactions found for this wallet.' : undefined
      });
    }

    const { swaps, scannedTx: chunkScanned, timedOut } = await fetchSwaps(chunk.sigs, trimmed, deadline);
    const newScanned = alreadyScanned + chunkScanned;

    // Returns swaps + per-mint aggregates for THIS chunk only.
    // Frontend will merge with previous chunks' state.
    let tokens: TokenAgg[] = [];
    if (swaps.length > 0) {
      const minTs = swaps.reduce((m, s) => Math.min(m, s.ts || m), Infinity);
      const maxTs = Math.floor(Date.now() / 1000);
      const solSeries = await fetchSolPriceSeries(Math.max(minTs - 3600, 0), maxTs);
      const mints = Array.from(new Set(swaps.map((s) => s.tokenMint)));
      const dex = await fetchDexInfo(mints);
      tokens = await aggregate(swaps, dex, solSeries);
    }

    // Did this chunk reach the end of history?
    // - chunk.reachedEnd → the signatures pagination returned fewer than CHUNK_SIZE
    // - or we hit timeout but still want to allow continuation from the last processed sig
    const done = chunk.reachedEnd && !timedOut;

    // Cursor for next call: last signature of this chunk (skip if reachedEnd)
    let nextCursor: string | undefined;
    if (!done && chunk.sigs.length > 0) {
      nextCursor = chunk.sigs[chunk.sigs.length - 1].signature;
    }

    return NextResponse.json({
      address: trimmed,
      tokens,
      swaps,            // raw swaps for this chunk (frontend can re-aggregate if needed)
      scanned: {
        scannedTx: newScanned,
        totalSignatures,
        totalIsExact,
        done,
        timedOut
      },
      cursor: nextCursor
    });
  } catch (e: any) {
    console.error('analyze error', e);
    return NextResponse.json(
      { error: e?.message ?? 'Public RPC may be rate-limited — try again in a moment.' },
      { status: 500 }
    );
  }
}
