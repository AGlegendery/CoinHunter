# Roadmap — Pump AI Hunter

This is the sequencing document. [CURRENTSTATE.md](CURRENTSTATE.md) records what is
verified *now*; [docs/BUILD-MAP.md](docs/BUILD-MAP.md) records which file owns what.
An agent must read all three before writing code.

## Direction

The project grows from observation → scoring → risk-gated advice → operator-owned
record keeping → simulation → retrospective analysis. Each phase adds a layer without
changing the safety model:

- The operator executes every trade manually. Nothing signs, places or schedules an
  order. No wallet secrets, ever.
- Missing evidence fails closed. No price, score, sentiment, bot label or P&L is
  invented; `NULL` and `unknown` are legitimate outcomes.
- Opportunity and rug risk stay separate ranks, never a "buy probability".
- Research numbers live in `config/thresholds.research.json` as experimental data;
  they cannot silently become production rules.
- Sources are keyless and verified. Blocked sources are reported, not circumvented.
- Every command is operator-invoked or explicitly opt-in. `scan`/`social` may run
  continuously in the foreground; `hunt`/`recommend` are bounded on-demand runs;
  the opt-in `alerts` loop may run continuously but only sends advisory messages.

## Phase ledger

| Phase | Name | Status | Completion test |
| --- | --- | --- | --- |
| 1 | Infrastructure | Complete | `npm run doctor`, migrations, 21-table strict schema |
| 2 | Market scanner | Complete | `npm run scan:once` writes attributed snapshots |
| 3 | Social scanner | Complete | `social:once` with coverage ledger; sentiment/bot stayed NULL |
| 4 | Analysis engine (`hunt`) | Baseline complete | `tests/hunt.test.ts`; data-quality gate + separate scores |
| 5 | Risk management | Complete | `tests/risk.test.ts` (22 tests); fail-closed limits and sizing |
| 6 | Recommendations (`recommend`) | Baseline complete | `tests/recommend.test.ts` (13 tests); signal updates, allocation |
| 7 | Telegram delivery | Complete | Outbound-only, operator-triggered report; fake-client tests; no trading commands |
| 8 | Manual trade tracking | Complete | `trades open/close/list`; fail-closed NULL P&L; dedupe; 18 offline tests |
| 9 | Paper trading | Complete | Fresh-mark-gated simulated fills, isolated table, 15 offline tests |
| 10 | Backtest / dashboard | Complete | Read-only replay, explicit exclusions, static HTML; 11 offline tests |
| 11 | Advisory alert loop | Complete | Opt-in `alerts` foreground loop, top-N deduped outbound advisories, 007 ledger |
| 12 | Server deployment | Complete | Docker Compose supervises only `scan`, `social`, `alerts`; no trading scheduler |
| 13 | Optional AI review slot | Complete | Opt-in `openai`/`anthropic`/`codex` review in `hunt`, `008_ai_reviews`, fail-closed `AI_REQUIRED`, `tests/ai.test.ts` |

## Completed phases — do not re-derive

Phases 1–4 are documented in `docs/ARCHITECTURE.md` and verified in `CURRENTSTATE.md`.
Phases 5–10 are complete and passing; their contract is summarised here so the
next agent does not "rediscover" them:

**Phase 5.** `src/risk/engine.ts` is pure (`risk-0.1.0`). `src/cli/risk.ts` edits
`user_settings` only; `src/database/repositories/trades.repository.ts` is a read-only
portfolio snapshot (UTC day boundary). Checks: valid entry/stop/target, configured
policy, score floor, liquidity present and sufficient, open-position and daily-trade
caps, realized-loss limit, reward/risk floor, remaining budget, per-token exposure,
`$1` minimum. Size = min of the applicable caps, floored to cents. A closed trade
today with `realized_pnl_usd IS NULL` blocks the daily-loss path. Migration 004 added
`min_risk_reward_ratio` and `max_daily_trades`.

