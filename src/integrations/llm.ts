/**
 * The ONLY file that knows how to talk to a model provider.
 * Grouping, compaction, synthesis and verification all call `LlmClient.generateJson`.
 *
 * Contract:
 * - Every call is stateless: a fresh context made only of `system` + `input`. The caller
 *   owns all state (checkpoints) and never relies on provider-side conversation history.
 * - `schema` is a JSON schema in Gemini dialect (OBJECT/STRING). It is translated here.
 * - Returns parsed JSON. Callers validate it; the transport does not interpret content.
 * - On failure throw Error whose message contains `HTTP <status>` for HTTP errors
 *   (the pipeline stops calling after HTTP 429/503/403) and `Empty <label>` for no output.
 * - `usage` is optional provider-reported usage (tokens), recorded for review only.
 */
export interface LlmRequest {
  label: 'Synthesis' | 'Verification' | 'Grouping' | 'Reconciliation';
  system: string;
  input: unknown;
  schema: unknown;
  temperature: number;
  maxOutputTokens: number;
  /** Mild repetition penalty for long-form synthesis; omitted for structured short outputs. */
  frequencyPenalty?: number;
}
export interface LlmDiagnostics {
  requested_model: string;
  model?: string;
  provider?: string;
  finish_reason?: string;
  native_finish_reason?: string;
  usage?: Record<string, unknown>;
  content_chars: number;
  http_status?: number;
  http_error_reason?: string;
  retry_after?: string;
  cost_cap?: boolean;
}
export class LlmOutputError extends Error {
  diagnostics?: LlmDiagnostics;
  constructor(message: string, diagnostics?: LlmDiagnostics) {
    super(message);
    this.name = 'LlmOutputError';
    this.diagnostics = diagnostics;
  }
}
export interface LlmResponse {
  json: unknown;
  usage?: Record<string, unknown>;
  diagnostics?: LlmDiagnostics;
}
export interface LlmClient {
  generateJson(request: LlmRequest): Promise<LlmResponse>;
}

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_MODEL = 'openrouter/free';

/**
 * The other managed OpenRouter generation router, when the primary is one of
 * the two; an explicit model gets no automatic backup. Direction is set by
 * deployment: regular workflow runs pin auto with free as backup, local
 * default stays free with auto as backup.
 */
export function backupRouterModel(primary: string): string | undefined {
  if (primary === 'openrouter/free') return 'openrouter/auto';
  if (primary === 'openrouter/auto') return 'openrouter/free';
  return undefined;
}

/** Gemini dialect (OBJECT/STRING/ARRAY/BOOLEAN) -> JSON Schema types OpenRouter expects. */
function toJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    out[k] = k === 'type' && typeof v === 'string' ? v.toLowerCase() : toJsonSchema(v);
  }
  return out;
}

/** OpenRouter chat completions. No SDK: one fetch, structured JSON via response_format. */
export const AUTO_ROUTER_COST_TIERS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Per-request steering for openrouter/auto: cost policy and/or a model allowlist. */
export interface AutoRouterOptions {
  costTier?: string;
  allowedModels?: string[];
}

/** Parse and validate the auto-router env knobs; undefined leaves the request untouched. */
export function autoRouterOptionsFromEnv(
  env: Record<string, string | undefined>,
): AutoRouterOptions | undefined {
  const costTier = env.REALNEWS_AUTO_COST_TIER?.trim() || undefined;
  if (costTier && !(AUTO_ROUTER_COST_TIERS as readonly string[]).includes(costTier))
    throw new Error('Invalid REALNEWS_AUTO_COST_TIER: ' + costTier);
  const allowedModels = (env.REALNEWS_AUTO_ALLOWED_MODELS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!costTier && !allowedModels.length) return undefined;
  return { costTier, allowedModels: allowedModels.length ? allowedModels : undefined };
}

/**
 * Fixed-label classification of an HTTP error body for public diagnostics.
 * The raw provider error text stays private; only these labels may be logged.
 */
