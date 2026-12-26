import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decisionFallback,
  requestBudget,
  budgetedLlm,
  costBudget,
  costCapLlm,
  costCapDecision,
  canFailOver,
  generationFallback,
} from '../src/domain/decision-fallback.ts';
import { LlmOutputError, type LlmClient } from '../src/integrations/llm.ts';
import {
  createDecisionClient,
  logDecisionClient,
  type DecisionClient,
} from '../src/domain/decisions.ts';
import {
  SELECTED_DECISION_MODEL,
  SELECTED_FALLBACK_MODELS,
} from '../src/domain/decision-policy.ts';

const request = {
  label: 'Grouping' as const,
  state: {},
  questions: { same: { type: 'noul' as const, instructions: 'Same?' } },
};
const fail = (status: number): DecisionClient => ({
  async decide() {
    throw new LlmOutputError('HTTP ' + status, {
      requested_model: 'mock',
      http_status: status,
      content_chars: 0,
    });
  },
});
const answer = (value: number): DecisionClient => ({
  async decide() {
    return { answers: { same: value }, diagnostics: { requested_model: 'mock', content_chars: 0 } };
  },
});
const budgets = () => ({ Grouping: requestBudget(30), Verification: requestBudget(60) });

test('approved Perplexity-Jev order advances on unavailable/rate-limited HTTP only', async () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    const order: string[] = [];
    const wrap = (name: string, client: DecisionClient): DecisionClient => ({
      decide(request) {
        order.push(name);
        return client.decide(request);
      },
    });
    const client = decisionFallback(
      [wrap('Perplexity', fail(status)), wrap('Jev', answer(0.99))],
      budgets(),
    );
    assert.equal((await client.decide(request)).answers.same, 0.99);
    assert.deepEqual(order, ['Perplexity', 'Jev']);
  }
});

test('valid no and uncertainty are terminal, never shopping for a better opinion', async () => {
  for (const value of [0, 0.1, 0.5, 0.89]) {
    let later = 0;
    const client = decisionFallback(
      [
        answer(value),
        {
          async decide() {
            later++;
            throw new Error('must not call');
          },
        },
      ],
      budgets(),
    );
    assert.equal((await client.decide(request)).answers.same, value);
    assert.equal(later, 0);
  }
});

test('invalid requests, authentication, credits, content filtering and malformed answers do not fail over', async () => {
  for (const status of [400, 401, 402, 403, 404, 413, 422]) {
    let later = 0;
    const client = decisionFallback(
      [
        fail(status),
        {
          async decide() {
            later++;
            return answer(1).decide(request);
          },
        },
      ],
      budgets(),
    );
    await assert.rejects(() => client.decide(request));
    assert.equal(later, 0);
  }
  for (const error of [
    new Error('Invalid decision probability'),
    new Error('Size exceeded'),
    new TypeError('fetch failed'),
    new DOMException('timeout', 'TimeoutError'),
  ]) {
    let later = 0;
    const client = decisionFallback(
      [
        {
          async decide() {
            throw error;
          },
        },
        {
          async decide() {
            later++;
            return answer(1).decide(request);
          },
        },
      ],
      budgets(),
    );
    await assert.rejects(() => client.decide(request));
    assert.equal(later, 0);
  }
});

test('every fallback attempt consumes budget, cap stops before next provider and remains exhausted across articles', async () => {
  let calls = 0;
  const counter: DecisionClient = {
    async decide() {
      calls++;
      return fail(429).decide(request);
    },
  };
  const client = decisionFallback([counter, counter, counter], {
    Grouping: requestBudget(2),
    Verification: requestBudget(60),
  });
  await assert.rejects(() => client.decide(request), /budget exhausted/);
  assert.equal(calls, 2);
  await assert.rejects(() => client.decide(request), /budget exhausted/);
  assert.equal(calls, 2);
});

test('synthesis and verification share physical attempt cap including failed fallback attempts', async () => {
  const consume = requestBudget(3);
  let synthesis = 0;
  const llm = budgetedLlm(
    {
      async generateJson() {
        synthesis++;
        return { json: {} };
      },
    },
    consume,
  );
  const client = decisionFallback([fail(429), answer(0.99)], {
    Grouping: requestBudget(30),
    Verification: consume,
  });
  const synthesisRequest = {
    label: 'Synthesis' as const,
    system: '',
    input: {},
    schema: {},
    temperature: 0,
    maxOutputTokens: 1,
  };
  await llm.generateJson(synthesisRequest);
  await client.decide({ ...request, label: 'Verification' });
  await assert.rejects(() => llm.generateJson(synthesisRequest), /budget exhausted/);
  assert.equal(synthesis, 1);
});

const llmRequest = {
  label: 'Synthesis' as const,
  system: '',
  input: {},
  schema: {},
  temperature: 0,
  maxOutputTokens: 1,
};

test('cost budget validates its limit and accumulates only reported cost', () => {
  for (const bad of [0, -1, NaN, Infinity]) assert.throws(() => costBudget(bad), /Invalid/);
  const budget = costBudget(0.5);
  budget.record(undefined);
  budget.record({});
  assert.equal(budget.spent(), 0);
  budget.record({ cost: 0.2 });
  assert.equal(budget.spent(), 0.2);
  assert.equal(budget.exhausted(), false);
  budget.record({ cost: 0.3 });
  assert.equal(budget.exhausted(), true);
});

