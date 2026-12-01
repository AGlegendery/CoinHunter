# Research reference: early signals and rug risk on Pump.fun

**Status: unvalidated research reference.** This document records a research report
supplied by the operator in November 2026. It is treated as a source of **hypotheses**
for data collection and feature design, not as evidence of predictive power and not as
a set of trading rules.

Nothing in this file is allowed to influence a real decision until it has been tested
against labelled outcomes in paper trading (Phase 9) and backtesting (Phase 10).

---

## 1. Purpose and standing

The report proposed a set of observable behaviours that may separate early opportunities
from rug pulls. We adopt it in three ways only:

1. as a **collection spec** — which facts to record, with what timing and provenance
2. as a **feature catalogue** — candidate inputs for the scoring engine
3. as a **configurable threshold set** — stored as data, disabled by default

We do **not** adopt it as:

- a profitability model
- a probability estimate of any outcome
- a production rule set
- a replacement for deterministic risk checks

## 2. Findings and how the architecture encodes them

### 2.1 Creator history must be persistent

**Finding.** Creator behaviour repeats. Track each creator wallet and every observed
launch, then label outcomes later (rug, failed, survived, graduated). An unknown creator
must never be assumed safe.

**Encoding.** Tables `creators` and `creator_launches`:

- `creators` keeps first/last observation, launch counts, rug/failed/survived/graduated
  counters, and `is_known` (0 by default)
- `creator_launches` keeps `creator_wallet`, `token_mint`, `launched_at_ms`,
  `observed_at_ms`, `outcome_label` (constrained to
  `unknown|rug|failed|survived|graduated`), `labeled_at_ms`, `label_source` and
  `label_confidence`
- a label cannot exist without a label timestamp; an unlabelled launch cannot carry one
- counters are recomputed from labelled rows, so re-labelling is idempotent
- `unknown` is the default state and is treated as unsafe, not neutral

### 2.2 Early wallet behaviour, not raw buyer counts

**Finding.** Unique wallets overstate real demand. Funding relationships, shared
funders, bundle wallets and early selling all matter. Record what early clusters still
hold at T+10 and T+30.

**Encoding.** Tables `wallet_participants` and `wallet_links`:

- roles: `creator`, `first_buyer`, `early_buyer`, `bundle`, `funder_linked`
- `funding_source_wallet` is mandatory for `funder_linked` rows and cannot equal the
  wallet itself
- `holding_t10_pct` and `holding_t30_pct` are bounded to `[0,100]`
- `is_independent` plus `cluster_id` separate "unique wallets" from "unique independent
  participants"
- the view `v_participation_summary` exposes both counts side by side, so a report can
  never quietly use wallet count as demand

### 2.3 Bonding-curve snapshots at T+5, T+10, T+30

**Finding.** Capture SOL reserves, trade counts, unique buyers and curve progress at
fixed offsets. Graduation alone is not a success signal.

**Encoding.** Table `curve_snapshots`:

- `t_offset_min` restricted to `5|10|30`
- one row per token and offset (`UNIQUE (token_mint, t_offset_min)`)
- `trade_count = buy_count + sell_count` when all three are present
- `curve_progress_pct` bounded to `[0,100]`

### 2.4 Only real observations count

**Finding (operator requirement).** Data from a window that was not actually observed
must not be stored as if it had been.

**Encoding.** Three independent guards:

1. `observation_kind` only accepts the value `observed`
2. `CHECK (observed_at_ms BETWEEN window_start_ms AND window_end_ms)`
3. the repository refuses an out-of-window timestamp with
   `DATA_QUALITY_BLOCKED (observation_outside_window)`

There is no `is_estimate` flag to abuse and no back-fill path. Reconstructed data would
require a new, explicitly separate table and a new review — it cannot be written here.

### 2.5 Post-migration monitoring (PumpSwap)

**Finding.** After migration, watch new unique buyers, buy/sell ratio, volume relative
to pool liquidity, and whether early clusters are selling.

**Encoding.** Table `pool_snapshots`:

