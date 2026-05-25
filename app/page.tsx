'use client';

import { useState } from 'react';

type Token = {
  mint: string;
  symbol?: string;
  name?: string;
  logo?: string;
  sold: number;
  bought: number;
  receivedUsd: number;
  spentUsd: number;
  weightedBuyPriceUsd: number;
  weightedSellPriceUsd: number;
  athPriceUsd: number;
  athTs?: number;
  currentPriceUsd: number;
  jeetedUsd: number;
  jeetedMultiplier: number;
  realizedPnlUsd: number;
  trades: number;
};

type Swap = {
  signature: string;
  ts: number;
  tokenMint: string;
  tokenAmount: number;
  quoteMint: string;
  quoteAmount: number;
  side: 'buy' | 'sell';
};

type ChunkResponse = {
  address: string;
  tokens: Token[];
  swaps: Swap[];
  scanned: { scannedTx: number; totalSignatures: number; totalIsExact: boolean; done: boolean; timedOut?: boolean };
  cursor?: string;
  message?: string;
};

// Frontend-side aggregated state across multiple chunks
type ScanState = {
  address: string;
  tokenMap: Map<string, Token>;     // mint -> merged Token agg
  scannedTx: number;
  totalSignatures: number;
  totalIsExact: boolean;
  done: boolean;
  cursor?: string;
  message?: string;
};

const fmtUsd = (n: number) => {
  if (!isFinite(n) || n === 0) return '$0';
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(2)}K`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4)}`;
};

