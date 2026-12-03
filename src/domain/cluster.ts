import type { FeedItem } from './rss.ts';
import { normTokens } from './extract.ts';
import { canonicalUrl } from './article-registry.ts';

export interface Cluster {
  tokens: Set<string>;
  items: FeedItem[];
}

/**
 * Baseline cross-source story clustering: containment similarity over
 * normalized title+summary-lead tokens. An LLM step can replace this later.
 */
export function eventKey(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function clusterItems(items: FeedItem[], threshold = 0.45): Cluster[] {
  const clusters: Cluster[] = [];
  const seenUrls = new Set<string>();
  for (const item of items) {
    const normalizedUrl = canonicalUrl(item.url);
    if (seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(normalizedUrl);
    const itemTokens = normTokens(item.title + ' ' + item.summary.slice(0, 120));
    let bestCluster: Cluster | null = null;
    let bestSimilarity = 0;
    for (const cluster of clusters) {
      // Conservative: distinct URLs from one outlet are separate events by default.
      // URL-level duplicates were already removed above.
      if (cluster.items.some((clusterItem) => clusterItem.source === item.source)) continue;
      // Until a pre-synthesis semantic gate is independently evaluated, ambiguous
      // near-matches stay separate. Exact normalized headlines only.
      if (eventKey(cluster.items[0].title) !== eventKey(item.title)) continue;
      const sharedTokenCount = [...itemTokens].filter((token) => cluster.tokens.has(token)).length;
      const similarity = sharedTokenCount / (Math.min(itemTokens.size, cluster.tokens.size) || 1);
      if (similarity > bestSimilarity) {
        bestCluster = cluster;
        bestSimilarity = similarity;
      }
    }
    if (bestCluster && bestSimilarity >= threshold) {
      bestCluster.items.push(item);
      // Keep the first article as the anchor: union expansion can drift into a new event.
    } else {
      clusters.push({ tokens: new Set(itemTokens), items: [item] });
    }
  }
  return clusters;
}
