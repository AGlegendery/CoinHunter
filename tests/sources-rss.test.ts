import { describe, expect, it } from 'vitest';
import { DataSourceError } from '../src/core/errors.js';
import type { TextResponse } from '../src/core/http.js';
import {
  normalizeUrl,
  parseRssFeed,
  RssSocialSource,
  type RssFeedEndpoint,
  type TextGetClient,
} from '../src/sources/rss.js';

const FEED_NOW_MS = Date.parse('2026-11-29T13:00:00Z');

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Example Feed</title>
    <item>
      <title><![CDATA[$TEST pumps]]></title>
      <link>https://example.com/post/1?utm_source=rss&amp;b=2&amp;a=1#frag</link>
      <guid isPermaLink="false">post-1</guid>
      <description>&lt;p&gt;Hello &amp;amp; goodbye&lt;/p&gt;</description>
      <pubDate>Sun, 29 Nov 2026 12:00:00 GMT</pubDate>
      <dc:creator>Alice</dc:creator>
    </item>
    <item>
      <title>Second post</title>
      <link>https://example.com/post/2</link>
      <guid>post-2</guid>
      <description>No author here</description>
    </item>
  </channel>
</rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Feed</title>
  <entry>
    <title>Solana news</title>
    <link rel="alternate" href="https://example.com/atom/1"/>
    <id>tag:example.com,2026:atom-1</id>
    <updated>2026-11-29T12:00:00Z</updated>
    <summary>Body text</summary>
    <author><name>Bob</name></author>
  </entry>
</feed>`;

const RDF = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
         xmlns="http://purl.org/rss/1.0/"
         xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel><title>RDF Feed</title></channel>
  <item rdf:about="https://example.com/rdf/1">
    <title>RDF item</title>
    <link>https://example.com/rdf/1</link>
    <dc:date>2026-11-29T12:00:00Z</dc:date>
  </item>
</rdf:RDF>`;

describe('RSS/Atom parsing', () => {
  it('extracts RSS 2.0 items, decodes entities and strips HTML', () => {
    const feed = parseRssFeed(RSS);
    expect(feed.title).toBe('Example Feed');
    expect(feed.items).toHaveLength(2);

    const [first, second] = feed.items;
    expect(first).toMatchObject({
      title: '$TEST pumps',
      link: 'https://example.com/post/1?a=1&b=2',
      guid: 'post-1',
      description: 'Hello & goodbye',
      author: 'Alice',
    });
    expect(first?.publishedAtMs).toBe(Date.parse('2026-11-29T12:00:00Z'));

    expect(second).toMatchObject({ title: 'Second post', author: null });
    expect(second?.publishedAtMs).toBeNull();
  });

  it('extracts Atom entries, including a self-closing link and nested author', () => {
    const feed = parseRssFeed(ATOM);
    expect(feed.title).toBe('Atom Feed');
    expect(feed.items).toEqual([
      {
        title: 'Solana news',
        link: 'https://example.com/atom/1',
        guid: 'tag:example.com,2026:atom-1',
        description: 'Body text',
        publishedAtMs: Date.parse('2026-11-29T12:00:00Z'),
        author: 'Bob',
      },
    ]);
  });

  it('extracts RDF items', () => {
    const feed = parseRssFeed(RDF);
    expect(feed.title).toBe('RDF Feed');
    expect(feed.items[0]?.title).toBe('RDF item');
    expect(feed.items[0]?.link).toBe('https://example.com/rdf/1');
  });

  it('never expands external entities', () => {
    const xml = `<?xml version="1.0"?>
<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<rss version="2.0"><channel><title>t</title>
<item><title>&xxe;</title><link>https://example.com/x</link></item>
</channel></rss>`;
    const feed = parseRssFeed(xml);
    expect(feed.items[0]?.title).toBe('&xxe;');
  });

  it('rejects a body that is not a feed', () => {
    expect(() => parseRssFeed('<html><body>not a feed</body></html>')).toThrow(DataSourceError);
    expect(() => parseRssFeed('   ')).toThrow(DataSourceError);
  });

  it('caps the number of parsed items', () => {
    const items = Array.from({ length: 5 }, (_, index) => `<item><title>t${index}</title><link>https://example.com/${index}</link></item>`).join('');
    const feed = parseRssFeed(`<rss><channel><title>c</title>${items}</channel></rss>`, { maxItems: 2 });
    expect(feed.items).toHaveLength(2);
  });
});

describe('URL normalization', () => {
  it('drops fragments and tracking parameters, sorts the rest and trims a trailing slash', () => {
    expect(normalizeUrl('https://Example.com:443/path/?utm_source=rss&b=2&a=1#frag')).toBe(
      'https://example.com/path?a=1&b=2',
    );
  });

  it('rejects non-http and relative URLs', () => {
    expect(normalizeUrl('ftp://example.com/feed')).toBeNull();
    expect(normalizeUrl('/relative/path')).toBeNull();
    expect(normalizeUrl('')).toBeNull();
  });
});

class FakeTextClient implements TextGetClient {
  readonly calls: string[] = [];
  constructor(private readonly responses: Readonly<Record<string, () => TextResponse>>) {}

