# Architecture

Phase 1 builds the foundation: configuration, storage, logging, monitoring and the
command line. Phase 2 adds an observation-only market scanner on top of it. Phase 3
adds an optional social/news scanner with local attribution and a coverage ledger.
Phase 4 adds a deterministic, on-demand scorer (`hunt`). Phase 5 adds a pre-trade
risk policy and a pure sizing engine. Phase 6 composes the two into risk-managed
recommendations (`recommend`). Phase 7 adds an optional, outbound-only Telegram
delivery of that report. Phase 8 records the operator's own fills and closes.
Phase 9 simulates fills against fresh observed marks in a separate table. Phase 10
adds a read-only replay/dashboard over stored rows. There is no AI/ML model, no
inbound chat command surface and no automated trading.

## Layering

```
index.ts (CLI)
   |
   +-- cli/            command orchestration, human/JSON output
   +-- scanner/        discovery ingest, scan cycle, social cycle, attribution,
                       on-demand hunt scorer
   +-- risk/           pure pre-trade limits, sizing and fail-closed blocks
   +-- recommendation/ risk-managed recommendation over hunt targets
   +-- simulation/     pure arithmetic for simulated P&L, never realized
   +-- backtest/       pure read-only replay report over stored rows
   +-- delivery/       outbound-only Telegram client, injectable in tests
   +-- ai/             optional AI review slot for hunt (Phase 13)
   +-- sources/        PumpPortal, pump.fun v3, DEX Screener, Solana RPC, RSS
   +-- monitoring/     source registry, data-quality gate, health, probe
   +-- database/       driver boundary + repositories + migrations
   +-- config/         env schema, thresholds loader
   +-- core/           errors, clock, logger, http, retry, limiter, breaker
```

Dependency direction is strictly downward. `core` and `config` import nothing from
`database`; repositories never import `cli`; nothing imports `index.ts`.

Every cross-boundary failure is an `AppError` with a stable `code`, so callers decide
between retry, fail-safe (emit no signal) and abort without parsing messages.

## Storage

### Driver boundary

`src/database/driver.ts` defines a synchronous `SqlDriver` interface:

```ts
exec(sql) | run(sql, params) | get<T>(sql, params) | all<T>(sql, params) | transaction(fn) | close()
```

`driver.sqlite-node.ts` is the only file that imports `node:sqlite`. Repositories
depend on the interface, never on the module.

### Why synchronous, and why `node:sqlite`

Both `node:sqlite` (current) and `better-sqlite3` (alternative) are synchronous, so a
synchronous interface maps 1:1 to either and keeps repository code trivial.

**Status of `node:sqlite` (recorded deliberately):** on Node 26.13.0 the module works
without `--experimental-sqlite` and emits no `ExperimentalWarning`, but the API is
still published as a **Release Candidate**. That is the only reason the driver is
isolated. Migration path, if it becomes necessary:

1. add `better-sqlite3` as a dependency
2. implement `driver.better-sqlite3.ts` against the same `SqlDriver` interface
3. switch one factory call in `client.ts`
4. no repository, migration or test change required

The driver enables `foreign_keys`, `busy_timeout` and (for file databases) WAL.

### Schema

23 application tables in eight migrations:

- `001_init.sql` — tokens, market_snapshots, social_mentions, social_trends,
  ai_analyses, signals, user_settings, trades, trade_events, watchlist, system_logs
- `002_research.sql` — creators, creator_launches, wallet_participants, wallet_links,
  curve_snapshots, pool_snapshots, feature_vectors, score_configs
- `003_social.sql` — adds `matched_term` and its indexes to `social_mentions`, plus
  the `social_source_state` coverage ledger
- `004_risk.sql` — adds `min_risk_reward_ratio` and `max_daily_trades` to
  `user_settings`, plus indexes for open-token exposure and trade day boundaries
- `005_manual_trades.sql` — adds `trades.dedupe_key` (unique index) and
  `trades.source` (`manual` only); `realized_pnl_usd` stays nullable by design
