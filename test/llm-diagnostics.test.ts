import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenRouterClient, LlmOutputError } from '../src/integrations/llm.ts';
const req = {
  label: 'Grouping',
  system: 's',
  input: {},
  schema: { type: 'OBJECT' },
  temperature: 0,
  maxOutputTokens: 200,
} as const;
test('structured-output route requires parameter support and retains safe model metadata', async () => {
  const old = globalThis.fetch;
  try {
    globalThis.fetch = async (_u, init) => {
      const b = JSON.parse(String(init?.body));
      assert.equal(b.provider.require_parameters, true);
      assert.deepEqual(b.reasoning, { effort: 'minimal' });
      assert.equal(b.model, 'openrouter/free');
      assert.equal(b.response_format.json_schema.strict, true);
      return new Response(
        JSON.stringify({
          model: 'selected/free',
          provider: 'example',
          usage: { cost: 0 },
          choices: [{ finish_reason: 'stop', message: { content: '{"assignments":[]}' } }],
        }),
      );
    };
    const r = await createOpenRouterClient('not-real', 'openrouter/free').generateJson(req);
    assert.equal(r.diagnostics?.model, 'selected/free');
    assert.equal(r.diagnostics?.finish_reason, 'stop');
    assert.equal(r.usage?.cost, 0);
  } finally {
    globalThis.fetch = old;
  }
});
test('every stage requests minimal reasoning effort so hidden tokens cannot eat the output cap', async () => {
  const old = globalThis.fetch;
  try {
    for (const label of ['Synthesis', 'Verification', 'Grouping', 'Reconciliation'] as const) {
      globalThis.fetch = async (_u, init) => {
        const b = JSON.parse(String(init?.body));
        assert.deepEqual(b.reasoning, { effort: 'minimal' });
        return new Response(
          JSON.stringify({
            model: 'selected/free',
            usage: { cost: 0 },
            choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
          }),
        );
      };
      await createOpenRouterClient('not-real', 'openrouter/free').generateJson({ ...req, label });
    }
  } finally {
    globalThis.fetch = old;
  }
});
test('the reasoning cap applies only at budgets whose quarter clears the 1024 provider minimum', async () => {
  const old = globalThis.fetch;
  try {
    for (const [budget, expected] of [
      [7800, { effort: 'minimal', max_tokens: 1950 }],
      [4096, { effort: 'minimal', max_tokens: 1024 }],
      [4095, { effort: 'minimal' }],
      [3900, { effort: 'minimal' }],
      [3, { effort: 'minimal' }],
    ] as const) {
      globalThis.fetch = async (_u, init) => {
        const b = JSON.parse(String(init?.body));
        assert.equal(b.max_tokens, budget);
        assert.deepEqual(b.reasoning, expected);
        return new Response(
          JSON.stringify({
            model: 'selected/free',
            usage: { cost: 0 },
            choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
          }),
        );
      };
      await createOpenRouterClient('not-real', 'openrouter/free').generateJson({
        ...req,
        maxOutputTokens: budget,
      });
    }
  } finally {
    globalThis.fetch = old;
  }
});
test('HTTP failures classify the provider error into fixed public labels, never raw body text', async () => {
  const old = globalThis.fetch;
  try {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['thinking.budget_tokens: Input should be greater than or equal to 1024', 'reasoning_budget'],
      ['frequency_penalty is not permitted with this configuration', 'sampling_parameter'],
      ['response_format: strict json_schema unsupported here', 'response_format'],
      ['unknown parameter in request', 'unsupported_parameter'],
      ['something entirely different went wrong', 'unclassified'],
    ];
    for (const [body, expectedReason] of cases) {
      globalThis.fetch = async () =>
        new Response(body, { status: 400, headers: { 'retry-after': '5' } });
      const failure = await createOpenRouterClient('not-real', 'openrouter/free')
        .generateJson(req)
        .then(
          () => {
            throw new Error('expected a rejection');
          },
          (error: unknown) => error,
        );
      assert.ok(failure instanceof LlmOutputError);
      assert.equal(failure.diagnostics?.http_status, 400);
      assert.equal(failure.diagnostics?.http_error_reason, expectedReason);
      assert.equal(failure.diagnostics?.content_chars, 0);
      assert.ok(!failure.message.includes(body));
      assert.ok(!JSON.stringify(failure.diagnostics).includes(body));
    }
  } finally {
    globalThis.fetch = old;
  }
});
test('malformed, empty and truncated outputs fail with metadata, never raw response text', async () => {
  const old = globalThis.fetch;
  try {
    for (const [text, finish, kind] of [
      ['**private raw content**', 'stop', 'Invalid JSON'],
      ['', 'stop', 'Empty'],
      ['{}', 'length', 'Truncated'],
    ]) {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            model: 'selected/free',
            usage: { cost: 0 },
            choices: [{ finish_reason: finish, message: { content: text } }],
          }),
        );
      await assert.rejects(
        createOpenRouterClient('not-real', 'openrouter/free').generateJson(req),
        (e) => {
          assert.ok(e instanceof LlmOutputError);
          assert.ok(e.message.startsWith(kind));
          assert.ok(!e.message.includes('private raw'));
          assert.equal(e.diagnostics?.model, 'selected/free');
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = old;
  }
});

