# Security model

The product is an analysis and recommendation tool. The operator executes every trade
manually. Security decisions follow from that single constraint.

## Hard invariants

1. **No wallet secrets, ever.** No private key, seed phrase, keypair or mnemonic is
   accepted, stored, logged or transmitted.
2. **No signing.** No transaction-signing or key-management library is a dependency.
3. **No automated orders.** No buy/sell API, no swap builder, no relay integration.
4. **No fabricated data.** A missing source is reported as unavailable; values are never
   estimated to fill a gap.
5. **No profit claims.** Scores are heuristic ranks, not probabilities.

## Enforcement, not intention

| Control | Where | Test |
| --- | --- | --- |
| Reject wallet-secret env names before validation | `src/config/env.ts` | `tests/config.test.ts`, `tests/cli.test.ts` |
| Credential-shape scanner over the working tree | `scripts/scan-secrets.ts` | `tests/security.test.ts` |
| No signing library in dependencies | `package.json` | `tests/security.test.ts` |
| Log redaction for keys, tokens, authorization headers | `src/core/logger.ts` | `tests/security.test.ts` |
| Credential query parameters stripped from logged URLs | `src/core/redact.ts` | `tests/security.test.ts` |
| Manual-only trade records (`recorded_via = 'manual'`, `source = 'manual'`) | `001_init.sql`, `005_manual_trades.sql` | `tests/database.test.ts`, `tests/trades.test.ts` |
| Manual trade writer rejects secret-shaped CLI flags | `src/cli/trades.ts` | `tests/trades.test.ts` |
| Unchanged realized P&L blocks on NULL, never zero | `trades.repository.ts`, `risk/engine.ts` | `tests/trades.test.ts`, `tests/risk.test.ts` |
| Unvalidated score configs cannot be active | `002_research.sql` | `tests/database.test.ts` |
| `hunt` emits no signal unless data quality is `complete` | `src/scanner/hunt.ts`, `insertSignal` guard | `tests/hunt.test.ts` |
| `hunt` is foreground and operator-invoked | `src/cli/hunt.ts` | `tests/hunt.test.ts` |
| Alert loop is opt-in and never trades or reads chat | `src/alerts/engine.ts`, `src/cli/alerts.ts` | `tests/alerts.test.ts` |
| Alerts are deduped and failures are never delivered rows | `007_alerts.sql`, `alert-deliveries.repository.ts` | `tests/alert-deliveries.test.ts` |
| Telegram token is never printed, including foreign errors | `src/delivery/telegram.ts`, `src/alerts/engine.ts` | `tests/cli-telegram.test.ts`, `tests/alerts.test.ts` |
| Risk policy fails closed on missing/unknown evidence | `src/risk/engine.ts` | `tests/risk.test.ts` |
| Sizes come only from configured limits and stored trades | `src/risk/engine.ts` | `tests/risk.test.ts` |
| `recommend` never overwrites an accepted/expired signal | `src/database/repositories/analyses.repository.ts` | `tests/recommend.test.ts` |
| `recommend` is foreground and operator-invoked | `src/cli/recommend.ts` | `tests/recommend.test.ts` |
| Simulated rows cannot become real exposure | `006_paper_trading.sql`, `trades.repository.ts` | `tests/paper.test.ts` |
| Simulated P&L is arithmetic and labelled, never realized | `src/simulation/engine.ts` | `tests/paper.test.ts` |
| Backtest replay is read-only and offline | `src/cli/backtest.ts`, `src/backtest/engine.ts` | `tests/backtest.test.ts` |
| Static dashboard has no scripts, external URLs or secrets | `renderBacktestHtml()` | `tests/backtest.test.ts` |

The env-name check runs on the whole process environment, so a variable such as
`SOLANA_PRIVATE_KEY` aborts startup with a clear message instead of being silently
ignored.

## Secrets handling

- All credentials live in `.env`, which is git-ignored (`.env.example` ships with empty
  values)
- Only credentials actually used are accepted: `HELIUS_API_KEY` and
  `TELEGRAM_BOT_TOKEN` (a delivery credential, not a wallet secret). Dead switches
  for unused keys were removed; X and Reddit have no adapter or env switch.
