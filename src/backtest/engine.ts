import type {
  BacktestQualityCount,
  BacktestSignalRow,
  BacktestTradeRow,
} from '../database/repositories/backtest.repository.js';

/**
 * Pure replay report (Phase 10).
 *
 * Every value is derived from rows that exist. No candles are synthesised, no price
 * is interpolated and no sentiment is backfilled. Missing evidence is reported as an
 * exclusion, never as zero. Scores stay ranks; a hit rate is a descriptive ratio of
 * already-known outcomes, not a probability or a guarantee.
 */

export const BACKTEST_ENGINE_VERSION = 'backtest-0.1.0';

const BANDS = [
  { band: '0-49', label: 'below proposal band', max: 49 },
  { band: '50-74', label: 'watchlist band', max: 74 },
  { band: '75-100', label: 'proposal band', max: 100 },
] as const;

export interface BacktestReportInput {
  readonly generatedAtMs: number;
  readonly researchThresholdsValidated: boolean;
  readonly thresholdVersion: string;
  readonly trades: readonly BacktestTradeRow[];
  readonly signals: readonly BacktestSignalRow[];
  readonly snapshotQuality: readonly BacktestQualityCount[];
  readonly staleSnapshots: number;
  readonly openTradeCount: number;
}

export interface ScoreBandReport {
  readonly band: string;
  readonly label: string;
  readonly signals: number;
  readonly matchedTrades: number;
  readonly wins: number | null;
  readonly losses: number | null;
  readonly hitRate: number | null;
  readonly realizedPnlUsd: number | null;
}

export interface BacktestExclusion {
  readonly reason: string;
  readonly count: number;
}

export interface BacktestReport {
  readonly version: string;
  readonly simulated: false;
  readonly generatedAtMs: number;
  readonly researchThresholdsValidated: boolean;
  readonly thresholdVersion: string;
  readonly counts: {
    readonly closedTrades: number;
    readonly openTrades: number;
    readonly signals: number;
    readonly marketSnapshots: number;
    readonly insufficientData: {
      readonly realizedPnlUnknown: number;
      readonly signalsNotComplete: number;
      readonly excludedStaleObservations: number;
      readonly noMatchingSignal: number;
    };
  };
  readonly exclusions: readonly BacktestExclusion[];
  readonly outcomes: {
    readonly wins: number;
    readonly losses: number;
    readonly flats: number;
    readonly realizedPnlUsd: number | null;
    readonly maxDrawdownUsd: number | null;
    readonly costDragUsd: number;
  };
  readonly scoreBands: readonly ScoreBandReport[];
  readonly notes: readonly string[];
}

function bandFor(score: number): string {
  for (const spec of BANDS) {
    if (score <= spec.max) return spec.band;
  }
  return BANDS[BANDS.length - 1]?.band ?? '75-100';
}

/** The most recent signal at or before the manual fill; no future signal leaks. */
function attributeSignal(
  trade: BacktestTradeRow,
  signals: readonly BacktestSignalRow[],
): BacktestSignalRow | undefined {
  let best: BacktestSignalRow | undefined;
  for (const signal of signals) {
    if (signal.token_mint !== trade.token_mint || signal.created_at_ms > trade.opened_at_ms) {
      continue;
    }
    if (
      best === undefined ||
      signal.created_at_ms > best.created_at_ms ||
      (signal.created_at_ms === best.created_at_ms && signal.id > best.id)
    ) {
      best = signal;
    }
  }
  return best;
}

function maxDrawdown(pnls: readonly number[]): number | null {
  if (pnls.length === 0) return null;
  let peak = 0;
  let cumulative = 0;
  let worst = 0;
  for (const pnl of pnls) {
    cumulative += pnl;
    if (cumulative > peak) peak = cumulative;
    const drawdown = peak - cumulative;
    if (drawdown > worst) worst = drawdown;
  }
  return worst;
}

