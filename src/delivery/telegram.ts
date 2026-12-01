/**
 * Outbound-only Telegram delivery client (Phase 7).
 *
 * This module sends text to chat IDs the operator configured in the environment.
 * It never calls `getUpdates`, never parses an inbound message and never exposes a
 * command surface. The bot token is a delivery credential, not a wallet secret: it
 * stays in `fetch` URLs and is never written to logs, errors or CLI output.
 */

export interface TelegramSendResult {
  readonly messageId: number | null;
}

export interface TelegramClient {
  readonly sendMessage: (chatId: string, text: string) => Promise<TelegramSendResult>;
}

export type TelegramErrorCode =
  | 'TELEGRAM_NOT_CONFIGURED'
  | 'TELEGRAM_INVALID_CHAT_ID'
  | 'TELEGRAM_REQUEST_FAILED'
  | 'TELEGRAM_API_ERROR'
  | 'TELEGRAM_BAD_RESPONSE';

export class TelegramDeliveryError extends Error {
  readonly code: TelegramErrorCode;
  readonly status: number | null;

  constructor(code: TelegramErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'TelegramDeliveryError';
    this.code = code;
    this.status = status;
  }
}

export interface TelegramClientOptions {
  readonly token: string;
  /** Injected in tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /** Override only for local fakes; production uses the official Bot API host. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

const CHAT_ID_PATTERN = /^-?\d{1,15}$/;

export function isTelegramChatId(value: string): boolean {
  return CHAT_ID_PATTERN.test(value);
}

/**
 * Creates a client that performs one POST per message. There is no retry loop: a
 * failed send is reported to the operator, who can rerun the command.
 */
export function createTelegramClient(options: TelegramClientOptions): TelegramClient {
  const baseUrl = (options.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 8_000;
  const doFetch = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));

  return {
    async sendMessage(chatId: string, text: string): Promise<TelegramSendResult> {
      if (options.token.length === 0) {
        throw new TelegramDeliveryError('TELEGRAM_NOT_CONFIGURED', 'No Telegram bot token is configured.');
      }
      if (!isTelegramChatId(chatId)) {
        throw new TelegramDeliveryError('TELEGRAM_INVALID_CHAT_ID', 'Refusing to send to a non-numeric chat id.');
      }

      let response: Response;
      try {
        // The token is in the path, never in a header, log line or error message.
        response = await doFetch(`${baseUrl}/bot${options.token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new TelegramDeliveryError(
          'TELEGRAM_REQUEST_FAILED',
          'Telegram request failed (network error or timeout).',
        );
      }

      if (!response.ok) {
        throw new TelegramDeliveryError(
          'TELEGRAM_API_ERROR',
          `Telegram API returned HTTP ${response.status}.`,
          response.status,
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new TelegramDeliveryError('TELEGRAM_BAD_RESPONSE', 'Telegram returned a non-JSON response.');
      }

      const body = payload as { ok?: unknown; result?: { message_id?: unknown } } | null;
      if (body?.ok !== true) {
        throw new TelegramDeliveryError('TELEGRAM_API_ERROR', 'Telegram rejected the message.');
      }
      const messageId =
        typeof body.result?.message_id === 'number' ? body.result.message_id : null;
      return { messageId };
    },
  };
}
