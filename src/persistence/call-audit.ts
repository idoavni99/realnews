import { mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DecisionClient } from '../domain/decisions.ts';
import { LlmOutputError, type LlmClient, type LlmDiagnostics } from '../integrations/llm.ts';

function auditRecorder(path: string, calls: any[]) {
  const runId = randomUUID();
  async function persist() {
    await mkdir(dirname(path), { recursive: true });
    const temporary = path + '.' + runId + '.tmp';
    const file = await open(temporary, 'w', 0o600);
    try {
      await file.writeFile(
        JSON.stringify({ version: 1, run_id: runId, updated_at: new Date().toISOString(), calls }),
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    if (process.platform !== 'win32') {
      const directory = await open(dirname(path), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  }
  return async function record<
    T extends { usage?: Record<string, unknown>; diagnostics?: LlmDiagnostics },
  >(stage: string, operation: () => Promise<T>): Promise<T> {
    const entry: any = {
      id: calls.length,
      run_id: runId,
      stage,
      status: 'started',
      started_at: new Date().toISOString(),
    };
    calls.push(entry);
    await persist();
    try {
      const response = await operation();
      entry.status = 'returned';
      entry.usage = response.usage;
      entry.diagnostics = response.diagnostics;
      entry.completed_at = new Date().toISOString();
      await persist();
      return response;
    } catch (error) {
      entry.status = 'failed';
      entry.completed_at = new Date().toISOString();
      if (error instanceof LlmOutputError) {
        entry.diagnostics = error.diagnostics;
        entry.usage = error.diagnostics?.usage;
      }
      await persist();
      throw error;
    }
  };
}

export function auditedClient(provider: LlmClient, path: string, calls: any[]): LlmClient {
  const record = auditRecorder(path, calls);
  return { generateJson: (request) => record(request.label, () => provider.generateJson(request)) };
}

export function auditedDecisionClient(
  provider: DecisionClient,
  path: string,
  calls: any[],
): DecisionClient {
  const record = auditRecorder(path, calls);
  return { decide: (request) => record(request.label, () => provider.decide(request)) };
}
