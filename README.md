# Pump AI Hunter

An AI research assistant for the Solana memecoin market, focused on Pump.fun.

It watches new tokens, collects market and on-chain evidence, scores opportunity and
rug risk separately, and prints a manual trade target on demand. An optional,
outbound-only Telegram layer can deliver the same advisory report to your own chat.
An **opt-in foreground alert loop** can run that analysis periodically on a server
and announce the top risk-approved opportunities, still advisory-only.
You can also record your own fills and closes so the risk snapshot reflects reality,
and replay an approved proposal as a clearly labelled simulation without placing any order.
A read-only backtest reports what the stored history actually shows.

**It never trades.** There is no private key handling, no transaction signing and no
order placement anywhere in this project. Every buy and sell is executed manually by
the operator from their own wallet.

---

## Status

| Phase | Scope | Status |
| --- | --- | --- |
| 1 | Infrastructure: config, database, logging, monitoring, CLI, offline tests | **Complete** |
| 2 | Market scanner: discovery, market/chain snapshots, scanner loop | **Complete** |
| 3 | Social intelligence scanner | **Complete** |
| 4 | Analysis engine: deterministic `hunt` baseline | **Baseline complete** |
| 5 | Risk management: policy, limits and position sizing | **Complete** |
| 6 | Trade recommendation engine | **Baseline complete** |
| 7 | Telegram delivery (outbound-only, operator-triggered) | **Complete** |
| 8 | Manual trade tracking | **Complete** |
| 9 | Paper trading (simulation only) | **Complete** |
| 10 | Backtest / dashboard | **Complete** |
| 11 | Opt-in advisory alert loop | **Complete** |
| 12 | Server deployment (Docker Compose) | **Complete** |
| 13 | Optional AI review slot (`hunt`) | **Complete** |

Phase 1 contains no scanner and no scoring engine. Phase 2 adds an
**observation-only** scanner: it records what the market and the chain say, with
provenance and quality on every row. Phase 3 adds an optional social scanner: it
records public mentions, attributes only what it can prove, and withholds a trend
for any window it did not observe continuously. Phase 4 adds `hunt`: a manual,
on-demand scorer that reads only stored observations, applies the data-quality gate,
and prints a target for manual execution. It is deterministic, not an AI model, and
it never trades. Phase 5 adds a pre-trade risk policy: budget, per-trade cap, open
positions, daily loss limit, token exposure, liquidity, score, slippage, fees and
reward/risk. Phase 6 composes `hunt` with that policy: `recommend` prints a sized
recommendation or the exact blockers, and records the size and status on the signal.
Both phases fail closed when a limit or its evidence is missing. Phase 7 adds an
opt-in, outbound-only Telegram command that sends one advisory report to the
operator's own chat; it reads no chat commands and cannot place a trade. Phase 8
adds manual trade recording: the operator writes their own fills and closes, and
the risk snapshot uses them instead of inventing exposure or P&L. Phase 9 adds
paper trading: a simulation of an approved proposal against a fresh observed mark,
never a real order or realized result. Phase 10 adds a read-only replay/dashboard
that reports only stored rows and states what was excluded. Phase 11 adds the
opt-in `alerts` loop: it runs the same `hunt` + `recommend` analysis periodically,
sends the top risk-approved opportunities as outbound advisories, and records
deliveries so a token is not announced twice in the same window. Phase 12 adds a
Docker Compose deployment for `scan`, `social` and `alerts`; a GitHub Action
publishes the image to `ghcr.io/aglegendery/coinhunter:latest`. The alert loop never
trades, signs or reads chat input; scores remain experimental ranks. Phase 13 adds an
opt-in AI review slot (`ENABLE_AI_ANALYSIS=true`) for `hunt`, supporting `openai`,
`anthropic` and OpenAI-compatible `codex` endpoints with provenance stored in
`ai_reviews` and fail-closed gating when `AI_REQUIRED=true`.

## Requirements

- Linux (tested on Arch, kernel 7.2)
- Node.js >= 22.5 (verified on 26.13.0)
- No external database server: SQLite is embedded

## Quickstart

```bash
npm install
cp .env.example .env        # loaded from the repo root; empty placeholders are safe
npm run db:migrate          # creates data/pump-ai-hunter.db with 23 tables
npm run doctor              # offline health check, no network access
npm run scan:once           # one discovery window + one market cycle (network)
npm run hunt -- --no-refresh # score stored observations, no network
npm run risk -- --budget=100 --max-per-trade=10 --max-open-positions=2
npm run recommend -- --no-refresh # apply the risk policy, no network
```