- `venue` (`pumpswap|raydium|other`), `pool_address`, `bucket_min` (`5|10|30|60`)
- `UNIQUE (token_mint, pool_address, bucket_min)` prevents double-counting a bucket
- `volume_to_liquidity` and `early_cluster_sold_pct` are explicit columns rather than
  derived prose
- `provenance_*` and `data_quality` are mandatory

### 2.6 Social analysis is optional and secondary

**Finding.** X metrics in the report are hypotheses. No paid X dependency.

**Encoding.**

- `source-registry.ts` marks `x-api` as `disabled` with the cost reason
- social sources implement an optional, independently replaceable contract
- `social_mentions` records `is_probable_bot`, `sentiment` and the author identity, so
  quality can be evaluated instead of assumed
- `social_trends` requires `independent_author_count` alongside `mention_count`; a spike
  from one author is not a trend
- no social metric can bypass a hard block

### 2.7 Separate opportunity and rug-risk scores

**Finding.** One blended score hides the thing that matters most: risk of loss.

**Encoding.**

- `ai_analyses` has `opportunity_score` and `rug_risk_score`, each `CHECK (0..100)`
- a `complete` analysis must carry both, plus `confidence`
- otherwise the row must be `insufficient_data` with both scores `NULL`
- `feature_vectors` stores every raw feature with its own provenance, so any score can
  be reconstructed
- hard-block reasons are stored on the analysis (`hard_block_reasons_json`), which makes
  a veto explainable after the fact
- scores are documented everywhere as heuristic ranks, never probabilities

### 2.8 Thresholds are configuration, not code

**Finding.** Every number in the report is experimental.

**Encoding.** `config/thresholds.research.json`:

- `experimental: true`, `validated: false`
- every hard-block rule ships `enabled: false`
- the loader refuses to activate rules without an explicit operator override
- the database refuses `active = 1` while `validated = 0`
- weights must sum to 100 and observation windows must be exactly `[5, 10, 30]`, so a
  silent edit cannot quietly change the model

**Observed calibration (2026-11-30, still unvalidated).** A live `scan:once` produced
148 market snapshots with none at or above the original `$3,000` candidate floor
(maximum about `$2,314`, most well under `$300`). `signal.hunt.minLiquidityUsd` was
therefore lowered to `$100` as an experimental observation, not as a validated
trading rule; `validated` remains `false`. Separately, the pump.fun adapter treats a
reported liquidity below `$1` as partial evidence (NULL) because a live request
returned `canonical_pool_liquidity_usd = 7.09e-8` alongside a valid price and market
cap. The operator's risk policy keeps its own `min_liquidity_usd` default of `$5,000`
and must be configured deliberately; the two numbers are not silently merged.

### 2.9 Manual trading only

**Finding (operator requirement).** No keys, no signing, no automated orders.

**Encoding.**

- config rejects wallet-secret variable names at startup
- no signing library is a dependency (tested)
- `trades.recorded_via` only accepts `manual`
- `README`, `SECURITY.md` and the CLI state the constraint explicitly

## 3. Experimental threshold register

Every entry is a hypothesis. `enabled: false` in the shipped configuration.

| Rule id | Proposal | Parameter | Status |
| --- | --- | --- | --- |
| `creator_unknown` | Block creators with no observed history | `minObservedLaunches: 1` | experimental, unvalidated |
| `creator_prior_rug` | Block creators linked to a labelled rug | `maxPriorRugs: 0` | experimental, unvalidated |
| `early_cluster_holding_high` | Block when early cluster holds too much at T+10 | `maxHoldingT10Pct: 60` | experimental, unvalidated |
| `liquidity_below_minimum` | Block below a USD liquidity floor | `minLiquidityUsd: 5000` | experimental, unvalidated |
| `curve_stalled` | Block when progress stalls between T+10 and T+30 | `minProgressDeltaPct: 5` | experimental, unvalidated |
| `few_independent_buyers` | Block when independent participants are too few | `minIndependentBuyers: 10` | experimental, unvalidated |
| `post_migration_dump` | Block when early cluster dumps after migration | `maxEarlyClusterSoldPct: 70` | experimental, unvalidated |

