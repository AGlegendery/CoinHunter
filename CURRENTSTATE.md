# Verified current state — Pump AI Hunter

Snapshot taken **2026-12-02** from `/home/aglegend/pump.Auto`.
This file is the single source of truth for *what actually exists and was verified*.
Do not update it from inspection alone: run the four checks below and paste the
results. For what comes next see [ROADMAP.md](ROADMAP.md); for where files live see
[docs/BUILD-MAP.md](docs/BUILD-MAP.md).

## Verification evidence (most recent run)

All four commands were run from the repository root with no network access:

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed (no errors) |
| `npm test` | **30 test files / 345 tests passed**, all offline; `tests/cli.test.ts` spawns the real CLI as a child process |
| `npm run build` | passed; migrations copied to `dist/database/migrations` |
| `npm run scan:secrets` | `Secret scan: clean (no credential shapes found).` |

Local workspace verification (2026-12-02):

| Command | Result |
| --- | --- |
| `npm run db:migrate` | applied `008_ai_reviews`; schema version 8, 23 tables |
| `npm run doctor` | OK; shows `ai` check, 23 application tables, and the eight migrations |

Live operator-style smoke tests (2026-12-01, keyless and bounded, on a copy of the DB
at `/tmp/opencode/alertcheck` for the policy change):

| Command | Result |
| --- | --- |
| `npm run db:migrate` | applied `007_alerts`; schema version 7, 22 tables |
| `npm run doctor` | OK; shows `alerts` check and the seven migrations |
| `npm run scan:once` | 15 tokens, 13 market + 15 chain snapshots, 5 new, 0 failures |
| `ENABLE_SOCIAL=true npm run social:once` | 45 Mastodon + 76 news feeds fetched, 3 mentions stored, **0 failures** (was 6 feed 404s before the `buildUrl` fix) |
| `npm run alerts:once -- --dry-run` | no recipient → no send; with recipient → candidates counted, no send in dry run |
| `npm run hunt -- --no-refresh --json` | with fresh data: 3 candidates, 0 targets — all filtered by experimental rules (opportunity 22–53 < 55, rug risk 68–82 > 60, top-10 holders > 75%). This is fail-closed behaviour, not an error. The risk policy used for that probe
(`budget=20`, `maxTrade=5`, `minLiquidity=100`) was set **only** on the temporary copy;
the working `data/pump-ai-hunter.db` policy remains unconfigured.

Environment: Node 26.13.0, embedded SQLite via `node:sqlite` (Release Candidate API,
isolated behind `src/database/driver.ts`). Note that the CLI test intentionally
prints a `PRIVATE_KEY` rejection line — that output proves the secret guard works;
it is not a leaked credential.

The workspace is **not a git repository**. There is no history, diff or remote to
consult; describe changes by file path.

## Phase status

| Phase | Scope | Status | Entry point / proof |
| --- | --- | --- | --- |
| 1 | Foundation: config, database, logging, monitoring, CLI, offline tests | Complete | `npm run doctor`, `npm run db:migrate` |
| 2 | Market scanner: discovery, market/chain snapshots, loop | Complete | `npm run scan:once` |
| 3 | Social scanner: keyless RSS, attribution, coverage ledger | Complete | `ENABLE_SOCIAL=true npm run social:once` |
| 4 | Analysis engine: deterministic `hunt` baseline | Baseline complete | `npm run hunt -- --no-refresh`, `tests/hunt.test.ts` |
| 5 | Risk management: policy, limits, position sizing | Complete | `npm run risk`, `tests/risk.test.ts` (22 tests) |
| 6 | Trade recommendation engine | Baseline complete | `npm run recommend -- --no-refresh`, `tests/recommend.test.ts` (13 tests) |
| 7 | Telegram delivery (outbound-only, operator-triggered) | Complete | `npm run telegram -- --dry-run`, `tests/cli-telegram.test.ts` (15 tests) |
| 8 | Manual trade tracking | Complete | `npm run trades -- list`, `tests/trades.test.ts` (18 tests) |
| 9 | Paper trading (simulation only) | Complete | `npm run paper -- list`, `tests/paper.test.ts` (15 tests) |
| 10 | Backtest / dashboard | Complete | `npm run backtest -- --json`, `tests/backtest.test.ts` (11 tests) |
| 11 | Opt-in advisory alert loop | Complete | `npm run alerts:once -- --dry-run`, `tests/alerts.test.ts`, `tests/alert-deliveries.test.ts` |
| 12 | Server deployment | Complete | `Dockerfile`, `docker-compose.yml`, `docs/DEPLOYMENT.md` |
| 13 | Optional AI review slot (`hunt`) | Complete | `ENABLE_AI_ANALYSIS=true`, `src/ai/client.ts`, `src/ai/review.ts`, `008_ai_reviews.sql`, `tests/ai.test.ts` |