Social intelligence is opt-in and separate from the market scanner:

```bash
ENABLE_SOCIAL=true npm run social:once   # one poll of public Mastodon/news feeds
ENABLE_SOCIAL=true npm run social        # continuous polling
```

`.env` is read from the working directory at startup; real process environment
variables override file values. No dotenv dependency is used.

Without `ENABLE_SOCIAL=true` the command exits without making a network request.

`doctor` is safe to run anywhere, including on a machine with no connectivity.
Live source checks are a separate, opt-in command:

```bash
ENABLE_NETWORK_PROBE=true npm run probe
```

The scanner observes only. Without a keyed RPC, holder concentration may be
unavailable: the public Solana endpoint frequently rate-limits
`getTokenLargestAccounts`. Market snapshots are unaffected. Set `HELIUS_API_KEY`
in `.env` to enable the chain path reliably, or run with `--no-chain`.

## Commands

| Command | What it does | Network |
| --- | --- | --- |
| `npm run scan` | Watch new tokens and record market/chain observations continuously | Yes |
| `npm run scan:once` | One discovery window and one scan cycle, then exit | Yes |
| `npm run social` | Poll public Mastodon/news feeds continuously (requires `ENABLE_SOCIAL=true`) | Yes |
| `npm run social:once` | One social poll, then exit | Yes |
| `npm run hunt` | On-demand target finder: refresh market/chain, score, print entry/stop/targets | Yes |
| `npm run hunt -- --no-refresh` | Score stored observations only | No |
| `npm run risk` | Show or update the operator risk policy (budget, caps, loss limit) | No |
| `npm run recommend` | Score targets, apply the risk policy, print a sized recommendation | Yes |
| `npm run recommend -- --no-refresh` | Apply the risk policy to stored observations only | No |
| `npm run telegram` | Send one advisory report to your own chat (requires `ENABLE_TELEGRAM=true`) | Yes |
| `npm run telegram -- --dry-run` | Format and print the report without sending it | No |
| `npm run alerts` | Opt-in loop: periodically announce top approved opportunities | Yes |
| `npm run alerts:once -- --dry-run` | One analysis pass previewed without sending | No |
| `npm run trades -- list` | List manually recorded trades | No |
| `npm run trades -- open ...` | Record one manual fill | No |
| `npm run trades -- close ...` | Record one manual close | No |
| `npm run paper -- list` | List simulated paper trades (not real) | No |
| `npm run paper -- open ...` | Simulate a fill from a fresh observed mark | No |
| `npm run paper -- close ...` | Simulate an exit and arithmetic P&L | No |
| `npm run backtest` | Read-only replay report of stored observations and trades | No |
| `npm run backtest -- --html=PATH` | Write a self-contained static HTML dashboard | No |
| `npm run doctor` | Offline health check: config, thresholds, database, schema, source registry | No |
| `npm run probe` | Live probe of external sources (opt-in) | Yes |
| `npm run status` | Machine-readable JSON status, no secrets | No |
| `npm run db:migrate` | Apply SQL migrations (idempotent, checksum-guarded) | No |
| `npm test` | Full test suite, strictly offline | No |
| `npm run typecheck` | TypeScript strict check | No |
| `npm run build` | Compile to `dist/` and copy migration assets | No |
| `npm run scan:secrets` | Scan the working tree for credential shapes | No |

`scan` options: `--once`, `--interval=SECONDS`, `--limit=N`,
`--max-age-minutes=N`, `--discovery-seconds=N`, `--no-discovery`, `--no-chain`,
`--json`. The defaults come from `SCAN_*` environment variables.

`social` options: `--once`, `--interval=SECONDS`, `--window-minutes=N`, `--limit=N`,
`--no-mastodon`, `--no-rss`, `--no-google-news`, `--json`. The defaults come from
`SOCIAL_*` environment variables.

`hunt` options: `--no-refresh`, `--limit=N`, `--json`. It refreshes market and chain
observations by default; `--no-refresh` analyses only what is already stored.

