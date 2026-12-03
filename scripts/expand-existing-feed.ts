/** Re-serialize completed, real grouping evidence only. No network/model calls. */
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { weightedCoverage } from '../src/domain/config.ts';
import { accessCaveats } from '../src/domain/synthesis.ts';
import { trimAtSentenceBoundary } from '../src/domain/text.ts';
const [evidencePath, dest] = process.argv.slice(2);
if (!evidencePath || !dest)
  throw new Error('Usage: expand-existing-feed.ts evidence.json data.json');
const evidence = JSON.parse(await readFile(evidencePath, 'utf8')),
  data = JSON.parse(await readFile(dest, 'utf8'));
assert.equal(evidence.generated_at, data.generated_at, 'Evidence must match the live digest');
assert.equal(evidence.grouping.complete, true);
assert.equal(evidence.grouping.unvalidated_articles, 0);
assert.ok(evidence.grouping.groups.every((g: any) => g.grouping === 'schema_assigned'));
const identity = (articles: any[]) =>
  articles
    .map((a) => a.url)
    .sort()
    .join('\n');
const old = new Map(data.stories.map((s: any) => [identity(s.articles), s]));
const groups = evidence.grouping.groups
  .map((g: any) => ({ items: g.items }))
  .sort(
    (a: any, b: any) =>
      b.items.length - a.items.length ||
      Date.parse(b.items[0].published) - Date.parse(a.items[0].published),
  );
const stories = groups.map((g: any) => {
  const items = g.items;
  const counts: Record<string, number> = {};
  for (const item of items)
    if (data.monitored_sides.includes(item.side)) counts[item.side] = (counts[item.side] ?? 0) + 1;
  const best = items.reduce((currentBest: any, candidate: any) =>
    (candidate.fulltext || candidate.summary).length >
    (currentBest.fulltext || currentBest.summary).length
      ? candidate
      : currentBest,
  );
  const story = {
    headline: items.reduce((currentBest: any, candidate: any) =>
      candidate.title.length > currentBest.title.length ? candidate : currentBest,
    ).title,
    summary: trimAtSentenceBoundary(best.fulltext || best.summary),
    synthesis_status: 'not_configured',
    caveats: accessCaveats(items),
    grouping_status: 'schema_assigned',
    counts,
    coverage_weighted: weightedCoverage(counts),
    total: items.length,
    articles: items.map((i: any) => ({
      source: i.sourceName,
      side: i.side,
      title: i.title,
      url: i.url,
      extraction: i.extraction ?? 'lead_only',
      summary: i.summary.slice(0, 300),
    })),
  };
  const previous = old.get(identity(story.articles));
  if (previous) assert.deepEqual(story, previous, 'Existing published story must stay unchanged');
  return previous || story;
});
assert.equal(old.size, data.stories.length);
assert.equal(stories.filter((s: any) => old.has(identity(s.articles))).length, old.size);
const ids = stories.flatMap((s: any) => s.articles.map((a: any) => a.url));
assert.equal(new Set(ids).size, ids.length, 'No duplicates');
assert.equal(
  ids.length,
  evidence.grouping.groups.reduce((n: number, g: any) => n + g.items.length, 0),
);
await writeFile(dest, JSON.stringify({ ...data, stories }, null, 1));
console.log(
  JSON.stringify({
    stories: stories.length,
    articles: ids.length,
    previous_stories_preserved: old.size,
    generated_at: data.generated_at,
    inference_calls: 0,
  }),
);
