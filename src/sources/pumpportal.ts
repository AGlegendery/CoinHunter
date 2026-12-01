import { z } from 'zod';
import { systemClock, type Clock } from '../core/clock.js';
import { DataSourceError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';

/**
 * PumpPortal realtime websocket — the free discovery path.
 *
 * Only the free `subscribeNewToken` and `subscribeMigration` streams are used.
 * Trade streams are metered (0.01 SOL per 10,000 events) and stay disabled.
 *
 * The stream is deliberately boring: validate every message, reconnect with
 * capped exponential backoff, and close a connection that goes silent. A
 * discovery source that dies must never look healthy.
 */

export const PUMPPORTAL_WS_URL = 'wss://pumpportal.fun/api/data';

export interface WebSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface NewTokenEvent {
  readonly kind: 'new_token';
  readonly mint: string;
  readonly name?: string | null;
  readonly symbol?: string | null;
  readonly creatorWallet?: string | null;
  readonly initialBuySol?: number;
  readonly bondingCurveKey?: string | null;
  readonly marketCapSol?: number;
  readonly signature?: string | null;
  readonly raw: Record<string, unknown>;
}

export interface MigrationEvent {
  readonly kind: 'migration';
  readonly mint: string;
  readonly signature?: string | null;
  readonly pool?: string | null;
  readonly raw: Record<string, unknown>;
}

export type PumpPortalEvent = NewTokenEvent | MigrationEvent;

const mintSchema = z.string().min(32).max(64);
const looseNumber = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((value) => {
    if (value === null || value === undefined) return undefined;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  });

const newTokenSchema = z
  .object({
    txType: z.literal('create'),
    mint: mintSchema,
    name: z.string().nullish(),
    symbol: z.string().nullish(),
    traderPublicKey: z.string().nullish(),
    initialBuy: looseNumber,
    bondingCurveKey: z.string().nullish(),
    vTokensInBondingCurve: looseNumber,
    vSolInBondingCurve: looseNumber,
    marketCapSol: looseNumber,
    signature: z.string().nullish(),
  })
  .passthrough();

const migrationSchema = z
  .object({
    txType: z.literal('migrate'),
    mint: mintSchema,
    signature: z.string().nullish(),
    pool: z.string().nullish(),
  })
  .passthrough();

/**
 * Parses one websocket frame. Unknown frames (subscription acks, future event
 * types, malformed JSON) return null instead of throwing: one bad frame must
 * not tear down the stream.
 */
export function parsePumpPortalMessage(raw: string): PumpPortalEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return null;

  const record = json as Record<string, unknown>;
  if (record['txType'] === 'create') {
    const parsed = newTokenSchema.safeParse(record);
    if (!parsed.success) return null;
    const data = parsed.data;
    return {
      kind: 'new_token',
      mint: data.mint,
      name: data.name,
      symbol: data.symbol,
      creatorWallet: data.traderPublicKey,
      initialBuySol: data.initialBuy,
      bondingCurveKey: data.bondingCurveKey,
      marketCapSol: data.marketCapSol,
      signature: data.signature,
      raw: record,
    };
  }

  if (record['txType'] === 'migrate') {
    const parsed = migrationSchema.safeParse(record);
    if (!parsed.success) return null;
    const data = parsed.data;
    return {
      kind: 'migration',
      mint: data.mint,
      signature: data.signature,
      pool: data.pool,
      raw: record,
    };
  }

  return null;
}

export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'stopped';

export interface PumpPortalStreamOptions {
  readonly url?: string;
  readonly logger?: Logger;
  readonly webSocketFactory?: WebSocketFactory;
  readonly clock?: Clock;
  /** Close and reconnect when no frame arrives for this long. */
  readonly staleAfterMs?: number;
  /** A connection open at least this long resets the backoff counter. */
  readonly stableConnectionMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly random?: () => number;
}

export interface PumpPortalStats {
  readonly state: StreamState;
  readonly messages: number;
  readonly reconnects: number;
  readonly lastMessageAtMs: number | null;
}

/** Pure so the backoff policy can be tested without timers. */
export function reconnectDelayMs(
  attempt: number,
  options: { baseMs?: number; maxMs?: number; random?: () => number } = {},
): number {
  const baseMs = options.baseMs ?? 1_000;
  const maxMs = options.maxMs ?? 60_000;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempt, 0), 16));
  const jitterRatio = 0.2;
  const random = options.random ?? Math.random;
  const factor = 1 - jitterRatio + random() * jitterRatio * 2;
  return Math.round(exponential * factor);
}

export class PumpPortalStream {
  private readonly url: string;
  private readonly logger?: Logger;
  private readonly factory: WebSocketFactory;
  private readonly clock: Clock;
  private readonly staleAfterMs: number;
  private readonly stableConnectionMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;