`risk` options: `--json`, `--budget=USD`, `--max-per-trade=USD`,
`--max-open-positions=N`, `--daily-loss-limit=USD`, `--max-token-exposure=USD`,
`--min-liquidity=USD`, `--min-score=N`, `--slippage-bps=N`, `--fee-bps=N`,
`--min-risk-reward=R`, `--max-daily-trades=N`. It makes no network request.

`recommend` options: `--no-refresh`, `--limit=N`, `--json`. It runs `hunt`, applies
the stored risk policy and persists the recommendation on the hunt signal.

`trades` subcommands and options:

```bash
npm run trades -- open --mint=ADDRESS --entry=0.001 --quantity=1000 --invested=10
npm run trades -- close --id=1 --exit=0.002 --realized-pnl=5
npm run trades -- list --json
```

`open` requires `--mint`, `--entry`, `--quantity` and `--invested`; optional flags are
`--side`, `--fees`, `--slippage`, `--key` (explicit dedupe key) and `--notes`.
`close` requires `--id` and `--exit`; optional flags are `--realized-pnl`, `--fees`,
`--slippage` and `--notes`. Omitting `--realized-pnl` stores NULL, never zero, and the
risk engine blocks a daily-loss check until the operator supplies the real result.
Repeating an identical `open` is ignored instead of double-counting exposure.

`paper` subcommands and options:

```bash
npm run paper -- open --mint=TOKEN_MINT [--signal-id=N] [--json]
npm run paper -- close --id=1 [--json]
npm run paper -- list --json
```

`open` needs an existing `proposed` signal with a size and a complete, fresh market
observation. If either is missing the result is `unknown`: no fill, no P&L and no
row. A fill uses the observed mark as its entry price and the approved size from the
signal. `close` also needs a fresh mark; without one the simulated position stays
open with no P&L. Every result is labelled `simulated`, and the close report shows
that real open exposure is unchanged.

`backtest` options: `--json` (one machine-readable object), `--html=PATH` (also write
a self-contained static dashboard). It reads stored rows only and never writes to
the database or fetches from an analytics endpoint.

`telegram` options: `--once` (default), `--dry-run`, `--limit=N`, `--json`. It builds
the same risk-managed report as `recommend --no-refresh` and sends it once to each
numeric chat id in `TELEGRAM_ALLOWED_CHAT_IDS`. Without `ENABLE_TELEGRAM=true` it
exits without a database read or a network request. `--dry-run` prints the report
without sending, so you can check it without a bot token. The bot token is a delivery
credential only: it is never accepted as a wallet secret, never logged and never
printed in an error.

## Layout

```
src/
  config/       env schema, thresholds loader (experimental values as data)
  core/         errors, clock, logger, http client, retry, rate limiter,
                circuit breaker, redaction, table formatting
  database/     driver boundary, node:sqlite driver, migrations, repositories
                (manual-trades repository is the only trade writer)
  sources/      PumpPortal websocket, pump.fun v3, DEX Screener, Solana RPC,
                RSS/Atom social feeds
  scanner/      discovery ingest, scan cycle, continuous loop, social cycle,
                local mention attribution, on-demand hunt scorer
  risk/         pure pre-trade risk engine (limits, sizing, fail-closed blocks)
  recommendation/ risk-managed recommendation layer over hunt targets
  simulation/   pure arithmetic for simulated fills and P&L (never realized)
  backtest/     pure read-only replay report engine (Phase 10)
  monitoring/   source registry, data-quality gate, offline health, live probe
  alerts/       opt-in advisory tick (hunt + recommend + outbound delivery)
  delivery/     outbound-only Telegram client and shared advisory formatters
  ai/           opt-in AI review slot (openai | anthropic | codex) for hunt
  cli/          doctor, status, migrate, scan, social, hunt, risk, recommend,
                telegram, alerts, trades, paper, backtest commands
  index.ts      command dispatcher
config/         thresholds.research.json (experimental research values)
tests/          offline test suite with a hard network guard
docs/           architecture, data sources, security, research reference
```

## Data sources

Verified on 2026-11-29. See [docs/DATA-SOURCES.md](docs/DATA-SOURCES.md) for the
evidence, limits and cost model of each source.

- **PumpPortal websocket** — connected: free new-token and migration streams
- **pump.fun frontend API v3** — connected: price, market cap, liquidity, volume
- **DEX Screener** — connected: post-migration pools and liquidity (free, no key)
- **Solana public RPC** — supply and largest accounts; `getTokenLargestAccounts`
  is often rate-limited without a key (use Helius or `--no-chain`)
