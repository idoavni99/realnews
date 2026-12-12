import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const FAILURE_SKIP_AFTER_RUNS = 2;
const FAILURE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

export type FailureOutcome = 'truncated' | 'reset';

type FailureEntry = { failures: number; lastFailedAt: number };

export function failureLedger(path: string, now = Date.now) {
  const entries = new Map<string, FailureEntry>();
  const ready = readFile(path, 'utf8')
    .then((text) => {
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      for (const [key, entry] of Object.entries<FailureEntry>(value)) {
        if (
          /^[a-f0-9]{64}$/.test(key) &&
          Number.isSafeInteger(entry?.failures) &&
          entry.failures > 0 &&
          Number.isSafeInteger(entry.lastFailedAt)
        )
          entries.set(key, entry);
      }
    })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.error('Ignoring invalid synthesis failure ledger');
    });
  const fresh = (entry: FailureEntry, at: number) =>
    at >= entry.lastFailedAt && at - entry.lastFailedAt < FAILURE_WINDOW_MS;
  return {
    ready,
    shouldSkip(fingerprint: string): boolean {
      const entry = entries.get(fingerprint);
      return !!entry && entry.failures >= FAILURE_SKIP_AFTER_RUNS && fresh(entry, now());
    },
    async record(outcomes: { fingerprint: string; outcome: FailureOutcome }[]) {
      await ready;
      const at = now();
      for (const [key, entry] of entries) if (!fresh(entry, at)) entries.delete(key);
      const failed = new Set<string>();
      const reset = new Set<string>();
      for (const { fingerprint, outcome } of outcomes) {
        if (outcome === 'reset') reset.add(fingerprint);
        else if (outcome === 'truncated') failed.add(fingerprint);
      }
      for (const key of reset) entries.delete(key);
      for (const key of failed) {
        if (reset.has(key)) continue;
        entries.set(key, { failures: (entries.get(key)?.failures ?? 0) + 1, lastFailedAt: at });
      }
      try {
        await mkdir(dirname(path), { recursive: true });
        const temporary = path + '.tmp';
        await writeFile(temporary, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
        await rename(temporary, path);
      } catch {
        console.error('Could not save synthesis failure ledger');
      }
    },
  };
}
