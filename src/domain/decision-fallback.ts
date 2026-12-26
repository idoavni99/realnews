import { LlmOutputError, type LlmClient } from '../integrations/llm.ts';
import { DecisionRequestError, type DecisionClient } from './decisions.ts';

const UNAVAILABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export function canFailOver(error: unknown): boolean {
  return (
    error instanceof LlmOutputError &&
    (UNAVAILABLE_HTTP_STATUSES.has(error.diagnostics?.http_status ?? 0) ||
      error.diagnostics?.cost_cap === true)
  );
}

/** Per-run spend counter. Only provider-reported cost accumulates; missing records are NOT zero cost. */
export function costBudget(limitUsd: number) {
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) throw new Error('Invalid run cost budget');
  let spent = 0;
  return {
    limit_usd: limitUsd,
    spent: () => spent,
    record(usage?: Record<string, unknown>) {
      const cost = usage?.cost;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) spent += cost;
    },
    exhausted: () => spent >= limitUsd,
  };
}

/** Stops a route once the shared run cost budget is spent, so fallback chains fail over to cheaper routes. */
export function costCapLlm(client: LlmClient, budget: ReturnType<typeof costBudget>): LlmClient {
  return {
    async generateJson(request) {
      if (budget.exhausted())
        throw new LlmOutputError(`${request.label} run cost cap reached`, {
          requested_model: 'run-cost-cap',
          content_chars: 0,
          cost_cap: true,
        });
      try {
        const response = await client.generateJson(request);
        budget.record(response.usage);
        return response;
      } catch (error) {
        if (error instanceof LlmOutputError) budget.record(error.diagnostics?.usage);
        throw error;
      }
    },
  };
}

/** The free Decisions route remains available even when the shared paid budget stops Jev. */
export function costCapDecision(
  client: DecisionClient,
  model: string,
  budget?: ReturnType<typeof costBudget>,
): DecisionClient {
  const paid = !model.endsWith(':free');
  return {
    async decide(request) {
      if (paid && (!budget || budget.exhausted()))
        throw new DecisionRequestError(
          budget
            ? `${request.label} run cost cap reached`
            : `${request.label} paid decision cost budget not configured`,
          budget ? 'cost_cap' : 'cost_budget_not_configured',
          { requested_model: model, content_chars: 0, cost_cap: true },
        );
      try {
        const response = await client.decide(request);
        budget?.record(response.usage);
        return response;
      } catch (error) {
        if (error instanceof LlmOutputError) budget?.record(error.diagnostics?.usage);
        throw error;
      }
    },
  };
}

export function requestBudget(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid provider-attempt budget');
  let attempts = 0;
  return () => {
    if (attempts >= limit) throw new Error('Provider-attempt budget exhausted');
    attempts++;
  };
}

export function budgetedLlm(client: LlmClient, consume: () => void): LlmClient {
  return {
    async generateJson(request) {
      consume();
      return client.generateJson(request);
    },
  };
}

/** Each physical generation attempt is separately audited by its wrapped client and consumes the shared cap. */
export function generationFallback(clients: LlmClient[], consume: () => void): LlmClient {
  if (!clients.length) throw new Error('No generation providers configured');
  return {
    async generateJson(request) {
      for (const [index, client] of clients.entries()) {
        consume();
        try {
          return await client.generateJson(request);
        } catch (error) {
          if (index === clients.length - 1 || !canFailOver(error)) throw error;
        }
      }
      throw new Error('No generation result');
    },
  };
}

export function decisionFallback(
  clients: DecisionClient[],
  budgets: Record<'Grouping' | 'Verification', () => void>,
): DecisionClient {
  if (!clients.length) throw new Error('No decision providers configured');
  return {
    async decide(request) {
      for (const [index, client] of clients.entries()) {
        budgets[request.label]();
        try {
          return await client.decide(request);
        } catch (error) {
          const noEndpoint =
            error instanceof DecisionRequestError &&
            error.diagnostics?.http_status === 404 &&
            error.reason === 'model_no_endpoint';
          if (index === clients.length - 1 || (!noEndpoint && !canFailOver(error))) throw error;
        }
      }
      throw new Error('No decision result');
    },
  };
}