- `006_paper_trading.sql` — `paper_trades` with observed-mark provenance and
  `simulated_pnl_usd`; separated from `trades` so risk cannot read simulations
- `007_alerts.sql` — `alert_deliveries`, an outbound-only advisory delivery ledger
  with per-chat dedupe; it never writes a signal, trade or portfolio row
- `008_ai_reviews.sql` — `ai_reviews`, optional AI review verdicts with external
  provenance linked to `ai_analyses`; never modifies deterministic scores
- plus one view, `v_participation_summary`

Migration metadata lives in `schema_migrations`, which is intentionally **not**
counted among the application tables. Each migration is checksummed; editing an
already-applied file is refused as drift.

All tables are `STRICT`. Money columns are USD only. There is no SOL column: SOL
amounts are derived at read time from a price snapshot that must pass a freshness
check.

### Provenance on every observation

Every externally sourced row carries:

| Column | Meaning |
| --- | --- |
| `source` | which adapter produced the row |
| `source_fetched_at_ms` | when the upstream data was actually fetched |
| `source_status` | `ok` / `degraded` / `failed` / `unknown` |
| `data_quality` | `complete` / `partial` / `stale` / `missing` |

Two additional provenance-bearing tables exist for derived data:

- `feature_vectors` stores every raw feature with its own provenance, so a score can
  always be reconstructed from the exact inputs that produced it
- `ai_analyses` stores `algorithm_version` and `score_config_version`

## Phase 2 scanner

The scanner is a pipeline, not a trader. It has three independent inputs and one
sink:

```
PumpPortal websocket ──> discovery ingest ──┐
pump.fun frontend v3 ──> market snapshots ──┼──> market_snapshots
DEX Screener ──────────> market snapshots ──┤    (one row per source)
Solana RPC ────────────> chain snapshots ───┘
```

### Discovery

`src/sources/pumpportal.ts` connects to the free PumpPortal websocket, subscribes to
new-token and migration events, and parses each frame with zod. Unknown or malformed
frames are ignored, never thrown into the loop. Reconnects use capped exponential
backoff with jitter; a watchdog treats a silent socket as stale and reconnects.

`src/scanner/discovery.ts` turns events into durable facts:

- a create event upserts token identity and appends a `creator_launches` row
- a migrate event sets `is_graduated` and `migrated_to_pumpswap` monotonically
- a per-cycle HTTP backfill from `GET /coins?sort=created_timestamp` covers the case
  where the websocket is blocked or briefly down

Discovery never invents a price. The first market observation comes from the market
adapters.

### Market observation

Two adapters implement the same `MarketSource` interface:

- `pump.fun frontend v3` for tokens still on the bonding curve
- `DEX Screener` for graduated / migrated tokens

Selection is by token state, with a fallback: if the preferred adapter has no quote
(not an error), the other is tried. This covers the indexing gap right after
graduation. `market_snapshots` rows keep the source that actually answered, so a
DEX quote is never attributed to pump.fun or vice versa.

### Chain observation

`Solana RPC` supplies token supply and the largest token accounts. Top-10 holder
concentration is computed from those two reads. Total holder count is deliberately
left `null`: it needs `getProgramAccounts`, which is heavy and commonly disabled on
public endpoints. The scanner does not guess it from the largest-20 list.

The public endpoint frequently rate-limits `getTokenLargestAccounts` per method. The
adapter surfaces that as `RateLimitError`, the cycle stops calling the source for the
rest of the cycle, and the next cycle tries again. With `HELIUS_API_KEY` the keyed
endpoint is used instead.

### Scan cycle and loop

`runScanCycle` selects tokens in two tiers so a busy discovery stream cannot starve
older tokens:

- **hot** — first seen inside the hot window (10 min), polled every cycle
- **warm** — older but inside the maximum age, polled once their last market
  observation is older than the refresh interval (5 min), most overdue first

