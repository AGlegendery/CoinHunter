import type { Env } from '../config/env.js';
import { systemClock, type Clock } from '../core/clock.js';
import { aiVerdictSchema, unavailableReview, type AiClient, type AiReview, type AiReviewInput } from './types.js';

/**
 * AI provider slots (Phase 13). All three use the same bounded JSON contract.
 * `codex` is an OpenAI-compatible slot with its own base URL and model, so an
 * operator can point it at a local or corporate-compatible endpoint.
 *
 * The bot token is a delivery credential; AI_API_KEY is a separate provider
 * credential. Neither is ever written to logs, errors or CLI output.
 */

const SYSTEM_PROMPT = [
  'You review evidence already collected by a deterministic trading research tool.',
  'The opportunity and rug scores are heuristic ranks in [0,100], NOT probabilities of profit.',
  'Do not invent prices, holders, sentiment, news or any fact not present in the input.',
  'Do not recommend an investment amount and do not estimate probability of profit.',
  'Return ONLY a JSON object with exactly these fields:',
  '{"verdict":"favorable"|"neutral"|"unfavorable","confidence":0..1,',
  '"summary":"<=300 chars","reasons":["<=200 chars",...max 5],"risks":["<=200 chars",...max 5]}',
].join('\n');

function userPrompt(input: AiReviewInput): string {
  return JSON.stringify({
    token: { mint: input.mint, symbol: input.symbol },
    ranks: {
      opportunity: input.opportunityScore,
      rugRisk: input.rugRiskScore,
      confidence: input.confidence,
    },
    observed: {
      liquidityUsd: input.liquidityUsd,
      marketCapUsd: input.marketCapUsd,
    },
    reasons: input.reasons.slice(0, 8),
    risks: input.risks.slice(0, 8),
    features: input.features.slice(0, 12),
    instruction: 'Judge only the evidence shown. Unknown evidence stays unknown.',
  });
}

/** Extract a JSON object from a model reply that may contain markdown fences. */
export function extractJsonObject(text: string): unknown {
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last <= first) throw new Error('BAD_JSON');
  return JSON.parse(text.slice(first, last + 1));
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

function createClient(options: {
  readonly env: Env;
  readonly fetch: typeof fetch;
  readonly clock: Clock;
}): AiClient {
  const { env, clock } = options;
  const provider = env.AI_PROVIDER;
  const baseUrl =
    env.AI_BASE_URL === 'https://api.openai.com/v1' && provider === 'anthropic'
      ? 'https://api.anthropic.com'
      : env.AI_BASE_URL.replace(/\/+$/, '');
  const model =
    provider === 'anthropic' && env.AI_MODEL === 'gpt-4o-mini'
      ? 'claude-3-5-haiku-latest'
      : env.AI_MODEL;
  const doFetch = options.fetch;

  const parse = (raw: string, fetchedAtMs: number): AiReview => {
    const parsed = aiVerdictSchema.parse(extractJsonObject(raw));
    return {
      provider,
      model,
      verdict: parsed.verdict,
      confidence: parsed.confidence,
      summary: parsed.summary,
      reasons: parsed.reasons,
      risks: parsed.risks,
      status: 'ok',
      dataQuality: 'complete',
      fetchedAtMs,
      failureCode: null,
    };
  };

  return {
    provider,
    model,
    async review(input: AiReviewInput, signal?: AbortSignal): Promise<AiReview> {
      const fetchedAtMs = clock.nowMs();
      const apiKey = env.AI_API_KEY;
      if (!apiKey) return unavailableReview(provider, model, fetchedAtMs, 'NOT_CONFIGURED');

      const isAnthropic = provider === 'anthropic';
      const url = isAnthropic ? `${baseUrl}/v1/messages` : `${baseUrl}/chat/completions`;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (isAnthropic) {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers['authorization'] = `Bearer ${apiKey}`;
      }
      const body = isAnthropic
        ? JSON.stringify({
            model,
            max_tokens: 600,
            system: SYSTEM_PROMPT,
            messages: [{ role: 'user', content: userPrompt(input) }],
          })
        : JSON.stringify({
            model,
            temperature: 0,
            max_tokens: 600,
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              { role: 'user', content: userPrompt(input) },
            ],
          });

      let response: Response;
      let text: string;
      try {
        response = await doFetch(url, {
          method: 'POST',
          headers,
          body,
          signal: withTimeout(signal, env.AI_TIMEOUT_MS),
        });
        if (!response.ok) return unavailableReview(provider, model, fetchedAtMs, `HTTP_${response.status}`);
        text = await response.text();
      } catch {
        return unavailableReview(provider, model, fetchedAtMs, 'REQUEST_FAILED');
      }

      try {
        const rawText = isAnthropic
          ? ((JSON.parse(text) as { content?: { type?: string; text?: string }[] }).content ?? []).find(
              (item) => item.type === 'text' && typeof item.text === 'string',
            )?.text
          : (JSON.parse(text) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message
              ?.content;
        if (typeof rawText !== 'string') throw new Error('BAD_RESPONSE');
        return parse(rawText, fetchedAtMs);
      } catch {
        return unavailableReview(provider, model, fetchedAtMs, 'INVALID_RESPONSE');
      }
    },
  };
}

/**
 * Builds a client only when the operator opted in. Tests always inject their
 * own client and never reach this factory.
 */
export function createAiClient(options: {
  readonly env: Env;
  readonly fetch?: typeof fetch;
  readonly clock?: Clock;
}): AiClient | null {
  if (!options.env.ENABLE_AI_ANALYSIS) return null;
  return createClient({
    env: options.env,
    fetch: options.fetch ?? fetch,
    clock: options.clock ?? systemClock,
  });
}