**Phase 6.** `src/recommendation/engine.ts` (`recommend-0.2.0`) consumes hunt targets,
applies the risk engine, and updates the existing signal. `watchlist` stays unsized;
approved proposals become `proposed`, others `rejected`. Rank-order allocation uses a
working in-memory portfolio so one run cannot overspend. `accepted`/`expired` signals
are immutable. Output is advisory: "Analysis only. The operator executes every trade
manually."

**Phase 7.** `src/delivery/telegram.ts` is an outbound-only Bot API client;
`src/cli/telegram.ts` builds the same risk-managed report as `recommend --no-refresh`
and sends it once to operator-configured numeric chat IDs. `ENABLE_TELEGRAM` is an
opt-in master switch; without it the command makes no database read and no network
request. `--dry-run` previews the report without a token. Inbound messages are never
read as commands. The bot token is a delivery credential, not a wallet secret, and
is never written to logs, output or error details. `tests/cli-telegram.test.ts`
covers argument parsing, opt-in gating, fake-client delivery, advisory text, receipt
truncation, invalid chat IDs, abort and token non-disclosure.

**Phase 8.** `src/database/repositories/manual-trades.repository.ts` is the only
trade writer; `trades.repository.ts` stays the pure read model for risk. Migration
005 adds `dedupe_key` (unique index) and `source = 'manual'`. `src/cli/trades.ts`
supports `open`, `close` and `list`. Repeating an open is a no-op via a deterministic
key. An omitted realized P&L is stored as NULL and makes the next risk evaluation
report `risk_daily_pnl_unknown`; it is never defaulted to zero. No broker API,
wallet scan or signature proof is used.

**Phase 9.** `src/cli/paper.ts` replays a risk-approved proposal against the newest
complete market mark that passes the freshness gate. Missing marks produce `unknown`
with no fill and no P&L. `paper_trades` (migration 006) is a separate table with
provenance columns, so `loadRiskPortfolio` cannot read simulated rows as real
exposure. `src/simulation/engine.ts` computes simulated P&L arithmetically from two
observed marks and configured costs; every surface labels results `simulated`.

**Phase 10.** `src/cli/backtest.ts` and `src/backtest/engine.ts` replay only stored
rows. `insufficient_data` counts (unknown P&L, incomplete signals, stale observations,
unmatched fills) are always reported; missing rates, P&L and drawdown are `null`.
Hit rates by opportunity-score band are descriptive ratios, not probabilities.
`--html` writes a self-contained, escaped static dashboard with no scripts, external
URLs or analytics. No schema was added.

---

## Phase 7 — Telegram delivery (complete)

**Goal.** Optional, read-only delivery of `recommend` output to the operator's own
chat, so they can review a suggestion away from the terminal. Operator controls it;
the bot never executes anything.

**Files likely touched.** `src/cli/telegram.ts`, `src/sources/telegram.ts` (or a new
`src/delivery/` layer), `src/config/env.ts` (opt-in flag and bot chat id only),
`src/index.ts` dispatch, `package.json` script, `tests/cli-telegram.test.ts`,
`docs/ARCHITECTURE.md`, `README.md`.

**Hard constraints.**
- No wallet secret, private key, seed phrase or signing capability; bot token is a
  *delivery* credential only and must be rejected by the wallet-secret guard the same
  way as any other secret-shaped variable. Ask the operator to set it in `.env`, never
  in chat.
- Commands are allow-listed and **read-only**: status, doctor, hunt --no-refresh,
  recommend --no-refresh. No command string is ever executed from chat input.
- Bound every run: one chat message per run, short timeouts, no reply-driven trading.
- Phase 7 itself has no loop or inbound polling; periodic advisory analysis was
  added later as the opt-in Phase 11 `alerts` loop, which never reads chat input
  and never trades. If a long-poll loop is ever used for inbound messages, it must
  only answer explicit operator commands and support `--once` and clean shutdown.
- Tests stay offline: inject a fake Telegram client that records sent messages.

