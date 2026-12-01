import { describe, expect, it } from 'vitest';
import { matchSocialText, type SocialTokenRef } from '../src/scanner/social-matcher.js';

function mintOf(label: string): string {
  return `${label}${'1'.repeat(44 - label.length)}`;
}

const BONK = mintOf('Bonk');
const WIF = mintOf('Wif');
const DUP_A = mintOf('DupA');
const DUP_B = mintOf('DupB');

const TOKENS: readonly SocialTokenRef[] = [
  { mint: BONK, symbol: 'BONK' },
  { mint: WIF, symbol: 'WIF' },
];

describe('social mention attribution', () => {
  it('matches an exact mint address', () => {
    const result = matchSocialText({ text: `CA: ${BONK} looks good`, tokens: TOKENS, trendTerms: [] });
    expect(result.match).toEqual({ tokenMint: BONK, term: BONK, kind: 'mint' });
    expect(result.ambiguousTerms).toEqual([]);
  });

  it('does not match a mint embedded in a longer base58 run', () => {
    const result = matchSocialText({ text: `x${BONK}`, tokens: TOKENS, trendTerms: [] });
    expect(result.match).toBeNull();
  });

  it('matches a unique cashtag, case-insensitively', () => {
    const result = matchSocialText({ text: 'buying $bonk today', tokens: TOKENS, trendTerms: [] });
    expect(result.match).toEqual({ tokenMint: BONK, term: BONK, kind: 'cashtag' });
  });

  it('matches a unique hashtag', () => {
    const result = matchSocialText({ text: 'watching #WIF closely', tokens: TOKENS, trendTerms: [] });
    expect(result.match).toEqual({ tokenMint: WIF, term: WIF, kind: 'hashtag' });
  });

  it('prefers a cashtag over a hashtag in the same post', () => {
    const result = matchSocialText({ text: '$BONK and #WIF', tokens: TOKENS, trendTerms: [] });
    expect(result.match?.kind).toBe('cashtag');
    expect(result.match?.tokenMint).toBe(BONK);
  });

  it('never guesses when a symbol belongs to two tracked tokens', () => {
    const tokens: readonly SocialTokenRef[] = [
      { mint: DUP_A, symbol: 'DUP' },
      { mint: DUP_B, symbol: 'DUP' },
    ];
    const result = matchSocialText({ text: '$DUP is pumping', tokens, trendTerms: [] });
    expect(result.match).toBeNull();
    expect(result.ambiguousTerms).toEqual(['DUP']);
  });

  it('reports multiple different cashtags as ambiguous instead of picking one', () => {
    const result = matchSocialText({ text: '$BONK $WIF', tokens: TOKENS, trendTerms: [] });
    expect(result.match).toBeNull();
    expect([...result.ambiguousTerms].sort()).toEqual([BONK, WIF].sort());
  });

  it('falls back to a configured broad term only when no token tag matches', () => {
    const result = matchSocialText({
      text: 'The Solana memecoin market is quiet',
      tokens: TOKENS,
      trendTerms: ['solana'],
    });
    expect(result.match).toEqual({ tokenMint: null, term: 'solana', kind: 'broad' });
  });

  it('uses the broad term when a symbol is ambiguous, without attributing the token', () => {
    const tokens: readonly SocialTokenRef[] = [
      { mint: DUP_A, symbol: 'DUP' },
      { mint: DUP_B, symbol: 'DUP' },
    ];
    const result = matchSocialText({
      text: '$DUP on solana',
      tokens,
      trendTerms: ['solana'],
    });
    expect(result.match).toEqual({ tokenMint: null, term: 'solana', kind: 'broad' });
    expect(result.ambiguousTerms).toEqual(['DUP']);
  });

  it('does not match a broad term inside a longer word', () => {
    const result = matchSocialText({ text: 'solanas are not a thing', tokens: TOKENS, trendTerms: ['solana'] });
    expect(result.match).toBeNull();
  });

  it('returns no match when nothing is attributable', () => {
    const result = matchSocialText({ text: 'unrelated post', tokens: TOKENS, trendTerms: ['solana'] });
    expect(result.match).toBeNull();
    expect(result.ambiguousTerms).toEqual([]);
  });

  it('ignores symbols that are too short or contain invalid characters', () => {
    const tokens: readonly SocialTokenRef[] = [
      { mint: BONK, symbol: 'A' },
      { mint: WIF, symbol: 'W IF' },
    ];
    const result = matchSocialText({ text: '$A $WIF', tokens, trendTerms: [] });
    expect(result.match).toBeNull();
  });

  it('normalizes a leading dollar sign in a stored symbol', () => {
    const tokens: readonly SocialTokenRef[] = [{ mint: BONK, symbol: '$bonk' }];
    const result = matchSocialText({ text: '$BONK', tokens, trendTerms: [] });
    expect(result.match).toEqual({ tokenMint: BONK, term: BONK, kind: 'cashtag' });
  });
});
