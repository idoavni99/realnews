import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonicalUrl } from '../domain/article-registry.ts';
import type { FeedItem } from '../domain/rss.ts';
import { LlmOutputError, type LlmClient } from '../integrations/llm.ts';
import { sleep } from '../integrations/http.ts';
import { groupOf, type Group } from '../domain/config.ts';
import {
  comparisonCandidate,
  comparisonToRaw,
  qualifiesForComparison,
  synthesizeStory,
  synthesisInput,
  validateComparison,
  validateSynthesis,
  type StoryComparison,
  type StorySynthesis,
} from '../domain/synthesis.ts';
import {
  verifyCandidates,
  type VerificationCandidate,
  type Verdict,
} from '../domain/verification.ts';

export interface SummaryResult {
  fingerprint: string;
  status: string;
  attempts: {
    round: number;
    draft?: unknown;
    verdicts?: unknown;
    error?: string;
    comparison_error?: string;
    comparison_rejected?: boolean;
    /** Public per-attempt shape diagnostics: no content, only finish reason and sizes. */
    diagnostics?: {
      finish_reason?: string;
      native_finish_reason?: string;
      completion_tokens?: number;
      content_chars?: number;
      http_error_reason?: string;
      budget?: number;
    };
  }[];
  synthesis?: StorySynthesis;
  comparison?: StoryComparison;
}

export function orderedEvidence(items: FeedItem[]): FeedItem[] {
  return [...items].sort((firstItem, secondItem) =>
    canonicalUrl(firstItem.url).localeCompare(canonicalUrl(secondItem.url)),
  );
}

export function summaryFingerprint(items: FeedItem[], verificationIdentity?: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 11,
        ...(verificationIdentity ? { verificationIdentity } : {}),
        comparison: qualifiesForComparison(items),
        urls: items.map((item) => canonicalUrl(item.url)),
        evidence: synthesisInput(items),
      }),
    )
    .digest('hex');
}

export function hasSourceText(items: FeedItem[]): boolean {
  return items.length > 0 && synthesisInput(items).every((item) => item.evidence.trim().length > 0);
}

/** A side earns a paid summary only when it merges several distinct sources; one source shows as published. */
export function summarizedSides(items: FeedItem[]): Group[] {
  const sources: Record<Group, Set<string>> = {
    left: new Set(),
    center: new Set(),
    right: new Set(),
  };
  for (const item of items) {
    const group = groupOf(item.side);
    if (group) sources[group].add(item.sourceName);
  }
  return (['left', 'center', 'right'] as const).filter((side) => sources[side].size >= 2);
}

/** Fixed error labels for public diagnostics and retry policy; raw errors stay private. */
export function summaryErrorClass(error?: string): string {
  if (!error) return 'none';
  if (error === 'Verification rejected summary') return 'verification_rejected';
  if (/budget exhausted/.test(error)) return 'attempt_budget';
  if (/cost cap/.test(error)) return 'cost_cap';
  const http = error.match(/HTTP (\d{3})/);
  if (http) return 'http_' + http[1];
  if (/Truncated/.test(error)) return 'output_limit';
  if (/Invalid JSON|Empty Synthesis/.test(error)) return 'generation_output';
  // Fixed labels for the local validators and the verifier call, so a post-generation
  // failure can be told apart in public logs without exposing text.
  if (/Decision request exceeds/.test(error)) return 'verifier_request_too_large';
  if (/Unsupported number in synthesis/.test(error)) return 'summary_unsupported_number';
  if (/Invalid prose summary text/.test(error)) return 'summary_length';
  if (/Absent side|side membership|synthesis citation|synthesis rows/.test(error))
    return 'summary_attribution';
  if (/Invalid prose summary shape|Unexpected synthesis field|Missing synthesis/.test(error))
    return 'summary_shape';
  if (/decision|verifier|verification candidates/i.test(error)) return 'verifier_error';
  return 'generation_or_verification_error';
}

/** Only transient generation failures earn a paid re-roll; a rejected or failed call is never re-billed blindly. */
const RETRYABLE_SUMMARY_ERRORS = new Set(['output_limit', 'generation_output']);

