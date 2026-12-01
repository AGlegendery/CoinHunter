import { describe, expect, it } from 'vitest';
import { DataSourceError } from '../src/core/errors.js';
import { HttpClient } from '../src/core/http.js';

interface CapturedRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function capturingFetch(
  captured: CapturedRequest[],
  respond: (call: number) => Response,
): typeof fetch {
  let call = 0;
  return (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    captured.push({
      url: String(input),
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
    });
    call += 1;
    return respond(call);
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpClient URL construction', () => {
  function clientWithBase(baseUrl: string): HttpClient {
    return new HttpClient({
      source: 'test-url',
      baseUrl,
      timeoutMs: 1_000,
      userAgent: 'pump-ai-hunter/test',
      fetchImpl: (async () => jsonResponse({ ok: true })) as unknown as typeof fetch,
    });
  }

  it('keeps a query-string API key intact in the base URL', () => {
    const url = clientWithBase('https://mainnet.helius-rpc.com/?api-key=TEST_KEY').buildUrl('');
    expect(url).toBe('https://mainnet.helius-rpc.com/?api-key=TEST_KEY');
  });

  it('joins paths without corrupting an existing query string', () => {
    const client = clientWithBase('https://mainnet.helius-rpc.com/?api-key=TEST_KEY');
    expect(client.buildUrl('coins', { limit: 2 })).toBe(
      'https://mainnet.helius-rpc.com/coins?api-key=TEST_KEY&limit=2',
    );
    expect(client.buildUrl('/coins-v3/mint')).toBe(
      'https://mainnet.helius-rpc.com/coins-v3/mint?api-key=TEST_KEY',
    );
  });

  it('still joins ordinary base URLs with a path', () => {
    expect(clientWithBase('https://api.example/v1').buildUrl('search')).toBe(
      'https://api.example/v1/search',
    );
  });

  it('uses an absolute URL as the destination instead of appending it to the base', () => {
    const client = clientWithBase('https://mastodon.social');
    expect(client.buildUrl('https://mastodon.social/tags/solana.rss')).toBe(
      'https://mastodon.social/tags/solana.rss',
    );
    expect(client.buildUrl('https://cointelegraph.com/rss', { limit: 2 })).toBe(
      'https://cointelegraph.com/rss?limit=2',
    );
  });
});

describe('HttpClient JSON POST', () => {
  it('sends a JSON body with the source user agent and parses the response', async () => {
    const captured: CapturedRequest[] = [];
    const client = new HttpClient({
      source: 'test-rpc',
      baseUrl: 'https://rpc.example',
      timeoutMs: 1_000,
      userAgent: 'pump-ai-hunter/test',
      fetchImpl: capturingFetch(captured, () => jsonResponse({ jsonrpc: '2.0', id: 1, result: 'ok' })),
      retry: { attempts: 1 },
    });

    const body = { jsonrpc: '2.0', id: 1, method: 'getHealth' };
    const response = await client.postJson<{ result: string }>('', body);

    expect(response.data.result).toBe('ok');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://rpc.example/');
    expect(captured[0]?.method).toBe('POST');
    expect(captured[0]?.body).toBe(JSON.stringify(body));
    expect(captured[0]?.headers?.['content-type']).toBe('application/json');
    expect(captured[0]?.headers?.['user-agent']).toBe('pump-ai-hunter/test');
  });

  it('retries a retryable HTTP failure and then succeeds', async () => {
    const captured: CapturedRequest[] = [];
    const client = new HttpClient({
      source: 'test-rpc',
      baseUrl: 'https://rpc.example',
      timeoutMs: 1_000,
      userAgent: 'ua',
      fetchImpl: capturingFetch(captured, (call) =>
        call === 1 ? jsonResponse({ error: 'temporary' }, 503) : jsonResponse({ result: 'ok' }),
      ),
      retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    });

    await expect(client.postJson('', { method: 'getHealth' })).resolves.toMatchObject({
      data: { result: 'ok' },
    });
    expect(captured).toHaveLength(2);
  });

  it('keeps GET requests bodyless', async () => {
    const captured: CapturedRequest[] = [];
    const client = new HttpClient({
      source: 'test-http',
      baseUrl: 'https://api.example',
      timeoutMs: 1_000,
      userAgent: 'ua',
      fetchImpl: capturingFetch(captured, () => jsonResponse({ ok: true })),
      retry: { attempts: 1 },
    });

    await client.getJson('coins', { query: { limit: 1 } });
    expect(captured[0]?.method).toBe('GET');
    expect(captured[0]?.body).toBeUndefined();
    expect(captured[0]?.url).toBe('https://api.example/coins?limit=1');
  });

  it('rejects a response above the configured size cap', async () => {
    const captured: CapturedRequest[] = [];
    const client = new HttpClient({
      source: 'test-http',
      baseUrl: 'https://api.example',
      timeoutMs: 1_000,
      userAgent: 'ua',
      maxResponseBytes: 16,
      fetchImpl: capturingFetch(captured, () => jsonResponse({ data: 'x'.repeat(100) })),
      retry: { attempts: 1 },
    });

    await expect(client.getJson('big')).rejects.toBeInstanceOf(DataSourceError);
  });
});