const fmtPrice = (n: number) => {
  if (!isFinite(n) || n === 0) return '—';
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toExponential(2)}`;
};

const fmtAmount = (n: number) => {
  if (!isFinite(n)) return '—';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toPrecision(3);
};

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

// Merge tokens from a new chunk into existing state (sum bought/sold/usd, keep latest metadata).
// NOTE: ATH and jeet math are per-chunk on backend. After merge we recompute weighted prices,
// but we keep the highest ATH seen across chunks and recompute jeet.
function mergeTokens(existing: Map<string, Token>, incoming: Token[]): Map<string, Token> {
  const next = new Map(existing);
  for (const t of incoming) {
    const prev = next.get(t.mint);
    if (!prev) {
      next.set(t.mint, { ...t });
      continue;
    }
    const merged: Token = {
      mint: t.mint,
      symbol: t.symbol ?? prev.symbol,
      name: t.name ?? prev.name,
      logo: t.logo ?? prev.logo,
      bought: prev.bought + t.bought,
      sold: prev.sold + t.sold,
      spentUsd: prev.spentUsd + t.spentUsd,
      receivedUsd: prev.receivedUsd + t.receivedUsd,
      // recompute weighted prices from merged totals
      weightedBuyPriceUsd: 0,
      weightedSellPriceUsd: 0,
      athPriceUsd: Math.max(prev.athPriceUsd ?? 0, t.athPriceUsd ?? 0),
      athTs: (t.athPriceUsd ?? 0) > (prev.athPriceUsd ?? 0) ? t.athTs : prev.athTs,
      currentPriceUsd: t.currentPriceUsd || prev.currentPriceUsd,
      jeetedUsd: 0,
      jeetedMultiplier: 1,
      realizedPnlUsd: 0,
      trades: prev.trades + t.trades
    };
    if (merged.sold > 0 && merged.receivedUsd > 0) {
      merged.weightedSellPriceUsd = merged.receivedUsd / merged.sold;
    }
    if (merged.bought > 0 && merged.spentUsd > 0) {
      merged.weightedBuyPriceUsd = merged.spentUsd / merged.bought;
    }
    if (merged.athPriceUsd > merged.weightedSellPriceUsd && merged.sold > 0) {
      merged.jeetedUsd = (merged.athPriceUsd - merged.weightedSellPriceUsd) * merged.sold;
      merged.jeetedMultiplier = merged.athPriceUsd / merged.weightedSellPriceUsd;
    }
    merged.realizedPnlUsd = merged.receivedUsd - merged.weightedBuyPriceUsd * Math.min(merged.sold, merged.bought);
    next.set(t.mint, merged);
  }
  return next;
}

export default function Home() {
  const [addr, setAddr] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scan, setScan] = useState<ScanState | null>(null);
  const [progress, setProgress] = useState<string>('');

  async function runChunk(continuation: boolean) {
    setError(null);
    if (!addr.trim() && !continuation) { setError('paste a wallet address'); return; }
    setLoading(true);
    setProgress(continuation ? 'continuing scan from where we left off…' : 'connecting to solana mainnet…');

    const stages = continuation
      ? [
          'fetching next chunk of signatures…',
          'parsing token balance changes…',
          'detecting more swaps…',
          'fetching token prices…',
          'updating jeet damage…'
        ]
      : [
          'counting total signatures…',
          'pulling first chunk from public rpc…',
          'parsing token balance changes…',
          'detecting swaps (jupiter/raydium/pump.fun/…)…',
          'fetching token prices from dexscreener…',
          'looking up all-time highs on geckoterminal…'
        ];
    let i = 0;
    const interval = setInterval(() => {
      setProgress(stages[i % stages.length]);
      i++;
    }, 2000);

    try {
      const payload = continuation && scan
        ? {
            address: scan.address,
            cursor: scan.cursor,
            alreadyScanned: scan.scannedTx,
            totalSignatures: scan.totalSignatures
          }
        : { address: addr.trim() };

      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const j: ChunkResponse = await res.json();
      if (!res.ok) throw new Error((j as any).error ?? 'failed');

      const mergedMap = continuation && scan
        ? mergeTokens(scan.tokenMap, j.tokens)
        : mergeTokens(new Map(), j.tokens);

      setScan({
        address: j.address,
        tokenMap: mergedMap,
        scannedTx: j.scanned.scannedTx,
        totalSignatures: j.scanned.totalSignatures,
        totalIsExact: j.scanned.totalIsExact,
        done: j.scanned.done,
        cursor: j.cursor,
        message: j.message
      });
    } catch (e: any) {
      setError(e.message ?? 'something broke');
    } finally {
      clearInterval(interval);
      setLoading(false);
      setProgress('');
    }
  }

  function resetScan() {
    setScan(null);
    setError(null);
  }

  return (
    <main className="relative min-h-screen px-4 py-8 sm:py-16 z-10">
      <div className="max-w-6xl mx-auto">
        <Header />

        <section className="mt-12 sm:mt-20">
          <h1
            className="glitch font-display text-[14vw] sm:text-[10rem] leading-none tracking-tighter text-ink"
            data-text="JEET"
          >
            JEET
          </h1>
          <p className="mt-2 font-mono text-xl sm:text-3xl text-acid">
            <span className="text-blood">&gt;</span> which token did you sell too early?
          </p>
          <p className="mt-4 font-body text-sm sm:text-base text-ink/70 max-w-2xl">
            paste any solana wallet. we scan its on-chain history, find every token
            it sold, and show you — token by token — how much money was left on the table.
            <span className="text-acid"> no signup. no wallet connect. no api keys.</span>
          </p>
        </section>

        <section className="mt-10">
          <div className="brutalist-border bg-bg/80 p-1">
            <div className="flex flex-col sm:flex-row gap-0">
              <input
                value={addr}
                onChange={(e) => { setAddr(e.target.value); if (scan) resetScan(); }}
                onKeyDown={(e) => e.key === 'Enter' && !loading && runChunk(false)}
                placeholder="paste solana wallet address…"
                className="flex-1 bg-transparent px-4 sm:px-6 py-5 font-mono text-base sm:text-xl text-ink placeholder:text-ink/30"
                spellCheck={false}
              />
              <button
                onClick={() => runChunk(false)}
                disabled={loading}
                className="bg-blood text-bg font-mono text-lg sm:text-xl px-6 sm:px-10 py-5 hover:bg-acid hover:text-bg transition-colors disabled:opacity-50 disabled:cursor-wait whitespace-nowrap"
              >
                {loading && !scan ? 'SCANNING…' : 'CHECK DAMAGE →'}
              </button>
            </div>
          </div>

          {loading && (
            <div className="mt-4 font-mono text-acid text-sm cursor">
              {progress}
            </div>
          )}
          {error && (
            <div className="mt-4 font-mono text-blood text-sm">
              [ERR] {error}
            </div>
          )}
        </section>

        {scan && (
          <ResultView
            scan={scan}
            loading={loading}
            onContinue={() => runChunk(true)}
          />
        )}

        {!scan && !loading && <HowItWorks />}

        <Footer />
      </div>
    </main>
  );
}

function Header() {
  return (
    <header className="flex items-center justify-between">
      <div className="font-mono text-acid text-sm tracking-widest">
        <span className="text-blood">[</span>JEET.TERMINAL<span className="text-blood">]</span>
      </div>
      <div className="font-mono text-ink/40 text-xs">
        v1.0 / mainnet-beta
      </div>
    </header>
  );
}

function ResultView({ scan, loading, onContinue }: { scan: ScanState; loading: boolean; onContinue: () => void }) {
  const tokens = Array.from(scan.tokenMap.values());
  const jeeted = tokens.filter((t) => t.jeetedUsd > 0).sort((a, b) => b.jeetedUsd - a.jeetedUsd);
  const remaining = Math.max(0, scan.totalSignatures - scan.scannedTx);
  const progressPct = scan.totalSignatures > 0
    ? Math.min(100, (scan.scannedTx / scan.totalSignatures) * 100)
    : 0;

  return (
    <section className="mt-12 space-y-10">
      {/* SCAN HEADER */}
      <div className="brutalist-border-acid bg-bg/60 p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="font-mono text-xs text-toxic uppercase tracking-widest">
              // {scan.done ? 'scan complete · full history' : 'scan in progress'}
            </div>
            <a
              href={`https://solscan.io/account/${scan.address}`}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-ink hover:text-acid text-sm sm:text-base mt-1 inline-block"
            >
              {short(scan.address)} ↗
            </a>
          </div>
          <div className="flex gap-6 font-mono text-xs">
            <div>
              <div className="text-ink/40 uppercase">tx scanned</div>
              <div className="text-ink text-lg">
                {scan.scannedTx}
                <span className="text-ink/40">/{scan.totalIsExact ? scan.totalSignatures : `${scan.totalSignatures}+`}</span>
              </div>
            </div>
            <div>
              <div className="text-ink/40 uppercase">tokens</div>
              <div className="text-ink text-lg">{tokens.length}</div>
            </div>
            <div>
              <div className="text-ink/40 uppercase">jeeted</div>
              <div className="text-acid text-lg">{jeeted.length}</div>
            </div>
          </div>
        </div>

        {/* PROGRESS BAR */}
        <div className="mt-5">
          <div className="h-2 w-full bg-ink/10 relative overflow-hidden">
            <div
              className="absolute inset-y-0 left-0 bg-acid transition-all duration-500"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="mt-2 font-mono text-[10px] text-ink/50 flex justify-between">
            <span>{progressPct.toFixed(1)}% scanned</span>
            {!scan.done && <span>{remaining}{scan.totalIsExact ? '' : '+'} tx remaining</span>}
            {scan.done && <span className="text-toxic">complete</span>}
          </div>
        </div>

        {/* CONTINUE BUTTON */}
        {!scan.done && (
          <div className="mt-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="font-mono text-xs text-amber">
              [INFO] first {scan.scannedTx} tx scanned. tap continue to scan the next chunk.
            </div>
            <button
              onClick={onContinue}
              disabled={loading}
              className="bg-acid text-bg font-mono text-sm px-5 py-3 hover:bg-blood hover:text-bg transition-colors disabled:opacity-50 disabled:cursor-wait whitespace-nowrap"
            >
              {loading ? 'SCANNING…' : `CONTINUE SCAN (+${Math.min(1000, remaining || 1000)} TX) →`}
            </button>
          </div>
        )}
      </div>

      {scan.message && (
        <div className="brutalist-border bg-bg/60 p-6 font-mono text-amber text-sm">
          [INFO] {scan.message}
        </div>
      )}

      {/* PER-TOKEN JEET CARDS */}
      {jeeted.length > 0 && (
        <div>
          <h2 className="font-display text-3xl sm:text-5xl text-blood mb-6">
            tokens you jeeted ({jeeted.length})
          </h2>
          <div className="space-y-6">
            {jeeted.map((t, idx) => (
              <JeetCard key={t.mint} token={t} rank={idx + 1} />
            ))}
          </div>
        </div>
      )}

      {jeeted.length === 0 && !scan.message && tokens.length === 0 && (
        <div className="brutalist-border bg-bg/60 p-8 text-center font-mono text-ink/60">
          no swaps detected yet in the scanned range.
        </div>
      )}

      {jeeted.length === 0 && !scan.message && tokens.length > 0 && (
        <div className="brutalist-border bg-bg/60 p-8 text-center font-mono text-ink/60">
          {tokens.length} token{tokens.length === 1 ? '' : 's'} traded so far — no jeets detected yet.
          {!scan.done && ' continue the scan to check older trades.'}
        </div>
      )}
    </section>
  );
}

