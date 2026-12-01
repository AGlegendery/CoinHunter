# Agent working agreement — Pump AI Hunter

This file is the contract for any agent working in this repository. Read it before
changing code. For the verified snapshot, open [CURRENTSTATE.md](CURRENTSTATE.md);
for sequencing, open [ROADMAP.md](ROADMAP.md); for "which file owns what", open
[docs/BUILD-MAP.md](docs/BUILD-MAP.md).

## What this project is

A **research and recommendation assistant** for Solana / Pump.fun tokens. It observes
markets, chain state and optional public social feeds, scores candidates, applies an
operator risk policy and prints a sized suggestion. The operator executes every trade
manually. There is no trading engine.

## Non-negotiable constraints

1. **No trading, no signing, no wallet secrets.** Never add private-key, seed-phrase,
   keypair or transaction-signing code or dependencies. `config/env.ts` rejects wallet
   secret variable names before validation; keep that rejection first. Never ask the
   operator for a secret or accept one in any form.
2. **Every suggestion is advisory.** No order placement, no automatic execution, no
   signing and no wallet secrets. An **opt-in, operator-invoked** foreground `alerts`
   loop (`src/cli/alerts.ts`), enabled only with `ENABLE_AUTO_ALERTS=true` and supporting
   `--once`, MAY periodically run the existing `hunt` and `recommend` analyses and send
   outbound advisory Telegram messages. The loop never places, signs or schedules a
   trade, never reads inbound chat messages, and every message ends with the
   manual-execution notice. Only `scan`, `social` and `alerts` may run continuously in
   the foreground; there is no scheduler/cron/systemd unit that triggers a trade.
3. **No fabricated values.** Missing evidence stays `NULL`, absent or `unknown`. Never
   zero-fill a missing feature, invent a price, estimate sentiment, invent a bot label,
   guess a holder count or manufacture history. An enabled rule fails **closed** when
   its evidence is absent.
4. **Unknown P&L blocks.** A closed trade today with `realized_pnl_usd IS NULL` makes
   the day's loss unknown; the risk engine must block rather than treat it as zero.
5. **Scores are ranks, not probabilities.** Opportunity and rug risk stay separate;
   never merge them into a "buy probability" or describe them as expected returns.
6. **Use verified, non-protected sources.** No paid APIs, no scraping around rate
   limits, no proxy rotation, no user-agent spoofing, no Cloudflare circumvention. A
   blocked source is reported as unavailable, not defeated.
7. **Data-quality gate is not configurable away.** `monitoring/data-quality.ts` is
   always on. Partial, stale or missing required evidence blocks a signal.
8. **Tests are strictly offline.** `tests/setup.ts` replaces `fetch` with a thrower.
   Inject a fake `fetch`, JSON client or socket factory; never call a real API in a
   test. Do not weaken this guard.
9. **Migrations are append-only.** Never edit an applied migration; the checksum guard
   will reject it. Migrations are auto-discovered by sorted filename in
   `src/database/client.ts`, so just add `005_*.sql` and add schema tests. Money is
   USD only; all application tables are `STRICT`.
10. **Research values are data, not code.** They live in
    `config/thresholds.research.json` and are marked experimental/unvalidated. Code
    may validate and consume them but may not silently activate unvalidated rules.

## Working agreement

- Start by reading `CURRENTSTATE.md`, then the relevant section of
  `docs/BUILD-MAP.md`. Do not re-derive completed phases from scratch.
- Keep the dependency direction: `index.ts` → `cli` → `scanner`/`risk`/
  `recommendation`/`monitoring` → `sources`/`database` → `config`/`core`. Repositories
  never import `cli`; `core` and `config` never import `database`.
- Make new CLI commands injectable: accept `database`, `clock`, `print`, `sources`,
  `signal` in options so tests stay deterministic. Use `src/core/clock.ts`, not
  `Date.now()` directly, for anything time-dependent.
- Keep `risk/engine.ts` pure: policy + portfolio + candidate → decision, with no
  clock, database or network reads. Put DB reads in repositories and orchestration in
  `recommendation/` or `cli/`.
- Persist provenance on every externally sourced row (`source`,
  `source_fetched_at_ms`, `source_status`, `data_quality`) and on every derived
  feature in `feature_vectors`.
- Every new command must be operator-invoked and must print "Analysis only" or an
  equivalent manual-execution notice.

## Definition of done

Run all four, from the repository root, with no network:

```bash
npm run typecheck
npm test                 # currently 29 files / 334 tests, all offline
npm run build
npm run scan:secrets     # must print "Secret scan: clean"
```

Also: add or update offline tests for the change, update `README.md` / relevant
`docs/*.md` when behaviour or status changes, update `CURRENTSTATE.md` with the new
verified counts and phase status, and confirm no wallet secret or signing path was
introduced. Do not mark a phase complete on inspection alone — run the checks.

## Repository notes

- There is no git repository in this workspace. Do not assume `git diff`, history or
  a remote; describe changes by file path.
- The built output is `dist/`. Rebuild after source changes.
- The database is embedded SQLite at `data/pump-ai-hunter.db`; `npm run db:migrate`
  is idempotent and checksum-guarded.
- This is a continuation of a build, not a greenfield project. Prefer small, tested
  additions over rewrites. If a file looks wrong, inspect its callers before changing
  it.
