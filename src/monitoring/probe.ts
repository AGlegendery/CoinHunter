/**
 * Live source probe (opt-in, diagnostic only).
 *
 * Differences from the production HTTP client on purpose:
 *  - one attempt, no retries: this is a diagnostic, not a workload
 *  - short timeout
 *  - no crawling, no header spoofing, no anti-bot circumvention
 */

export type ProbeStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface ProbeRow {
  readonly id: string;
  readonly label: string;
  readonly status: ProbeStatus;
  readonly latencyMs: number | null;
  readonly detail: string;
}

export interface ProbeReport {
  readonly ranAtMs: number;
  readonly rows: readonly ProbeRow[];
}

export interface ProbeOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const RPC_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

interface ProbeTarget {
  readonly id: string;
  readonly label: string;
  /**
   * Optional sources do not fail the probe: their unavailability is reported as
   * a warning because the system is designed to work without them.
   */
  readonly optional?: boolean;
  readonly run: (fetchImpl: typeof fetch, timeoutMs: number) => Promise<string>;
}

async function getJson(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/json', 'user-agent': 'pump-ai-hunter/0.1 (probe)' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const TARGETS: readonly ProbeTarget[] = [
  {
    id: 'pumpfun-official-api',
    label: 'pump.fun official API health',
    run: async (fetchImpl, timeoutMs) => {
      const body = (await getJson(fetchImpl, 'https://api.pump.fun/v1/health', timeoutMs)) as {
        status?: string;
      };
      if (body.status !== 'ok') throw new Error(`unexpected payload: ${JSON.stringify(body).slice(0, 80)}`);
      return 'status=ok';
    },
  },
  {
    id: 'pumpfun-frontend-v3',
    label: 'pump.fun frontend v3 (undocumented, optional)',
    optional: true,
    run: async (fetchImpl, timeoutMs) => {
      const body = (await getJson(fetchImpl, 'https://frontend-api-v3.pump.fun/sol-price', timeoutMs)) as {
        solPrice?: number;
        stale?: boolean;
      };
      if (typeof body.solPrice !== 'number') throw new Error('solPrice missing');
      return `solPrice=${body.solPrice.toFixed(2)} stale=${String(body.stale)}`;
    },
  },
  {
    id: 'dexscreener',
    label: 'DEX Screener token lookup',
    run: async (fetchImpl, timeoutMs) => {
      const body = (await getJson(
        fetchImpl,
        `https://api.dexscreener.com/tokens/v1/solana/${SOL_MINT}`,
        timeoutMs,
      )) as unknown;
      if (!Array.isArray(body)) throw new Error('expected an array of pairs');
      return `pairs=${body.length}`;
    },
  },
  {
    id: 'solana-rpc-public',
    label: 'Solana public RPC getHealth',
    run: async (fetchImpl, timeoutMs) => {
      const response = await fetchImpl('https://api.mainnet-beta.solana.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { result?: string };
      if (body.result !== 'ok') throw new Error(`unexpected result: ${String(body.result)}`);
      return `genesis=${RPC_GENESIS.slice(0, 8)}... result=ok`;
    },
  },
];

export async function runProbe(options: ProbeOptions = {}): Promise<ProbeReport> {
  const timeoutMs = options.timeoutMs ?? 6_000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const ranAtMs = options.nowMs ?? Date.now();
  const rows: ProbeRow[] = [];

  for (const target of TARGETS) {
    const startedAt = Date.now();
    try {
      const detail = await target.run(fetchImpl, timeoutMs);
      rows.push({
        id: target.id,
        label: target.label,
        status: 'ok',
        latencyMs: Date.now() - startedAt,
        detail,
      });
    } catch (error) {
      rows.push({
        id: target.id,
        label: target.label,
        status: target.optional ? 'warn' : 'fail',
        latencyMs: Date.now() - startedAt,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  rows.push({
    id: 'pumpportal-ws',
    label: 'PumpPortal websocket',
    status: 'skipped',
    latencyMs: null,
    detail: 'websocket probe is not implemented in Phase 1',
  });
  rows.push({
    id: 'x-api',
    label: 'X / Twitter API',
    status: 'skipped',
    latencyMs: null,
    detail: 'disabled by policy (pay-per-use, out of budget)',
  });
  rows.push({
    id: 'telegram-public-channels',
    label: 'Telegram public channels',
    status: 'skipped',
    latencyMs: null,
    detail: 'no official read API exists',
  });

  return { ranAtMs, rows };
}