test('flat grouping schema reaches transport with required article and target enums', async () => {
  const { groupingSchema } = await import('../src/domain/grouping.ts');
  const old = globalThis.fetch;
  try {
    globalThis.fetch = async (_u, init) => {
      const b = JSON.parse(String(init?.body));
      const row = b.response_format.json_schema.schema.properties.assignments.items;
      assert.deepEqual(row.required, ['article_id', 'target']);
      assert.deepEqual(row.properties.article_id.enum, ['a']);
      assert.deepEqual(row.properties.target.enum, ['s1', 'new:1']);
      assert.equal(row.oneOf, undefined);
      assert.equal(row.additionalProperties, false);
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '{"assignments":[{"article_id":"a","target":"s1"}]}' },
            },
          ],
        }),
      );
    };
    await createOpenRouterClient('not-real', 'openrouter/free').generateJson({
      ...req,
      schema: groupingSchema(['s1'], ['a']),
    });
  } finally {
    globalThis.fetch = old;
  }
});

test('HTTP errors retain bounded retry metadata without raw provider body', async () => {
  const old = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response('private provider body', { status: 429, headers: { 'retry-after': '60' } });
    await assert.rejects(createOpenRouterClient('not-real').generateJson(req), (e) => {
      assert.ok(e instanceof LlmOutputError);
      assert.equal(e.diagnostics?.http_status, 429);
      assert.equal(e.diagnostics?.retry_after, '60');
      assert.ok(!e.message.includes('private'));
      return true;
    });
  } finally {
    globalThis.fetch = old;
  }
});

test('auto router gets cost tier and allowlist as a plugin, only for auto and only when configured', async () => {
  const old = globalThis.fetch;
  const bodies: any[] = [];
  try {
    globalThis.fetch = async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          model: 'google/gemini-2.5-flash',
          provider: 'example',
          usage: { cost: 0.001 },
          choices: [{ finish_reason: 'stop', message: { content: '{"assignments":[]}' } }],
        }),
      );
    };
    await createOpenRouterClient('not-real', 'openrouter/auto', {
      costTier: 'low',
      allowedModels: ['google/gemini-2.5-flash', 'openai/gpt-4.1-mini'],
    }).generateJson(req);
    assert.deepEqual(bodies[0].plugins, [
      {
        id: 'auto-router',
        cost_tier: 'low',
        allowed_models: ['google/gemini-2.5-flash', 'openai/gpt-4.1-mini'],
      },
    ]);
    await createOpenRouterClient('not-real', 'openrouter/auto').generateJson(req);
    assert.equal('plugins' in bodies[1], false);
    // Steering never leaks onto a different router or a pinned model.
    await createOpenRouterClient('not-real', 'openrouter/free', { costTier: 'low' }).generateJson(
      req,
    );
    assert.equal('plugins' in bodies[2], false);
  } finally {
    globalThis.fetch = old;
  }
});

test('auto-router env parsing: unset stays off, values validate, models split cleanly', async () => {
  const { autoRouterOptionsFromEnv } = await import('../src/integrations/llm.ts');
  assert.equal(autoRouterOptionsFromEnv({}), undefined);
  assert.deepEqual(autoRouterOptionsFromEnv({ REALNEWS_AUTO_COST_TIER: 'low' }), {
    costTier: 'low',
    allowedModels: undefined,
  });
  assert.deepEqual(
    autoRouterOptionsFromEnv({ REALNEWS_AUTO_ALLOWED_MODELS: 'google/*, openai/gpt-4.1-mini ,' }),
    { costTier: undefined, allowedModels: ['google/*', 'openai/gpt-4.1-mini'] },
  );
  assert.throws(() => autoRouterOptionsFromEnv({ REALNEWS_AUTO_COST_TIER: 'cheap' }));
});
test('frequency penalty is sent only when requested, so structured short outputs stay exact', async () => {
  const old = globalThis.fetch;
  const bodies: any[] = [];
  try {
    globalThis.fetch = async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          usage: { cost: 0 },
          choices: [{ finish_reason: 'stop', message: { content: '{"assignments":[]}' } }],
        }),
      );
    };
    const client = createOpenRouterClient('not-real', 'openrouter/free');
    await client.generateJson({ ...req, frequencyPenalty: 0.2 });
    await client.generateJson(req);
    assert.equal(bodies[0].frequency_penalty, 0.2);
    assert.ok(!('frequency_penalty' in bodies[1]));
  } finally {
    globalThis.fetch = old;
  }
});