export function summaryCache(path: string) {
  let entries: Record<string, { synthesis: StorySynthesis; comparison?: StoryComparison }> = {};
  const ready = readFile(path, 'utf8')
    .then((text) => {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) entries = value;
    })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.error('Ignoring invalid synthesis cache');
    });
  return {
    ready,
    get(
      key: string,
      items: FeedItem[],
    ): { synthesis: StorySynthesis; comparison?: StoryComparison } | undefined {
      try {
        const entry = entries[key];
        if (!entry) return undefined;
        const synthesis = validateSynthesis(entry.synthesis, items);
        let comparison: StoryComparison | undefined;
        if (entry.comparison) {
          try {
            comparison = validateComparison(comparisonToRaw(entry.comparison, items), items);
          } catch {
            comparison = undefined;
          }
        }
        return { synthesis, comparison };
      } catch {
        return undefined;
      }
    },
    async save(key: string, value: { synthesis: StorySynthesis; comparison?: StoryComparison }) {
      await ready;
      entries[key] = value;
      await mkdir(dirname(path), { recursive: true });
      const temporary = path + '.tmp';
      await writeFile(temporary, JSON.stringify(entries), { mode: 0o600 });
      await rename(temporary, path);
    },
  };
}

export async function summarizeStories(
  stories: { items: FeedItem[]; heldBack?: boolean }[],
  options: {
    enabled: boolean;
    llm?: LlmClient;
    maxCalls: number;
    cache: ReturnType<typeof summaryCache>;
    verify?: (items: FeedItem[], candidates: VerificationCandidate[]) => Promise<Verdict[]>;
    verificationIdentity?: string;
    pause?: () => Promise<void>;
  },
): Promise<SummaryResult[]> {
  await options.cache.ready;
  // Instrument synthesis calls so each attempt can log public shape diagnostics
  // (finish reason, token count, content length, budget) — never content.
  let lastSynthesisDiagnostics: SummaryResult['attempts'][number]['diagnostics'];
  const llm: LlmClient | undefined = options.llm
    ? {
        async generateJson(request) {
          try {
            const response = await options.llm!.generateJson(request);
            if (request.label === 'Synthesis')
              lastSynthesisDiagnostics = {
                finish_reason: response.diagnostics?.finish_reason,
                native_finish_reason: response.diagnostics?.native_finish_reason,
                completion_tokens: response.usage?.completion_tokens,
                content_chars: response.diagnostics?.content_chars,
                budget: request.maxOutputTokens,
              };
            return response;
          } catch (error) {
            if (request.label === 'Synthesis' && error instanceof LlmOutputError)
              lastSynthesisDiagnostics = {
                finish_reason: error.diagnostics?.finish_reason,
                native_finish_reason: error.diagnostics?.native_finish_reason,
                completion_tokens: error.diagnostics?.usage?.completion_tokens,
                content_chars: error.diagnostics?.content_chars,
                http_error_reason: error.diagnostics?.http_error_reason,
                budget: request.maxOutputTokens,
              };
            throw error;
          }
        },
      }
    : undefined;
  const results = stories.map(({ items, heldBack }) => {
    const fingerprint = summaryFingerprint(items, options.verificationIdentity);
    const result: SummaryResult = { fingerprint, status: 'not_configured', attempts: [] };
    if (heldBack) result.status = 'grouping_unvalidated';
    else if (options.enabled) {
      if (!hasSourceText(items)) result.status = 'missing_text';
      else if (!summarizedSides(items).length && !qualifiesForComparison(items)) {
        // Every side has a single source: the excerpt shows as published, no paid rewrite.
        result.status = 'single_source';
      } else {
        const cached = options.cache.get(fingerprint, items);
        result.synthesis = cached?.synthesis;
        result.comparison = cached?.comparison;
        result.status = result.synthesis ? 'ready' : 'pending';
      }
    }
    return result;
  });
  let calls = 0,
    unavailable = false;
  // A truncated answer means the budget was too small for this story, so the next round
  // asks for more (1.5x, then 2x) instead of repeating the identical failing request.
  const budgetScales = stories.map(() => 1);
  for (let round = 1; round <= 3; round++) {
    for (let storyIndex = 0; storyIndex < stories.length; storyIndex++) {
      const result = results[storyIndex];
      if (result.status !== 'pending') continue;
      const qualifies = qualifiesForComparison(stories[storyIndex].items);
      // Reserve the attempt's worst case: synthesis + summary verification (+ comparison verification).
      if (!options.llm || unavailable || calls + (qualifies ? 3 : 2) > options.maxCalls) continue;
      const attempt: SummaryResult['attempts'][number] = { round };
      result.attempts.push(attempt);
      let accepted: StorySynthesis | undefined;
      let acceptedComparison: StoryComparison | undefined;
      try {
        calls++;
        const draft = await synthesizeStory(stories[storyIndex].items, llm, {
          summarizeSides: summarizedSides(stories[storyIndex].items),
          budgetScale: budgetScales[storyIndex],
        });
        attempt.diagnostics = lastSynthesisDiagnostics;
        attempt.draft = draft;
        if (draft.comparison_error) attempt.comparison_error = draft.comparison_error;
        const comparisonCandidateSummary = draft.comparison
          ? comparisonCandidate(draft.comparison)
          : undefined;
        const verify = options.verify
          ? options.verify
          : (items: FeedItem[], candidates: VerificationCandidate[]) =>
              verifyCandidates(items, candidates, llm);
        // The summary is verified alone, in the same single-candidate shape as every
        // non-qualifying story; the comparison's extra question set is checked only
        // afterwards, so it can never change how the summary itself is judged.
        // A story whose sides all show as-published excerpts has no generated prose to verify.
        const hasSummaryProse = Object.values(draft.synthesis.sides).some(
          (side) => side.summary.length,
        );
        let summaryVerdicts: Verdict[] = [];
        if (hasSummaryProse) {
          calls++;
          summaryVerdicts = await verify(stories[storyIndex].items, [
            { id: 'summary', summary: draft.synthesis },
          ]);
          attempt.verdicts = summaryVerdicts;
          if (!summaryVerdicts.find((verdict) => verdict.id === 'summary')?.supported)
            throw new Error('Verification rejected summary');
        }
        accepted = draft.synthesis;
        if (draft.comparison && comparisonCandidateSummary) {
          calls++;
          const comparisonVerdicts = await verify(stories[storyIndex].items, [
            { id: 'comparison', summary: comparisonCandidateSummary, citation_kind: 'claim_level' },
          ]);
          attempt.verdicts = [...summaryVerdicts, ...comparisonVerdicts];
          if (!comparisonVerdicts.find((verdict) => verdict.id === 'comparison')?.supported) {
            // A rejected comparison never takes down a verified summary; bullets are simply dropped.
            attempt.comparison_rejected = true;
          } else {
            acceptedComparison = draft.comparison;
          }
        } else if (draft.comparison) {
          // no_difference: nothing to verify.
          acceptedComparison = draft.comparison;
        }
      } catch (error) {
        const message = (error as Error).message.slice(0, 250);
        attempt.error = message;
        attempt.diagnostics = lastSynthesisDiagnostics;
        if (/HTTP (402|429|503|403)/.test(message)) unavailable = true;
        // Deterministic failures (verification rejects, budget, HTTP errors) stop this story:
        // re-billing the same prompt does not fix them. Only transient classes retry next round.
        if (!RETRYABLE_SUMMARY_ERRORS.has(summaryErrorClass(message)))
          result.status = 'unavailable';
        else if (summaryErrorClass(message) === 'output_limit' && budgetScales[storyIndex] < 2)
          budgetScales[storyIndex] = budgetScales[storyIndex] === 1 ? 1.5 : 2;
      }
      if (accepted) {
        await options.cache.save(result.fingerprint, {
          synthesis: accepted,
          comparison: acceptedComparison,
        });
        result.synthesis = accepted;
        result.comparison = acceptedComparison;
        result.status = 'ready';
      }
      await (options.pause ?? (() => sleep(2000)))();
    }
  }
  for (const result of results) {
    if (result.status === 'pending')
      result.status = result.attempts.length === 3 ? 'exhausted' : 'unavailable';
  }
  return results;
}
