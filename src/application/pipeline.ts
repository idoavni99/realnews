import { failureLedger } from '../persistence/synthesis-failure-ledger.ts';
import {
  decisionFallback,
  requestBudget,
  generationFallback,
  costBudget,
  costCapLlm,
  costCapDecision,
} from '../domain/decision-fallback.ts';
import { decisionPolicy, SELECTED_FALLBACK_MODELS } from '../domain/decision-policy.ts';
import { createDecisionClient, logDecisionClient } from '../domain/decisions.ts';
import { groupWithDecisions } from '../domain/decision-grouping.ts';
import { decisionVerifier } from '../domain/decision-verification.ts';
/**
 * Daily news pipeline: fetch RSS -> extract full text -> cluster stories -> site/data.json.
 * Dependency-free TypeScript; runs directly on Node >= 22.18 (built-in type stripping).
 *
 * Coverage semantics (product contract):
 * - A source's political side comes only from sources.yaml, confirmed by the owner.
 * - monitored_sides = confirmed sides with at least one source that fetched OK this run.
 * - A monitored side with no articles on a story is "no coverage found".
 * - A side with no healthy sources (or no confirmed label) is NOT part of the
 *   percentage at all - the UI shows it as "not monitored", never as 0%.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, CONFIRMED_SIDES, weightedCoverage } from '../domain/config.ts';
import { httpGet, sleep } from '../integrations/http.ts';
import { parseFeed, parseI24News, withinArticleWindow, type FeedItem } from '../domain/rss.ts';
import { extractFulltext } from '../domain/extract.ts';
import { type Cluster } from '../domain/cluster.ts';
import { runPolicy } from './run-policy.ts';
import {
  backupRouterModel,
  createLlmClient,
  createOpenRouterClient,
  DEFAULT_MODEL,
} from '../integrations/llm.ts';
import { auditedClient, auditedDecisionClient } from '../persistence/call-audit.ts';
import { articleRegistry, resolveArticles, articleId } from '../domain/article-registry.ts';
import { createArticleSnapshot } from '../domain/article-snapshot.ts';
import { validateGroupingConfig, type GroupingResult } from '../domain/grouping.ts';
import { publishableGroups } from '../domain/grouping-publication.ts';
import {
  accessCaveats,
  synthesisInput,
  type StoryComparison,
  type StorySynthesis,
} from '../domain/synthesis.ts';
import {
  orderedEvidence,
  summarizeStories,
  summaryCache,
  summaryErrorClass,
} from './summary-runner.ts';
import { archiveCurrentEdition } from '../persistence/editions.ts';
import {
  comparisonDetails,
  failedChecks,
  comparisonDiagnostics,
  summaryDiagnostics,
} from '../domain/comparison-diagnostics.ts';
import { trimAtSentenceBoundary } from '../domain/text.ts';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

interface StoryArticle {
  source: string;
  side: string;
  title: string;
  url: string;
  extraction: string;
  summary: string;
}

interface Story {
  headline: string;
  summary: string;
  counts: Record<string, number>;
  total: number;
  articles: StoryArticle[];
  synthesis?: StorySynthesis;
  synthesis_status?: string;
  comparison?: StoryComparison;
  caveats?: string[];
}

function storySummary(items: FeedItem[]): string {
  const bestArticle = items.reduce((currentBest, candidate) =>
    (candidate.fulltext || candidate.summary).length >
    (currentBest.fulltext || currentBest.summary).length
      ? candidate
      : currentBest,
  );
  return trimAtSentenceBoundary(bestArticle.fulltext || bestArticle.summary);
}

async function main() {
  const policy = runPolicy(process.env);
  const decisions = decisionPolicy(process.env);
  const groupingConfig = validateGroupingConfig({
    delayMs: Number(process.env.REALNEWS_LLM_DELAY_MS ?? 5000),
    maxCalls: Number(process.env.REALNEWS_GROUPING_MAX_CALLS ?? 30),
    batchTokens: Number(process.env.REALNEWS_GROUPING_BATCH_TOKENS ?? 24000),
    maxArticlesPerBatch: Number(process.env.REALNEWS_GROUPING_MAX_ARTICLES ?? 6),
    outputTokensPerArticle: Number(process.env.REALNEWS_GROUPING_OUTPUT_TOKENS_PER_ARTICLE ?? 1500),
    reconcile: process.env.REALNEWS_GROUPING_RECONCILE === 'true',
  });
  const config = await loadConfig(ROOT);
  const windowAsOf = Date.now();
  const only = process.env.REALNEWS_SOURCES?.split(',')
    .map((sourceId) => sourceId.trim())
    .filter(Boolean);
  const sources = only?.length
    ? config.sources.filter((source) => only.includes(source.id))
    : config.sources;
  const sourceHealth: Record<
    string,
    { ok: boolean; items: number; side: string; name: string; status: string }
  > = {};
  // Feeds are independent: fetch them together. One failure stays that source's.
  const fetched = await Promise.all(
    sources.map(async (source) => {
      try {
        const payload = await httpGet(source.rss);
        const sourceItems = (
          source.format === 'i24_json' ? parseI24News(payload, source) : parseFeed(payload, source)
        )
          .filter((item) => withinArticleWindow(item, windowAsOf, config.windowHours))
          .slice(0, config.maxArticlesPerSource);
        sourceHealth[source.id] = {
          ok: sourceItems.length > 0,
          items: sourceItems.length,
          side: source.side,
          name: source.name,
          status: sourceItems.length ? 'ok' : 'no_recent_items',
        };
        console.error(`${source.id}: ${sourceItems.length} items`);
        return sourceItems;
      } catch (error) {
        sourceHealth[source.id] = {
          ok: false,
          items: 0,
          side: source.side,
          name: source.name,
          status: 'fetch_failed',
        };
        console.error(`${source.id}: FAILED ${(error as Error).message}`);
        return [];
      }
    }),
  );
  const items: FeedItem[] = fetched.flat();
  for (const item of items) {
    const rssOnly =
      config.sources.find((source) => source.id === item.source)?.extraction === 'rss_only';
    const { text, status } = rssOnly
      ? { text: '', status: 'lead_only' as const }
      : await extractFulltext(item.url, item.title);
    item.fulltext = text;
    item.extraction = status;
    await sleep(400);
  }
  const monitoredSides = [
    ...new Set(
      Object.values(sourceHealth)
        .filter(
          (health) => health.ok && (CONFIRMED_SIDES as readonly string[]).includes(health.side),
        )
        .map((health) => health.side),
    ),
  ].sort();
  const stories: Story[] = [];
  const reviewDir = join(ROOT, '.review');
  await mkdir(reviewDir, { recursive: true });
  const registry = articleRegistry(items);
  const articleSnapshot = createArticleSnapshot(items);
  await writeFile(join(reviewDir, 'articles.json'), JSON.stringify(articleSnapshot), {
    mode: 0o600,
  });
  const provider = createLlmClient(process.env);
  const callAudit: unknown[] = [];
  // Persist before/after every attempted call, including failed validation and cancellation.
  const summaryAttemptBudget = requestBudget(policy.maxCalls);
  const groupingAttemptBudget = requestBudget(groupingConfig.maxCalls);
  const generationBackup = backupRouterModel(process.env.OPENROUTER_MODEL || DEFAULT_MODEL);
  // Optional per-run paid-spend cap (REALNEWS_RUN_BUDGET_USD): once provider-reported cost
  // reaches it, the paid route stops and the fallback chain continues on cheaper routes.
  const runCostBudget = process.env.REALNEWS_RUN_BUDGET_USD
    ? costBudget(Number(process.env.REALNEWS_RUN_BUDGET_USD))
    : undefined;
  const llm = provider
    ? generationFallback(
        [
          provider,
          ...(generationBackup && process.env.REALNEWS_GENERATION_AUTO_FALLBACK !== 'false'
            ? [createOpenRouterClient(process.env.OPENROUTER_API_KEY!, generationBackup)]
            : []),
        ].map((client) => {
          const audited = auditedClient(client, join(reviewDir, 'calls.json'), callAudit);
          return runCostBudget ? costCapLlm(audited, runCostBudget) : audited;
        }),
        summaryAttemptBudget,
      )
    : undefined;
  const decisionClient = decisions
    ? decisionFallback(
        [decisions.model, ...SELECTED_FALLBACK_MODELS]
          .filter((model, index, models) => models.indexOf(model) === index)
          .map((model) => {
            const audited = auditedDecisionClient(
              createDecisionClient(process.env.OPENROUTER_API_KEY!, model),
              join(reviewDir, 'calls.json'),
              callAudit,
            );
            return logDecisionClient(
              costCapDecision(audited, model, runCostBudget),
              model,
              (event) => {
                console.error(`decision route: ${JSON.stringify(event)}`);
              },
            );
          }),
        { Grouping: groupingAttemptBudget, Verification: summaryAttemptBudget },
      )
    : undefined;
  let grouping: GroupingResult | undefined;
  let groupingPublication: ReturnType<typeof publishableGroups>['manifest'] | undefined;
  let rawClusters: (Cluster & { unvalidated?: boolean })[];
  if (policy.grouping) {
    grouping = await groupWithDecisions(items, decisionClient!, {
      threshold: decisions.threshold,
      maxCalls: groupingConfig.maxCalls,
      pause: () => sleep(groupingConfig.delayMs),
    });
    // Private completed grouping checkpoint, never an approval to publish.
    await writeFile(
      join(reviewDir, 'grouping.json'),
      JSON.stringify({
        ...grouping,
        snapshot_run_id: articleSnapshot.run_id,
        snapshot_sha256: articleSnapshot.content_sha256,
      }),
    );
    const selected = publishableGroups(grouping, items);
    groupingPublication = selected.manifest;
    rawClusters = selected.groups.map((group) => ({
      tokens: new Set<string>(),
      items: resolveArticles(group.articleIds, registry),
      unvalidated: false,
    }));
    const failureClasses: Record<string, number> = {};
    for (const batch of grouping.batches)
      if (batch.failure_class)
        failureClasses[batch.failure_class] = (failureClasses[batch.failure_class] ?? 0) + 1;
    console.error(
      `grouping: ${grouping.batches.length} batches, ${grouping.calls} calls, ${rawClusters.length} stories, complete=${grouping.complete}, unvalidated articles=${grouping.unvalidated_articles}; batch statuses ${grouping.batches.map((batch) => batch.status).join(',')}` +
        (Object.keys(failureClasses).length
          ? `; failure classes ${JSON.stringify(failureClasses)}`
          : ''),
    );
  } else throw new Error('Decision grouping is required');
  const clusters = rawClusters.sort(
    (firstCluster, secondCluster) =>
      secondCluster.items.length - firstCluster.items.length ||
      Date.parse(secondCluster.items[0].published) - Date.parse(firstCluster.items[0].published),
  );
  for (const cluster of clusters) cluster.items = orderedEvidence(cluster.items);
  const summaries = await summarizeStories(
    clusters.map((cluster) => ({ items: cluster.items, heldBack: cluster.unvalidated })),
    {
      enabled: policy.synthesis,
      llm,
      maxCalls: policy.maxCalls,
      ...(decisions?.verification
        ? {
            verify: decisionVerifier(decisionClient!, decisions.threshold),
            verificationIdentity: decisions.cacheIdentity,
          }
        : {}),
      cache: summaryCache(join(ROOT, '.cache', 'synthesis.json')),
      failures: failureLedger(join(ROOT, '.cache', 'synthesis-failures.json')),
    },
  );
  console.error(`summary outcomes: ${JSON.stringify(summaryDiagnostics(summaries))}`);
  for (const [index, result] of summaries.entries())
    if (result.attempts.length)
      console.error(
        `summary attempts: ${JSON.stringify({
          story_index: index,
          status: result.status,
          attempts: result.attempts.map((attempt) => ({
            round: attempt.round,
            class: summaryErrorClass(attempt.error),
            ...(attempt.diagnostics ?? {}),
            ...(attempt.error === 'Verification rejected summary'
              ? { failed_checks: failedChecks(attempt.verdicts, 'summary') }
              : {}),
          })),
        })}`,
      );
  console.error(
    `comparison outcomes: ${JSON.stringify(comparisonDiagnostics(clusters, summaries))}`,
  );
  for (const detail of comparisonDetails(clusters, summaries))
    console.error(`comparison story: ${JSON.stringify(detail)}`);
  const review = summaries.map((result, index) => ({
    ...result,
    story: index,
    evidence: synthesisInput(clusters[index].items),
  }));
  for (const [index, cluster] of clusters.entries()) {
    const { synthesis, status: synthesis_status, comparison } = summaries[index];
    const heldBack = !!cluster.unvalidated;
    const counts: Record<string, number> = {};
    for (const item of cluster.items) {
      if (monitoredSides.includes(item.side)) counts[item.side] = (counts[item.side] ?? 0) + 1;
    }
    stories.push({
      headline: cluster.items.reduce((currentBest, candidate) =>
        candidate.title.length > currentBest.title.length ? candidate : currentBest,
      ).title,
      summary: storySummary(cluster.items), // Existing source text, never a generated event summary.
      synthesis,
      synthesis_status,
      ...(comparison ? { comparison } : {}),
      caveats: accessCaveats(cluster.items),
      ...(grouping ? { grouping_status: heldBack ? 'unvalidated' : 'schema_assigned' } : {}),
      counts, // actual article counts per raw owner label
      coverage_weighted: weightedCoverage(counts), // weighted shares, not article counts
      total: cluster.items.length,
      articles: cluster.items.map((item) => ({
        article_id: articleId(item.url),
        source: item.sourceName,
        side: item.side,
        title: item.title,
        url: item.url,
        extraction: item.extraction ?? 'lead_only',
        summary: item.summary.slice(0, 300),
      })),
    });
  }
  stories.sort((a, b) => b.total - a.total);
  const out = {
    generated_at: new Date().toISOString(),
    window_hours: config.windowHours,
    window_as_of: new Date(windowAsOf).toISOString(),
    monitored_sides: monitoredSides,
    source_health: sourceHealth,
    ...(groupingPublication ? { grouping: groupingPublication } : {}),
    stories,
  };
  const reportedCost = callAudit.reduce(
    (totalCost: number, auditEntry: any) =>
      totalCost + (typeof auditEntry.usage?.cost === 'number' ? auditEntry.usage.cost : 0),
    0,
  );
  const missingCost = callAudit.filter(
    (auditEntry: any) => typeof auditEntry.usage?.cost !== 'number',
  ).length;
  console.error(
    `model accounting: attempts=${callAudit.length}, reported cost USD=${reportedCost.toFixed(8)}, missing cost records=${missingCost}; missing records are NOT zero cost`,
  );
  await writeFile(
    join(reviewDir, 'evidence.json'),
    JSON.stringify(
      {
        generated_at: out.generated_at,
        grouping,
        calls: callAudit,
        accounting: {
          attempts: callAudit.length,
          reported_cost_usd: reportedCost,
          cost_records_missing: missingCost,
          usage_missing: callAudit.filter((auditEntry: any) => !auditEntry.usage).length,
          note: 'Provider usage/cost may be delayed or absent; key ledger remains spending source of truth',
        },
        stories: review,
      },
      null,
      2,
    ),
  );
  await writeFile(join(reviewDir, 'staged-data.json'), JSON.stringify(out, null, 2));
  const dest = join(ROOT, process.env.REALNEWS_OUT ?? 'site/data.json');
  // Archive the previously published digest before replacing it. A staged
  // REALNEWS_OUT run never touches the public history.
  if (!process.env.REALNEWS_OUT) {
    const archived = await archiveCurrentEdition(ROOT);
    console.error(
      archived
        ? `archived past edition ${archived.id} (${archived.stories} stories)`
        : 'no previous digest to archive',
    );
  }
  await writeFile(dest, JSON.stringify(out, null, 1));
  const fullTextArticleCount = items.filter((item) => item.extraction === 'full').length;
  console.error(
    `wrote ${stories.length} stories, ${items.length} items (${fullTextArticleCount} full-text) -> ${dest}`,
  );
}

main();
