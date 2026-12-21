import { saveRequestUsage, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { recordApiKeyUsage } from "@/lib/db/repos/apiKeyUsageRepo.js";
import { recordUsage } from "@/lib/observ/metrics.js";
import { COLORS } from "../../utils/stream.js";
import { canonicalizeUsage, isPromptUsageAuthoritative } from "../../utils/usageTracking.js";
import { estimatePromptTokens, observePrompt } from "open-sse/rtk/tokenProfile.js";

const OPTIONAL_PARAMS = [
  "temperature", "top_p", "top_k",
  "max_tokens", "max_completion_tokens",
  "thinking", "reasoning", "enable_thinking",
  "presence_penalty", "frequency_penalty",
  "seed", "stop", "tools", "tool_choice",
  "response_format", "prediction", "store", "metadata",
  "n", "logprobs", "top_logprobs", "logit_bias",
  "user", "parallel_tool_calls"
];

export function extractRequestConfig(body, stream) {
  const config = { messages: body.messages || [], model: body.model, stream };
  for (const param of OPTIONAL_PARAMS) {
    if (body[param] !== undefined) config[param] = body[param];
  }
  return config;
}

export function extractUsageFromResponse(responseBody) {
  if (!responseBody || typeof responseBody !== "object") return null;

  // Claude / Responses API format (input_tokens / output_tokens)
  if (responseBody.usage?.input_tokens !== undefined) {
    const u = responseBody.usage;
    return {
      prompt_tokens: u.input_tokens || 0,
      completion_tokens: u.output_tokens || 0,
      cache_read_input_tokens: u.cache_read_input_tokens,
      cache_creation_input_tokens: u.cache_creation_input_tokens,
      cached_tokens: u.input_tokens_details?.cached_tokens ?? u.cached_tokens
    };
  }

  // OpenAI format
  if (responseBody.usage?.prompt_tokens !== undefined) {
    return {
      prompt_tokens: responseBody.usage.prompt_tokens || 0,
      completion_tokens: responseBody.usage.completion_tokens || 0,
      cached_tokens: responseBody.usage.prompt_tokens_details?.cached_tokens,
      reasoning_tokens: responseBody.usage.completion_tokens_details?.reasoning_tokens
    };
  }

  // Gemini / Antigravity format
  // Antigravity wraps usageMetadata inside response:
  //   { response: { candidates: [...], usageMetadata: {...} } }
  // Without the unwrap, non-stream Antigravity requests land as 0/0 in
  // requestDetails (and disappear from Recent Requests which filters
  // zero-token rows). Streaming path already unwraps this in
  // usageTracking.js; non-stream route uses a different function.
  const usageMeta = responseBody.usageMetadata || responseBody.response?.usageMetadata;
  if (usageMeta && typeof usageMeta === "object") {
    const thoughts = usageMeta.thoughtsTokenCount || 0;
    const candidates = usageMeta.candidatesTokenCount || 0;
    // Derive candidates from total when upstream omits it
    let completion = candidates;
    const total = usageMeta.totalTokenCount || 0;
    const prompt = usageMeta.promptTokenCount || 0;
    if (completion === 0 && total > 0) {
      completion = Math.max(0, total - prompt - thoughts);
    }
    return {
      prompt_tokens: prompt,
      // Fold thoughts into completion so saveUsageStats (which only reads
      // prompt/completion) doesn't drop reasoning-heavy AG responses as 0 out.
      completion_tokens: completion + thoughts,
      cached_tokens: usageMeta.cachedContentTokenCount || 0,
      reasoning_tokens: thoughts
    };
  }

  // Ollama format: prompt_eval_count/eval_count at top level (not nested under usage).
  // prompt_eval_cached_count is a cache-read subset of prompt_eval_count (cache-INCLUSIVE).
  if (responseBody.done === true &&
      (responseBody.prompt_eval_count !== undefined || responseBody.eval_count !== undefined)) {
    const prompt = responseBody.prompt_eval_count || 0;
    const completion = responseBody.eval_count || 0;
    const cached = responseBody.prompt_eval_cached_count || 0;
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      cached_tokens: cached
    };
  }

  return null;
}

