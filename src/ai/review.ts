import type { AppConfig } from '../config/index.js';
import type { Clock } from '../core/clock.js';
import { systemClock } from '../core/clock.js';
import type { Database } from '../database/client.js';
import { buildHuntAiReviewInputs } from '../scanner/hunt.js';
import { createAiClient } from './client.js';
import type { AiClient, AiReview } from './types.js';

/**
 * Pre-fetches AI reviews for the current deterministic hunt candidates before
 * `runHunt` persists signals. Kept outside the synchronous scorer so the
 * deterministic path stays pure and existing callers/tests need no network when
 * the slot is disabled.
 */

export interface PrepareAiReviewsOptions {
  readonly database: Database;
  readonly config: AppConfig;
  readonly clock?: Clock;
  readonly client?: AiClient;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly limit?: number;
}

export async function prepareAiReviews(
  options: PrepareAiReviewsOptions,
): Promise<ReadonlyMap<string, AiReview>> {
  if (!options.config.env.ENABLE_AI_ANALYSIS) return new Map();

  const clock = options.clock ?? systemClock;
  const client =
    options.client ??
    createAiClient({
      env: options.config.env,
      fetch: options.fetch,
      clock,
    });
  if (client === null) return new Map();

  const inputs = buildHuntAiReviewInputs({
    database: options.database,
    config: options.config,
    clock,
    limit: options.limit,
  });

  const reviews = new Map<string, AiReview>();
  for (const input of inputs) {
    if (options.signal?.aborted) break;
    reviews.set(input.mint, await client.review(input, options.signal));
  }
  return reviews;
}