- **pump.fun official API** — read-only social data, requires approval
- **Mastodon tag RSS** — active: public posts by tag (free, no key)
- **Crypto news RSS** — active: Cointelegraph, Decrypt, CryptoSlate (free, no key)
- **Google News RSS** — opt-in: personal, non-commercial use; low poll rate
- **X / Twitter** — disabled by policy (pay-per-use, outside budget)
- **Reddit** — unavailable from this host without an approved OAuth client
- **Telegram public channels** — unavailable for ingestion: no official read API
  exists. Outbound delivery to your own chat is a separate, opt-in feature.

No source is scraped around its protections. If a source blocks us, it is reported as
unavailable and no signal is produced from it.

## Social intelligence

Social data is optional, secondary and never a signal by itself. The Phase 3 scanner:

- polls public, keyless feeds only (Mastodon tag RSS, crypto news RSS, opt-in Google
  News RSS) and reports each failed feed instead of hiding it
- attributes a post by exact mint address first, then a unique `$cashtag`, then a
  unique `#hashtag`, then a configured broad term such as `solana`
- never guesses when a symbol belongs to two tracked tokens; the post is stored only
  if a broad term still applies, otherwise it is skipped
- writes a trend only for a window it observed continuously. A restart, a missed
  poll or one failed feed resets coverage, and the next trend waits for a full window
- stores `sentiment` and `is_probable_bot` as `NULL`: no keyless feed provides
  evidence for either, and an invented score is worse than a missing one

## On-demand target finder (`hunt`)

`hunt` is the first scoring path. It is invoked by the operator when they want a
decision, never by cron or a background daemon:

```bash
npm run hunt                    # refresh market/chain, then score
npm run hunt -- --no-refresh    # score stored observations only
npm run hunt -- --json --limit=5
```

In one bounded run it:

- refreshes the newest tracked tokens through the same market and chain adapters as
  `scan` (unless `--no-refresh`), and reads social trends that already exist
- applies the existing data-quality gate: a target requires complete, fresh market
  and chain evidence; social data is optional and only lowers confidence
- computes two separate heuristic ranks, `opportunity` and `rugRisk`, in `[0,100]`
- applies the configured hard-block rules and score/liquidity/confidence filters; an
  enabled rule fails closed, so absent evidence blocks the candidate instead of
  letting it pass
- prints entry, maximum entry, stop, invalidation and three target levels derived
  from the observed price and `signal.targets`; it never invents a price
- persists the analysis, every raw feature with provenance, and (only when it passes)
  the signal in `ai_analyses`, `feature_vectors` and `signals`

If a required source is missing, stale or partial, the command prints
`insufficient_data` with reason codes instead of a target. A missing feature is not
replaced with zero: it is omitted and confidence falls.

The baseline is deliberately deterministic, not an AI model. A candidate needs a
usable price, liquidity and market-cap quote; tokens without one are filtered before
scoring. Current market adapters do not populate `unique_buyers`, so buyer growth is
usually absent; social mentions only appear when a feed has produced a trend for the
exact mint. Scores are experimental research ranks, not probabilities of profit.
`hunt` never signs, trades or accepts a wallet secret.

### Optional AI review slot (`ENABLE_AI_ANALYSIS`)

By default `ENABLE_AI_ANALYSIS=false` and `hunt` makes zero LLM calls. When enabled
with `AI_PROVIDER=openai|anthropic|codex` and `AI_API_KEY`, `hunt` (and commands that
compose it: `recommend`, `telegram`, `alerts`) sends each candidate that already passed
the deterministic data-quality, hard-block and score gates for a bounded second-opinion
review, storing the verdict and external provenance in `ai_reviews`. AI reviews never
alter the deterministic `opportunity` or `rugRisk` ranks and never estimate probability
of profit; with `AI_REQUIRED=true`, unavailable or `unfavorable` verdicts fail closed.

## Risk policy (`risk`)

`risk` stores the operator's pre-trade limits in `user_settings`. It is the only
place the policy is edited, and it makes no network request:

```bash
npm run risk
npm run risk -- --budget=100 --max-per-trade=10 --max-open-positions=2
npm run risk -- --daily-loss-limit=20 --min-risk-reward=1.5 --json
```