**Acceptance criteria.**
1. Without the opt-in env flag the command exits without a network request.
2. A fake client test asserts the exact payload contains "Analysis only" or equivalent.
3. No scaffold, script or doc introduces a trading command or scheduler.
4. `npm run typecheck`, `npm test`, `npm run build`, `npm run scan:secrets` pass.

## Phase 8 — Manual trade tracking (complete)

**Goal.** Let the operator record their own fills and closes, so the Phase 5 portfolio
snapshot reflects reality and realized P&L becomes known instead of blocking.

**Files likely touched.** `src/cli/trades.ts`, a write repository
`src/database/repositories/trades.repository.ts` (keep the read model pure or add a
clearly named writer), `src/database/migrations/005_*.sql` only if schema is truly
missing, `src/index.ts`, `package.json`, `tests/trades.test.ts`, docs.

**Hard constraints.**
- `trades.recorded_via` is constrained to `manual`; keep it that way. No broker API,
  no wallet scanning, no signature import that acts as proof of a trade.
- Every close requires a known `realized_pnl_usd`. If the operator omits it, store
  `NULL` and let the risk engine block: never default it to zero.
- Timestamps come from the injected clock; all money is USD; rows carry provenance
  appropriate to operator-entered data (`source = 'manual'`).
- Do not change `loadRiskPortfolio`'s null-on-unknown-P&L contract without a test that
  proves fail-closed still holds.

**Acceptance criteria.**
1. Open and close flows are covered by offline tests using `createTestDatabase`.
2. Closing a trade with unknown P&L leaves `realized_pnl_usd NULL` and the next risk
   evaluation reports `risk_daily_pnl_unknown`.
3. Duplicate detection (e.g. `tx_signature` uniqueness, or a deterministic dedupe key
   for manual rows) prevents double counting.
4. The command prints an advisory notice and never accepts a secret.

## Phase 9 — Paper trading (complete)

**Goal.** Simulate the operator's manual decisions against stored observations to
measure how the advisory rules behave — with no real orders and no invented marks.

**Hard constraints.**
- Simulated fills must use an observed price with provenance and a freshness check.
  If no price exists at the review time, the fill is `unknown`, never estimated.
- Paper results must be labelled simulated everywhere (schema values, JSON output,
  docs). They must never be presented as realized P&L or used to relax risk rules.
- No automatic order placement; simulation runs as an explicit, bounded CLI command.

**Acceptance criteria.**
1. Tests prove that a missing mark produces no fill and no P&L.
2. Simulated rows cannot be read by `loadRiskPortfolio` as real open exposure unless a
   dedicated, clearly tested flag is used — default is exclusion.
3. Output says "Simulation only" and never implies a recommendation was executed.
4. All four checks pass.

## Phase 10 — Backtesting and performance dashboard (complete)

**Goal.** Replay stored observations and manually recorded trades to summarise how the
baseline behaved: hit rates by score band, drawdowns, cost drag, data-quality exclusions.

**Hard constraints.**
- Replay only rows that exist. No synthetic candles, no interpolated prices, no
  backfilled sentiment. State clearly what was excluded and why.
- Scores remain ranks; never present aggregate returns as a probability or guarantee.
- Dashboard is read-only and offline-capable (e.g. static JSON/HTML from local data),
  no external analytics endpoint and no secrets in output.
- `status` output stays secret-free and machine-readable.

**Acceptance criteria.**
1. Tests cover empty history, partial history and excluded/stale observations.
2. Report explicitly lists `insufficient_data` counts rather than hiding them.
3. Documentation states that research thresholds remain unvalidated unless the
   operator explicitly validates them.
4. All four checks pass and `CURRENTSTATE.md` is updated.

## Phase 11 — Advisory alert loop (complete)

**Goal.** Let an operator run a server that announces the best risk-approved
opportunities without a human invoking each analysis. The announcements remain
advisory: no trade, no signature, no wallet secret, no inbound chat command.

