import { DataSourceError, describeError } from '../core/errors.js';
import type { TextResponse } from '../core/http.js';
import type { DataQuality } from '../core/types.js';
import type {
  SocialFetchResult,
  SocialMention,
  SocialSource,
  SocialSourceFailure,
} from './types.js';

/**
 * RSS 2.0 / Atom / RDF extraction for public feeds.
 *
 * This is deliberately a narrow extractor, not a general XML parser: it reads
 * the fields a mention needs (title, link, description, date, author) and
 * ignores everything else. It never expands external entities and never fetches
 * a DTD, so the classic XXE / billion-laughs attacks do not apply. The HTTP
 * client still caps the body size before this code sees it.
 */

const MAX_ITEMS_DEFAULT = 100;
const FUTURE_TOLERANCE_MS = 10 * 60_000;
const TRACKING_PARAMS = new Set(['fbclid', 'gclid', 'mc_cid', 'mc_eid', 'igshid', 'ref_src', 'ref_url']);

export interface ParsedFeedItem {
  readonly title: string | null;
  readonly link: string | null;
  readonly guid: string | null;
  readonly description: string | null;
  readonly publishedAtMs: number | null;
  readonly author: string | null;
}

export interface ParsedFeed {
  readonly title: string | null;
  readonly items: readonly ParsedFeedItem[];
}

export interface ParseFeedOptions {
  readonly maxItems?: number;
}

export function parseRssFeed(xml: string, options: ParseFeedOptions = {}): ParsedFeed {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    throw new DataSourceError('Feed body is empty');
  }

  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
  if (!/<(?:rss|feed|rdf:RDF)\b/i.test(withoutComments)) {
    throw new DataSourceError('Feed body is not RSS, Atom or RDF');
  }

  const maxItems = options.maxItems ?? MAX_ITEMS_DEFAULT;
  const itemBlocks = matchBlocks(withoutComments, 'item', maxItems);
  const entryBlocks = itemBlocks.length > 0 ? [] : matchBlocks(withoutComments, 'entry', maxItems);
  const blocks = itemBlocks.length > 0 ? itemBlocks : entryBlocks;

  const firstBlockIndex = firstItemTagIndex(withoutComments);
  const head = firstBlockIndex === -1 ? withoutComments : withoutComments.slice(0, firstBlockIndex);
  const title = cleanText(extractTag(head, 'title'));

  const items: ParsedFeedItem[] = [];
  for (const block of blocks) {
    const itemTitle = cleanText(extractTag(block, 'title'));
    const itemDescription = cleanText(
      extractTag(block, 'description') ??
        extractTag(block, 'summary') ??
        extractTag(block, 'content:encoded') ??
        extractTag(block, 'content'),
    );
    if (itemTitle === null && itemDescription === null) continue;

    const link = normalizeUrl(extractLink(block) ?? '');
    const guid = cleanText(extractTag(block, 'guid') ?? extractTag(block, 'id'));
    if (link === null && guid === null) continue;

    items.push({
      title: itemTitle,
      link,
      guid,
      description: itemDescription,
      publishedAtMs: extractDate(block),
      author: extractAuthor(block),
    });
  }

  return { title, items };
}

function firstItemTagIndex(xml: string): number {
  const lower = xml.toLowerCase();
  const indexes = ['<item', '<entry']
    .map((tag) => lower.indexOf(tag))
    .filter((index) => index >= 0);
  return indexes.length === 0 ? -1 : Math.min(...indexes);
}

function matchBlocks(xml: string, tag: string, maxItems: number): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const inner = match[1];
    if (inner !== undefined) blocks.push(inner);
    if (blocks.length >= maxItems) break;
  }
  return blocks;
}