Score weights (also experimental): social momentum 20, buyer growth 20, trading volume
15, holder distribution 15, liquidity/exit quality 15, creator wallet risk 10, market
momentum 5.

Bands: reject below 60, watchlist 60-74, proposal at 75+. These are **routing bands for
human review**, not expected returns.

## 4. Limitations

These limitations are part of the reference. Ignoring them would be worse than not
using the research at all.

1. **No validated predictor.** The report identifies correlates, not causal drivers. No
   metric in it has been shown to predict profit out of sample.
2. **Social metrics are hypotheses.** X-based signals are the weakest part: small
   samples, unclear bot filtering, and the API is now priced per post read.
3. **Survivorship bias.** Studying tokens that "worked" excludes the far larger set that
   died quietly; rug rates are systematically understated by that framing.
4. **Graduation is not success.** Migration to PumpSwap proves a curve filled, not that
   holders made money. Post-migration dumps are common.
5. **Label quality is unknown.** `rug`, `failed`, `survived`, `graduated` are judgement
   calls. Until labels come from a fixed, documented procedure, creator counters inherit
   that noise.
6. **No free historical data.** Bonding-curve history is not freely available at the
   granularity required. Backtesting therefore starts from the moment this system begins
   recording snapshots. Any earlier "backtest" would be fabricated.
7. **Wash trading and bundles.** Volume and buyer counts can be manufactured. Funding
   graph analysis helps but is incomplete without full transaction tracing, which is
   expensive on public RPC.
8. **Timing sensitivity.** A T+5 observation taken at T+7 is not the same measurement.
   That is why only in-window observations are stored.
9. **Regime change.** Pump.fun mechanics, fees and migration rules change. Thresholds
   calibrated in one regime may be meaningless in the next.
10. **Correlation with market beta.** Early memecoin performance is dominated by overall
    SOL/risk appetite; a token-level score cannot separate that out.
11. **Small operator budget.** With under 100 USD of capital and 2 open positions, the
    sample of real trades will be tiny for a long time. Statistical conclusions will be
    slow to earn.

## 5. How this reference may and may not be used

**May be used for:**

- deciding what to record, and when
- naming features and storing their provenance
- seeding disabled, labelled configuration values
- writing test fixtures that exercise the gates

**May not be used for:**

- producing a signal in Phase 1-8 without paper-trading validation
- describing any score as a probability, expected return, or win rate
- skipping a hard block because the opportunity score is high
- filling missing data with estimates
- enabling a paid API to obtain "better" social numbers

## 6. Validation plan (Phases 9-10)

1. Record snapshots continuously from day one; never back-fill.
2. Label outcomes with a written procedure: what counts as rug, failed, survived,
   graduated, and at what horizon.
3. Run paper trading with the exact production thresholds, frozen per run.
4. Compare against a naive baseline (e.g. random selection among tokens passing only the
   liquidity floor) so the model must beat something.
5. Report sample size, drawdown, and label disagreement alongside any hit rate.
6. Only then consider enabling rules, one at a time, with a recorded config version.
7. Re-validate after any Pump.fun mechanics change.

## 7. Open questions

- What horizon defines "survived" — 1 hour, 24 hours, or until liquidity falls below a
  floor?
- How should cluster detection treat exchange hot wallets and known infrastructure?
- Is T+5 too early to distinguish organic interest from a launch bundle?
- Does post-migration volume/liquidity ratio carry information independent of buyer
  growth?
- What is the minimum independent-buyer count that is not trivially sybil-attackable?
- How much of the observed edge disappears once the operator's own latency is included?

## 8. Provenance of this document

- Source: research report supplied by the operator, November 2026
- Reviewed and encoded: 2026-11-28
- Encoding: schema `002_research.sql`, `config/thresholds.research.json`,
  `src/monitoring/data-quality.ts`
- Review status: **not validated**, no production activation