**Contract.** `src/alerts/engine.ts` is an injectable tick that runs the existing
`runHunt` and `buildRecommendations`, selects the top `ALERT_TOP_N` proposals,
sends one message per chat with the outbound-only Telegram client, and records
every result in `alert_deliveries` (migration 007). Dedupe is keyed by mint and a
clock-derived time bucket, not by signal id, because signals are recreated on
every hunt run. `ENABLE_AUTO_ALERTS=true` is the opt-in master switch; without it
there is no database read and no network request. `--once` and `--dry-run` are
supported; SIGINT/SIGTERM abort between passes. Every message carries the
manual-execution notice and states that scores are experimental ranks.

**Acceptance criteria.**
1. Offline tests cover the master switch, dry run, one-message-per-recipient,
   dedupe, time-window rollover, abort, advisory text and token non-disclosure.
2. The shared formatter in `src/delivery/alert-message.ts` is used by both
   `telegram` and `alerts`; ranks and reward/risk are visible in alert messages.
3. No scheduler or daemon that places/signs a trade is introduced.
4. All four checks pass and `CURRENTSTATE.md` is updated.

## Phase 12 — Server deployment (complete)

**Goal.** Run the permitted foreground loops on a VPS reproducibly.

**Contract.** `Dockerfile` (multi-stage, non-root) and `docker-compose.yml` run a
one-shot `migrate`, the `scan` loop, and the opt-in `social` and `alerts` loops
behind Compose profiles. Health is the offline `doctor` CLI; no HTTP port is
exposed, no cron/systemd timer calls `hunt`, `recommend` or a trade, `.env` stays
on the host at mode 600, and the SQLite WAL lives in a mounted `./data` volume.
`docs/DEPLOYMENT.md` covers configuration, backups, logs and secret hygiene.

## Phase 13 — Optional AI review slot (complete)

**Goal.** Let an operator opt in to a bounded LLM second-opinion review of candidates
that already passed `hunt`'s deterministic data-quality, hard-block and score gates,
without ever turning the model into a price inventor, probability estimator or trader.

**Contract.** `src/ai/client.ts` supports three provider slots (`openai`, `anthropic`,
`codex` OpenAI-compatible) behind `ENABLE_AI_ANALYSIS=true` and `AI_API_KEY`.
`src/ai/review.ts` (`prepareAiReviews`) consumes `buildHuntAiReviewInputs` so the
model sees real deterministic ranks, reasons, risks and extracted features. Reviews are
persisted with provenance in `ai_reviews` (`008_ai_reviews.sql`) and surfaced on
`HuntTarget`, `Recommendation`, `hunt`, `recommend`, `telegram`, `alerts`, `doctor`
and `status`. With `AI_REQUIRED=true`, missing, unavailable or `unfavorable` verdicts
fail closed and block the target before signal creation. `AI_API_KEY` is never logged,
printed or exposed in error messages.

**Acceptance criteria.**
1. With `ENABLE_AI_ANALYSIS=false`, zero AI network requests are made and deterministic
   `hunt` behaviour is unchanged.
2. Fake-client and fake-fetch offline tests cover all three provider slots, schema
   validation, key non-disclosure on failure, provenance persistence and `AI_REQUIRED`
   fail-closed blocking.
3. `npm run typecheck`, `npm test`, `npm run build` and `npm run scan:secrets` pass.

## Sequencing rules

- One phase at a time. Do not start a later phase while an earlier one has failing
  checks or untested fail-closed paths.
- All phases (1–13) are complete. Remaining work is operator validation of the
  experimental research thresholds, not additional features.
- Every phase ends with: offline tests, updated `README.md` / `docs/*.md`, updated
  `CURRENTSTATE.md` (evidence table + status), a clean secret scan and a rebuilt
  `dist/`.
- If a phase needs new schema, append a migration and register it; never rewrite an
  applied one.
- If a phase seems to require bypassing a data source's protection, it is out of scope.
