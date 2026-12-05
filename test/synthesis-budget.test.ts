import test from 'node:test';
import assert from 'node:assert/strict';
import { synthesisOutputTokenBudget, synthesizeStory } from '../src/domain/synthesis.ts';

const items = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    source: `s${i}`,
    sourceName: `s${i}`,
    side: i % 2 ? 'left' : 'right',
    url: `https://example.com/${i}`,
    title: 'כותרת',
    summary: 'פתיח',
    published: '',
  }));

test('synthesis budget grows with article count and respects the ceiling', () => {
  // withDifferences: 3500 + 400 per article, capped at 8000
  assert.equal(synthesisOutputTokenBudget(1, true), 3900);
  assert.equal(synthesisOutputTokenBudget(2, true), 4300);
  assert.equal(synthesisOutputTokenBudget(5, true), 5500);
  assert.equal(synthesisOutputTokenBudget(6, true), 5900);
  assert.equal(synthesisOutputTokenBudget(50, true), 8000);
  // sides-only: 2500 + 300 per article, capped at 6000
  assert.equal(synthesisOutputTokenBudget(1, false), 2800);
  assert.equal(synthesisOutputTokenBudget(2, false), 3100);
  assert.equal(synthesisOutputTokenBudget(5, false), 4000);
  assert.equal(synthesisOutputTokenBudget(50, false), 6000);
  // today a 2-article story costs about the same as the old flat caps
  assert.ok(synthesisOutputTokenBudget(2, true) >= 4000 - 500);
});

test('invalid article count fails before any inference', () => {
  for (const count of [0, -1, 1.5, NaN, Infinity])
    assert.throws(() => synthesisOutputTokenBudget(count, true), /Invalid/);
});

test('synthesizeStory passes the adaptive budget to the model', async () => {
  for (const [count, expected] of [
    [2, 4300],
    [6, 5900],
  ] as const) {
    let request: any;
    await synthesizeStory(items(count), {
      async generateJson(req) {
        request = req;
        return { json: { sides: { left: 'פתיח', right: 'פתיח', center: '' }, differences: [] } };
      },
    });
    assert.equal(request.maxOutputTokens, expected);
  }
});
