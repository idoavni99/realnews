/** Local fixed-sample experiment. Never fetches feeds, writes site data, or uses a paid model. */
import { readFile, writeFile } from 'node:fs/promises';
import { createOpenRouterClient } from '../src/integrations/llm.ts';
import { groupArticles, articleId } from '../src/domain/grouping.ts';
const positives = JSON.parse(
  await readFile(new URL('../test/fixtures/grouping-evaluation.json', import.meta.url), 'utf8'),
)
  .filter((pair: any) => pair.expected_same)
  .slice(0, 2);
const negatives = JSON.parse(
  await readFile(
    new URL('../test/fixtures/free-router-false-merges.json', import.meta.url),
    'utf8',
  ),
).cases.slice(0, 3);
const pairs = [
  ...positives.map((pair: any) => ({ id: pair.id, expected: true, articles: [pair.a, pair.b] })),
  ...negatives.map((caseStudy: any) => ({
    id: caseStudy.case_id,
    expected: false,
    articles: caseStudy.articles,
  })),
];
const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error('OPENROUTER_API_KEY required. Never put the key in command arguments.');
// Two batches, with one member of each pair per batch. Stable ordering makes cross-batch evaluation reproducible.
const items = [0, 1].flatMap((articlePosition) =>
  pairs.map((pair: any, pairIndex: number) => ({
    ...pair.articles[articlePosition],
    sourceName: pair.articles[articlePosition].source,
    published: new Date(Date.UTC(2026, 10, 4, articlePosition, pairIndex)).toISOString(),
  })),
);
const groupingResult = await groupArticles(items, createOpenRouterClient(key, 'openrouter/free'), {
  batchTokens: 6000,
  maxOutputTokens: 2000,
  maxArticlesPerBatch: 5,
  maxCalls: Number(process.env.SAMPLE_MAX_CALLS || 2),
  delayMs: 5000,
});
const judgments = pairs.map((pair: any) => {
  const articleIds = pair.articles.map((article: any) => articleId(article.url));
  const matchingGroups = articleIds.map((id: string) =>
    groupingResult.groups.find((group) => group.articleIds.includes(id))!,
  );
  const eligible = matchingGroups.every((group: any) => group.grouping === 'schema_assigned');
  return {
    id: pair.id,
    expected_same: pair.expected,
    observed_same: matchingGroups[0].id === matchingGroups[1].id,
    schema_assigned: eligible,
    correct: eligible ? (matchingGroups[0].id === matchingGroups[1].id) === pair.expected : null,
  };
});
const out = {
  route: 'openrouter/free',
  bound: { articles: items.length, max_calls: 2, summary_calls: 0 },
  result: groupingResult,
  judgments,
};
await writeFile(
  process.env.SAMPLE_OUTPUT || '/tmp/realnews-sample.json',
  JSON.stringify(out, null, 2),
);
console.log(
  JSON.stringify(
    {
      calls: groupingResult.calls,
      complete: groupingResult.complete,
      unvalidated: groupingResult.unvalidated_articles,
      batches: groupingResult.batches.map((batch) => ({
        status: batch.status,
        error: batch.error,
        diagnostics: batch.diagnostics,
      })),
      judgments,
    },
    null,
    2,
  ),
);