function extractTag(block: string, tag: string): string | null {
  const escaped = escapeRegExp(tag);
  const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)</${escaped}>`, 'i');
  const match = re.exec(block);
  return match?.[1] ?? null;
}

function extractLink(block: string): string | null {
  const rssLink = extractTag(block, 'link');
  if (rssLink !== null) {
    const text = cleanText(rssLink);
    if (text !== null) return text;
  }

  const tags = [...block.matchAll(/<link\b[^>]*>/gi)].map((match) => match[0]);
  let fallback: string | null = null;
  for (const tag of tags) {
    const href = attribute(tag, 'href');
    if (href === null) continue;
    const rel = attribute(tag, 'rel');
    if (rel === null || rel === '' || rel.toLowerCase() === 'alternate') return href;
    if (fallback === null) fallback = href;
  }
  return fallback;
}

function attribute(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(tag);
  if (!match) return null;
  return decodeEntities(match[1] ?? match[2] ?? '');
}

function extractAuthor(block: string): string | null {
  for (const tag of ['dc:creator', 'creator', 'author', 'source']) {
    const raw = extractTag(block, tag);
    if (raw === null) continue;
    const name = extractTag(raw, 'name');
    const text = cleanText(name ?? raw);
    if (text !== null) return text;
  }
  return null;
}

function extractDate(block: string): number | null {
  for (const tag of ['pubDate', 'published', 'updated', 'dc:date', 'date']) {
    const raw = extractTag(block, tag);
    if (raw === null) continue;
    const text = cleanText(raw);
    if (text === null) continue;
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function cleanText(raw: string | null, options: { readonly stripTags?: boolean } = {}): string | null {
  if (raw === null) return null;
  let text = raw.trim();
  if (text.length === 0) return null;

  text = unwrapCdata(text);
  text = decodeEntities(text);
  if (options.stripTags !== false) {
    text = text
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' ');
    // Descriptions are frequently HTML-escaped once, so decode again after
    // removing the tags that the first decode revealed.
    text = decodeEntities(text);
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

function unwrapCdata(text: string): string {
  return text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Canonical URL for dedupe. Tracking parameters and fragments are removed;
 * query parameters are sorted; a trailing slash is dropped. Only http(s) URLs
 * are accepted.
 */
export function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
      url.searchParams.delete(key);
    }
  }

  const sorted = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  url.search = '';
  for (const [key, value] of sorted) url.searchParams.append(key, value);

  url.hostname = url.hostname.toLowerCase();
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
    url.pathname = url.pathname.slice(0, -1);
  }
  return url.toString();
}

/** The subset of HttpClient the adapter needs; keeps tests free of the class. */
export interface TextGetClient {
  getText(path: string, request?: { readonly headers?: Record<string, string> }): Promise<TextResponse>;
}

export interface RssFeedEndpoint {
  readonly url: string;
  readonly label: string;
  readonly http: TextGetClient;
}

export interface RssSocialSourceOptions {
  readonly id: string;
  readonly label: string;
  readonly feeds: readonly RssFeedEndpoint[];
  /**
   * `feed` uses the publication title as the author when an item has no
   * creator (news feeds). `none` leaves it null (Mastodon posts always name an
   * account, so a missing creator is a real gap).
   */
  readonly authorFallback: 'feed' | 'none';
  readonly maxItemsPerFeed?: number;
}

export class RssSocialSource implements SocialSource {
  readonly id: string;
  readonly label: string;
  private readonly feeds: readonly RssFeedEndpoint[];
  private readonly authorFallback: 'feed' | 'none';
  private readonly maxItemsPerFeed: number;

  constructor(options: RssSocialSourceOptions) {
    this.id = options.id;
    this.label = options.label;
    this.feeds = options.feeds;
    this.authorFallback = options.authorFallback;
    this.maxItemsPerFeed = options.maxItemsPerFeed ?? MAX_ITEMS_DEFAULT;
  }

  async fetchMentions(): Promise<SocialFetchResult> {
    const mentions = new Map<string, SocialMention>();
    const failures: SocialSourceFailure[] = [];
    let feedsSucceeded = 0;

    for (const feed of this.feeds) {
      try {
        const response = await feed.http.getText(feed.url);
        const parsed = parseRssFeed(response.text, { maxItems: this.maxItemsPerFeed });
        const feedAuthor = parsed.title ?? hostOf(feed.url);
        for (const item of parsed.items) {
          const mention = toMention(item, {
            sourceId: this.id,
            feedAuthor,
            authorFallback: this.authorFallback,
            fetchedAtMs: response.fetchedAtMs,
          });
          if (mention !== null) mentions.set(mention.externalId, mention);
        }
        feedsSucceeded += 1;
      } catch (error) {
        failures.push({ feed: feed.label, reason: describeError(error) });
      }
    }

    return {
      mentions: [...mentions.values()],
      failures,
      feedsAttempted: this.feeds.length,
      feedsSucceeded,
    };
  }
}

interface MentionContext {
  readonly sourceId: string;
  readonly feedAuthor: string;
  readonly authorFallback: 'feed' | 'none';
  readonly fetchedAtMs: number;
}

function toMention(item: ParsedFeedItem, context: MentionContext): SocialMention | null {
  const link = item.link ?? normalizeUrl(item.guid ?? '');
  if (link === null) return null;

  const text = [item.title, item.description]
    .filter((value): value is string => value !== null)
    .join('\n')
    .trim();
  if (text.length === 0) return null;

  // A feed item without a date is treated as observed at fetch time and marked
  // partial. The trend ledger counts observation time, never this fallback, so
  // the missing date cannot move a mention into an earlier window.
  const postedAtMs = item.publishedAtMs ?? context.fetchedAtMs;
  if (postedAtMs > context.fetchedAtMs + FUTURE_TOLERANCE_MS) return null;

  const author = item.author ?? (context.authorFallback === 'feed' ? context.feedAuthor : null);
  const quality: DataQuality =
    item.publishedAtMs !== null && author !== null ? 'complete' : 'partial';

  return {
    externalId: link,
    authorId: author,
    authorHandle: author,
    postedAtMs,
    text,
    url: link,
    quality,
    fetchedAtMs: context.fetchedAtMs,
  };
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}