"Baseline complete" means deterministic, tested and safe, **not** validated as a
profit model. Research values remain experimental in
`config/thresholds.research.json` (`validated: false`, `experimental: true`).

## Implemented modules and versions

| Module | File | Version / invariant |
| --- | --- | --- |
| Hunt scorer | `src/scanner/hunt.ts` | `hunt-0.1.0`; opportunity and rug risk are separate ranks in `[0,100]` |
| Risk engine | `src/risk/engine.ts` | `risk-0.1.0`; pure `policy + portfolio + candidate → decision` |
| Recommendation engine | `src/recommendation/engine.ts` | `recommend-0.2.0`; statuses `proposed` / `watchlist` / `rejected` |
| Policy store | `src/database/repositories/settings.repository.ts` | whitelisted patch keys, bound values, USD only |
| Portfolio read model | `src/database/repositories/trades.repository.ts` | reads open trades and UTC-day closed trades only; never writes |
| Data-quality gate | `src/monitoring/data-quality.ts` | always on, not configurable away |
| Telegram client | `src/delivery/telegram.ts` | outbound-only; no `getUpdates`, no chat command surface |
| Manual trade writer | `src/database/repositories/manual-trades.repository.ts` | only trade writer; `manual` provenance, deterministic dedupe |
| Paper engine | `src/simulation/engine.ts` | `paper-0.1.0`; arithmetic only, never realized or forecast |
| Backtest engine | `src/backtest/engine.ts` | `backtest-0.1.0`; read-only replay, no synthetic history |
| Config loader | `src/config/index.ts`, `src/config/dotenv.ts` | reads `.env` from cwd; process env wins; secret guard first |
| HTTP client | `src/core/http.ts` | parses base URLs as URLs, preserving query-string API keys; absolute feed URLs are destinations, not paths |
| Alert tick | `src/alerts/engine.ts` | opt-in advisory loop; top-N proposals, one message per chat, dedupe per mint/window; no trading |
| Alert ledger | `src/database/repositories/alert-deliveries.repository.ts` | `sent`/`failed` audit only; never writes a signal, trade or portfolio row |
| Advisory formatter | `src/delivery/alert-message.ts` | shared by `telegram` and `alerts`; scores/R:R visible, manual-execution notice always present |
| AI review slot | `src/ai/client.ts`, `src/ai/review.ts` | opt-in (`ENABLE_AI_ANALYSIS`); `openai`/`anthropic`/`codex`; fail-closed when `AI_REQUIRED=true` |

## What Phase 5 actually delivers

- CLI `npm run risk` shows or updates `user_settings` (no network, no trade write).
- Positive budget and per-trade cap mark the policy configured; otherwise every
  proposal is rejected with a setup hint.
- Checks, in order: valid entry/stop/target, configured policy, score floor, liquidity
  present and sufficient, open-position and daily-trade caps, daily realized-loss
  limit, reward/risk floor, remaining budget, per-token exposure, `$1` minimum.
- Size is `min(per-trade cap, remaining budget, remaining token exposure,
  stop-out allowance)`, floored to cents, never rounded up.
- Fail-closed cases are covered by tests: unknown realized P&L from a closed trade,
  missing liquidity, unconfigured policy, invalid price levels, exhausted caps.
- Round-trip cost is `(2 × (slippage + fee bps)) / 100`; warnings (high cost, thin
  reward, capped size) never turn a block into an approval.

## What Phase 6 actually delivers

- CLI `npm run recommend` runs `hunt`, then builds sized recommendations and updates
  the existing signal's `status`, `suggested_investment_usd`, reasons and risks.
- Hunt `watchlist` stays unsized; a proposed target becomes `proposed` only when the
  risk engine approves, otherwise `rejected`.
- Proposals are allocated in rank order against an in-memory working portfolio, so
  one run cannot overspend budget, open slots, token exposure or daily trade count.
- `accepted` and `expired` signals are never overwritten (`signal_not_updated`).
- Estimated profit/loss and breakeven are arithmetic from size, entry, stop, target
  and configured cost — not forecasts.
- Output ends with `Analysis only. The operator executes every trade manually.`

## What Phase 7 actually delivers

- CLI `npm run telegram` sends one advisory report to operator-configured numeric
  chat IDs; it is the `recommend --no-refresh` report, not a separate scoring path.
- `ENABLE_TELEGRAM=true` is an opt-in master switch: off means no database read and
  no network request. `--dry-run` previews the report without a token or a send.
- The Bot API client never calls `getUpdates` and never parses inbound text; there is
  no chat command surface and no way to trigger a trade from a message.
- Non-numeric chat IDs are ignored and counted. One bounded pass sends at most one
  message per recipient and honours an `AbortSignal`.