function JeetCard({ token, rank }: { token: Token; rank: number }) {
  const shareText = `i jeeted $${token.jeetedUsd.toFixed(0)} on $${token.symbol ?? 'a token'} 💀\n\nsold at ${fmtPrice(token.weightedSellPriceUsd)}, ath was ${fmtPrice(token.athPriceUsd)}\n\n${token.jeetedMultiplier.toFixed(1)}x missed. check yours:`;
  const shareUrl = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div className="brutalist-border bg-blood/5 p-6 sm:p-8">
      {/* HEADER ROW */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-4">
          <div className="font-mono text-blood text-xs">#{rank.toString().padStart(2, '0')}</div>
          {token.logo ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={token.logo} alt="" className="w-14 h-14 sm:w-16 sm:h-16 rounded-full border-2 border-ink" />
          ) : (
            <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-cyber/40 flex items-center justify-center font-mono text-ink text-sm border-2 border-ink">
              {(token.symbol ?? '?').slice(0, 3)}
            </div>
          )}
          <div>
            <div className="font-display text-2xl sm:text-4xl text-ink">
              {token.symbol ?? short(token.mint)}
            </div>
            <div className="font-mono text-xs text-ink/50">{token.name ?? short(token.mint)}</div>
          </div>
        </div>
        <a
          href={`https://dexscreener.com/solana/${token.mint}`}
          target="_blank"
          rel="noreferrer"
          className="font-mono text-xs text-acid hover:text-ink"
        >
          chart ↗
        </a>
      </div>

      {/* BIG JEET NUMBER */}
      <div className="mt-6 sm:mt-8">
        <div className="font-mono text-xs text-ink/50 uppercase tracking-widest">you jeeted</div>
        <div className="flex items-end gap-4 flex-wrap mt-1">
          <div className="font-display text-5xl sm:text-7xl text-blood leading-none">
            {fmtUsd(token.jeetedUsd)}
          </div>
          <div className="font-mono text-2xl sm:text-3xl text-amber pb-2">
            ({token.jeetedMultiplier.toFixed(1)}x missed)
          </div>
        </div>
      </div>

      {/* DETAILS GRID */}
      <div className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-4 pt-6 border-t border-ink/20">
        <Field label="you sold at" value={fmtPrice(token.weightedSellPriceUsd)} color="text-ink" />
        <Field label="ath was" value={fmtPrice(token.athPriceUsd)} color="text-acid" />
        <Field label="amount sold" value={fmtAmount(token.sold)} />
        <Field label="received" value={fmtUsd(token.receivedUsd)} />
      </div>

      {/* COULD HAVE BEEN */}
      <div className="mt-4 font-mono text-xs text-ink/60">
        if you had held that {fmtAmount(token.sold)} ${token.symbol ?? 'tokens'} to the top, you would have gotten{' '}
        <span className="text-acid">{fmtUsd(token.sold * token.athPriceUsd)}</span> instead of{' '}
        <span className="text-ink">{fmtUsd(token.receivedUsd)}</span>.
      </div>

      <div className="mt-6 flex flex-wrap gap-3">
        <a
          href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText + ' ' + shareUrl)}`}
          target="_blank"
          rel="noreferrer"
          className="bg-ink text-bg font-mono text-xs px-3 py-2 hover:bg-acid"
        >
          POST ON X →
        </a>
      </div>
    </div>
  );
}

function Field({ label, value, color = 'text-ink' }: { label: string; value: string; color?: string }) {
  return (
    <div>
      <div className="font-mono text-[10px] text-ink/40 uppercase tracking-wider">{label}</div>
      <div className={`font-mono text-base sm:text-lg mt-1 ${color}`}>{value}</div>
    </div>
  );
}

function HowItWorks() {
  return (
    <div className="mt-16 grid grid-cols-1 md:grid-cols-3 gap-6">
      <Step n="01" title="we read the chain">
        public solana rpc gives us every signature your wallet ever signed. we parse the token balance changes in each tx.
      </Step>
      <Step n="02" title="we find your swaps">
        for every swap (jupiter, raydium, pump.fun, bags, bonk, anything) we record token in, token out, price, timestamp.
      </Step>
      <Step n="03" title="we calculate the damage">
        for each token you sold, we pull its all-time high from geckoterminal public ohlcv data. delta = jeet.
      </Step>
    </div>
  );
}

function Step({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <div className="brutalist-border bg-bg/40 p-6">
      <div className="font-mono text-acid text-xs">{n}</div>
      <div className="font-display text-2xl mt-2 text-ink">{title}</div>
      <div className="font-body text-sm text-ink/70 mt-3">{children}</div>
    </div>
  );
}

function Footer() {
  return (
    <footer className="mt-24 pt-8 border-t border-ink/10 font-mono text-xs text-ink/40 flex flex-col sm:flex-row justify-between gap-2">
      <div>
        100% on-chain data · no wallet connect, no signup
      </div>
      <div>
        data: solana rpc · dexscreener · geckoterminal · coingecko
      </div>
    </footer>
  );
}