The policy covers total budget, maximum per trade, maximum open positions, daily
realized-loss limit, per-token exposure, minimum liquidity, minimum opportunity
score, assumed slippage and fees, minimum reward/risk and an optional daily trade
count. A positive budget and per-trade cap mark the policy configured; without them
no recommendation is sized.

The engine (`src/risk/engine.ts`) is pure: policy + portfolio snapshot + candidate.
It reads open trades and today's closed trades from the database, uses UTC midnight
as the day boundary, and never calls the network or invents a value. Every limit
fails closed:

- a missing or non-positive entry, stop or target blocks the candidate
- missing liquidity blocks instead of assuming a market
- an enabled daily loss limit blocks when a closed trade today has no realized P&L
- a position is sized down by remaining budget, token exposure and the daily-loss
  allowance, never up
- a size below $1 is not proposed

Sizing is a guard rail, not a prediction. The stop distance and round-trip costs are
shown so the operator can see what the limits imply.

## Risk-managed recommendations (`recommend`)

`recommend` is the Phase 6 layer. In one bounded run it:

- runs the same `hunt` scorer and data-quality gate (with an optional market/chain
  refresh, or `--no-refresh`)
- applies the stored risk policy to every target
- prints `proposed`, `watchlist` or `rejected`, the suggested size, reward/risk,
  round-trip cost, breakeven price and the exact blocker list
- updates the hunt signal's `status`, `suggested_investment_usd`, reasons and risks

A hunt watchlist target stays a watchlist even if the policy would allow a size: the
score band has not reached the proposal threshold. A proposed target that breaches a
limit becomes `rejected`. Proposals are allocated in rank order, and each approved
size consumes the budget, open slot, token exposure and daily-trade allowance seen
by the next target, so one run cannot suggest more concurrent risk than the policy
allows. A signal the operator already marked `accepted` or `expired` is never
overwritten. When the policy is not configured, every proposed target is rejected
with a setup hint instead of a guessed size.

```bash
npm run recommend                    # refresh, score, size
npm run recommend -- --no-refresh    # stored observations only
npm run recommend -- --json
```

`recommend` never signs, trades or accepts a wallet secret.

## Outbound-only delivery (`telegram`)

Phase 7 is an optional way to read the same advice away from the terminal. It is
operator-invoked and sends one short report; it never polls chat messages as
commands and never exposes a trading command:

```bash
npm run telegram -- --dry-run         # preview the report, send nothing
npm run telegram                      # one report to your own chat(s)
npm run telegram -- --json --limit=3
```

Set `ENABLE_TELEGRAM=true`, `TELEGRAM_BOT_TOKEN` and a comma-separated list of
your own numeric `TELEGRAM_ALLOWED_CHAT_IDS` in `.env`. Without the opt-in flag the
command exits without reading the database or making a network request. Non-numeric
chat ids are ignored and reported; invalid entries never become recipients.

The bot token is a **delivery** credential, not a wallet secret: the wallet-secret
guard still rejects private keys, seed phrases and keypairs first. The token stays in
the Bot API URL, is never written to logs, and delivery errors are printed as generic
messages so an unexpected exception cannot leak it. Every report ends with
`Analysis only. The operator executes every trade manually.` Telegram public-channel
*ingestion* remains unavailable; this command only sends.

## Advisory alert loop (`alerts`)

Phase 11 turns the same analysis into an opt-in server-side announcement loop:

```bash
npm run alerts:once -- --dry-run      # preview, send nothing
npm run alerts:once -- --json
npm run alerts                        # foreground loop until SIGINT/SIGTERM
npm run alerts -- --top=3 --once
```

Set `ENABLE_AUTO_ALERTS=true` together with the Telegram settings above. Without
the switch the command exits before any database read or network request. Each
pass runs `hunt` and `recommend` against **stored** observations (the separate
`scan` process keeps them fresh), selects the top `ALERT_TOP_N` risk-approved
proposals, and sends **one** message per configured chat. A token is announced
at most once per chat in `ALERT_DEDUPE_WINDOW_MS`; the ledger is
`alert_deliveries`. Failed sends are recorded as `failed`, not as delivered.

The loop never trades, signs, reads chat input or schedules an order. Every
message includes the opportunity/rug ranks, size, entry/stop/T1, reward/risk and
the notice that scores are experimental ranks, not probabilities of profit.
`--dry-run` works without a token; sending requires `ENABLE_TELEGRAM=true`, a
bot token and at least one numeric chat id. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
for the Compose setup.