  private socket: WebSocketLike | null = null;
  private currentState: StreamState = 'idle';
  private stopped = false;
  private attempt = 0;
  private connectedAtMs = 0;
  private lastMessageAtMs: number | null = null;
  private messageCount = 0;
  private reconnectCount = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: PumpPortalStreamOptions = {}) {
    this.url = options.url ?? PUMPPORTAL_WS_URL;
    this.logger = options.logger;
    this.factory = options.webSocketFactory ?? defaultWebSocketFactory();
    this.clock = options.clock ?? systemClock;
    this.staleAfterMs = options.staleAfterMs ?? 90_000;
    this.stableConnectionMs = options.stableConnectionMs ?? 30_000;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.random = options.random ?? Math.random;
  }

  get state(): StreamState {
    return this.currentState;
  }

  get stats(): PumpPortalStats {
    return {
      state: this.currentState,
      messages: this.messageCount,
      reconnects: this.reconnectCount,
      lastMessageAtMs: this.lastMessageAtMs,
    };
  }

  start(handler: (event: PumpPortalEvent) => void): void {
    if (this.currentState !== 'idle') throw new Error('PumpPortalStream can only be started once');
    this.stopped = false;
    this.watchdogTimer = setInterval(() => this.checkStale(), Math.min(30_000, this.staleAfterMs));
    this.watchdogTimer.unref?.();
    this.connect(handler);
  }

  stop(): void {
    this.stopped = true;
    this.currentState = 'stopped';
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, 'client stopped');
      } catch {
        // A socket that cannot close is already dead.
      }
    }
  }

  private connect(handler: (event: PumpPortalEvent) => void): void {
    if (this.stopped) return;
    this.currentState = 'connecting';
    let socket: WebSocketLike;
    try {
      socket = this.factory(this.url);
    } catch (error) {
      this.logger?.warn({ err: error }, 'pumpportal.connect_failed');
      this.scheduleReconnect(handler);
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.stopped || this.socket !== socket) return;
      this.currentState = 'open';
      this.connectedAtMs = this.clock.nowMs();
      this.lastMessageAtMs = this.connectedAtMs;
      this.logger?.info({ url: this.url }, 'pumpportal.connected');
      try {
        socket.send(JSON.stringify({ method: 'subscribeNewToken' }));
        socket.send(JSON.stringify({ method: 'subscribeMigration' }));
      } catch (error) {
        this.logger?.warn({ err: error }, 'pumpportal.subscribe_failed');
        this.closeSocket(socket);
      }
    };

    socket.onmessage = (event) => {
      if (this.stopped || this.socket !== socket) return;
      this.lastMessageAtMs = this.clock.nowMs();
      this.messageCount += 1;
      const text = webSocketDataToText(event.data);
      if (text === null) {
        this.logger?.debug('pumpportal.frame_ignored');
        return;
      }
      const parsed = parsePumpPortalMessage(text);
      if (parsed === null) {
        this.logger?.debug('pumpportal.frame_ignored');
        return;
      }
      try {
        handler(parsed);
      } catch (error) {
        // A consumer bug must not kill discovery.
        this.logger?.error({ err: error, mint: parsed.mint }, 'pumpportal.handler_failed');
      }
    };

    socket.onerror = (event) => {
      this.logger?.warn({ event }, 'pumpportal.socket_error');
    };

    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      const openForMs = this.connectedAtMs > 0 ? this.clock.nowMs() - this.connectedAtMs : 0;
      if (openForMs >= this.stableConnectionMs) this.attempt = 0;
      this.logger?.warn(
        { code: event.code, reason: event.reason, openForMs },
        'pumpportal.disconnected',
      );
      this.scheduleReconnect(handler);
    };
  }

  private scheduleReconnect(handler: (event: PumpPortalEvent) => void): void {
    if (this.stopped) return;
    this.currentState = 'reconnecting';
    this.connectedAtMs = 0;
    const delay = reconnectDelayMs(this.attempt, {
      baseMs: this.baseBackoffMs,
      maxMs: this.maxBackoffMs,
      random: this.random,
    });
    this.attempt += 1;
    this.reconnectCount += 1;
    this.logger?.info({ delayMs: delay, attempt: this.attempt }, 'pumpportal.reconnect_scheduled');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(handler);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private checkStale(): void {
    if (this.currentState !== 'open' || this.socket === null) return;
    const last = this.lastMessageAtMs ?? this.connectedAtMs;
    const silentForMs = this.clock.nowMs() - last;
    if (silentForMs <= this.staleAfterMs) return;
    this.logger?.warn({ silentForMs }, 'pumpportal.stale_connection');
    this.closeSocket(this.socket);
  }

  private closeSocket(socket: WebSocketLike): void {
    try {
      socket.close(4000, 'stale');
    } catch {
      // Ignore; the close handler (if any) still schedules the reconnect.
    }
  }
}

function webSocketDataToText(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return null;
}

/**
 * Node >= 22 ships a global WebSocket. It is resolved lazily so the module can
 * be imported (and unit-tested) on a runtime without one.
 */
export function defaultWebSocketFactory(): WebSocketFactory {
  const ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!ctor) {
    throw new DataSourceError(
      'This Node.js runtime has no global WebSocket. Node.js >= 22 is required for discovery.',
      { source: 'pumpportal-ws' },
    );
  }
  return (url) => new ctor(url);
}