const HTTP_ERROR_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/reasoning|thinking|budget/i, 'reasoning_budget'],
  [/frequency_penalty|presence_penalty|penalty/i, 'sampling_parameter'],
  [/response_format|json_schema|json schema|structured output/i, 'response_format'],
  [/unsupported|not supported|unknown (parameter|field)|unrecognized/i, 'unsupported_parameter'],
];
export function httpErrorReason(errorBody: string): string {
  for (const [pattern, label] of HTTP_ERROR_REASONS) if (pattern.test(errorBody)) return label;
  return 'unclassified';
}

export function createOpenRouterClient(
  key: string,
  model = DEFAULT_MODEL,
  autoRouter?: AutoRouterOptions,
): LlmClient {
  const autoRouterPlugin =
    autoRouter && model.startsWith('openrouter/auto')
      ? {
          id: 'auto-router',
          ...(autoRouter.costTier ? { cost_tier: autoRouter.costTier } : {}),
          ...(autoRouter.allowedModels?.length ? { allowed_models: autoRouter.allowedModels } : {}),
        }
      : undefined;
  return {
    async generateJson(request) {
      const response = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          provider: { require_parameters: true },
          ...(autoRouterPlugin ? { plugins: [autoRouterPlugin] } : {}),
          temperature: request.temperature,
          max_tokens: request.maxOutputTokens,
          ...(request.frequencyPenalty !== undefined
            ? { frequency_penalty: request.frequencyPenalty }
            : {}),
          // Minimal reasoning effort everywhere: hidden reasoning tokens count
          // against max_tokens, and at default effort they repeatedly truncated
          // synthesis. A hard cap at a quarter of the budget applies only where
          // it clears provider minimums (some providers reject reasoning budgets
          // below 1024 tokens with HTTP 400); smaller budgets rely on minimal
          // effort alone. The cap scales with retry escalation because it
          // derives from the per-attempt budget.
          reasoning: {
            effort: 'minimal',
            ...(Math.floor(request.maxOutputTokens / 4) >= 1024
              ? { max_tokens: Math.floor(request.maxOutputTokens / 4) }
              : {}),
          },
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: JSON.stringify(request.input) },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: request.label,
              strict: true,
              schema: toJsonSchema(request.schema),
            },
          },
        }),
        signal: AbortSignal.timeout(90000),
      });
      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new LlmOutputError(`${request.label} HTTP ${response.status}`, {
          requested_model: model,
          content_chars: 0,
          http_status: response.status,
          http_error_reason: httpErrorReason(errorBody),
          retry_after: response.headers.get('retry-after')?.slice(0, 120),
        });
      }
      const responseBody = await response.json();
      const firstChoice = responseBody.choices?.[0];
      const text = firstChoice?.message?.content;
      const diagnostics: LlmDiagnostics = {
        requested_model: model,
        model: responseBody.model,
        provider: responseBody.provider,
        finish_reason: firstChoice?.finish_reason,
        native_finish_reason: firstChoice?.native_finish_reason,
        usage: responseBody.usage,
        content_chars: typeof text === 'string' ? text.length : 0,
      };
      if (firstChoice?.finish_reason === 'length')
        throw new LlmOutputError(`Truncated ${request.label}: output token limit`, diagnostics);
      if (!text || typeof text !== 'string')
        throw new LlmOutputError(`Empty ${request.label}`, diagnostics);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new LlmOutputError(`Invalid JSON ${request.label}`, diagnostics);
      }
      return { json, usage: responseBody.usage, diagnostics };
    },
  };
}

/** Provider selection. Returns undefined when no provider is configured (feature stays off). */
export function createLlmClient(env: Record<string, string | undefined>): LlmClient | undefined {
  return env.OPENROUTER_API_KEY
    ? createOpenRouterClient(
        env.OPENROUTER_API_KEY,
        env.OPENROUTER_MODEL,
        autoRouterOptionsFromEnv(env),
      )
    : undefined;
}

export function asClient(c: LlmClient | string): LlmClient {
  return typeof c === 'string' ? createOpenRouterClient(c) : c;
}
