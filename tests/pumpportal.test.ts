import { describe, expect, it } from 'vitest';
import { createFixedClock } from '../src/core/clock.js';
import {
  PumpPortalStream,
  parsePumpPortalMessage,
  reconnectDelayMs,
  type PumpPortalEvent,
  type WebSocketLike,
} from '../src/sources/pumpportal.js';
import { TEST_NOW_MS } from './helpers.js';

const MINT = '8K2atwQZ9tq7frXVTcG2vnLyJUkuBmh64XshV7KDx8Se';
const CREATOR = '3KBUuqsAirs4KpvFj91hTrGm5KGPsh5eLud45MWDqz7E';

const createMessage = {
  signature: '3dHeHJY7a7SuvBGG1xnvgDbkAmMCvXAe4nvSndU5V4eSm7gqmdYVdbQJLka9isYKrM5y5pPJef48Xgv4NZW7SBSN',
  mint: MINT,
  traderPublicKey: CREATOR,
  txType: 'create',
  initialBuy: 0.098765432,
  bondingCurveKey: 'Bpee6madaJYMJ4U4NS6MKWBfyxV7EoW74X3ywnTGEBZ8',
  vTokensInBondingCurve: 1069479081217620,
  vSolInBondingCurve: 30.098765432,
  marketCapSol: 28.143388646491378,
  name: 'Lmfao',
  symbol: 'LMFAO',
  uri: 'https://ipfs.io/ipfs/example',
};

class FakeSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  readonly sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.({});
  }

  message(data: unknown): void {
    this.onmessage?.({ data });
  }

  serverClose(): void {
    this.onclose?.({ code: 1006, reason: 'test' });
  }
}

describe('PumpPortal message parsing', () => {
  it('parses a new-token frame', () => {
    const event = parsePumpPortalMessage(JSON.stringify(createMessage));
    expect(event?.kind).toBe('new_token');
    if (event?.kind !== 'new_token') throw new Error('expected a new token');
    expect(event.mint).toBe(MINT);
    expect(event.name).toBe('Lmfao');
    expect(event.symbol).toBe('LMFAO');
    expect(event.creatorWallet).toBe(CREATOR);
    expect(event.marketCapSol).toBeCloseTo(28.143388646491378);
    expect(event.raw['bondingCurveKey']).toBe(createMessage.bondingCurveKey);
  });

  it('parses a migration frame', () => {
    const event = parsePumpPortalMessage(
      JSON.stringify({ txType: 'migrate', mint: MINT, signature: 'sig', pool: 'pump-amm' }),
    );
    expect(event?.kind).toBe('migration');
    if (event?.kind !== 'migration') throw new Error('expected a migration');
    expect(event.mint).toBe(MINT);
    expect(event.pool).toBe('pump-amm');
  });

  it('ignores malformed, unrelated and invalid frames instead of throwing', () => {
    expect(parsePumpPortalMessage('not json')).toBeNull();
    expect(parsePumpPortalMessage('[]')).toBeNull();
    expect(parsePumpPortalMessage(JSON.stringify({ message: 'Subscribed to new token events' }))).toBeNull();
    expect(parsePumpPortalMessage(JSON.stringify({ txType: 'create', mint: 'too-short' }))).toBeNull();
    expect(parsePumpPortalMessage(JSON.stringify({ txType: 'migrate' }))).toBeNull();
  });

  it('treats string numbers as numbers', () => {
    const event = parsePumpPortalMessage(
      JSON.stringify({ ...createMessage, vSolInBondingCurve: '30.5', marketCapSol: '28.1' }),
    );
    if (event?.kind !== 'new_token') throw new Error('expected a new token');
    expect(event.marketCapSol).toBe(28.1);
  });
});

describe('reconnect backoff', () => {
  it('grows exponentially and caps at the maximum', () => {
    expect(reconnectDelayMs(0, { random: () => 0.5 })).toBe(1_000);
    expect(reconnectDelayMs(1, { random: () => 0.5 })).toBe(2_000);
    expect(reconnectDelayMs(3, { random: () => 0.5 })).toBe(8_000);
    expect(reconnectDelayMs(99, { random: () => 0.5 })).toBe(60_000);
  });

  it('applies bounded jitter', () => {
    const low = reconnectDelayMs(2, { random: () => 0 });
    const high = reconnectDelayMs(2, { random: () => 1 });
    expect(low).toBe(3_200);
    expect(high).toBe(4_800);
  });
});

describe('PumpPortal stream', () => {
  it('subscribes on open, parses frames and stops cleanly', () => {
    const clock = createFixedClock(TEST_NOW_MS);
    const socket = new FakeSocket();
    const stream = new PumpPortalStream({
      webSocketFactory: () => socket,
      clock,
      random: () => 0.5,
    });
    const events: PumpPortalEvent[] = [];
    stream.start((event) => events.push(event));

    expect(stream.state).toBe('connecting');
    socket.open();
    expect(stream.state).toBe('open');
    expect(socket.sent).toEqual([
      JSON.stringify({ method: 'subscribeNewToken' }),
      JSON.stringify({ method: 'subscribeMigration' }),
    ]);

    socket.message(JSON.stringify(createMessage));
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('new_token');

    // Binary frames are accepted too.
    socket.message(Buffer.from(JSON.stringify(createMessage)));
    expect(events).toHaveLength(2);

    expect(stream.stats.messages).toBe(2);
    expect(stream.stats.lastMessageAtMs).toBe(TEST_NOW_MS);

    stream.stop();
    expect(stream.state).toBe('stopped');
    expect(socket.closed).toBe(true);
  });

  it('keeps consuming frames when a handler throws', () => {
    const socket = new FakeSocket();
    const stream = new PumpPortalStream({ webSocketFactory: () => socket, random: () => 0.5 });
    let calls = 0;
    stream.start(() => {
      calls += 1;
      throw new Error('consumer bug');
    });
    socket.open();
    socket.message(JSON.stringify(createMessage));
    socket.message(JSON.stringify(createMessage));
    expect(calls).toBe(2);
    stream.stop();
  });

  it('schedules a reconnect when the server closes the connection', () => {
    const socket = new FakeSocket();
    const stream = new PumpPortalStream({ webSocketFactory: () => socket, random: () => 0.5 });
    stream.start(() => undefined);
    socket.open();
    socket.serverClose();
    expect(stream.state).toBe('reconnecting');
    expect(stream.stats.reconnects).toBe(1);
    stream.stop();
  });
});