One failing token never aborts the cycle. A source whose circuit opens, or that
returns a rate limit, is skipped for the remaining tokens in that cycle. Every
observation is written at the same `captured_at_ms` but under its own `source`, so a
market quote and a holder-concentration fact remain independently attributable.

`runScanner` owns the loop: optional websocket discovery, a backfill before each
cycle, the cycle itself, and an abort-aware wait between cycles. `--once` runs one
backfill, a bounded discovery window, one cycle, and exits. `SIGINT`/`SIGTERM` abort
the wait and close the websocket.

### Failure semantics

- a missing quote is `skipped`, not a fabricated row
- a network or upstream failure is recorded in `failures` and logged, then the cycle
  continues
- rate limits and open circuits block that source for the rest of the cycle
- `insertMarketSnapshot` refuses rows with no metrics or `missing` provenance
- inserts are idempotent on `(token_mint, captured_at_ms, source)`

## Phase 3 social scanner

The social scanner is deliberately separate from the market scanner: social data is
optional and must never delay or block price collection. It has its own command,
cadence and coverage ledger.

```
Mastodon tag RSS ──┐
crypto news RSS ───┼──> RssSocialSource ──> local attribution ──> social_mentions
Google News RSS ───┘                          (mint/cashtag/hashtag/broad)
                                                     |
                                            coverage ledger
                                                     |
                                              social_trends
```

### Sources

`src/sources/rss.ts` is a narrow RSS 2.0 / Atom / RDF extractor. It reads only title,
link, description, date and author; it never expands external entities and never
fetches a DTD. Feeds are public and keyless. Mastodon tag feeds, three crypto news
feeds and opt-in Google News search are supported; X, Reddit and Telegram public
channels are not available under this project's rules.

Each upstream gets its own `HttpClient`, rate limiter and circuit breaker. A feed
that fails is reported in `SocialFetchResult.failures`; the other feeds still run.

### Attribution

`src/scanner/social-matcher.ts` attributes locally, in a fixed precedence:

1. exact mint address in the text
2. `$SYMBOL` when exactly one tracked token has that symbol
3. `#SYMBOL` under the same uniqueness rule
4. a configured broad term such as `solana` or `memecoin`

A symbol shared by two tracked tokens is reported as ambiguous and never guessed.
Token names are not matched because they are not unique. Mentions are deduplicated
by `(source, external_id)`, where `external_id` is the canonicalized URL, so
re-polling a feed cannot inflate a count.

### Coverage ledger

A trend is a statement about a window of time, so it may only be written for a window
that was actually observed. `social_source_state` records `coverage_start_ms`,
`last_poll_at_ms`, `last_success_at_ms` and `consecutive_failures`.

Coverage resets when:

- the process has no previous state (first poll or restart)
- the previous poll had a failure
- the gap since the last poll exceeds twice the poll interval (capped at one window)
- any feed in the current poll failed or the adapter threw

A completed aligned window is written only when the whole window sits inside the
coverage period and the last successful poll is at or after the window end. Terms
present in the previous window but absent now get exactly one zero row, so a stopped
conversation is observable instead of silently disappearing.

### What is never stored

`sentiment` and `is_probable_bot` stay `NULL`. No keyless feed provides a labelled
sentiment value or an account-age/bot label, and RSS carries no follower, impression
or engagement counts. A missing number is information; an invented one would later
be treated as evidence by scoring.

## Data quality and fail-safe behaviour

`monitoring/data-quality.ts` implements the always-on invariant:

- `complete` + fresh + all required sources present → allowed
- `partial`, `stale`, `missing`, stale timestamp, future timestamp, or a missing
  required source → **blocked**, with machine-readable reason codes

This is not a research threshold and cannot be configured away. It is the reason a
score can never be produced from a broken source.

`deriveQuality()` takes the weakest input: one missing source makes the whole
decision `missing`.

## Scores (Phase 4 baseline)

`src/scanner/hunt.ts` implements a deterministic baseline, `hunt-0.1.0`. It is not an
AI/ML model. Two independent outputs are never merged into one number:

