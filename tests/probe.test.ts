import { describe, expect, it } from 'vitest';
import { runProbe } from '../src/monitoring/probe.js';

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('runProbe', () => {
  it('reports each source and never throws on failure', async () => {
    const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      if (url.includes('api.pump.fun')) return jsonResponse({ status: 'ok' });
      if (url.includes('frontend-api-v3')) return jsonResponse({ solPrice: 70.5, stale: false });
      if (url.includes('dexscreener')) return jsonResponse([{ pairAddress: 'x' }]);
      if (url.includes('solana.com')) {
        if (init?.method !== 'POST') throw new Error('expected POST');
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: 'ok' });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const report = await runProbe({ fetchImpl: fakeFetch, timeoutMs: 100, nowMs: 1_000 });
    const byId = new Map(report.rows.map((row) => [row.id, row]));

    expect(byId.get('pumpfun-official-api')?.status).toBe('ok');
    expect(byId.get('pumpfun-frontend-v3')?.status).toBe('ok');
    expect(byId.get('dexscreener')?.status).toBe('ok');
    expect(byId.get('solana-rpc-public')?.status).toBe('ok');
    expect(byId.get('x-api')?.status).toBe('skipped');
    expect(byId.get('telegram-public-channels')?.status).toBe('skipped');
  });

  it('marks a failing source as fail with the reason', async () => {
    const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('api.pump.fun')) return jsonResponse({ status: 'degraded' });
      throw new TypeError('connection refused');
    }) as typeof fetch;

    const report = await runProbe({ fetchImpl: fakeFetch, timeoutMs: 50, nowMs: 1_000 });
    const official = report.rows.find((row) => row.id === 'pumpfun-official-api');
    const dexscreener = report.rows.find((row) => row.id === 'dexscreener');

    expect(official?.status).toBe('fail');
    expect(official?.detail).toContain('unexpected payload');
    expect(dexscreener?.status).toBe('fail');
    expect(dexscreener?.detail).toContain('connection refused');

    // Optional sources degrade to a warning instead of failing the probe.
    const frontend = report.rows.find((row) => row.id === 'pumpfun-frontend-v3');
    expect(frontend?.status).toBe('warn');
  });
});