export function buildBacktestReport(input: BacktestReportInput): BacktestReport {
  const known = input.trades.filter((trade) => trade.realized_pnl_usd !== null);
  const unknownPnl = input.trades.length - known.length;
  const incompleteSignals = input.signals.filter((signal) => signal.data_quality !== 'complete').length;
  const usableSignals = input.signals.filter((signal) => signal.data_quality === 'complete');

  let wins = 0;
  let losses = 0;
  let flats = 0;
  let noMatchingSignal = 0;
  let signalNotComplete = 0;
  const pnls: number[] = [];
  const bandMatches = new Map<string, { matched: number; wins: number; losses: number; pnl: number }>();

  for (const trade of known) {
    const pnl = trade.realized_pnl_usd ?? 0;
    pnls.push(pnl);
    if (pnl > 0) wins += 1;
    else if (pnl < 0) losses += 1;
    else flats += 1;

    const signal = attributeSignal(trade, usableSignals);
    if (signal === undefined) {
      if (attributeSignal(trade, input.signals) === undefined) noMatchingSignal += 1;
      else signalNotComplete += 1;
      continue;
    }
    const band = bandFor(signal.opportunity_score);
    const entry = bandMatches.get(band) ?? { matched: 0, wins: 0, losses: 0, pnl: 0 };
    entry.matched += 1;
    entry.pnl += pnl;
    if (pnl > 0) entry.wins += 1;
    else if (pnl < 0) entry.losses += 1;
    bandMatches.set(band, entry);
  }

  const realizedPnlUsd = known.length === 0 ? null : pnls.reduce((sum, pnl) => sum + pnl, 0);
  const costDragUsd = input.trades.reduce(
    (sum, trade) => sum + trade.fees_usd + trade.slippage_usd,
    0,
  );

  const scoreBands: ScoreBandReport[] = BANDS.map((spec) => {
    const signalsInBand = usableSignals.filter(
      (signal) => bandFor(signal.opportunity_score) === spec.band,
    ).length;
    const match = bandMatches.get(spec.band);
    return {
      band: spec.band,
      label: spec.label,
      signals: signalsInBand,
      matchedTrades: match?.matched ?? 0,
      wins: match === undefined ? null : match.wins,
      losses: match === undefined ? null : match.losses,
      hitRate: match === undefined || match.matched === 0 ? null : match.wins / match.matched,
      realizedPnlUsd: match === undefined ? null : match.pnl,
    };
  });

  const insufficientData = {
    realizedPnlUnknown: unknownPnl,
    signalsNotComplete: incompleteSignals,
    excludedStaleObservations: input.staleSnapshots,
    noMatchingSignal,
  };
  const exclusions: BacktestExclusion[] = [
    { reason: 'realized_pnl_unknown', count: insufficientData.realizedPnlUnknown },
    { reason: 'signal_data_quality_not_complete', count: signalNotComplete },
    { reason: 'insufficient_data:signals_not_complete', count: insufficientData.signalsNotComplete },
    { reason: 'insufficient_data:stale_observations', count: insufficientData.excludedStaleObservations },
    { reason: 'insufficient_data:no_matching_signal', count: insufficientData.noMatchingSignal },
  ];

  const notes = [
    'Opportunity and rug scores are heuristic ranks in [0,100], not probabilities of profit.',
    `Research thresholds ${input.thresholdVersion} are ${
      input.researchThresholdsValidated ? 'validated by the operator' : 'experimental and unvalidated'
    }; no result here validates them.`,
    'Signal attribution uses the most recent signal at or before a manual fill; it is not proof of causation.',
    'No synthetic candles, interpolated prices or backfilled sentiment were used.',
    'Rows with unknown P&L or incomplete/stale evidence are counted as exclusions, never filled with zero.',
  ];

  return {
    version: BACKTEST_ENGINE_VERSION,
    simulated: false,
    generatedAtMs: input.generatedAtMs,
    researchThresholdsValidated: input.researchThresholdsValidated,
    thresholdVersion: input.thresholdVersion,
    counts: {
      closedTrades: input.trades.length,
      openTrades: input.openTradeCount,
      signals: input.signals.length,
      marketSnapshots: input.snapshotQuality.reduce((sum, row) => sum + row.count, 0),
      insufficientData,
    },
    exclusions,
    outcomes: {
      wins,
      losses,
      flats,
      realizedPnlUsd,
      maxDrawdownUsd: maxDrawdown(pnls),
      costDragUsd,
    },
    scoreBands,
    notes,
  };
}
