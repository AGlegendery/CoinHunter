import { describe, expect, it } from 'vitest';
import type { JsonResponse } from '../src/core/http.js';
import {
  SolanaChainSource,
  SolanaRpcClient,
  type JsonPostClient,
} from '../src/sources/solana-rpc.js';
import { TEST_NOW_MS } from './helpers.js';

const MINT = '8K2atwQZ9tq7frXVTcG2vnLyJUkuBmh64XshV7KDx8Se';

function rpcReturning(
  results: Record<string, unknown>,
  fetchedAtMs = TEST_NOW_MS,
): JsonPostClient {
  return {
    async postJson<T>(_path: string, body: unknown): Promise<JsonResponse<T>> {
      const method = (body as { method: string }).method;
      if (!(method in results)) throw new Error(`unexpected RPC method ${method}`);
      return {
        data: { jsonrpc: '2.0', id: 1, result: results[method] } as T,
        status: 200,
        fetchedAtMs,
        url: 'https://fake.local',
      };
    },
  };
}

const supply = { value: { amount: '1000000000', decimals: 6, uiAmount: 1000 } };
const largest = {
  value: [
    { address: 'A', amount: '100000000', decimals: 6, uiAmount: 100 },
    { address: 'B', amount: '50000000', decimals: 6, uiAmount: 50 },
    { address: 'C', amount: '25000000', decimals: 6, uiAmount: 25 },
    { address: 'D', amount: '10000000', decimals: 6, uiAmount: 10 },
    { address: 'E', amount: '5000000', decimals: 6, uiAmount: 5 },
    { address: 'F', amount: '2000000', decimals: 6, uiAmount: 2 },
    { address: 'G', amount: '1000000', decimals: 6, uiAmount: 1 },
    { address: 'H', amount: '1000000', decimals: 6, uiAmount: 1 },
    { address: 'I', amount: '1000000', decimals: 6, uiAmount: 1 },
    { address: 'J', amount: '1000000', decimals: 6, uiAmount: 1 },
    { address: 'K', amount: '1000000', decimals: 6, uiAmount: 1 },
  ],
};

describe('Solana RPC adapter', () => {
  it('computes top-10 concentration from supply and largest accounts', async () => {
    const client = new SolanaRpcClient({
      http: rpcReturning({ getTokenSupply: supply, getTokenLargestAccounts: largest }),
    });
    const source = new SolanaChainSource({ client });
    const observation = await source.fetchHolders(MINT);

    expect(observation).not.toBeNull();
    expect(observation?.top10HolderPct).toBeCloseTo(19.6);
    expect(observation?.holderCount).toBeNull();
    expect(observation?.quality).toBe('complete');
    expect(observation?.fetchedAtMs).toBe(TEST_NOW_MS);
  });

  it('derives the UI amount from raw amount and decimals when needed', async () => {
    const client = new SolanaRpcClient({
      http: rpcReturning({
        getTokenSupply: { value: { amount: '2500000', decimals: 6, uiAmount: null } },
        getTokenLargestAccounts: largest,
      }),
    });
    const supplyResult = await client.getTokenSupply(MINT);
    expect(supplyResult?.uiAmount).toBeCloseTo(2.5);
  });

  it('clamps concentration at 100 percent', async () => {
    const client = new SolanaRpcClient({
      http: rpcReturning({
        getTokenSupply: { value: { amount: '1000000000', decimals: 6, uiAmount: 1000 } },
        getTokenLargestAccounts: {
          value: [
            { address: 'A', amount: '600000000', decimals: 6, uiAmount: 600 },
            { address: 'B', amount: '600000000', decimals: 6, uiAmount: 600 },
          ],
        },
      }),
    });
    const observation = await new SolanaChainSource({ client }).fetchHolders(MINT);
    expect(observation?.top10HolderPct).toBe(100);
  });

  it('returns null when the mint has no supply', async () => {
    const client = new SolanaRpcClient({
      http: rpcReturning({ getTokenSupply: { value: null }, getTokenLargestAccounts: largest }),
    });
    await expect(new SolanaChainSource({ client }).fetchHolders(MINT)).resolves.toBeNull();
  });

  it('surfaces JSON-RPC errors as typed source failures', async () => {
    const http: JsonPostClient = {
      async postJson<T>(): Promise<JsonResponse<T>> {
        return {
          data: {
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32601, message: 'Method not found' },
          } as T,
          status: 200,
          fetchedAtMs: TEST_NOW_MS,
          url: 'fake',
        };
      },
    };
    const client = new SolanaRpcClient({ http });
    await expect(client.getTokenSupply(MINT)).rejects.toMatchObject({
      code: 'DATA_SOURCE_ERROR',
      message: expect.stringContaining('Method not found'),
    });
  });

  it('maps a JSON-RPC 429 to a rate limit error', async () => {
    const http: JsonPostClient = {
      async postJson<T>(): Promise<JsonResponse<T>> {
        return {
          data: {
            jsonrpc: '2.0',
            id: 1,
            error: { code: 429, message: 'Too many requests for a specific RPC call' },
          } as T,
          status: 200,
          fetchedAtMs: TEST_NOW_MS,
          url: 'fake',
        };
      },
    };
    const client = new SolanaRpcClient({ http });
    await expect(client.getTokenLargestAccounts(MINT)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
  });

  it('uses the provider id it is given', async () => {
    const client = new SolanaRpcClient({
      http: rpcReturning({ getTokenSupply: supply, getTokenLargestAccounts: largest }),
    });
    const source = new SolanaChainSource({ client, id: 'helius-rpc' });
    expect(source.id).toBe('helius-rpc');
  });
});
