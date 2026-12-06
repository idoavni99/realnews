import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDE_SUMMARY_MAX_CHARS,
  synthesisOutputTokenBudget,
  synthesizeStory,
} from '../src/domain/synthesis.ts';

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
  // withDifferences: 3000 + 300 per article, capped at 6000
  assert.equal(synthesisOutputTokenBudget(1, true), 3300);
  assert.equal(synthesisOutputTokenBudget(2, true), 3600);
  assert.equal(synthesisOutputTokenBudget(5, true), 4500);
  assert.equal(synthesisOutputTokenBudget(6, true), 4800);
  assert.equal(synthesisOutputTokenBudget(50, true), 6000);
  // sides-only: 2200 + 250 per article, capped at 5000
  assert.equal(synthesisOutputTokenBudget(1, false), 2450);
  assert.equal(synthesisOutputTokenBudget(2, false), 2700);
  assert.equal(synthesisOutputTokenBudget(5, false), 3450);
  assert.equal(synthesisOutputTokenBudget(50, false), 5000);
});

test('retry scale raises budget and ceiling together, bounded at 2x', () => {
  assert.equal(synthesisOutputTokenBudget(5, true, 1.5), Math.round(4500 * 1.5));
  assert.equal(synthesisOutputTokenBudget(5, true, 2), 9000);
  assert.equal(synthesisOutputTokenBudget(50, true, 1.5), 9000);
  assert.equal(synthesisOutputTokenBudget(50, true, 2), 12000);
  for (const scale of [0.5, 2.5, NaN])
    assert.throws(() => synthesisOutputTokenBudget(3, true, scale), /Invalid/);
});

test('invalid article count fails before any inference', () => {
  for (const count of [0, -1, 1.5, NaN, Infinity])
    assert.throws(() => synthesisOutputTokenBudget(count, true), /Invalid/);
});

test('the budget always covers a maximal contract answer at scale 1', () => {
  // A story can fill at most min(3, articleCount) sides at the instructed cap; bullets need
  // both sides, so 2+ articles. At ~2 chars/token every story size must clear its own max.
  for (const count of [1, 2, 5, 10, 50]) {
    const worstCaseChars =
      Math.min(3, count) * SIDE_SUMMARY_MAX_CHARS + (count >= 2 ? 3 * 2 * 250 : 0) + 1000;
    assert.ok(synthesisOutputTokenBudget(count, true) * 2 > worstCaseChars);
  }
});

test('synthesizeStory passes the adaptive budget to the model', async () => {
  for (const [count, scale, expected] of [
    [2, undefined, 3600],
    [6, undefined, 4800],
    [6, 2, 9600],
  ] as const) {
    let request: any;
    await synthesizeStory(
      items(count),
      {
        async generateJson(req) {
          request = req;
          return { json: { sides: { left: 'פתיח', right: 'פתיח', center: '' }, differences: [] } };
        },
      },
      scale === undefined ? undefined : { budgetScale: scale },
    );
    assert.equal(request.maxOutputTokens, expected);
    assert.equal(request.frequencyPenalty, 0.2);
    assert.match(request.system, /Never enumerate long lists/);
  }
});
