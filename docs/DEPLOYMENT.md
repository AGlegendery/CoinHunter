# Deployment — advisory alert bot on a server

This document describes the supported server setup. The bot **announces analysis
only**. It never signs, places, schedules or executes a trade, and it never reads
chat messages as commands. The operator executes every trade manually.

## 1) What runs

| Process | Command | Loop | Default |
| --- | --- | --- | --- |
| `migrate` | `node dist/index.js db:migrate` | once | always |
| `scan` | `node dist/index.js scan` | foreground loop | always |
| `social` | `node dist/index.js social` | foreground loop | opt-in profile `social` |
| `alerts` | `node dist/index.js alerts` | foreground loop | opt-in profile `alerts` |

There is no cron, systemd timer, daemon or webhook that starts `hunt`,
`recommend` or a trade. The only automatic analysis is inside the opt-in
`alerts` loop, and it is advisory.

## 2) Host preparation

```bash
git clone <your-copy-of-this-workspace> pump-ai-hunter   # or copy the directory
cd pump-ai-hunter
cp .env.example .env
chmod 600 .env
npm ci
npm run db:migrate
npm run doctor
```

Node.js >= 22.5 is required (`node:sqlite` is used behind
`src/database/driver.sqlite-node.ts`). The working directory must stay the
repository root: `.env`, `DB_PATH` and `THRESHOLDS_PATH` are cwd-relative.

## 3) Configure delivery and risk

Edit `.env`:

```dotenv
ENABLE_TELEGRAM=true
TELEGRAM_BOT_TOKEN=<bot token from BotFather>
TELEGRAM_ALLOWED_CHAT_IDS=<your own numeric chat id>
ENABLE_AUTO_ALERTS=true
ALERT_INTERVAL_MS=120000
ALERT_TOP_N=3
ALERT_DEDUPE_WINDOW_MS=3600000
```

The bot token is a **delivery** credential, never a wallet secret. The startup
guard still rejects private keys, seed phrases and keypairs. Never put a wallet
secret in `.env` or anywhere else.

Set the policy that sizes a suggestion (no sizing happens without it):

```bash
npm run risk -- --budget=100 --max-per-trade=10 --max-open-positions=2
```

The default `min_liquidity_usd` is `$5000`. If that is higher than the markets
you want to observe, set it explicitly to a value you have reviewed, e.g.
`--min-liquidity=100`. See `docs/RESEARCH-EARLY-SIGNALS.md`: the research
numbers are experimental and unvalidated.

Preview before enabling automated delivery:

```bash
npm run hunt -- --no-refresh
npm run recommend -- --no-refresh
npm run alerts:once -- --dry-run
npm run alerts:once -- --json
```

## 4) Start with Docker Compose

A GitHub Action publishes the image to
`ghcr.io/aglegendery/coinhunter:latest` on every push to `main` (and on manual
dispatch). The image contains no `.env` or database. To use the published image
instead of building locally, add `image: ghcr.io/aglegendery/coinhunter:latest`
to each service in `docker-compose.yml` and remove `build: .`.

```bash
docker compose up -d                                  # scan only
docker compose --profile social up -d                 # + social feeds
docker compose --profile alerts up -d                 # + advisory alert loop
docker compose --profile social --profile alerts up -d
```

`migrate` runs once and the loops wait for it to finish. All loops restart on
failure. Health checks call the offline `doctor` command; no HTTP port is
exposed. The SQLite database lives in `./data` (WAL mode) — back up that
directory, including `-wal` and `-shm` files when the process is stopped.

## 5) Operations

- Logs: JSON on stderr via pino, rotated by the `json-file` driver (10 MB x 3).
  Secrets are redacted; foreign Telegram errors are withheld.
- Status: `docker compose exec scan node dist/index.js status` — secret-free JSON
  including `alerts.enabled`, `deliveries`, `delivered` and source health.
- Dedupe: a token is announced at most once per chat per
  `ALERT_DEDUPE_WINDOW_MS`. The ledger is `alert_deliveries`; a failed send is
  recorded as `failed`, not as delivered, and is never a trade.
- Secret hygiene: `npm run scan:secrets` must print "Secret scan: clean". Keep
  `.env` at mode 600 and out of images/backups that are shared.
- Upgrades: migrations are append-only and checksum-guarded. Add `008_*.sql`,
  never edit `001`–`007`. Rebuild `dist/` after source changes.

## 6) Data reality

Sources that are blocked, rate-limited or paid are reported as unavailable,
never circumvented. When evidence is missing or stale, `hunt` produces no
target and `alerts` sends nothing. That is the intended fail-closed behaviour,
not a malfunction. Scores are experimental ranks, not probabilities of profit;
only the operator's own recorded outcomes can validate them.
