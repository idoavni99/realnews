import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Past digests kept alongside the live one. The live data.json is never counted here. */
export const MAX_PAST_EDITIONS = 3;
export const HISTORY_DIR = 'history';
export const INDEX_FILE = 'index.json';

export interface EditionEntry {
  id: string;
  generated_at: string;
  stories: number;
}

/** Filesystem- and URL-safe edition id from the digest timestamp, at second precision. */
export function editionId(generatedAt: string): string {
  const timestamp = Date.parse(generatedAt);
  if (!Number.isFinite(timestamp)) throw new Error('Invalid edition timestamp: ' + generatedAt);
  return new Date(timestamp)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/:/g, '-');
}

export async function readEditionIndex(siteDir: string): Promise<EditionEntry[]> {
  try {
    const value = JSON.parse(await readFile(join(siteDir, HISTORY_DIR, INDEX_FILE), 'utf8'));
    if (!value || !Array.isArray(value.editions)) return [];
    return value.editions.filter(
      (edition: EditionEntry) =>
        edition &&
        typeof edition.id === 'string' &&
        typeof edition.generated_at === 'string' &&
        Number.isSafeInteger(edition.stories),
    );
  } catch {
    return [];
  }
}

/**
 * Archive the currently published digest into site/history before it is replaced.
 * Keeps at most `max` past editions, newest first, and deletes older history files.
 * Returns the archived entry, or null when there is nothing valid to archive.
 */
export async function archiveCurrentEdition(
  root: string,
  max = MAX_PAST_EDITIONS,
): Promise<EditionEntry | null> {
  const siteDir = join(root, 'site');
  const currentPath = join(siteDir, 'data.json');
  try {
    await access(currentPath);
  } catch {
    return null;
  }
  const raw = await readFile(currentPath, 'utf8');
  let data: { generated_at?: unknown; stories?: unknown };
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data.generated_at !== 'string' || !Number.isFinite(Date.parse(data.generated_at)))
    return null;
  const entry: EditionEntry = {
    id: editionId(data.generated_at),
    generated_at: data.generated_at,
    stories: Array.isArray(data.stories) ? data.stories.length : 0,
  };
  const historyDir = join(siteDir, HISTORY_DIR);
  await mkdir(historyDir, { recursive: true });
  await writeFile(join(historyDir, entry.id + '.json'), raw);
  const existingEditionFiles = new Set(await readdir(historyDir));
  const kept = [
    entry,
    ...(await readEditionIndex(siteDir)).filter(
      (edition) => edition.id !== entry.id && existingEditionFiles.has(edition.id + '.json'),
    ),
  ].slice(0, max);
  for (const file of existingEditionFiles) {
    if (
      file.endsWith('.json') &&
      file !== INDEX_FILE &&
      !kept.some((edition) => edition.id + '.json' === file)
    ) {
      await rm(join(historyDir, file));
    }
  }
  await writeFile(join(historyDir, INDEX_FILE), JSON.stringify({ editions: kept }, null, 1) + '\n');
  return entry;
}
