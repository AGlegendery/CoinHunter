# Build map — which file owns what

Use this with [CURRENTSTATE.md](../CURRENTSTATE.md) (verified state) and
[ROADMAP.md](../ROADMAP.md) (sequencing). It answers "where does this change go?"
before you open an editor.

## 1. Layers and dependency direction

```
src/index.ts            CLI dispatch, help, signal handling
  └─ src/cli/           command orchestration + human/JSON output
       ├─ src/scanner/  discovery, scan cycle, social, hunt scorer
       ├─ src/risk/     PURE policy evaluation and sizing (Phase 5)
       ├─ src/recommendation/  hunt targets + risk → sized advice (Phase 6)
       ├─ src/simulation/      pure simulated P&L arithmetic (Phase 9)
       ├─ src/backtest/        pure read-only replay report (Phase 10)
       ├─ src/delivery/        outbound-only Telegram client (Phase 7)
       ├─ src/ai/              optional AI review slot (Phase 13)
       ├─ src/monitoring/      source registry, data-quality gate, health, probe
       ├─ src/sources/         PumpPortal, pump.fun v3, DEX Screener, RPC, RSS
       ├─ src/database/        driver boundary, repositories, migrations
       ├─ src/config/          env + research thresholds
       └─ src/core/            errors, clock, http, retry, limiter, breaker, redact
```

Rules:
- Dependencies point **downward only**. `core` and `config` never import `database`.
  Repositories never import `cli`. Nothing imports `index.ts`.
- `risk/engine.ts` stays pure: no clock, DB, network or logger. Reads belong in
  `database/repositories`, orchestration in `recommendation/` or `cli/`.
- `recommendation/engine.ts` consumes `HuntTarget` and `UserSettings`; it does not
  re-score or create a second signal.
- New CLI command options must include injectable `database`, `clock`, `print`,
  `sources` and `signal` as needed; no direct `Date.now()`, no real network in tests.

## 2. File inventory by responsibility

| Concern | Files |
| --- | --- |
| Command dispatch | `src/index.ts` (switch on argv[0], help text, SIGINT/SIGTERM for loop commands) |
| Config | `src/config/env.ts` (wallet-secret rejection **first**), `src/config/index.ts`, `src/config/thresholds.ts`, `config/thresholds.research.json` |
| Time | `src/core/clock.ts` (`Clock`, `systemClock`, `createFixedClock`, `DAY_MS`, `startOfUtcDay`) |
| Storage boundary | `src/database/driver.ts`, `driver.sqlite-node.ts` (only `node:sqlite` import), `client.ts` (open/migrate/list tables) |
| Repositories | `src/database/repositories/*.repository.ts` (tokens, snapshots, creators, wallet, analyses, hunt, settings, trades, signals, social) |
| Migrations | `src/database/migrations/001_init.sql` … `008_ai_reviews.sql` |
| Market sources | `src/sources/pumpportal.ts`, `pumpfun.ts`, `dexscreener.ts`, `solana-rpc.ts`, `rss.ts`, `types.ts`, `index.ts` |
| Scanner | `src/scanner/discovery.ts`, `cycle.ts`, `scanner.ts`, `social.ts`, `social-matcher.ts`, `hunt.ts` |
| AI review (Phase 13) | `src/ai/types.ts`, `src/ai/client.ts`, `src/ai/review.ts`, `008_ai_reviews.sql`, `tests/ai.test.ts` |
| Quality gate | `src/monitoring/data-quality.ts` (always on), `source-registry.ts`, `health.ts`, `probe.ts` |
| Risk (Phase 5) | `src/risk/engine.ts`, `src/cli/risk.ts`, `repositories/settings.repository.ts`, `repositories/trades.repository.ts` |
| Recommendations (Phase 6) | `src/recommendation/engine.ts`, `src/cli/recommend.ts`, `src/cli/refresh.ts`, `src/cli/hunt.ts` |
| Delivery (Phase 7) | `src/delivery/telegram.ts`, `src/delivery/alert-message.ts` (shared advisory formatters), `src/cli/telegram.ts`, `src/config/env.ts` (opt-in + chat-id allowlist) |
| Alerts (Phase 11) | `src/alerts/engine.ts`, `src/cli/alerts.ts`, `repositories/alert-deliveries.repository.ts`, `007_alerts.sql`, `tests/alerts.test.ts` |
| Manual trades (Phase 8) | `src/cli/trades.ts`, `src/database/repositories/manual-trades.repository.ts` (writer), `trades.repository.ts` (unchanged read model) |
| Paper trading (Phase 9) | `src/cli/paper.ts`, `src/database/repositories/paper.repository.ts`, `src/simulation/engine.ts` |
| Backtest (Phase 10) | `src/cli/backtest.ts`, `src/backtest/engine.ts`, `src/database/repositories/backtest.repository.ts` |
| Tests | `tests/*.test.ts`, `tests/helpers.ts` (`createTestDatabase`, `provenance`, `TEST_NOW_MS`, `testConfig`), `tests/setup.ts` (fetch thrower) |
| Scripts | `scripts/scan-secrets.ts`, `scripts/copy-assets.mjs` |

