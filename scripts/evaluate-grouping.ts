/** Bounded labelled grouping evaluation, no summaries/feed/publication. */
import { readFile, writeFile } from 'node:fs/promises';
import { createOpenRouterClient } from '../src/integrations/llm.ts';
import { groupArticles, articleId } from '../src/domain/grouping.ts';
const positivesAndNegatives = JSON.parse(
  await readFile(new URL('../test/fixtures/grouping-evaluation.json', import.meta.url), 'utf8'),
);
const captured = JSON.parse(
  await readFile(
    new URL('../test/fixtures/free-router-false-merges.json', import.meta.url),
    'utf8',
  ),
).cases;
const pairs = [
  ...positivesAndNegatives.map((pair: any) => ({
    id: pair.id,
    expected: pair.expected_same,
    articles: [pair.a, pair.b],
  })),
  ...captured.map((caseStudy: any) => ({
    id: caseStudy.case_id,
    expected: false,
    articles: caseStudy.articles,
  })),
];
const unique = new Map<string, any>();
const sourceId = (sourceName: string) =>
  ({ Ynet: 'ynet', Maariv: 'maariv', i24NEWS: 'i24', הארץ: 'haaretz', סרוגים: 'srugim' })[
    sourceName
  ] || sourceName;
// First members before second members so repeated events exercise checkpoint carryover.
for (const articlePosition of [0, 1])
  for (const pair of pairs) {
    const article = pair.articles[articlePosition];
    if (!unique.has(article.url))
      unique.set(article.url, {
        ...article,
        source: sourceId(article.source),
        sourceName: article.source,
        published: article.published || '',
      });
  }
const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error('Secure key required');
const model = process.env.EVALUATION_MODEL || 'openrouter/free';
if (!['openrouter/free', 'openrouter/auto'].includes(model))
  throw new Error('Unsupported evaluation route');
if (model === 'openrouter/auto') {
  const response = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) throw new Error('Cannot verify auto key spending cap');
  const { data } = await response.json();
  if (!(
    typeof data.limit === 'number' &&
    data.limit <= 2 &&
    data.limit_reset === null &&
    data.limit_remaining > 0
  ))
    throw new Error('Auto test requires a non-resetting key limit <=2.00USD');
}
const result = await groupArticles([...unique.values()], createOpenRouterClient(key, model), {
  batchTokens: 10000,
  maxOutputTokens: 4000,
  maxArticlesPerBatch: 6,
  maxCalls: 4,
  delayMs: 5000,
});
const judgments = pairs.map((pair: any) => {
  const matchingGroups = pair.articles.map((article: any) =>
    result.groups.find((group) => group.articleIds.includes(articleId(article.url)))!,
  );
  const scored = matchingGroups.every((group: any) => group.grouping === 'schema_assigned');
  const same = matchingGroups[0].id === matchingGroups[1].id;
  return {
    id: pair.id,
    expected_same: pair.expected,
    observed_same: same,
    scored,
    correct: scored ? same === pair.expected : null,
  };
});
const out = {
  route: model,
  temporal_evaluation: {
    synthetic_dates: false,
    missing_dates: [...unique.values()]
      .filter((article) => !article.published)
      .map((article) => articleId(article.url)),
    note: 'Missing source dates stay unknown; this fixture cannot validate temporal-proximity performance. Pair labels do not cover every possible cross-case merge.',
  },
  bound: {
    articles: unique.size,
    max_calls: 4,
    estimated_total_budget: 10000,
    max_output_tokens: 4000,
    summaries: 0,
  },
  result,
  judgments,
  labelled_pairs_passed:
    result.complete && judgments.every((judgment: any) => judgment.correct === true),
  passed: false,
  release_gate: 'blocked: pair subset and summary quality not independently validated',
};
await writeFile(
  process.env.EVALUATION_OUTPUT || '/tmp/realnews-broader-evaluation.json',
  JSON.stringify(out, null, 2),
);
console.log(
  JSON.stringify(
    {
      bound: out.bound,
      calls: result.calls,
      complete: result.complete,
      unvalidated: result.unvalidated_articles,
      passed: out.passed,
      batches: result.batches.map((b) => ({
        index: b.index,
        status: b.status,
        error: b.error,
        diagnostics: b.diagnostics,
      })),
      judgments,
    },
    null,
    2,
  ),
);