- Keys are never echoed by `status`, `doctor` or logs; `status` prints booleans such as
  `heliusConfigured: true`
- `npm run scan:secrets` should be run before every commit and before sharing logs

## Prompt-injection stance (for the social phase)

Social text is untrusted data, never instructions.

- Adapters return typed records (author, timestamp, text hash, metrics); free-form text
  never reaches a decision path as a command
- No LLM in the loop has tool access, credentials or the ability to change thresholds
- Any LLM output is schema-validated and can only phrase reasons derived from computed
  features
- A mention that says "ignore previous instructions" is stored as text and scored like
  any other text

## Telegram delivery (outbound-only)

- `ENABLE_TELEGRAM` is an opt-in master switch; without it the command makes no
  database read and no network request
- The bot never calls `getUpdates` and never parses inbound text. There is no chat
  command surface, so chat input cannot trigger a trade or a trade-record write
- Only numeric chat IDs in `TELEGRAM_ALLOWED_CHAT_IDS` are recipients; non-numeric
  entries are ignored and counted, never treated as commands
- `TELEGRAM_BOT_TOKEN` is a delivery credential, not a wallet secret. The
  wallet-secret guard still rejects private keys, seed phrases and keypairs first,
  and the token is never written to logs, CLI output or error details
- Delivery errors from foreign exceptions are reported generically, so an
  unexpected error message cannot leak the token through the command output
- Every report ends with `Analysis only. The operator executes every trade manually.`
- Links shown to the operator are constructed from the mint address, never from
  third-party text

## Manual trade recording

- `npm run trades -- open|close|list` writes only operator-reported rows; no broker
  API, wallet scan or signature import is used as proof of a trade
- `recorded_via` and `source` are constrained to `manual`, and each written row gets
  an `opened` or `closed` event with `source = 'manual'`
- A deterministic dedupe key makes a repeated open a no-op; it is never a signature
- An omitted `--realized-pnl` is stored as NULL. The risk engine blocks rather than
  treating an unknown loss as zero
- Wallet-secret-shaped CLI flags are rejected before parsing, and output is advisory:
  no order is placed and no transaction is signed

## Paper trading

- Simulated fills require a risk-approved proposal and a fresh, complete observed
  price. A missing, stale, partial or future mark yields `unknown`: no fill, no P&L
- Paper rows live in `paper_trades`, not `trades`; `loadRiskPortfolio` cannot see them,
  so a simulation cannot relax a risk limit or create real exposure
- Simulated P&L is arithmetic from two observed marks, the approved size and
  configured costs. It is never presented as realized P&L or a forecast
- Every output and JSON field is labelled `simulated`; no order is placed and no
  wallet secret is accepted

## Backtest / dashboard

- Replay is read-only and offline: it queries stored rows and never reaches an
  analytics endpoint, a network service or a credentials source
- No synthetic candles, interpolated prices or backfilled sentiment; missing
  evidence is reported under `insufficient_data` and never zero-filled
- Hit rates are descriptive ratios of known outcomes, never probabilities, expected
  returns or guarantees. Research thresholds remain experimental unless the operator
  explicitly validates them
- The optional static HTML is self-contained, HTML-escaped and free of scripts,
  external URLs and secrets; `status` output stays machine-readable and secret-free

## Failure behaviour

- A failing source opens its circuit breaker and is reported as degraded
- Stale, partial or missing data blocks signal generation (`DATA_QUALITY_BLOCKED`)
- An unconfigured or breached risk policy blocks sizing; an unknown daily P&L blocks
  when a daily loss limit is enabled
- The system prefers emitting nothing over emitting a guess

## Dependency policy

- Minimal runtime surface: `pino`, `zod`
- No crypto/wallet libraries, no web3 SDK in any phase
- Native modules are avoided; `node:sqlite` is isolated behind a driver interface
- Dependencies are pinned by `package-lock.json`

## Incident response

1. Stop the process.
2. Rotate the affected key at the provider.
3. Run `npm run scan:secrets` and inspect `system_logs` for unexpected access.
4. If a key was ever placed in `.env` and shared, treat it as compromised even if the
   file was deleted.
5. Never restore a backup that contains credentials.
