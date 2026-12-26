import { LlmOutputError, type LlmDiagnostics } from '../integrations/llm.ts';

export interface DecisionQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
}
export interface DecisionRequest {
  label: 'Grouping' | 'Verification';
  state: unknown;
  questions: Record<string, DecisionQuestion>;
}
export interface DecisionResponse {
  answers: Record<string, number>;
  usage?: Record<string, unknown>;
  diagnostics: LlmDiagnostics;
}
export interface DecisionClient {
  decide(request: DecisionRequest): Promise<DecisionResponse>;
}
export const DECISION_REQUEST_BYTES = 60_000;
const DECISION_TIMEOUT_MS = 90_000;
const DECISIONS_URL = 'https://openrouter.ai/api/v1/decisions';

export type DecisionErrorReason =
  | 'model_no_endpoint'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'http_client'
  | 'unexpected_http_status'
  | 'invalid_response'
  | 'transport_error'
  | 'invalid_request'
  | 'cost_cap'
  | 'cost_budget_not_configured';

export class DecisionRequestError extends LlmOutputError {
  readonly reason: DecisionErrorReason;
  constructor(message: string, reason: DecisionErrorReason, diagnostics: LlmDiagnostics) {
    super(message, diagnostics);
    this.reason = reason;
  }
}

const UNAVAILABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function decisionHttpReason(
  status: number,
  model: string,
  body: { error?: unknown; code?: unknown; message?: unknown } | undefined,
): DecisionErrorReason {
  if (status === 404) {
    // The Decisions API has used a top-level error; standard OpenRouter errors are nested.
    // Accept only a known routing message for the requested model, never a generic 404.
    const error = (body?.error ?? body) as { code?: unknown; message?: unknown } | undefined;
    const message = typeof error?.message === 'string' ? error.message.trim() : '';
    if (
      error?.code === 404 &&
      (message === `No endpoints found for ${model}.` ||
        message === `No endpoints found for ${model}`)
    )
      return 'model_no_endpoint';
  }
  if (status === 429) return 'rate_limited';
  if (UNAVAILABLE_HTTP_STATUSES.has(status)) return 'provider_unavailable';
  if (status >= 400 && status < 500) return 'http_client';
  return 'unexpected_http_status';
}

/** Do not put payloads, returned identifiers, answers, or raw errors in public Actions logs. */
export function logDecisionClient(
  client: DecisionClient,
  model: string,
  write: (event: {
    stage: DecisionRequest['label'];
    requested_route: string;
    status: number | null;
    error_reason: DecisionErrorReason | 'none' | 'unknown';
  }) => void,
): DecisionClient {
  const requested_route = /^[a-z0-9_.:-]+\/[a-z0-9_.:-]+$/i.test(model) ? model : 'invalid_route';
  return {
    async decide(request) {
      try {
        const result = await client.decide(request);
        write({
          stage: request.label,
          requested_route,
          status: result.diagnostics.http_status ?? null,
          error_reason: 'none',
        });
        return result;
      } catch (error) {
        write({
          stage: request.label,
          requested_route,
          status:
            error instanceof DecisionRequestError ? (error.diagnostics?.http_status ?? null) : null,
          error_reason: error instanceof DecisionRequestError ? error.reason : 'unknown',
        });
        throw error;
      }
    },
  };
}

export function validateProbability(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
    throw new Error('Invalid decision probability');
  return value;
}

export function validateDecisionThreshold(value: number): number {
  if (!Number.isFinite(value) || value <= 0.5 || value >= 1)
    throw new Error('Decision threshold must be greater than 0.5 and less than 1');
  return value;
}

export function decisionBody(model: string, request: DecisionRequest): string {
  if (!model.trim() || model === 'openrouter/auto')
    throw new Error('An explicit Decisions model is required; openrouter/auto is unsupported');
  if (!Object.keys(request.questions).length) throw new Error('No decision questions');
  const body = JSON.stringify({ model, state: request.state, questions: request.questions });
  if (Buffer.byteLength(body) > DECISION_REQUEST_BYTES)
    throw new Error('Decision request exceeds conservative byte limit; evidence was not truncated');
  return body;
}

export function createDecisionClient(
  key: string,
  model: string,
  transport: typeof fetch = fetch,
): DecisionClient {
  decisionBody(model, {
    label: 'Grouping',
    state: {},
    questions: { check: { type: 'noul', instructions: 'Validate configuration' } },
  });
  return {
    async decide(request) {
      const diagnostics: LlmDiagnostics = { requested_model: model, content_chars: 0 };
      let body: string;
      try {
        body = decisionBody(model, request);
      } catch (error) {
        throw new DecisionRequestError((error as Error).message, 'invalid_request', diagnostics);
      }
      let response: Response;
      try {
        response = await transport(DECISIONS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body,
          signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
        });
      } catch {
        // Billing and completion are unknown without a response, so do not fail over.
        throw new DecisionRequestError(
          `${request.label} decision fetch failed`,
          'transport_error',
          diagnostics,
        );
      }
      diagnostics.http_status = response.status;
      const result = await response.json().catch(() => undefined);
      diagnostics.usage = result?.usage;
      if (!response.ok) {
        const reason = decisionHttpReason(response.status, model, result);
        diagnostics.http_error_reason = reason;
        throw new DecisionRequestError(
          `${request.label} HTTP ${response.status}`,
          reason,
          diagnostics,
        );
      }
      if (!result || typeof result !== 'object')
        throw new DecisionRequestError(
          'Invalid decision JSON response',
          'invalid_response',
          diagnostics,
        );
      diagnostics.model = result.model;
      diagnostics.provider = result.provider;
      const answers: Record<string, number> = {};
      for (const id of Object.keys(request.questions)) {
        const answer = result.answers?.[id];
        if (answer?.type !== 'noul')
          throw new DecisionRequestError(
            'Missing or wrong decision answer type',
            'invalid_response',
            diagnostics,
          );
        try {
          answers[id] = validateProbability(answer.noul);
        } catch {
          throw new DecisionRequestError(
            'Invalid decision probability',
            'invalid_response',
            diagnostics,
          );
        }
      }
      return { answers, usage: result.usage, diagnostics };
    },
  };
}
