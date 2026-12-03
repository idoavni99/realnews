import type { Source } from './config.ts';

export interface FeedItem {
  source: string;
  sourceName: string;
  side: string;
  title: string;
  url: string;
  summary: string;
  published: string;
  fulltext?: string;
  extraction?: 'full' | 'partial' | 'lead_only';
}

export function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&hellip;/g, '...')
    .replace(/&[nm]dash;/g, '-')
    .replace(/&times;/g, 'x')
    .replace(/&deg;/g, ' deg ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hexadecimalCodePoint) =>
      String.fromCodePoint(parseInt(hexadecimalCodePoint, 16)),
    )
    .replace(/&#(\d+);/g, (_, decimalCodePoint) => String.fromCodePoint(Number(decimalCodePoint)));
}

function pick(itemXml: string, tag: string): string {
  const match = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return match ? match[1].trim() : '';
}

export function parseFeed(xml: string, source: Source): FeedItem[] {
  const items: FeedItem[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const itemXml = match[1];
    const title = decodeEntities(pick(itemXml, 'title'));
    const link = decodeEntities(pick(itemXml, 'link'));
    const summary = decodeEntities(pick(itemXml, 'description'))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    if (title && link) {
      items.push({
        source: source.id,
        sourceName: source.name,
        side: source.side,
        title,
        url: link,
        summary,
        published: decodeEntities(pick(itemXml, 'pubDate')),
      });
    }
  }
  return items;
}

/** i24's public updates contain repeated links; use each article's own metadata once. */
export function parseI24News(json: string, source: Source): FeedItem[] {
  const rows = JSON.parse(json);
  if (!Array.isArray(rows)) throw new Error('Invalid i24 updates payload');
  const seen = new Set<string>();
  const items: FeedItem[] = [];
  for (const row of rows) {
    const content = row?.content;
    if (!content?.frontendUrl || !content?.title || !content?.publishedAt) continue;
    const url = new URL(content.frontendUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'www.i24news.tv' || seen.has(url.href))
      continue;
    seen.add(url.href);
    items.push({
      source: source.id,
      sourceName: source.name,
      side: source.side,
      title: content.title,
      url: url.href,
      summary: content.excerpt || '',
      published: content.publishedAt,
    });
  }
  return items;
}

export function withinArticleWindow(item: FeedItem, now: number, hours: number): boolean {
  const age = now - Date.parse(item.published);
  return Number.isFinite(age) && age >= -300000 && age <= hours * 3600000;
}
