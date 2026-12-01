# Data sources, verified limits and cost

All checks below were performed on **2026-11-29** from this machine. Status codes are
what the endpoints actually returned, not what documentation claims. Endpoints change
without notice (two of the paths below already 404), which is exactly why every source
sits behind an adapter, a health state and a circuit breaker.

## Verification results

| Source | Request | Result | Notes |
| --- | --- | --- | --- |
| pump.fun official API | `GET https://api.pump.fun/v1/health` | `200` | Public health route; data routes need a key |
| pump.fun frontend v3 | `GET /coins?limit=1&sort=created_timestamp&order=DESC` | `200` | Returns newest coins; honest UA accepted |
| pump.fun frontend v3 | `GET /coins-v3/{mint}` | `200` | Price, market cap, 1h/24h volume, curve reserves, creator, `security_verdict` |
| pump.fun frontend v3 | `GET /trades/solana:{genesis}/{mint}?limit=3` | `200` | `side`, `trader.address`, base/quote amounts, `priceUsd` |
| pump.fun frontend v3 | `GET /sol-price` | `200` browser UA / `403` honest UA | User-agent gated. Not spoofed; adapter treated as unavailable |
| pump.fun frontend v3 | `GET /coins/latest` | `404` | **Do not use.** Removed path |
| pump.fun frontend v3 | `GET /coins/{mint}` | `404` | Use `/coins-v3/{mint}` |
| pump.fun frontend v2 | `GET /coins/latest` | `403 access_denied (rule 0.18)` | Anti-bot control. Not bypassed |
| pump.fun advanced v2 | `GET /coins/list` | `530` | Origin unavailable |
| DEX Screener | `GET /tokens/v1/solana/{mint}` | `200` | Pairs for a token, up to 30 addresses per call |
| Solana public RPC | `getTokenSupply` | `200` | Returns raw amount and decimals |
| Solana public RPC | `getTokenLargestAccounts` | `429` (per method) | Shared public limit; keyed RPC recommended |
| Solana public RPC | `api.mainnet-beta.solana.com` | `200` | JSON-RPC; `getHealth` used by `probe` |
| PumpPortal | `wss://pumpportal.fun/api/data` | documented | `subscribeNewToken` and `subscribeMigration` are free |
| Mastodon tag RSS | `GET https://mastodon.social/tags/solana.rss` | `200` | Public posts by tag; text, author, date and URL |
| Cointelegraph RSS | `GET https://cointelegraph.com/rss` | `200` | Public news feed |
| Decrypt RSS | `GET https://decrypt.co/feed` | `200` | Public news feed |
| CryptoSlate RSS | `GET https://cryptoslate.com/feed/` | `200` | Public news feed |
| Google News RSS | `GET https://news.google.com/rss/search?q=solana` | `200` | Opt-in; redirect links, relevance-sorted |
| Reddit public RSS/API | `GET /r/solana/.rss`, OAuth token | `404`/`429`, `401`/`403` | Not usable from this host without an approved client; no adapter shipped |

## Sources in use

### 1. PumpPortal websocket — discovery

- Free: `subscribeNewToken`, `subscribeMigration`
- Paid: `subscribeTokenTrade`, `subscribeAccountTrade` — key plus a wallet holding at
  least 0.02 SOL, billed 0.01 SOL per 10,000 streamed events
- Limits: one connection at a time, <=200 subscribe messages/second, <=5,000 addresses
  per message; repeated abuse gets a one-hour ban
- Phase 2 status: **connected** for discovery (new token + migration). Reconnects use
  capped exponential backoff; a silent socket is treated as stale.

Trade streams stay **off** by default: they cost money per event and no phase ingests
trades yet.

### 2. pump.fun frontend API v3 — market adapter

- No key, no published limits, **no stability contract**
- Endpoints verified above cover discovery, per-token market data and recent trades
- Risk: it is undocumented and can disappear or start blocking (as v2 already does)
- Observed on 2026-11-29: `/coins` and `/coins-v3/{mint}` returned `200` to this
  project's honest user agent. `/sol-price` still returns **HTTP 403** to that agent.
  The adapter therefore reports itself as unavailable instead of impersonating a
  browser
- Rules: low request rate, honest user agent, no Cloudflare bypass, no proxy rotation.
  On failure the source is marked unavailable and dependent analysis is blocked

### 3. DEX Screener — post-migration market data

- Free, no key
- 300 req/min for pairs/tokens/search; 60 req/min for profiles/boosts
- Indexes **pools**, so pre-migration bonding-curve tokens are invisible
- No new-pairs endpoint and no OHLCV history; `pairCreatedAt` can only be filtered locally

### 4. Solana public RPC — chain facts

- Free; 100 requests/10s per IP, 40/10s per method, 40 concurrent connections
- Officially "not intended for production"; a keyed provider (Helius) is supported via
  `HELIUS_API_KEY` without any code change