## 3. Data flow — the two important paths

### Hunt (Phase 4)

```
cli/hunt.ts ──optional refresh──> cli/refresh.ts ──> sources/* ──> snapshots
     │
     └──> scanner/hunt.ts ──> repositories/hunt.repository.ts (read model)
                          ──> monitoring/data-quality.ts (gate, never configurable)
                          ──> feature_vectors (per-feature provenance)
                          ──> ai_analyses + signals (only when a target passes)
```

Output: `HuntTarget` with `status: proposed | watchlist`, scores, entry/max-entry/
stop/invalidation/targets, `analysisId` and nullable `signalId`.
Rejected candidates become `HuntSkipped` with reason codes. No target exists when
required evidence is missing, stale or partial.

### Recommend (Phases 5 + 6)

```
cli/recommend.ts ──> runHunt() ──> HuntTarget[]
        │
        ├──> getSettings()            (user_settings only)
        ├──> loadRiskPortfolio()      (open trades + UTC-day realized P&L)
        │
        └──> buildRecommendations()
                 ├─ evaluateRisk(policy, workingPortfolio, candidate)
                 ├─ status: proposed | watchlist | rejected
                 ├─ addProposedPosition() to the in-memory working portfolio
                 └─ updateSignalRecommendation() on the existing signal
```

`risk_daily_pnl_unknown`, `risk_liquidity_missing`, `risk_not_configured` and every
other blocker produce `suggestedInvestmentUsd: null`. Warnings are never approvals.

## 4. Schema map (23 application tables, 8 migrations)

| Migration | Tables / changes |
| --- | --- |
| `001_init.sql` | tokens, market_snapshots, social_mentions, social_trends, ai_analyses, **signals**, **user_settings**, **trades**, trade_events, watchlist, system_logs |
| `002_research.sql` | creators, creator_launches, wallet_participants, wallet_links, curve_snapshots, pool_snapshots, feature_vectors, score_configs |
| `003_social.sql` | `matched_term` + indexes on social_mentions; social_source_state coverage ledger |
| `004_risk.sql` | `min_risk_reward_ratio`, `max_daily_trades` on user_settings; open-token and trade-day indexes |
| `005_manual_trades.sql` | `trades.dedupe_key` (unique index) and `trades.source` (`manual` only); P&L stays nullable |
| `006_paper_trading.sql` | `paper_trades` with observed-mark provenance, `simulated`-only values, `simulated_pnl_usd` |
| `007_alerts.sql` | `alert_deliveries`: outbound advisory ledger, per-chat dedupe, `sent`/`failed` only |
| `008_ai_reviews.sql` | `ai_reviews`: optional AI review verdicts with external provenance linked to `ai_analyses` |

