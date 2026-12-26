# Default decision stages

Grouping and enabled-summary verification use Decisions by default. Per-side synthesis still uses its separate generation client. The Decisions adapter can be tested offline with `npm test`.

## Configuration and activation boundary

The pipeline always uses decision grouping, and uses decision verification whenever synthesis runs. The legacy grouping input and publication-enable variable are no longer consulted. Structural publication checks, invalid-summary removal and partial-edition checks remain intact.

The default primary is `perplexity/pplx-decider-v1.3:free` for grouping and verification. The provisional threshold is 0.80 for grouping and every verification check. This is not calibrated on Hebrew news and is not an 80% end-to-end accuracy guarantee.

The sole default backup is `typesafe/jev-1.14`; `liquid/d1.1` was retired and is no longer requested. The chain advances on HTTP 408, 429, 500, 502, 503 and 504, and on a narrowly recognized model/no-endpoint HTTP 404 for the requested route. It does not advance on a generic 404, other client errors, malformed answers, or a valid negative or uncertain verdict. Transport failures without an HTTP response fail closed because completion and billing are unknown. Route attempts continue to use the existing stage call caps.

Running the pipeline requires:

- `OPENROUTER_API_KEY`, server-side, as before.
- `REALNEWS_DECISION_MODEL` may explicitly override the selected Perplexity model with a compatible Decisions catalog model. An empty value or `openrouter/auto` is rejected; fallback follows only the approved configured order and trigger rules.
- `REALNEWS_DECISION_THRESHOLD` can override the selected 0.80 threshold. Missing or empty configuration uses 0.80. An override must be greater than 0.5 and less than 1. No threshold has been calibrated for Hebrew news in this PR.

`openrouter/auto` remains unsupported for Decisions and is rejected locally. Decisions use the documented `POST https://openrouter.ai/api/v1/decisions` endpoint with the same typed request contract.

The adapter validates every required answer type and finite probability. The public workflow log records the stage, requested model, HTTP status (if known), and a fixed reason for failed or blocked routing. It never logs raw provider errors, evidence, or model answers. Failed or unsettled requests have unknown cost unless usage was returned.

Ordinary Actions runs share the existing $0.50 reported-cost guard across generation and Decisions. It blocks the next paid Decisions request after reported spend reaches the limit; it is not a reservation or a hard invoice cap. Free Decisions still run after the guard trips. Paid Decisions do not run without `REALNEWS_RUN_BUDGET_USD`, including in the `free_test` workflow mode. No new funding or billing settings are involved.

## Grouping behavior

Code maintains stable article IDs and groups in the existing source round-robin order. The first unique article starts a singleton without inference. For each later article, a single request asks separate same-event questions against every member of every valid existing group. Grouping still sees title, publication time and at most 280 lead characters per article; lead truncation is explicitly marked. Publication time is not event time.

An article joins only if every member of exactly one group passes the configured threshold. No matching group, uncertain answers or multiple matching groups leave it as a separate valid story. The algorithm does not turn pairwise links into connected components: A-B and B-C acceptance cannot override an A-C rejection. Grouping remains order-sensitive, as discussed before implementation.

An unresolved transport, contract, size or spend failure leaves the affected article as an internal standalone story marked unvalidated, which the existing publication policy omits from the edition. This differs from valid low-confidence answers, which remain separate published-eligible stories. A call-cap stop also holds remaining articles back. Existing valid groups remain available to the existing partial-publication policy. There is no lexical merge fallback and no new policy hiding coverage percentages.

There are at most N-1 grouping requests for N unique articles. The number of pair questions can be N(N-1)/2. This is a different cost/runtime shape from the old batch assignment call. `REALNEWS_GROUPING_MAX_CALLS` still caps grouping requests, not pair questions. The existing default cap can therefore stop a larger edition before all articles are assigned. No larger cap is silently granted here.

A conservative 60,000-byte request envelope rejects oversized evidence without truncating it further. This is an application safety bound, not the provider's tokenizer or advertised context guarantee. Larger feeds may remain partial. Candidate retrieval or a new batch algorithm would be a separate design decision.

## Verification behavior

Synthesis remains generative. Decision verification asks named checks for same event, source support, side attribution, negation, uncertainty, quantities and readable Hebrew. Every check must pass. The existing deterministic citation/side and number-presence validation runs before inference and remains active; it is not complete semantic or numeric verification.

Reasons such as `decision_check_not_accepted:uncertainty` are application-owned check labels, not generated explanations of a specific factual error. A low probability is lack of acceptance, not proof the text is wrong. Verification sees the existing maximum of 4,000 evidence characters per article with the existing truncation flags, not necessarily full articles.

The summary cache key includes decision model, threshold and policy version. Old LLM-verified cache entries and differently configured decision policies cannot bypass this verifier. Accepted summaries remain cached within the matching policy. Only retryable synthesis errors can trigger another generation round. An unavailable verifier does not regenerate its draft, and unverified prose is omitted. The per-run synthesis/verification call cap remains in place; each physical fallback attempt also consumes the shared synthesis/verification cap, regardless of predicate count. Exhausting that cap stops before contacting the next provider.

## Evidence and next gate

Offline tests cover transport/contract shape, malformed answers, no-network size rejection, unique membership, ambiguity, transitive-chain prevention, uncertainty, failure/call caps, cache isolation and the synthesis-to-decision-verifier handoff. Mocks test control flow, not semantic model quality or real-provider compatibility.

Before a real-provider evaluation: confirm account access and remaining funded allocation, label independent Hebrew news cases, evaluate without publishing, calibrate the threshold, and measure billed input and latency. Existing provider-attempt caps remain unchanged. Include same topic/different event, later coverage of one event, missing event times, conflicting places, altered quantities, reversed negation, allegation changed to fact, cross-side claims, valid paraphrases and embedded adversarial instructions. Include true positives so a verifier that rejects everything cannot pass. Repeat option/article order where relevant. No such provider evaluation was run for this PR.

## Sources

- https://openrouter.ai/docs/api/api-reference/decisions/submit-a-decisions-request (v1 endpoint and alpha request compatibility)

- https://openrouter.ai/api/v1/models?output_modalities=decisions
- https://openrouter.ai/api/v1/models?q=openrouter%2Fauto&output_modalities=all
- https://openrouter.ai/docs/guides/routing/routers/auto-router
- https://openrouter.ai/docs/guides/community/jev-tutorial
- https://openrouter.ai/docs/guides/community/typesafe-sdk
- https://docs.typesafe.ai/models
- https://docs.typesafe.ai/model-jaggedness
- https://docs.typesafe.ai/cookbooks/verify_llm_outputs.md

Jev 1.14 was listed at $0.042 per million input tokens with free output when this route was checked. This is not free inference or a quote per edition. TypeSafe direct and OpenRouter advertise different context defaults; do not combine deployment-specific limits. Availability in the public catalog does not establish this account's key access, credit balance or permission to spend.
