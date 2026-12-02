import { prepareAiReviews } from '../ai/review.js';
import type { AiClient } from '../ai/types.js';
import type { AppConfig } from '../config/index.js';
import { parseTelegramChatIds } from '../config/env.js';
import { systemClock, type Clock } from '../core/clock.js';
import type { Database } from '../database/client.js';
import {
  recordAlertDelivery,
  wasDelivered,
} from '../database/repositories/alert-deliveries.repository.js';
import { createTelegramClient, type TelegramClient } from '../delivery/telegram.js';
import { formatAlertMessage, selectTopProposals } from '../delivery/alert-message.js';
import { buildRecommendations } from '../recommendation/engine.js';
import { runHunt } from '../scanner/hunt.js';

/**
 * Advisory alert tick (Phase 11).
 *
 * One bounded analysis + delivery pass. It reads stored observations, runs the
 * existing hunt and recommendation engines, selects the top risk-approved
 * proposals and sends them outbound. It never places, signs or schedules a
 * trade, never reads chat input, and never invents a price or a probability.
 */

export interface AlertTickResult {
  readonly ranAtMs: number;
  readonly candidates: number;
  readonly proposed: number;
  readonly selected: number;
  readonly deduped: number;
  readonly delivered: number;
  readonly failed: number;
  readonly aborted: boolean;
  readonly message: string | null;
  readonly detail: string;
}

export interface AlertEngineOptions {
  readonly database: Database;
  readonly config: AppConfig;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  /** Injected in tests; production creates the outbound-only Bot API client. */
  readonly client?: TelegramClient;
  readonly fetch?: typeof fetch;
  readonly aiClient?: AiClient;
  readonly aiFetch?: typeof fetch;
  readonly topN?: number;
  readonly dedupeWindowMs?: number;
  readonly dryRun?: boolean;
}

export function alertDedupeKey(mint: string, nowMs: number, windowMs: number): string {
  return `${mint}:${Math.floor(nowMs / windowMs)}`;
}

export async function runAlertTick(options: AlertEngineOptions): Promise<AlertTickResult> {
  const clock = options.clock ?? systemClock;
  const nowMs = clock.nowMs();
  const topN = options.topN ?? options.config.env.ALERT_TOP_N;
  const dedupeWindowMs = options.dedupeWindowMs ?? options.config.env.ALERT_DEDUPE_WINDOW_MS;
  const recipients = parseTelegramChatIds(options.config.env.TELEGRAM_ALLOWED_CHAT_IDS).ids;

  const empty = (detail: string, aborted = false): AlertTickResult => ({
    ranAtMs: nowMs,
    candidates: 0,
    proposed: 0,
    selected: 0,
    deduped: 0,
    delivered: 0,
    failed: 0,
    aborted,
    message: null,
    detail,
  });

  if (options.signal?.aborted) return empty('aborted before analysis', true);
  if (recipients.length === 0) return empty('no numeric chat recipients configured');

  const aiReviews = await prepareAiReviews({
    database: options.database,
    config: options.config,
    clock,
    client: options.aiClient,
    fetch: options.aiFetch,
    signal: options.signal,
    limit: topN,
  });
  const hunt = runHunt({
    database: options.database,
    config: options.config,
    clock,
    limit: topN,
    aiReviews,
  });
  const result = buildRecommendations({ database: options.database, targets: hunt.targets, clock });
  const selected = selectTopProposals(result, topN);
  if (selected.length === 0) {
    return {
      ranAtMs: nowMs,
      candidates: hunt.candidatesConsidered,
      proposed: result.proposedCount,
      selected: 0,
      deduped: 0,
      delivered: 0,
      failed: 0,
      aborted: false,
      message: null,
      detail: 'no risk-approved target passed the evidence gates',
    };
  }

  const message = formatAlertMessage({ result, nowMs, topN });
  if (options.dryRun) {
    return {
      ranAtMs: nowMs,
      candidates: hunt.candidatesConsidered,
      proposed: result.proposedCount,
      selected: selected.length,
      deduped: 0,
      delivered: 0,
      failed: 0,
      aborted: false,
      message,
      detail: 'dry run: nothing was sent',
    };
  }

  const token = options.config.env.TELEGRAM_BOT_TOKEN ?? '';
  if (token.length === 0) return empty('TELEGRAM_BOT_TOKEN is not set');

  const client =
    options.client ??
    createTelegramClient({
      token,
      fetch: options.fetch,
      timeoutMs: options.config.env.HTTP_TIMEOUT_MS,
    });

  let delivered = 0;
  let failed = 0;
  let deduped = 0;

  for (const chatId of recipients) {
    if (options.signal?.aborted) break;
    // One message per recipient. A token already announced in this time bucket
    // is removed from that recipient's message; the message is rebuilt when
    // anything was filtered out.
    const pending = selected.filter(
      (item) => !wasDelivered(options.database, alertDedupeKey(item.mint, nowMs, dedupeWindowMs), chatId),
    );
    deduped += selected.length - pending.length;
    if (pending.length === 0) continue;

    const recipientMessage =
      pending.length === selected.length
        ? message
        : formatAlertMessage({ result, nowMs, topN, items: pending });

    try {
      await client.sendMessage(chatId, recipientMessage);
      delivered += 1;
      for (const item of pending) {
        recordAlertDelivery(options.database, {
          dedupeKey: alertDedupeKey(item.mint, nowMs, dedupeWindowMs),
          tokenMint: item.mint,
          signalId: item.signalId,
          chatId,
          sentAtMs: nowMs,
          status: 'sent',
        });
      }
    } catch {
      // Foreign errors can contain the bot token: details are withheld.
      failed += 1;
      for (const item of pending) {
        recordAlertDelivery(options.database, {
          dedupeKey: alertDedupeKey(item.mint, nowMs, dedupeWindowMs),
          tokenMint: item.mint,
          signalId: item.signalId,
          chatId,
          sentAtMs: nowMs,
          status: 'failed',
        });
      }
    }
  }

  return {
    ranAtMs: nowMs,
    candidates: hunt.candidatesConsidered,
    proposed: result.proposedCount,
    selected: selected.length,
    deduped,
    delivered,
    failed,
    aborted: options.signal?.aborted === true,
    message: delivered > 0 ? message : null,
    detail:
      delivered > 0
        ? `${delivered} advisory alert(s) sent`
        : failed > 0
          ? `${failed} delivery failure(s); details withheld`
          : deduped > 0
            ? 'all selected tokens were already announced in this window'
            : 'no new alert for this recipient set',
  };
}