export function buildRequestDetail(base, overrides = {}) {
  return {
    provider: base.provider || "unknown",
    model: base.model || "unknown",
    connectionId: base.connectionId || undefined,
    apiKey: base.apiKey || null,
    apiKeyName: base.apiKeyName || null,
    timestamp: new Date().toISOString(),
    latency: base.latency || { ttft: 0, total: 0 },
    tokens: base.tokens || { prompt_tokens: 0, completion_tokens: 0 },
    request: base.request,
    providerRequest: base.providerRequest || null,
    providerResponse: base.providerResponse || null,
    response: base.response || {},
    pxpipe: base.pxpipe || undefined,
    status: base.status || "success",
    ...overrides
  };
}

export function saveUsageStats({ provider, model, tokens, requestBody, connectionId, apiKey, apiKeyInfo, endpoint, latency, status = 200, label = "USAGE" }) {
  if (!tokens || typeof tokens !== "object") return;

  const inTokens = tokens.input_tokens ?? tokens.prompt_tokens ?? 0;
  const outTokens = tokens.output_tokens ?? tokens.completion_tokens ?? 0;

  if (inTokens === 0 && outTokens === 0) return;

  // TOK1 — teach the tokenizer table from real traffic. The comparison body must
  // be the one that reached the provider (finalBody), because the router injects
  // a multi-thousand-token system prompt: comparing the provider's prompt_tokens
  // against the client's own body would read as a 36x calibration error and
  // teach the table a lie. observePrompt rejects anything outside [1/3, 3] and
  // counts the rejection rather than clamping it. Fail-open: an estimate bug must
  // never break a request that already succeeded upstream.
  //
  // K238 — and the numerator must be the PROVIDER'S number. When the upstream
  // sent no usage we synthesize it ourselves (prompt_estimated); feeding that
  // back divides our estimate by our estimate, so a client who picks the corpus
  // (emoji-heavy text reads ~28% low) could steer the factor to its 0.5 floor.
  try {
    if (requestBody && isPromptUsageAuthoritative(tokens)) {
      const rawEstimate = estimatePromptTokens(requestBody, model, { calibrate: false });
      if (process.env.TOK1_DEBUG === "1" && rawEstimate === 0) {
        console.error("[TOK1-DEBUG]", typeof requestBody, JSON.stringify(Object.keys(requestBody || {}).slice(0, 12)));
      }
      observePrompt(model, rawEstimate, inTokens);
    }
  } catch {}

  const time = new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const accountSuffix = connectionId ? ` | account=${connectionId.slice(0, 8)}...` : "";
  console.log(`${COLORS.green}[${time}] 📊 [${label}] ${provider.toUpperCase()} | in=${inTokens} | out=${outTokens}${accountSuffix}${COLORS.reset}`);

  // Canonicalize to one storage convention (prompt_tokens cache-inclusive) so
  // cached/cache-creation tokens survive to cost calc + stats. See canonicalizeUsage.
  const normalized = canonicalizeUsage(tokens) || {
    prompt_tokens: tokens.prompt_tokens ?? tokens.input_tokens ?? 0,
    completion_tokens: tokens.completion_tokens ?? tokens.output_tokens ?? 0
  };

  saveRequestUsage({
    provider: provider || "unknown",
    model: model || "unknown",
    tokens: normalized,
    timestamp: new Date().toISOString(),
    connectionId: connectionId || undefined,
    apiKey: apiKey || undefined,
    endpoint: endpoint || null
  }).catch(() => {});

  // Prometheus mirror of the same completion. Fail-open by design: an
  // instrumentation bug must never take down the request path, so any throw
  // here is swallowed and the DB write above stands on its own.
  try {
    recordUsage(
      provider || "unknown",
      model || "unknown",
      endpoint || "unknown",
      status,
      latency?.total || 0,
      normalized.prompt_tokens || 0,
      normalized.completion_tokens || 0,
      latency?.ttft || 0
    );
  } catch { /* metrics are never load-bearing */ }

  // Record per-key usage limits against the API key info (if provided).
  if (apiKeyInfo) {
    const totalTokens = (normalized.prompt_tokens || 0) + (normalized.completion_tokens || 0);
    recordApiKeyUsage(apiKeyInfo, totalTokens);
  }
}