- `TELEGRAM_BOT_TOKEN` stays in the request URL, is never logged, and is never
  printed in output: foreign delivery exceptions are replaced with a generic message.
  The wallet-secret guard still rejects private keys, seed phrases and keypairs.
- Every report ends with `Analysis only. The operator executes every trade manually.`
  and notes that scores are experimental ranks, not probabilities of profit.

## What Phase 8 actually delivers

- CLI `npm run trades -- open|close|list` records only what the operator reports.
  No broker API, wallet scan or signature import; no order is placed or signed.
- Every written trade has `recorded_via = 'manual'`, `source = 'manual'` and an
  `opened`/`closed` event with the same provenance.
- A deterministic dedupe key (SHA-256 of the canonical open fields, overridable with
  `--key`) makes a repeated open a no-op instead of double-counting exposure.
- An omitted `--realized-pnl` stores `NULL`, never zero. The next risk evaluation
  reports `risk_daily_pnl_unknown` when a daily loss limit is enabled.
- `loadRiskPortfolio` is unchanged: it still reads open trades and UTC-day realized
  P&L, so recorded fills now make its snapshot reflect reality.
- Every output ends with an advisory manual-execution notice; wallet-secret-shaped
  options are rejected before any parsing.

## What Phase 9 actually delivers

- CLI `npm run paper -- open|close|list` replays an existing risk-approved proposal
  against a fresh observed market mark. No order is placed and no result is realized.
- A fill requires both a `proposed` signal with a size and a complete, fresh mark.
  A missing, stale, partial or future mark produces `unknown`: no fill, no P&L, no row.
- Entry and exit prices come from stored observations with provenance; no price is
  estimated. Simulated P&L is arithmetic from size, both marks and configured costs.
- Simulated rows live in `paper_trades`, not `trades`. `loadRiskPortfolio` reads only
  `trades`, so paper exposure can never relax a risk rule; tests assert this.
- Every schema value, JSON field and output line is labelled `simulated`; the P&L
  column is `simulated_pnl_usd`, never `realized_pnl_usd`.
- The `--json` close report includes `realOpenExposureUsd` so the operator can see
  the real portfolio did not change.

## What Phase 10 actually delivers

- CLI `npm run backtest [--json] [--html=PATH]` reads only stored rows: no synthetic
  candles, interpolated prices or backfilled sentiment. No schema change.
- Reports count `insufficient_data` explicitly: unknown realized P&L, incomplete
  signals, stale observations and fills with no attributable signal. Missing rates,
  P&L and drawdown are `null`, never zero.
- Outcomes come from manually recorded closed trades: wins, losses, flats, realized
  P&L, cost drag (fees + slippage) and max drawdown from cumulative known P&L.
- Hit rate by opportunity-score band attributes the latest signal at or before a
  manual fill. It is a descriptive ratio, not a probability or a guarantee.
- `--html` writes a self-contained static dashboard with no scripts, external URLs
  or analytics endpoints; text is HTML-escaped and the report stays secret-free.
- Notes state that research thresholds remain unvalidated unless the operator
  explicitly validates them, and that scores are ranks.

## What Phase 11 actually delivers

- CLI `npm run alerts` (`--once`, `--dry-run`, `--top=N`, `--json`) is an **opt-in**
  foreground loop gated by `ENABLE_AUTO_ALERTS=true`; without it there is no DB read
  and no network request. Sending additionally requires `ENABLE_TELEGRAM=true`, a
  bot token and numeric chat ids.
- Each pass runs the existing `hunt` + `recommend` against stored observations
  (freshness is maintained by the separate `scan` loop), selects the top `ALERT_TOP_N`
  risk-approved proposals, and sends one advisory message per chat.
- Dedupe is keyed by `mint:${floor(nowMs / ALERT_DEDUPE_WINDOW_MS)}` because hunt
  recreates signal ids every run. Only `sent` rows in `alert_deliveries` suppress a
  repeat; `failed` rows are audit attempts, never fills.
- Messages include opportunity/rug ranks, size, entry/stop/T1, R:R, and always end
  with "Analysis only" and the experimental-rank disclaimer. Foreign delivery errors
  are withheld so the bot token cannot leak.
- The loop never signs, trades, reads chat input, or schedules an order. There is
  no cron/systemd unit that calls `hunt`, `recommend` or a trade.

## What Phase 12 actually delivers

- `Dockerfile` builds a non-root runtime without dev tooling or `.env`;
  `docker-compose.yml` runs a one-shot `migrate`, then `scan`, with `social` and
  `alerts` behind opt-in Compose profiles.
- Health is the offline `doctor` CLI; no HTTP port is exposed. Logs are rotated on
  stderr, `.env` stays on the host at mode 600, and the SQLite WAL lives in `./data`.
