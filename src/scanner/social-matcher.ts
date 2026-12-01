/**
 * Local mention attribution.
 *
 * The feeds are generic: a Mastodon tag feed contains every post with that tag,
 * and a news feed contains whole articles. Nothing upstream tells us which
 * tracked token a post is about, so matching happens here with a deliberately
 * narrow, auditable precedence:
 *
 *   1. exact mint address in the text          (strongest, no ambiguity)
 *   2. cashtag `$SYMBOL` with exactly one token
 *   3. hashtag `#SYMBOL` with exactly one token
 *   4. a configured broad trend term           (e.g. "solana", "memecoin")
 *
 * A symbol shared by two tracked tokens is never guessed: it is reported as
 * ambiguous and the mention gets no token attribution. Token names are not
 * matched because they are not unique and produce false positives.
 */

export interface SocialTokenRef {
  readonly mint: string;
  readonly symbol: string | null;
}

export interface SocialMatchInput {
  readonly text: string;
  readonly tokens: readonly SocialTokenRef[];
  readonly trendTerms: readonly string[];
}

export type SocialMatchKind = 'mint' | 'cashtag' | 'hashtag' | 'broad';

export interface SocialMatch {
  /** Null for a broad-term match that is not tied to a tracked token. */
  readonly tokenMint: string | null;
  /** Trend key: the mint for a token match, the configured term otherwise. */
  readonly term: string;
  readonly kind: SocialMatchKind;
}

export interface SocialMatchResult {
  readonly match: SocialMatch | null;
  /** Tags that map to more than one tracked token; kept for diagnostics. */
  readonly ambiguousTerms: readonly string[];
}

const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{32,}/g;
const CASHTAG = /\$([A-Za-z][A-Za-z0-9_]{1,14})(?![A-Za-z0-9_])/g;
const HASHTAG = /#([A-Za-z][A-Za-z0-9_]{1,29})(?![A-Za-z0-9_])/g;
const SYMBOL_PATTERN = /^[A-Z0-9_]{2,30}$/;

export function matchSocialText(input: SocialMatchInput): SocialMatchResult {
  const text = input.text;
  const symbolIndex = buildSymbolIndex(input.tokens);
  const ambiguous: string[] = [];

  const mintMatches = findMintMatches(text, input.tokens);
  if (mintMatches.length === 1) {
    const mint = mintMatches[0];
    if (mint !== undefined) {
      return { match: { tokenMint: mint, term: mint, kind: 'mint' }, ambiguousTerms: [] };
    }
  }
  if (mintMatches.length > 1) ambiguous.push(...mintMatches);

  const cashtags = collectTags(text, CASHTAG);
  const cashtagMatches = resolveTags(cashtags, symbolIndex, ambiguous);
  if (mintMatches.length === 0 && cashtagMatches.length === 1) {
    const mint = cashtagMatches[0];
    if (mint !== undefined) {
      return { match: { tokenMint: mint, term: mint, kind: 'cashtag' }, ambiguousTerms: unique(ambiguous) };
    }
  }
  if (cashtagMatches.length > 1) ambiguous.push(...cashtagMatches);

  const hashtags = collectTags(text, HASHTAG);
  const hashtagMatches = resolveTags(hashtags, symbolIndex, ambiguous);
  if (mintMatches.length === 0 && cashtagMatches.length === 0 && hashtagMatches.length === 1) {
    const mint = hashtagMatches[0];
    if (mint !== undefined) {
      return { match: { tokenMint: mint, term: mint, kind: 'hashtag' }, ambiguousTerms: unique(ambiguous) };
    }
  }
  if (hashtagMatches.length > 1) ambiguous.push(...hashtagMatches);

  const broad = findBroadTerm(text, input.trendTerms);
  if (broad !== null) {
    return {
      match: { tokenMint: null, term: broad, kind: 'broad' },
      ambiguousTerms: unique(ambiguous),
    };
  }

  return { match: null, ambiguousTerms: unique(ambiguous) };
}

function buildSymbolIndex(tokens: readonly SocialTokenRef[]): Map<string, SocialTokenRef[]> {
  const index = new Map<string, SocialTokenRef[]>();
  for (const token of tokens) {
    const symbol = normalizeSymbol(token.symbol);
    if (symbol === null) continue;
    const existing = index.get(symbol);
    if (existing === undefined) {
      index.set(symbol, [token]);
      continue;
    }
    if (!existing.some((candidate) => candidate.mint === token.mint)) existing.push(token);
  }
  return index;
}

function normalizeSymbol(raw: string | null): string | null {
  if (raw === null) return null;
  const symbol = raw.trim().replace(/^\$/, '').toUpperCase();
  return SYMBOL_PATTERN.test(symbol) ? symbol : null;
}

/**
 * A mint is matched only when it forms a complete base58 run of 32-44
 * characters. That prevents a mint from matching inside a longer address or a
 * slug while still finding it in prose, URLs and `CA: ...` annotations.
 */
function findMintMatches(text: string, tokens: readonly SocialTokenRef[]): string[] {
  if (tokens.length === 0) return [];
  const mintSet = new Set(tokens.map((token) => token.mint));
  const found = new Set<string>();
  for (const match of text.matchAll(BASE58_RUN)) {
    const run = match[0];
    if (run.length < 32 || run.length > 44) continue;
    if (mintSet.has(run)) found.add(run);
  }
  return [...found];
}

function collectTags(text: string, pattern: RegExp): string[] {
  const tags = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const tag = match[1];
    if (tag !== undefined) tags.add(tag.toUpperCase());
  }
  return [...tags];
}

function resolveTags(
  tags: readonly string[],
  symbolIndex: Map<string, SocialTokenRef[]>,
  ambiguous: string[],
): string[] {
  const mints = new Set<string>();
  for (const tag of tags) {
    const candidates = symbolIndex.get(tag);
    if (candidates === undefined) continue;
    if (candidates.length === 1) {
      const candidate = candidates[0];
      if (candidate !== undefined) mints.add(candidate.mint);
      continue;
    }
    ambiguous.push(tag);
  }
  return [...mints];
}

function findBroadTerm(text: string, terms: readonly string[]): string | null {
  const normalized = unique(
    terms
      .map((term) => term.trim().replace(/^[$#]/, '').toLowerCase())
      .filter((term) => term.length > 0),
  ).sort((a, b) => b.length - a.length);

  const haystack = text.toLowerCase();
  for (const term of normalized) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`);
    if (pattern.test(haystack)) return term;
  }
  return null;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