## Manual trade recording (`trades`)

Phase 8 lets you record what you actually did, so `recommend` sees real open
exposure and realized P&L instead of guessing:

```bash
npm run trades -- open --mint=TOKEN_MINT --entry=0.001 --quantity=1000 --invested=10
npm run trades -- close --id=1 --exit=0.002 --realized-pnl=5
npm run trades -- list
```

There is no broker API, no wallet scan and no signature import used as proof.
Every row is marked `source = 'manual'` and `recorded_via = 'manual'` and gets an
`opened` or `closed` provenance event. A deterministic dedupe key makes a repeated
`open` a no-op; use `--key` if you intentionally want two otherwise identical fills.

If you omit `--realized-pnl` on a close, it is stored as `NULL` (unknown), never
zero. A daily-loss limit then blocks the next recommendation with
`risk_daily_pnl_unknown` until the real result is recorded. The risk read model is
unchanged; the command only writes what the operator reports and prints
`Analysis only. No order was placed. The operator executes every trade manually.`

## Paper trading (`paper`)

Phase 9 measures how the advisory rules behave without placing any order:

```bash
npm run paper -- open --mint=TOKEN_MINT
npm run paper -- close --id=1
npm run paper -- list
```

A simulated fill is only possible when there is a risk-approved proposal **and** a
fresh, complete observed price. A missing, stale or partial mark gives `unknown` with
no fill, no P&L and no row — no price is estimated. Simulated P&L is arithmetic from
the observed entry and exit marks, the approved size and configured slippage/fees.

Paper rows live in their own `paper_trades` table, so `loadRiskPortfolio` cannot
mistake them for real exposure or realized P&L. Every output is labelled
`Simulation only. No real order was placed and no result is realized.`

## Backtest / dashboard (`backtest`)

Phase 10 is a read-only replay of what is actually stored:

```bash
npm run backtest
npm run backtest -- --json
npm run backtest -- --html=reports/dashboard.html
```

It reports wins, losses, cost drag and max drawdown from manually recorded trades,
plus hit rate by opportunity-score band (the latest signal at or before a fill).
Missing evidence is reported, not filled in: unknown P&L, incomplete signals, stale
observations and unmatched fills all appear under `insufficient_data`, and rates,
P&L and drawdown stay `null` when they cannot be computed. No candles, prices or
sentiment are synthesised.

The HTML dashboard is self-contained, escaped and free of scripts, external URLs and
analytics endpoints. Scores remain heuristic ranks, and research thresholds stay
experimental until the operator explicitly validates them.

## Safety model

- No wallet secrets are accepted. The config loader rejects private keys, seed
  phrases and keypairs before validation; a repository-wide secret scan backs it up.
- No transaction-signing dependency exists in the project.
- Signals are blocked unless data is complete and fresh. Missing or stale input
  produces `insufficient_data`, never a guess.
- The risk policy fails closed. An unconfigured policy, missing liquidity, unknown
  daily P&L or breached limit blocks a recommendation; no size is invented.
- Suggested sizes come only from configured limits and the operator's own open
  trades. They are not a promise of profit or a substitute for manual review.
- Scores are heuristic ranks in `[0,100]`, not probabilities of profit.
- The opt-in `alerts` loop is advisory-only: no trade, no signing, no chat
  command, and a per-token dedupe window prevents repeated announcements.
- Research thresholds are stored as configuration, marked experimental and
  unvalidated, and cannot be activated as production rules.

## Documentation

### For operators

- [Architecture](docs/ARCHITECTURE.md)
- [Data sources and limits](docs/DATA-SOURCES.md)
- [Security model](docs/SECURITY.md)
- [Server deployment](docs/DEPLOYMENT.md)
- [Research reference: early signals and rug risk](docs/RESEARCH-EARLY-SIGNALS.md)

### For agents continuing the build

Read in this order:

1. [Agent working agreement](AGENTS.md) — non-negotiable constraints and definition of done
2. [Verified current state](CURRENTSTATE.md) — what actually exists and was tested
3. [Roadmap](ROADMAP.md) — phase sequencing and acceptance criteria
4. [Build map](docs/BUILD-MAP.md) — which file owns what, and where to add changes
5. [Handoff](docs/HANDOFF.md) — five-minute orientation and common traps