- `docs/DEPLOYMENT.md` documents host setup, policy configuration, dry runs,
  profiles, backups and secret hygiene.

## What Phase 13 actually delivers

- Opt-in AI review slot (`ENABLE_AI_ANALYSIS=false` by default) supporting three
  provider slots: `openai`, `anthropic`, and OpenAI-compatible `codex`.
- `buildHuntAiReviewInputs` in `src/scanner/hunt.ts` runs deterministic scoring
  first and passes real `opportunityScore`, `rugRiskScore`, `confidence`, `reasons`,
  `risks` and extracted features into `prepareAiReviews` (`src/ai/review.ts`) only
  for candidates that already passed the data-quality, hard-block and score gates.
- Reviews are persisted with external provenance in `ai_reviews` (`008_ai_reviews.sql`)
  without modifying `ai_analyses` or `signals` scores.
- With `AI_REQUIRED=true`, missing, `unavailable` or `unfavorable` reviews fail closed
  and block the target before any signal is created.
- `AI_API_KEY` is never logged, printed in CLI/status output, or leaked in error
  details (`REQUEST_FAILED` / `HTTP_*` / `INVALID_RESPONSE`).
- Offline tests (`tests/ai.test.ts`, 9 tests) cover all three providers, schema
  validation, key non-disclosure, real feature input wiring, provenance persistence,
  `AI_REQUIRED` blocking, and `hunt`/`recommend`/`telegram`/`alerts`/`status` output.

## Data and schema

- 23 application tables across 8 migrations (`001_init.sql` … `008_ai_reviews.sql`),
  all `STRICT`, all money USD-only; `schema_migrations` is metadata and not counted.
- Migration 004 added `min_risk_reward_ratio` and `max_daily_trades` to
  `user_settings` plus indexes on open-token exposure and trade day boundaries.
- Migration 005 added `trades.dedupe_key` (UNIQUE index) and `trades.source`
  (`manual` only). `realized_pnl_usd` remains nullable by design.
- Migration 006 added `paper_trades` with observed-mark provenance and a
  `simulated`-only constraint; it is isolated from the real portfolio.
- Migration 007 added `alert_deliveries` with `sent`/`failed` status and a
  per-(dedupe-key, chat, status) unique index; it is isolated from `trades`.
- Migration 008 added `ai_reviews` linked to `ai_analyses` with external provenance;
  deterministic scores stay unchanged.
- `signals.status` allows `rejected|watchlist|proposed|accepted|expired`;
  `suggested_investment_usd` is nullable.
- `trades` and `trade_events` are written only by the manual-trade writer; the risk
  engine still reads them through the unchanged read model. `recorded_via` and
  `source` are constrained to `manual`.
- `user_settings` is the only risk-policy writer target; research numbers are never
  written there.

## Known limitations (deliberate, not bugs)

- No AI/ML model; `hunt` is deterministic heuristics.
- The dashboard is a static, read-only replay of stored rows; it is not a live
  monitor and does not validate research thresholds. Paper trading is simulation
  only: it never places an order, never produces realized P&L and cannot relax a
  risk rule. Telegram is delivery-only: it never reads chat commands or ingests
  public channels.
- No trading scheduler or daemon; `scan`, `social`, `hunt`, `recommend`, `telegram`,
  `alerts`, `trades`, `paper` and `backtest` are operator-invoked foreground
  commands. Only the opt-in `alerts` loop runs analysis periodically, and it sends
  advisories without trading.
- No unrealized P&L in the daily loss limit; only realized P&L from closed trades.
- No sentiment/bot classifier (`sentiment` and `is_probable_bot` stay `NULL`), no
  total-holder-count call, no historical data import.
- No X / Reddit / Telegram public-channel ingestion; sources blocked or out of budget
  are reported, never circumvented.
- `docs/ARCHITECTURE.md` is otherwise current; keep its testing counts in sync with
  this file as tests are added. The live social feeds all returned 404 on
  2026-11-30 because absolute URLs were appended to an HTTP base; `buildUrl` is
  fixed, but any feed still blocked is reported as unavailable, not bypassed.

## Open items for the next agent

1. All roadmap phases (1–13) are implemented. Remaining work is operational
   validation by the operator, not more features. Research thresholds stay
   experimental until explicitly validated. Before automated delivery, the
   operator must configure the risk policy and confirm dry-run output.
2. Confirm every new command is manual, offline-testable and prints an advisory notice.
3. If new schema is needed, append `009_*.sql` (auto-discovered by sorted filename
   in `src/database/client.ts`) and add schema tests; never edit applied migrations.
4. Re-run all four verification commands and update this file's evidence table and
   phase status before declaring anything complete.