Key constraints to preserve:
- All application tables `STRICT`; money USD only; no SOL column.
- `signals.status ∈ {rejected, watchlist, proposed, accepted, expired}`;
  `suggested_investment_usd` nullable; one signal per analysis (`UNIQUE(analysis_id)`).
- `user_settings` has `CHECK (max_investment_per_trade_usd <= budget_usd OR budget_usd = 0)`
  and a single row `id = 1`.
- `trades.recorded_via` and `trades.source` are constrained to `'manual'`;
  `realized_pnl_usd` is nullable **on purpose** — null means unknown and must block,
  never become zero. `dedupe_key` is unique (NULLs allowed for legacy rows).
- `paper_trades` is separate from `trades`; `loadRiskPortfolio` reads only `trades`.
- One view: `v_participation_summary`. `schema_migrations` is metadata, not counted.

### Migration mechanics

`migrate()` in `src/database/client.ts` discovers `*.sql` by sorted filename, hashes
each file with SHA-256, and refuses to continue if an applied version's checksum
changed. There is **no hardcoded migration list to edit**: to add schema, create
`008_<name>.sql` and add schema assertions to `tests/database.test.ts`. Never edit an
applied file. `npm run db:migrate` is idempotent; `npm run build` copies migrations
into `dist/database/migrations` via `scripts/copy-assets.mjs`.

## 5. Command map

| Command | Entry | Notes |
| --- | --- | --- |
| `doctor` | `cli/doctor.ts` | Offline health; exit 1 on hard failure |
| `db:migrate` | `cli/migrate.ts` | Idempotent, checksum-guarded |
| `status` | `cli/status.ts` | Secret-free JSON |
| `scan` | `cli/scan.ts` | Foreground loop, `--once`, SIGINT/SIGTERM abort |
| `social` | `cli/social.ts` | Needs `ENABLE_SOCIAL=true`, `--once` |
| `hunt` | `cli/hunt.ts` | On-demand; `--no-refresh`, `--limit`, `--json` |
| `risk` | `cli/risk.ts` | No network; edits `user_settings` only |
| `recommend` | `cli/recommend.ts` | On-demand; `--no-refresh`, `--limit`, `--json` |
| `telegram` | `cli/telegram.ts` | Outbound-only; needs `ENABLE_TELEGRAM=true`, `--dry-run`, `--json` |
| `alerts` | `cli/alerts.ts`, `alerts/engine.ts` | OPT-IN advisory loop; needs `ENABLE_AUTO_ALERTS=true`; `--once`, `--dry-run`, `--top=N`, `--json`; no trading |
| `trades` | `cli/trades.ts` | `open`, `close`, `list`; operator-entered rows only; no network |
| `paper` | `cli/paper.ts` | `open`, `close`, `list`; fresh observed marks only; no network |
| `backtest` | `cli/backtest.ts` | Read-only; `--json`, `--html=PATH`; no network |
| `probe` | `monitoring/probe.ts` | Needs `ENABLE_NETWORK_PROBE=true` |

Every new command needs: a `package.json` script, a `src/index.ts` dispatch case,
injectable options, an advisory ("Analysis only") output line, an offline test file,
and README + architecture doc updates.

## 6. "I need to change X — where?"

