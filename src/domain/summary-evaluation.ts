/** Isolated evaluation only. Never fetches feeds, groups stories or publishes data. */
import { synthesizeStory, synthesisInput, type StorySynthesis } from './synthesis.ts';
import { verifyCandidates } from './verification.ts';
import { LlmOutputError, type LlmClient } from '../integrations/llm.ts';
import type { FeedItem } from './rss.ts';
import { createHash } from 'node:crypto';

export async function evaluateSummary(items: FeedItem[], provider: LlmClient) {
  const input = synthesisInput(items);
  const calls: any[] = [];
  const llm: LlmClient = {
    async generateJson(request) {
      const start = performance.now();
      const row: any = {
        stage: request.label,
        status: 'started',
        output_limit: request.maxOutputTokens,
      };
      calls.push(row);
      try {
        const response = await provider.generateJson(request);
        row.status = 'returned';
        row.usage = response.usage;
        row.diagnostics = response.diagnostics;
        return response;
      } catch (error) {
        row.status = 'failed';
        if (error instanceof LlmOutputError) {
          row.diagnostics = error.diagnostics;
          row.usage = error.diagnostics?.usage;
        }
        throw error;
      } finally {
        row.duration_ms = performance.now() - start;
      }
    },
  };
  let phase = 'synthesis';
  let draft: StorySynthesis | undefined;
  let verdicts: unknown;
  let status = 'error';
  let error: string | undefined;
  try {
    draft = (await synthesizeStory(items, llm)).synthesis;
    phase = 'verification';
    const result = await verifyCandidates(items, [{ id: 'summary', summary: draft }], llm);
    verdicts = result;
    status = result[0].supported ? 'supported' : 'rejected';
  } catch (e) {
    error = (e as Error).message.slice(0, 250);
  }
  return {
    input_sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    article_count: items.length,
    status,
    phase,
    error,
    draft,
    verdicts,
    calls,
    accounting: {
      attempts: calls.length,
      reported_cost_usd: calls.reduce(
        (totalCost, call) =>
          totalCost + (typeof call.usage?.cost === 'number' ? call.usage.cost : 0),
        0,
      ),
      missing_cost_records: calls.filter((call) => typeof call.usage?.cost !== 'number').length,
    },
    caveat:
      'A verifier acceptance is not independent proof of fidelity. Mock tests measure control flow, not model quality.',
  };
}
