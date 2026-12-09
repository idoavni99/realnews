import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summaryErrorClass } from '../src/application/summary-runner.ts';
import { failedChecks } from '../src/domain/comparison-diagnostics.ts';

test('post-generation failures get fixed sub-class labels', () => {
  const cases: [string, string][] = [
    ['Unsupported number in synthesis', 'summary_unsupported_number'],
    ['Invalid prose summary text', 'summary_length'],
    ['Invalid synthesis citation', 'summary_attribution'],
    ['Absent side', 'summary_attribution'],
    ['Invalid side membership', 'summary_attribution'],
    ['Invalid prose summary shape', 'summary_shape'],
    ['Unexpected synthesis field', 'summary_shape'],
    [
      'Decision request exceeds conservative byte limit; evidence was not truncated',
      'verifier_request_too_large',
    ],
    ['Invalid decision probability', 'verifier_error'],
    ['Verification rejected summary', 'verification_rejected'],
    ['Truncated Synthesis: output token limit', 'output_limit'],
    ['Synthesis HTTP 400', 'http_400'],
    ['something new', 'generation_or_verification_error'],
  ];
  for (const [message, label] of cases) assert.equal(summaryErrorClass(message), label, message);
});

test('failed check names come from fixed labels only', () => {
  const verdicts = [
    {
      id: 'summary',
      supported: false,
      reasons: ['decision_check_not_accepted:same_event', 'free text'],
    },
  ];
  assert.deepEqual(failedChecks(verdicts, 'summary'), ['same_event', 'unknown']);
});
