import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Source {
  id: string;
  name: string;
  side: 'right' | 'center_right' | 'center' | 'center_left' | 'left' | 'unknown';
  rss: string;
  extraction?: 'rss_only';
  format?: 'i24_json';
}

export interface Config {
  sources: Source[];
  windowHours: number;
  maxArticlesPerSource: number;
}

export const CONFIRMED_SIDES = ['right', 'center_right', 'center', 'center_left', 'left'] as const;
export type Side = (typeof CONFIRMED_SIDES)[number];
const VALID_SIDES = new Set<string>([...CONFIRMED_SIDES, 'unknown']);
/** Feed/summary groups. Group membership follows the raw owner label. */
export type Group = 'left' | 'center' | 'right';
export const GROUPS: readonly Group[] = ['left', 'center', 'right'];
export function groupOf(side: string): Group | null {
  if (side === 'left' || side === 'center_left') return 'left';
  if (side === 'right' || side === 'center_right') return 'right';
  if (side === 'center') return 'center';
  return null;
}
/** Coverage weight: center_left = 0.5 left + 0.5 center, center_right = 0.5 right + 0.5 center. */
const WEIGHTS: Record<string, Partial<Record<Group, number>>> = {
  left: { left: 1 },
  center: { center: 1 },
  right: { right: 1 },
  center_left: { left: 0.5, center: 0.5 },
  center_right: { right: 0.5, center: 0.5 },
};
/** Weighted coverage from actual per-raw-side article counts. Denominator = sum of weights = articles with a confirmed, monitored label. */
export function weightedCoverage(counts: Record<string, number>): {
  left: number;
  center: number;
  right: number;
  denominator: number;
} {
  const coverage = { left: 0, center: 0, right: 0, denominator: 0 };
  for (const [side, articleCount] of Object.entries(counts)) {
    const sideWeights = WEIGHTS[side];
    if (!sideWeights) continue;
    for (const group of GROUPS) {
      const weightedCount = (sideWeights[group] ?? 0) * articleCount;
      coverage[group] += weightedCount;
      coverage.denominator += weightedCount;
    }
  }
  return coverage;
}
/** Owner-typo guard: an unrecognized side is treated as unknown (never as a new side). */
export function normalizeSide(sideLabel: string): Source['side'] {
  // Owner tags may be written center-left / center-right; accept that spelling as the same category.
  const normalizedLabel = String(sideLabel).trim().toLowerCase().replace(/-/g, '_');
  return (VALID_SIDES.has(normalizedLabel) ? normalizedLabel : 'unknown') as Source['side'];
}

/** Minimal parser for our flat sources.yaml shape - no external deps. */
export async function loadConfig(root: string): Promise<Config> {
  const text = await readFile(join(root, 'sources.yaml'), 'utf8');
  const sources: Source[] = [];
  const options: Record<string, string> = {};
  let currentSource: Record<string, string> | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('  - id:')) {
      currentSource = { id: line.split(':', 2)[1].trim() };
      sources.push(currentSource as unknown as Source);
    } else if (currentSource && line.startsWith('    ') && line.includes(':')) {
      currentSource[line.trim().slice(0, line.trim().indexOf(':')).trim()] = line
        .trim()
        .slice(line.trim().indexOf(':') + 1)
        .trim();
    } else if (line.includes(':') && !line.startsWith(' ') && !line.startsWith('#')) {
      const separatorIndex = line.indexOf(':');
      options[line.slice(0, separatorIndex).trim()] = line.slice(separatorIndex + 1).trim();
    }
  }
  for (const source of sources) source.side = normalizeSide(source.side as string);
  return {
    sources,
    windowHours: parseInt(options['window_hours'] ?? '12', 10),
    maxArticlesPerSource: parseInt(options['max_articles_per_source'] ?? '8', 10),
  };
}