- **Opportunity score** — heuristic rank `[0,100]`
- **Rug risk score** — heuristic rank `[0,100]`, higher means more risk

Rules encoded in the schema and the scorer:

- a `complete` analysis must have both scores and at least one raw feature; otherwise
  status is `insufficient_data`
- scores are `CHECK`-constrained to `[0,100]`
- every feature is persisted with its own provenance in `feature_vectors`
- no column, endpoint or document describes a score as a probability of profit
- hard-block rules are configurable, individually explainable, and can veto any score

### Opportunity features

| Feature | Evidence | Weight key (research value) |
| --- | --- | --- |
| `market_momentum_pct` | 30-minute stored price history | `marketMomentum` (5) |
| `trading_volume_to_liquidity` | latest market snapshot | `tradingVolume` (15) |
| `liquidity_to_market_cap` | latest market snapshot | `liquidityExitQuality` (15) |
| `top10_holder_pct` | latest chain observation | `holderDistribution` (15) |
| `unique_buyer_growth_pct` | stored unique-buyer history, when present | `buyerGrowth` (20) |
| `social_mentions_latest_window` | latest social trend for the mint | `socialMomentum` (20) |
| `creator_risk_score` | creator launch history | `creatorWalletRisk` (10) |

The weighted average is taken over available features only; the available weight
becomes `confidence`. A missing feature is omitted, never replaced with zero.

### Rug-risk features

| Feature | Evidence | Weight |
| --- | --- | --- |
| `risk_holder_concentration` | top-10 holder percentage | 40 |
| `risk_thin_liquidity` | liquidity / market cap | 30 |
| `risk_creator` | creator launch history | 20 |
| `risk_negative_momentum` | 30-minute price change | 10 |

### Target construction

A target is emitted only when the data-quality gate passes, both scores exist, every
enabled hard block is clear, and the configured filters pass. Entry is the latest
observed price. Maximum entry, stop, invalidation and the three targets are derived
from `signal.targets`; review time is `validForMinutes` from the run. Nothing is
estimated.

## On-demand target finder (`hunt`)

`src/cli/hunt.ts` orchestrates one bounded run; `src/scanner/hunt.ts` scores;
`src/database/repositories/hunt.repository.ts` is the read model. There is no
scheduler, daemon or systemd unit.

```
optional refresh: discovery backfill + market/chain cycle
        |
        v
candidate query: age, liquidity, market cap, newest usable market row
        |
        v
freshness / completeness gate (existing data-quality.ts)
        |
        v
feature extraction -> opportunity score + rug-risk score (separate)
        |
        v
hard-block rules -> configured filters -> ranked targets + evidence + blockers
```

Invariants:

- no target when any required source is missing, stale or partial; the command prints
  `insufficient_data` with reason codes instead
- social data is optional: absent trends lower confidence, they never block a target
- an enabled hard-block rule fails closed: if its evidence (creator history,
  participation, curve, pool) is absent, the candidate is blocked and the reason is
  recorded; a rule never passes because its table is empty
- opportunity and rug risk stay separate; there is no merged "buy probability"
- every candidate links to the analysis, features and snapshots that produced it
- the command is read-only: no signing, no orders, no wallet secrets
- it is manual by design; `--no-refresh` analyses stored observations only

## Risk policy (Phase 5)

`src/risk/engine.ts` is a pure function: policy + portfolio snapshot + candidate.
It reads no clock, database or network, so every decision is reproducible in a test.
`src/database/repositories/trades.repository.ts` builds the snapshot: open exposure
grouped by token, open position count, trades opened today and today's realized P&L.
The day boundary is UTC midnight.

The policy lives in `user_settings` and is edited only by `npm run risk`. The engine
checks, in order:

- valid positive entry, stop below entry and target above entry
- configured policy, positive budget and per-trade cap, cap not above budget
- opportunity score at or above the configured minimum
- liquidity present and at or above the configured minimum
- open-position and optional daily-trade count limits
- daily realized-loss limit, using only closed trades whose P&L is known
- reward/risk at or above the configured minimum
- remaining budget and per-token exposure
- final size of at least $1

