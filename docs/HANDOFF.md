# Handoff — start here, next agent

This is a five-minute orientation for whoever picks up the build. It is a pointer
document; the contracts live in [AGENTS.md](../AGENTS.md), the facts in
[CURRENTSTATE.md](../CURRENTSTATE.md), the sequence in [ROADMAP.md](../ROADMAP.md)
and file ownership in [BUILD-MAP.md](BUILD-MAP.md).

## First five minutes

1. Read `AGENTS.md` fully. Its ten constraints are non-negotiable, especially: no
   wallet secrets or signing, no automatic trading, no fabricated values, no
   network in tests, append-only migrations.
2. Read `CURRENTSTATE.md` for the verified snapshot. **Phases 5–10 are already
   implemented and passing** — do not rewrite them or "rediscover" their design.
3. All roadmap phases (1–13) are complete. Phase 11 is the opt-in advisory
   `alerts` loop; Phase 12 is Docker Compose deployment; Phase 13 is the opt-in
   AI review slot (`src/ai/`) for `hunt`. Remaining work is operator validation
   of the experimental research thresholds, not new features. Do not activate
   unvalidated rules silently.
4. Open the relevant `BUILD-MAP.md` section to find the exact files to touch.
5. Re-run the four checks before editing so you have a clean baseline.

```bash
npm run typecheck && npm test && npm run build && npm run scan:secrets
```

Last verified result: 30 test files / 345 tests passed; secret scan clean.

## What is safe to assume

- `risk/engine.ts` is pure and versioned `risk-0.1.0`; every limit fails closed.
- `recommendation/engine.ts` is versioned `recommend-0.2.0`; it consumes hunt targets,
  never re-scores, and never overwrites `accepted` or `expired` signals.
- `delivery/telegram.ts` is outbound-only: no `getUpdates`, no chat command surface.
  The bot token is a delivery credential, never a wallet secret, and is never printed.
- `hunt` is `hunt-0.1.0`, deterministic, with opportunity and rug risk kept separate.
- 23 application tables in 8 applied migrations; migrations are auto-discovered by
  sorted filename in `src/database/client.ts` and checksummed — append `009_*.sql`,
  never edit 001–008.
- The DB is `data/pump-ai-hunter.db`; `npm run build` writes `dist/`.
- The workspace has no git history; describe work by file path.
- `trades` and `trade_events` are written only by `repositories/manual-trades.repository.ts`
  via `npm run trades -- open|close|list`. Never add a broker API or signature proof.
- Simulations live in `paper_trades` (Phase 9) and can never be read by
  `loadRiskPortfolio`; do not merge them into `trades` or call their P&L realized.
- `backtest` (Phase 10) is read-only: never synthesise history or describe ranks as
  probabilities of profit. The static HTML must stay script-free and offline.
- Social columns `sentiment` and `is_probable_bot` stay `NULL` by design.
- The `alerts` loop is opt-in (`ENABLE_AUTO_ALERTS=true`), advisory-only and
  deduped per token/chat in `alert_deliveries`; it never trades or reads chat input.
  Deployment details are in `docs/DEPLOYMENT.md`.

## Common traps

- Calling `Date.now()` in new code instead of the injected `Clock`.
- Zero-filling a missing feature or defaulting `realized_pnl_usd` to 0. Do not.
- Adding a scheduler/cron/daemon or a chat command that can trigger a trade. The
  permitted `alerts` loop sends advisories only; Telegram delivery stays outbound-only.
- Writing a repository that imports from `cli/` or a `core`/`config` file that
  imports `database`.
- Testing a source with real `fetch`: `tests/setup.ts` throws, by design. Inject.
- Editing an applied migration: the checksum guard refuses to migrate afterwards.
- Deleting the "Analysis only" notice from a command's output.
- Treating a size or score as a probability of profit; it is a rank and a guard rail.

## When you finish a phase

1. Offline tests for every new behaviour, including missing-evidence paths.
2. Update `README.md` and the affected `docs/*.md`.
3. Update `CURRENTSTATE.md`: verification evidence, phase status, test counts.
4. Run all four checks again and rebuild `dist/`.
5. Confirm no wallet secret, signing dependency or scheduler was introduced.

If the next phase appears to need a paid API, a protected source bypass, or an
automatic order, stop and report the conflict rather than implementing it.