  async getText(path: string): Promise<TextResponse> {
    this.calls.push(path);
    const respond = this.responses[path];
    if (respond === undefined) throw new Error(`unexpected request for ${path}`);
    return respond();
  }
}

function response(text: string, fetchedAtMs: number): TextResponse {
  return { text, status: 200, fetchedAtMs, url: 'https://example.com/feed' };
}

function feedWith(items: string, title = 'Example Feed'): string {
  return `<rss version="2.0"><channel><title>${title}</title>${items}</channel></rss>`;
}

function item(title: string, link: string, extra = ''): string {
  return `<item><title>${title}</title><link>${link}</link>${extra}</item>`;
}

describe('RssSocialSource', () => {
  it('merges feeds, deduplicates by canonical link and reports per-feed failures', async () => {
    const feedA = feedWith(
      item('One', 'https://example.com/a?utm_source=x', '<pubDate>Sun, 29 Nov 2026 12:00:00 GMT</pubDate><dc:creator>Alice</dc:creator>') +
        item('Duplicate', 'https://example.com/dup', '<pubDate>Sun, 29 Nov 2026 12:01:00 GMT</pubDate>'),
    );
    const feedB = feedWith(
      item('Duplicate again', 'https://example.com/dup#comments', '<pubDate>Sun, 29 Nov 2026 12:01:00 GMT</pubDate>') +
        item('Two', 'https://example.com/b', '<pubDate>Sun, 29 Nov 2026 12:02:00 GMT</pubDate>'),
    );
    const client = new FakeTextClient({
      'https://a.example/rss': () => response(feedA, FEED_NOW_MS),
      'https://b.example/rss': () => response(feedB, FEED_NOW_MS + 1_000),
    });
    const feeds: RssFeedEndpoint[] = [
      { url: 'https://a.example/rss', label: 'a', http: client },
      { url: 'https://b.example/rss', label: 'b', http: client },
    ];
    const source = new RssSocialSource({
      id: 'rss-news',
      label: 'News',
      feeds,
      authorFallback: 'feed',
    });

    const result = await source.fetchMentions();

    expect(result.feedsAttempted).toBe(2);
    expect(result.feedsSucceeded).toBe(2);
    expect(result.failures).toEqual([]);
    expect(result.mentions.map((mention) => mention.externalId).sort()).toEqual([
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/dup',
    ]);
    expect(result.mentions.find((mention) => mention.externalId === 'https://example.com/a')?.authorId).toBe('Alice');
    expect(result.mentions.find((mention) => mention.externalId === 'https://example.com/b')?.authorId).toBe(
      'Example Feed',
    );
  });

  it('keeps the surviving feeds when one feed fails', async () => {
    const client = new FakeTextClient({
      'https://ok.example/rss': () => response(feedWith(item('One', 'https://example.com/1')), FEED_NOW_MS),
      'https://bad.example/rss': () => {
        throw new Error('HTTP 503');
      },
    });
    const source = new RssSocialSource({
      id: 'rss-news',
      label: 'News',
      feeds: [
        { url: 'https://ok.example/rss', label: 'ok', http: client },
        { url: 'https://bad.example/rss', label: 'bad', http: client },
      ],
      authorFallback: 'feed',
    });

    const result = await source.fetchMentions();

    expect(result.feedsAttempted).toBe(2);
    expect(result.feedsSucceeded).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.feed).toBe('bad');
    expect(result.failures[0]?.reason).toContain('503');
    expect(result.mentions).toHaveLength(1);
  });

  it('marks items without a date as partial and drops future-dated items', async () => {
    const fetchedAtMs = Date.parse('2026-11-29T12:00:00Z');
    const future = new Date(fetchedAtMs + 60 * 60_000).toUTCString();
    const client = new FakeTextClient({
      'https://ok.example/rss': () =>
        response(
          feedWith(
            item('No date', 'https://example.com/no-date') +
              item('Future', 'https://example.com/future', `<pubDate>${future}</pubDate>`),
          ),
          fetchedAtMs,
        ),
    });
    const source = new RssSocialSource({
      id: 'mastodon-tag-rss',
      label: 'Tags',
      feeds: [{ url: 'https://ok.example/rss', label: 'tag', http: client }],
      authorFallback: 'none',
    });

    const result = await source.fetchMentions();

    expect(result.mentions).toHaveLength(1);
    const mention = result.mentions[0];
    expect(mention?.quality).toBe('partial');
    expect(mention?.postedAtMs).toBe(fetchedAtMs);
    expect(mention?.authorId).toBeNull();
  });

  it('uses the guid as the link when the item has no link element', async () => {
    const client = new FakeTextClient({
      'https://ok.example/rss': () =>
        response(
          feedWith('<item><title>Guid only</title><guid>https://example.com/guid-only</guid></item>'),
          FEED_NOW_MS,
        ),
    });
    const source = new RssSocialSource({
      id: 'rss-news',
      label: 'News',
      feeds: [{ url: 'https://ok.example/rss', label: 'ok', http: client }],
      authorFallback: 'feed',
    });

    const result = await source.fetchMentions();
    expect(result.mentions[0]?.externalId).toBe('https://example.com/guid-only');
  });
});