- Used for holder distribution and supply checks
- Observed on 2026-11-29: `getTokenSupply` answered `200`, while
  `getTokenLargestAccounts` returned JSON-RPC `429` ("Too many requests for a specific
  RPC call"). The scanner maps that to `RateLimitError`, stops calling the chain source
  for the rest of the cycle, and retries next cycle. Market snapshots are unaffected
- Total holder count is not requested: `getProgramAccounts` is heavy and often disabled
- Every call is rate limited, retried with backoff and guarded by a circuit breaker

### 5. pump.fun official Developer API — social data (needs approval)

- Read-only: profiles, follow graph, callouts, leaderboards, public wallet positions
- **No market/price routes.** It is a social signal source, not a price source
- 2 req/s, 120 burst, 50,000 req/day per key; free for approved organisations
- The project does not depend on it. Without a key it reports `needs_key`

### 6. X / Twitter — disabled by policy

- 2026 pricing is pay-per-use: $0.005 per post read, $0.01 per user read, no free tier
- At a 5-10 USD monthly budget that is roughly 1,000 post reads per month, which is not
  enough for trend detection and not worth a dependency
- Social metrics from the research report are unvalidated hypotheses
- Status: `disabled`; no adapter exists

### 7. Mastodon, RSS and Google News — active (opt-in)

- **Mastodon tag RSS** — `https://mastodon.social/tags/{tag}.rss` returned `200` for
  the configured tags on 2026-11-29. Posts expose text, author handle, publication
  time and a stable URL. The feed is generic, so token attribution happens locally.
- **Crypto news RSS** — Cointelegraph, Decrypt and CryptoSlate returned `200`.
  Articles are used for broad context and, when an article names a tracked mint or a
  unique symbol, token attribution. They are not sentiment-labelled.
- **Google News RSS** — returned `200`, but it is **opt-in** because the feed is
  published for personal, non-commercial use and its terms are stricter than a
  publisher feed. Results are relevance-sorted and can be old; the item-age filter
  drops stale entries.
- **Reddit** — unavailable from this host without an approved OAuth client: public
  RSS returned `404`/`429`, the token endpoint rejected placeholder credentials, and
  `oauth.reddit.com` returned `403`. No adapter is shipped.
- All of these implement the optional `SocialSource` contract, are independently
  replaceable, and are off unless `ENABLE_SOCIAL=true`. A failed feed is reported,
  never hidden.

### 8. Telegram public channels — unavailable

- No official API exists for reading arbitrary public channels
- Status: `disabled` for **ingestion**. The Bot API is now used only to *send* an
  operator-triggered advisory report to the operator's own chat (Phase 7); it is not
  a market or social data source and never supplies evidence to the scorer

### 9. Local LLM (Ollama) — planned explanation layer

- Optional, local, zero marginal cost
- May only phrase reasons that deterministic code already computed. It never produces
  numbers, never sees credentials and never overrides a hard block

## Cost model

| Item | Monthly cost |
| --- | --- |
| PumpPortal discovery streams | $0 |
| DEX Screener | $0 |
| Solana public RPC | $0 |
| pump.fun official API | $0 after approval |
| Reddit / RSS / Mastodon / Google News | $0 |
| Ollama | $0 (local compute) |
| X API | excluded by policy (~$0.005/post read) |
| VPS | $0 (runs on the operator's machine) |

Phase 1-4 baseline: **$0/month**. Optional paid items require explicit operator
approval before being enabled.

## Degradation rules

1. A failing source trips its circuit breaker; calls fail fast instead of hammering it.
2. Rows keep the provenance of the source that produced them; nothing is back-filled
   from a different provider without recording that provider.
3. `deriveQuality()` takes the weakest input, so one dead source blocks a signal rather
   than degrading it silently.
4. A rate limit or an open circuit stops that source for the rest of the scan cycle;
   the next cycle tries again.
5. A token with no usable quote is skipped, never stored with invented numbers.
6. `probe` reports live status; `doctor` never claims a source is healthy based on
   stale memory.
7. A social trend is written only for a window the coverage ledger observed without a
   gap. One failed feed, a restart or a missed poll resets coverage; the next trend
   waits for a full window. Sentiment and bot fields stay `NULL` rather than guessed.
8. `hunt` requires complete, fresh market and chain evidence. A missing social trend
   lowers confidence but does not block a target; a missing feature is omitted, never
   filled with zero or an estimate.

## Rules of engagement

- No bypassing authentication, paywalls, rate limits or anti-bot systems
- No scraping protected endpoints; no rotating proxies to evade blocks
- No invented endpoints: a path is used only after it has been verified and recorded here
- No paid API is called without explicit approval and a documented budget line
- If a source disappears, it is reported as unavailable and the dependent feature is
  disabled, not simulated