| Change | Start here | Do **not** touch |
| --- | --- | --- |
| A risk limit or cap | `risk/engine.ts` + `cli/risk.ts` + `settings.repository.ts` + `tests/risk.test.ts` | No DB/network reads in the engine; no new migration unless a new stored field is needed |
| A recommendation status or allocation rule | `recommendation/engine.ts` + `tests/recommend.test.ts` | `scanner/hunt.ts` scoring; signal immutability for accepted/expired |
| A new hunt feature/score weight | `config/thresholds.research.json` + `scanner/hunt.ts` + `tests/hunt.test.ts` | No silent activation when `validated: false`; no zero-fill for missing features |
| A new source | `sources/<name>.ts` + `monitoring/source-registry.ts` + source tests with fake clients | `tests/setup.ts` guard; no paid API or protection bypass |
| New schema / table | Append `008_*.sql` + `tests/database.test.ts` schema assertions | Any applied `00*.sql` file |
| Manual trade recording (Phase 8) | `cli/trades.ts` + `repositories/manual-trades.repository.ts` (writer) + `tests/trades.test.ts` | `loadRiskPortfolio` null-on-unknown-P&L behaviour; no signature proof |
| Paper trading (Phase 9) | `cli/paper.ts` + `repositories/paper.repository.ts` + `tests/paper.test.ts` | Realized-P&L semantics, risk limits, estimated marks |
| Backtest (Phase 10) | `cli/backtest.ts` + `backtest/engine.ts` + `tests/backtest.test.ts` | Historical fabrication, score-as-probability language, external analytics |
| Telegram delivery (Phase 7) | `cli/telegram.ts` + injectable delivery client + `tests/cli-telegram.test.ts` | Wallet-secret rejection in `config/env.ts`; no trading commands in chat |
| Advisory alerts (Phase 11) | `alerts/engine.ts` + `cli/alerts.ts` + `delivery/alert-message.ts` + `tests/alerts.test.ts` | No trading/signing, no inbound commands, no scheduler that places an order |
| AI review slot (Phase 13) | `ai/types.ts` + `ai/client.ts` + `ai/review.ts` + `scanner/hunt.ts` + `tests/ai.test.ts` | Deterministic ranks/risk engine; never invent metrics or leak `AI_API_KEY` |

## 7. Test map

- `tests/setup.ts` — global `fetch` thrower; never weaken it.
- `tests/helpers.ts` — in-memory test DB, fixed clock, provenance, config.
- `tests/risk.test.ts` — every limit, cap, fail-closed case, portfolio snapshot, UTC
  boundary, argument parsing, CLI output (22 tests).
- `tests/recommend.test.ts` — sizing, signal persistence, watchlist, accepted-signal
  immutability, missing liquidity, R:R rejection, batch allocation, JSON/CLI (13 tests).
- `tests/hunt.test.ts`, `data-quality.test.ts`, `database.test.ts` — scorer, gate,
  schema invariants.
- `tests/cli.test.ts` — real `doctor` child process (both success and config failure).
- `tests/cli-telegram.test.ts` — opt-in gating, args, fake-client delivery, advisory
  text, truncation, invalid chat ids, abort and token non-disclosure (15 tests).
- `tests/trades.test.ts` — open/close/list, dedupe, provenance, NULL P&L blocking,
  invalid inputs, clock-independent dedupe, schema constraints and advisory output (18 tests).
- `tests/paper.test.ts` — mark gating, missing/stale marks, simulated fills and exits,
  risk-snapshot isolation, schema constraints and advisory output (15 tests).
- `tests/backtest.test.ts` — empty/partial history, exclusions, band hit rates,
  drawdown, cost drag, static HTML escaping and advisory output (11 tests).
- `tests/alerts.test.ts` — opt-in gating, dry run, top-N selection, one message per
  recipient, dedupe, abort, advisory text and token non-disclosure.
- `tests/alert-deliveries.test.ts` — STRICT ledger schema, sent/failed semantics and
  per-chat dedupe.
- `tests/ai.test.ts` — AI client slots (`openai`/`anthropic`/`codex`), schema
  validation, key non-disclosure, provenance persistence, `AI_REQUIRED` fail-closed
  blocking, CLI/alert/status integration.

When adding a test, inject fakes; do not call a real endpoint. Update the counts in
`CURRENTSTATE.md` and `docs/ARCHITECTURE.md` after the suite changes.

## 8. Status after the final phase

All phases (1–13) are implemented. Phases 7–10 are outbound-only Telegram, manual
trade tracking, paper trading and the read-only backtest/dashboard; Phase 11 is the
opt-in advisory alert loop; Phase 12 is Docker Compose deployment; Phase 13 is the
opt-in AI review slot for `hunt`. Remaining work is operator validation of the
experimental research thresholds, not new features. Keep the same injection,
provenance and fail-closed patterns used by Phases 5–13.