test('cost cap blocks the paid route at the budget and fails over to the free route', async () => {
  const budget = costBudget(0.5);
  let paidCalls = 0;
  const paid: LlmClient = {
    async generateJson() {
      paidCalls++;
      return { json: { route: 'paid' }, usage: { cost: 0.3 } };
    },
  };
  const free: LlmClient = {
    async generateJson() {
      return { json: { route: 'free' }, usage: { cost: 0 } };
    },
  };
  const client = generationFallback([costCapLlm(paid, budget), free], () => {});
  assert.deepEqual((await client.generateJson(llmRequest)).json, { route: 'paid' });
  // The cap blocks the next call once the limit is reached, so overshoot is at most one call.
  assert.deepEqual((await client.generateJson(llmRequest)).json, { route: 'paid' });
  assert.equal(paidCalls, 2);
  assert.deepEqual((await client.generateJson(llmRequest)).json, { route: 'free' });
  assert.equal(paidCalls, 2);
  assert.equal(budget.spent(), 0.6);
});

test('cost-cap errors are fail-overable and failed paid calls still record cost', async () => {
  const budget = costBudget(0.5);
  const paid: LlmClient = {
    async generateJson() {
      throw new LlmOutputError('Synthesis HTTP 503', {
        requested_model: 'mock',
        content_chars: 0,
        http_status: 503,
        usage: { cost: 0.6 },
      });
    },
  };
  const capped = costCapLlm(paid, budget);
  await assert.rejects(() => capped.generateJson(llmRequest), /HTTP 503/);
  assert.equal(budget.spent(), 0.6);
  const blocked = await capped.generateJson(llmRequest).catch((e) => e);
  assert.ok(blocked instanceof LlmOutputError);
  assert.match(blocked.message, /cost cap/);
  assert.equal(blocked.diagnostics?.cost_cap, true);
  assert.equal(canFailOver(blocked), true);
});

const primaryModel = SELECTED_DECISION_MODEL;
const [backupModel] = SELECTED_FALLBACK_MODELS;

function noEndpoints(model: string) {
  return { code: 404, message: `No endpoints found for ${model}.` };
}

test('only a recognized model 404 advances to Jev, and public logs are limited to fixed fields', async () => {
  const privateDetail = 'never logged provider text or request state';
  for (const [status, body, expectedReason, fallsThrough] of [
    [
      404,
      { ...noEndpoints(primaryModel), metadata: { raw: privateDetail } },
      'model_no_endpoint',
      true,
    ],
    [404, { error: noEndpoints(primaryModel) }, 'model_no_endpoint', true],
    [404, { error: { code: 404, message: privateDetail } }, 'http_client', false],
    [404, { error: noEndpoints(backupModel) }, 'http_client', false],
    [404, '<title>Not Found</title>', 'http_client', false],
    [403, { error: noEndpoints(primaryModel) }, 'http_client', false],
  ] as const) {
    const order: string[] = [];
    const logs: unknown[] = [];
    const transport: typeof fetch = async (url, options) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/decisions');
      const { model } = JSON.parse(options!.body as string);
      order.push(model);
      if (model === primaryModel)
        return typeof body === 'string'
          ? new Response(body, { status })
          : Response.json(body, { status });
      return Response.json({
        model: privateDetail,
        answers: { same: { type: 'noul', noul: 0.95 } },
      });
    };
    const client = decisionFallback(
      [primaryModel, backupModel].map((model) =>
        logDecisionClient(createDecisionClient('mock', model, transport), model, (event) =>
          logs.push(event),
        ),
      ),
      budgets(),
    );
    const decision = client.decide({ ...request, state: privateDetail });
    if (fallsThrough) assert.equal((await decision).answers.same, 0.95);
    else await assert.rejects(decision, new RegExp(`HTTP ${status}`));
    assert.deepEqual(order, fallsThrough ? [primaryModel, backupModel] : [primaryModel]);
    assert.deepEqual(logs, [
      { stage: 'Grouping', requested_route: primaryModel, status, error_reason: expectedReason },
      ...(fallsThrough
        ? [{ stage: 'Grouping', requested_route: backupModel, status: 200, error_reason: 'none' }]
        : []),
    ]);
    assert.doesNotMatch(JSON.stringify(logs), /never logged/);
  }
});

test('reported spend is shared in both directions and stops paid Decisions, not free Decisions', async () => {
  const budget = costBudget(0.5);
  let paid = 0;
  const llm = costCapLlm(
    {
      async generateJson() {
        return { json: {}, usage: { cost: 0.3 } };
      },
    },
    budget,
  );
  const paidDecisions = costCapDecision(
    createDecisionClient('mock', backupModel, async () => {
      paid++;
      return Response.json({ usage: { cost: 0.2 }, answers: { same: { type: 'noul', noul: 1 } } });
    }),
    backupModel,
    budget,
  );
  await llm.generateJson(llmRequest);
  await paidDecisions.decide(request);
  assert.equal(budget.spent(), 0.5);
  await assert.rejects(() => llm.generateJson(llmRequest), /cost cap/);
  await assert.rejects(
    () => paidDecisions.decide({ ...request, label: 'Verification' }),
    /cost cap/,
  );
  assert.equal(paid, 1);
  assert.equal(
    (await costCapDecision(answer(0.99), primaryModel, budget).decide(request)).answers.same,
    0.99,
  );
});

test('failed Decisions record reported usage, but missing budget blocks paid fallback before network', async () => {
  const budget = costBudget(0.5);
  let paid = 0;
  const backup = createDecisionClient('mock', backupModel, async () => {
    paid++;
    return Response.json(
      { usage: { cost: 0.5 }, error: { code: 503, message: 'private' } },
      { status: 503 },
    );
  });
  await assert.rejects(costCapDecision(backup, backupModel, budget).decide(request), /HTTP 503/);
  assert.equal(budget.spent(), 0.5);
  const freeOnly = decisionFallback(
    [costCapDecision(fail(429), primaryModel), costCapDecision(backup, backupModel)],
    budgets(),
  );
  await assert.rejects(freeOnly.decide(request), /cost budget not configured/);
  assert.equal(paid, 1);
});