The size is the minimum of the per-trade cap, remaining budget, remaining token
exposure and the amount whose stop-out plus round-trip costs fits the remaining
daily-loss allowance. It is floored to cents and never rounded up.

Fail-closed cases:

- a closed trade today with `realized_pnl_usd IS NULL` makes today's loss unknown;
  an enabled daily loss limit blocks instead of treating the loss as zero
- missing liquidity blocks; it is never estimated from market cap
- an unconfigured policy blocks every proposal
- a zero or negative size blocks

Warnings are informational: high round-trip cost, a reward/risk close to the floor,
or a size reduced by one of the caps. They never turn a blocked candidate into an
approved one.

## Risk-managed recommendations (Phase 6)

`src/recommendation/engine.ts` consumes the targets produced by `hunt` and the policy
above. It does not re-score the token and does not create a second signal.

```
hunt targets (score, entry, stop, targets, signal id)
        |
        v
load policy + portfolio snapshot
        |
        v
risk engine -> approved / blockers
        |
        v
status: proposed | watchlist | rejected
        |
        v
update the existing signal: status, suggested_investment_usd, reasons, risks
```

Rules:

- a hunt `watchlist` target stays `watchlist`; it is not sized
- a hunt `proposed` target becomes `proposed` only when the risk engine approves,
  otherwise `rejected`
- proposals are allocated in rank order against a working snapshot: an approved
  size consumes budget, an open slot, token exposure and the daily-trade count for
  the rest of the run, so one run cannot suggest more concurrent risk than the
  policy allows
- `accepted` and `expired` signals are never overwritten; the run reports
  `signal_not_updated` instead
- the persisted reasons keep the hunt reasons and append the risk decision; risks
  keep the hunt risks and append blockers and warnings
- estimated profit/loss and breakeven are derived from the suggested size, entry,
  stop, target and the configured round-trip cost; they are arithmetic, not forecasts

`npm run recommend` is one bounded foreground run. It can refresh market/chain data
first, but it never schedules itself and never places an order.

## Configuration

`config/env.ts` validates the environment with zod and rejects wallet-secret variable
names before anything else runs. Booleans are parsed explicitly (`"false"` is false).

`config/thresholds.research.json` holds every research number: weights, score bands,
observation windows, freshness budgets and hard-block rules. The loader enforces:

- weights sum to 100
- observation windows are exactly `[5, 10, 30]`
- an unvalidated configuration cannot activate rules without an explicit override
- `active = 0` is enforced in the database while `validated = 0`

`signal.hunt`, `signal.filters` and `signal.targets` are consumed by `hunt`. They are
operational guard rails around the research scores, not a second scoring model.

## HTTP layer

`core/http.ts` is one client per source:

- token-bucket rate limit (per source, never shared)
- retry with exponential backoff and jitter; `Retry-After` is honoured up to
  `maxRetryAfterMs`, then surfaced as an error instead of stalling a cycle
- circuit breaker (closed → open → half-open) so a dead source stops receiving traffic
- timeout via `AbortSignal.timeout`
- response size cap before parsing
- URL redaction before logging
- `getJson` for REST reads and `postJson` for read-only Solana JSON-RPC

Deliberate non-goals: no user-agent spoofing, no proxy rotation, no Cloudflare
circumvention, no paid API calls. A blocked source is reported, not defeated.

The CLI sets `dns.setDefaultResultOrder('ipv4first')` at startup. On hosts with a
broken IPv6 path, Node's default ordering made the first HTTPS request hang until the
timeout (measured here: 6.8s vs 0.9s for the same endpoint).

## CLI

- `scan` — discovery + market/chain snapshots. Network. `--once`, `--interval`,
  `--limit`, `--max-age-minutes`, `--discovery-seconds`, `--no-discovery`,
  `--no-chain`, `--json`.
