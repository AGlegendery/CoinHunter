import { DataSourceError, RateLimitError } from '../core/errors.js';
import type { JsonResponse, RequestOptions } from '../core/http.js';
import type { ChainObservation, ChainSource } from './types.js';

/**
 * Solana JSON-RPC — chain facts.
 *
 * Only two read-only methods are used, both cheap enough for the public
 * endpoint: getTokenSupply and getTokenLargestAccounts. Total holder count is
 * deliberately not attempted: it needs getProgramAccounts, which is heavy and
 * frequently disabled on public RPC. `holderCount` therefore stays null rather
 * than being guessed from the largest-20 list.
 *
 * The shared HttpClient supplies the token bucket, retries and circuit breaker;
 * this module only shapes the JSON-RPC envelope.
 */

export const SOLANA_PUBLIC_RPC_URL = 'https://api.mainnet-beta.solana.com';
export const SOLANA_RPC_SOURCE_ID = 'solana-rpc-public';
export const HELIUS_RPC_SOURCE_ID = 'helius-rpc';

export interface JsonPostClient {
  postJson<T>(path: string, body: unknown, request?: RequestOptions): Promise<JsonResponse<T>>;
}

interface RpcEnvelope<T> {
  readonly jsonrpc?: string;
  readonly id?: number | string;
  readonly result?: T | null;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

interface RpcResult<T> {
  readonly value: T;
  readonly fetchedAtMs: number;
}

export interface TokenSupply {
  readonly uiAmount: number | null;
  readonly decimals: number | null;
  readonly fetchedAtMs: number;
}

export interface LargestAccount {
  readonly address: string;
  readonly uiAmount: number;
}

export interface LargestAccounts {
  readonly accounts: readonly LargestAccount[];
  readonly fetchedAtMs: number;
}

interface SupplyValue {
  readonly uiAmount: number | null;
  readonly uiAmountString?: string;
  readonly amount: string;
  readonly decimals: number;
}

interface LargestAccountValue {
  readonly address: string;
  readonly amount: string;
  readonly decimals: number;
  readonly uiAmount: number | null;
}

export class SolanaRpcClient {
  private readonly http: JsonPostClient;
  private nextId = 1;

  constructor(options: { readonly http: JsonPostClient }) {
    this.http = options.http;
  }

  async getTokenSupply(mint: string): Promise<TokenSupply | null> {
    const result = await this.request<{ readonly value: SupplyValue | null }>('getTokenSupply', [mint]);
    if (result === null) return null;
    const value = result.value.value;
    if (value === null || value === undefined) return null;
    return {
      uiAmount: normalizeUiAmount(value.uiAmount, value.amount, value.decimals),
      decimals: Number.isFinite(value.decimals) ? value.decimals : null,
      fetchedAtMs: result.fetchedAtMs,
    };
  }

  async getTokenLargestAccounts(mint: string): Promise<LargestAccounts | null> {
    const result = await this.request<{ readonly value: readonly LargestAccountValue[] | null }>(
      'getTokenLargestAccounts',
      [mint],
    );
    if (result === null) return null;
    if (result.value.value === null || result.value.value === undefined) return null;
    if (!Array.isArray(result.value.value)) {
      throw new DataSourceError('Solana RPC getTokenLargestAccounts returned a non-array value', {
        source: SOLANA_RPC_SOURCE_ID,
      });
    }
    const accounts: LargestAccount[] = [];
    for (const account of result.value.value) {
      const uiAmount = normalizeUiAmount(account.uiAmount, account.amount, account.decimals);
      if (uiAmount === null || typeof account.address !== 'string') continue;
      accounts.push({ address: account.address, uiAmount });
    }
    return { accounts, fetchedAtMs: result.fetchedAtMs };
  }

  private async request<T>(method: string, params: readonly unknown[]): Promise<RpcResult<T> | null> {
    const response = await this.http.postJson<RpcEnvelope<T>>('', {
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      params,
    });
    const body = response.data;
    if (body.error) {
      const rateLimited = body.error.code === -32429 || body.error.code === 429;
      if (rateLimited) {
        // The public endpoint answers 429 per method, not per second. Surface it
        // as a rate limit so the caller can back off for the whole cycle.
        throw new RateLimitError(`Solana RPC ${method} was rate limited`, undefined, {
          source: SOLANA_RPC_SOURCE_ID,
          rpcCode: body.error.code,
          method,
        });
      }
      throw new DataSourceError(`Solana RPC ${method} failed: ${body.error.message}`, {
        source: SOLANA_RPC_SOURCE_ID,
        details: { rpcCode: body.error.code, method },
      });
    }
    if (body.result === undefined || body.result === null) return null;
    return { value: body.result, fetchedAtMs: response.fetchedAtMs };
  }
}

function normalizeUiAmount(uiAmount: number | null, amount: string, decimals: number): number | null {
  if (typeof uiAmount === 'number' && Number.isFinite(uiAmount)) return uiAmount;
  const raw = Number(amount);
  if (!Number.isFinite(raw) || !Number.isFinite(decimals) || decimals < 0) return null;
  return raw / 10 ** decimals;
}

export interface SolanaChainSourceOptions {
  readonly client: SolanaRpcClient;
  /** Reflects the provider actually used (`solana-rpc-public` or `helius-rpc`). */
  readonly id?: string;
}

export class SolanaChainSource implements ChainSource {
  readonly id: string;
  private readonly client: SolanaRpcClient;

  constructor(options: SolanaChainSourceOptions) {
    this.client = options.client;
    this.id = options.id ?? SOLANA_RPC_SOURCE_ID;
  }

  async fetchHolders(mint: string): Promise<ChainObservation | null> {
    const supply = await this.client.getTokenSupply(mint);
    if (supply === null || supply.uiAmount === null || supply.uiAmount <= 0) return null;

    const largest = await this.client.getTokenLargestAccounts(mint);
    if (largest === null || largest.accounts.length === 0) {
      return {
        top10HolderPct: null,
        holderCount: null,
        quality: 'partial',
        fetchedAtMs: supply.fetchedAtMs,
      };
    }

    const top10 = largest.accounts.slice(0, 10).reduce((sum, account) => sum + account.uiAmount, 0);
    const pct = clamp((top10 / supply.uiAmount) * 100, 0, 100);
    return {
      top10HolderPct: pct,
      holderCount: null,
      quality: 'complete',
      fetchedAtMs: Math.max(supply.fetchedAtMs, largest.fetchedAtMs),
    };
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