- `social` — public Mastodon/news RSS. Network, gated by `ENABLE_SOCIAL=true`.
  `--once`, `--interval`, `--window-minutes`, `--limit`, `--no-mastodon`,
  `--no-rss`, `--no-google-news`, `--json`.
- `hunt` — manual target finder. Refreshes market/chain by default; `--no-refresh`
  analyses stored observations only. `--limit`, `--json`. Never signs or trades.
- `risk` — show or update the stored risk policy. No network, no trade record.
- `recommend` — run `hunt`, apply the risk policy, print a sized recommendation or
  the blockers, and update the existing signal. `--no-refresh`, `--limit`, `--json`.
  Never signs or trades.
- `telegram` — opt-in, outbound-only delivery of the `recommend --no-refresh`
  report to operator-configured numeric chat ids. Reads no chat commands, accepts
  no trading command, and refuses to send unless enabled. `--dry-run`, `--limit`,
  `--json`. A delivery error is reported generically so the token cannot leak.
- `alerts` — **opt-in** advisory loop (`ENABLE_AUTO_ALERTS=true`). Each pass runs
  `hunt` and `recommend` on stored observations, sends the top `ALERT_TOP_N`
  proposals as one message per chat, and records `alert_deliveries`. `--once`,
  `--dry-run`, `--top=N`, `--json`. No trading, signing or inbound chat commands.
  SIGINT/SIGTERM abort between passes.
- `trades` — operator-entered `open`, `close` and `list`. The only trade writer is
  `repositories/manual-trades.repository.ts`; the risk read model is untouched.
  Omitted P&L is stored NULL and blocks the daily-loss path. No network, no broker
  API, no signature proof and no order placement.
- `paper` — simulated `open`, `close` and `list`. A fill needs an approved proposal
  and a complete, fresh observed mark; otherwise the result is `unknown` with no fill
  and no P&L. Rows live in `paper_trades`, never in `trades`. Never a real order.
- `backtest` — read-only replay of stored observations and manual trades. Reports
  `insufficient_data` counts and `null` rates instead of invented values. `--html`
  writes a self-contained static dashboard with no scripts or external endpoints.
- `doctor` — offline: config, thresholds, wallet-secret check, database, schema,
  migrations, source registry, manual-only invariant. Exit 1 only on hard failure.
- `probe` — opt-in live checks, one attempt each, short timeout, diagnostic only.
- `status` — JSON, secret-free, suitable for a future dashboard.
- `db:migrate` — idempotent, checksum-guarded.

## Advisory alert loop and deployment (Phases 11–12)

The opt-in `alerts` loop is the only component that periodically triggers
analysis. `src/alerts/engine.ts` runs `runHunt` and `buildRecommendations` against
stored observations (the separate `scan` process keeps them fresh), selects the
top `ALERT_TOP_N` risk-approved proposals, and sends one advisory message per
configured chat with the outbound-only Telegram client. The shared formatter
lives in `src/delivery/alert-message.ts` and is also used by `telegram`, so ranks
and reward/risk are visible in both surfaces.

Dedupe is stored in `alert_deliveries` (migration 007): the key is
`mint:${floor(nowMs / ALERT_DEDUPE_WINDOW_MS)}`, because hunt recreates signal ids
on every run. Only `sent` rows suppress a repeat; `failed` rows are an audit of
delivery attempts and never became a fill. `ENABLE_AUTO_ALERTS=true` is checked
before any database read or network request; `--once` and `--dry-run` support
safe verification. No chat input is read and no order can be created.

`Dockerfile` and `docker-compose.yml` supervise only `migrate`, `scan`, `social`
(opt-in profile) and `alerts` (opt-in profile). Health is the offline `doctor`
CLI; no HTTP port is exposed and no timer places or signs a trade. See
`docs/DEPLOYMENT.md`.

## Testing

- 30 test files, 345 tests, all offline
- `tests/setup.ts` replaces `fetch` with a thrower for the whole suite
- HTTP-dependent code is tested by injecting a fake `fetch` or a fake JSON client
- the websocket is tested with an injected socket factory, never a real connection
- RSS parsing and the social adapter are tested with an injected text client
- the real CLI is exercised as a child process for `doctor`
- schema tests assert: exactly 22 tables, migration metadata excluded, FK enforcement,
  unique constraints, CHECK constraints, rejected reconstructed observations, and the
  "unvalidated config cannot be active" rule
- `hunt` tests cover scoring, missing/stale inputs, hard blocks, social optionality,
  persistence and CLI output
- `risk` tests cover every limit, cap, fail-closed case, the portfolio snapshot, the
  UTC day boundary, argument parsing and CLI output
- `recommend` tests cover sizing, rejection, watchlist preservation, accepted-signal
  immutability, missing liquidity, reward/risk rejection, JSON output and CLI usage
- `telegram` tests cover opt-in gating, argument parsing, fake-client delivery,
  advisory text, message truncation, invalid chat IDs, abort and token non-disclosure
- `trades` tests cover manual open/close/list, dedupe, provenance events, NULL P&L
  blocking, argument rejection, schema constraints and advisory output
- `paper` tests cover fresh-mark gating, missing/stale marks, simulated P&L,
  risk-snapshot isolation and explicit simulation labelling
- `backtest` tests cover empty/partial history, exclusion counts, band hit rates,
  drawdown, cost drag and escaped static HTML
- `alerts` tests cover the opt-in switch, dry run, top-N selection, one message per
  recipient, dedupe, abort, advisory text and token non-disclosure
- `alert-deliveries` tests cover the STRICT ledger, sent/failed semantics and
  per-chat dedupe
- `ai` tests cover the three provider slots (`openai`, `anthropic`, `codex`), schema
  validation, API key non-disclosure, real deterministic input wiring, `ai_reviews`
  provenance persistence, `AI_REQUIRED` fail-closed blocking, and CLI/alert output

## Optional AI review slot (Phase 13)

`ENABLE_AI_ANALYSIS=true` enables an opt-in second-opinion review inside `hunt`
(and commands that compose `hunt`: `recommend`, `telegram`, `alerts`). `src/ai/review.ts`
uses `buildHuntAiReviewInputs` to extract the deterministic opportunity/rug ranks,
reasons, risks and features for candidates that already passed the data-quality,
hard-block and score gates, then calls `AiClient` (`openai`, `anthropic` or
OpenAI-compatible `codex`). Reviews are persisted in `ai_reviews` (`008_ai_reviews.sql`)
with external provenance. With `AI_REQUIRED=true`, an unavailable or `unfavorable`
verdict blocks the target before any signal is created; when disabled or `AI_REQUIRED=false`,
the deterministic baseline remains unchanged. `AI_API_KEY` is never logged, printed or
included in error details.

## Deliberate omissions in the current baseline

- no AI/ML model; `hunt` is deterministic. Telegram is outbound-only: it sends
  advice, never reads chat commands. Paper trading is simulation only: no real
  orders, no realized P&L and no relaxation of risk rules. The dashboard is a
  static replay, not a live monitor or a validation of research thresholds.
- no automated execution: every `hunt` target and `recommend` size is executed
  manually by the operator
- no trading scheduler or systemd unit: `scan`, `social`, `hunt`, `recommend`,
  `telegram`, `alerts`, `trades`, `paper` and `backtest` are operator-invoked
  foreground processes. The opt-in `alerts` loop may analyse periodically but
  sends advisories only; no unit calls a trade.
- no unrealized P&L in the daily loss limit: only realized P&L from closed trades is
  known without a price mark, and a missing value blocks instead of being estimated
- no historical data import: none is freely available for bonding curves, and
  fabricating it is not acceptable
- no total-holder-count call: `getProgramAccounts` is too heavy for the free tier
- no sentiment or bot classifier: no keyless source provides a label, so the columns
  stay NULL instead of being estimated
- no X, Reddit or Telegram public-channel ingestion: unavailable or outside budget
