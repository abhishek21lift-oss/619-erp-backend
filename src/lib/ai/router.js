'use strict';
// Unified AI orchestrator. The exclusive global switch in engineSettings
// decides which engine serves this request; the snapshot is read ONCE here so
// an operator switching engines never changes the engine under a request that
// is already in flight. There is no cross-engine fallback: an OpenRouter
// failure falls back only to OpenRouter models, an OpenCode failure only to
// OpenCode models.
const { resolveModel, getFallbackChain } = require('./models');
const engineSettings = require('./engineSettings');
const engines = require('./engines');
const logger = require('../logger');

/**
 * Fallback chain for a tier, e.g. primary → secondary → fallback, with
 * duplicate model IDs already removed (see models.js getFallbackChain).
 * Logs when the configured chain was shortened by duplicates so operators
 * can see the effective ordering without redeploying.
 */
function chainFor(tier, attemptedModel, intent) {
  const chain = getFallbackChain(tier, attemptedModel);
  const expected = { primary: 2, secondary: 1, fallback: 2 }[tier] ?? 0;
  if (chain.length < expected) {
    logger.warn(
      { model: attemptedModel, intent, chain: chain.map((s) => s.model) },
      'ai_model_duplicate_skipped'
    );
  }
  return chain;
}

function abortedError() {
  const err = new Error('Model request cancelled');
  err.code = 'AI_ABORTED';
  return err;
}

// A different model is worth trying when the failure was the provider's
// capacity, not the request itself. 404 is included because providers use it
// for a retired model ("no endpoints found") — the next model is a real
// candidate. 400/401/403/422 mean retrying elsewhere only hides the problem
// and spends twice. Errors with no HTTP status are transport failures.
const RETRYABLE_STATUS = new Set([404, 408, 409, 425, 429]);
function isRetryable(err) {
  if (!err || err.code === 'AI_ABORTED') return false;
  if (err.code === 'TIMEOUT') return true;
  const status = Number(err.status);
  if (!Number.isFinite(status)) return true;
  return RETRYABLE_STATUS.has(status) || status >= 500;
}

function buildAllModelsFailed(primaryErr, attempts) {
  const final = new Error('AI service temporarily unavailable — all models failed');
  final.code = 'ALL_MODELS_FAILED';
  final.primary_error = primaryErr.message;
  final.fallback_error = attempts[attempts.length - 1]?.err?.message;
  // `status`/`code`/`cause` are additive: they let a diagnostic classify each
  // attempt (auth, rate limit, timeout, unreachable) without parsing messages.
  final.errors = attempts.map((a) => ({
    model: a.model, tier: a.tier, error: a.err.message,
    status: a.err.status ?? null, code: a.err.code ?? null, cause: a.err.cause?.code ?? null,
  }));
  return final;
}

/**
 * Non-streaming chat completion with automatic same-engine fallback routing.
 * Returns { content, usage, model, tier, intent, latency_ms, used_fallback,
 * engine, provider }.
 * Throws ALL_MODELS_FAILED with { primary_error, fallback_error, errors }.
 */
async function routedChat(args) {
  const snapshot = args.snapshot || engineSettings.snapshot();
  if (snapshot.active_engine === 'opencode') {
    return routedChatOpenCode(args, snapshot);
  }
  return routedChatOpenRouter(args, snapshot);
}

async function routedChatOpenRouter({ intent, messages, temperature, max_tokens, timeout }, snapshot) {
  const adapter = engines.engineFor('openrouter');
  const { model, tier } = resolveModel(intent);
  const chain = chainFor(tier, model, intent);

  try {
    const result = await adapter.chat({ model, messages, temperature, max_tokens, timeout, snapshot });
    return { ...result, intent, tier, used_fallback: false, engine: 'openrouter' };
  } catch (primaryErr) {
    if (!isRetryable(primaryErr)) {
      logger.warn(
        { model, tier, intent, status: primaryErr.status ?? null, code: primaryErr.code ?? null },
        'ai_primary_not_retryable'
      );
      throw primaryErr;
    }

    logger.warn({ model, tier, intent, err: primaryErr.message }, 'ai_primary_failed');

    const attempts = [{ model, tier, err: primaryErr }];
    for (const step of chain) {
      try {
        const result = await adapter.chat({ model: step.model, messages, temperature, max_tokens, timeout, snapshot });
        logger.info({ model: step.model, tier: step.tier, intent, engine: 'openrouter' }, 'ai_fallback_success');
        return {
          ...result, intent, tier: step.tier, used_fallback: true,
          original_error: primaryErr.message, engine: 'openrouter',
        };
      } catch (fbErr) {
        if (!isRetryable(fbErr)) {
          logger.warn(
            { model: step.model, tier: step.tier, status: fbErr.status ?? null, code: fbErr.code ?? null },
            'ai_fallback_not_retryable'
          );
          throw fbErr;
        }
        attempts.push({ model: step.model, tier: step.tier, err: fbErr });
        logger.error({ model: step.model, tier: step.tier, err: fbErr.message }, 'ai_fallback_failed');
      }
    }

    throw buildAllModelsFailed(primaryErr, attempts);
  }
}

async function routedChatOpenCode({ intent, messages, temperature, max_tokens, timeout }, snapshot) {
  const adapter = engines.engineFor('opencode');
  const chain = await adapter.resolveChain(snapshot);
  const primary = chain[0];
  const fallbacks = chain.slice(1);
  if (!primary) {
    const err = new Error('No eligible OpenCode model is available under the current policy');
    err.code = 'NO_ELIGIBLE_MODEL';
    err.status = 503;
    throw err;
  }

  try {
    const result = await adapter.chat({
      model: primary.model, messages, temperature, max_tokens, timeout, snapshot,
    });
    return {
      ...result, intent, tier: 'primary', used_fallback: false,
      engine: 'opencode', provider: 'opencode',
    };
  } catch (primaryErr) {
    if (!isRetryable(primaryErr)) {
      logger.warn(
        { model: primary.model, tier: 'primary', intent, engine: 'opencode', status: primaryErr.status ?? null, code: primaryErr.code ?? null },
        'ai_primary_not_retryable'
      );
      throw primaryErr;
    }

    logger.warn({ model: primary.model, tier: 'primary', intent, engine: 'opencode', err: primaryErr.message }, 'ai_primary_failed');

    const attempts = [{ model: primary.model, tier: 'primary', err: primaryErr }];
    for (const step of fallbacks) {
      try {
        const result = await adapter.chat({
          model: step.model, messages, temperature, max_tokens, timeout, snapshot,
        });
        logger.info({ model: step.model, tier: 'fallback', intent, engine: 'opencode' }, 'ai_fallback_success');
        return {
          ...result, intent, tier: 'fallback', used_fallback: true,
          original_error: primaryErr.message, engine: 'opencode', provider: 'opencode',
        };
      } catch (fbErr) {
        if (!isRetryable(fbErr)) {
          logger.warn(
            { model: step.model, tier: 'fallback', engine: 'opencode', status: fbErr.status ?? null, code: fbErr.code ?? null },
            'ai_fallback_not_retryable'
          );
          throw fbErr;
        }
        attempts.push({ model: step.model, tier: 'fallback', err: fbErr });
        logger.error({ model: step.model, tier: 'fallback', engine: 'opencode', err: fbErr.message }, 'ai_fallback_failed');
      }
    }

    throw buildAllModelsFailed(primaryErr, attempts);
  }
}

/**
 * Streaming chat completion with automatic same-engine fallback routing.
 * Yields SSE-ready string chunks. Returns metadata as generator return value.
 */

/**
 * Forward every chunk of `gen` to our caller and hand back its RETURN value.
 *
 * `for await (const chunk of gen) yield chunk` looks equivalent and is not: it
 * throws the generator's return value away. That is precisely how the model
 * that actually served a request was being lost — streamCompletion returns it,
 * and both loops here discarded the return and reported the model that had
 * been REQUESTED.
 *
 * It only mattered once the configured model became an auto-router. "auto"
 * picks a different underlying model per request by design, so the requested
 * name can never answer "what wrote this plan" — and every row of
 * ai_workout_generations in production records "auto" in the column that
 * exists to answer it.
 *
 * `yield*` delegates, which forwards the chunks AND evaluates to the delegate's
 * return value. That is the whole fix, and it is why this is a two-line
 * function rather than a loop.
 */
async function* relay(gen) {
  return yield* gen;
}

async function* routedStream(args) {
  const snapshot = args.snapshot || engineSettings.snapshot();
  if (snapshot.active_engine === 'opencode') {
    return yield* routedStreamOpenCode(args, snapshot);
  }
  return yield* routedStreamOpenRouter(args, snapshot);
}

async function* routedStreamOpenRouter({ intent, messages, temperature, max_tokens, timeout, signal, fallbackNotice = true }, snapshot) {
  // A caller who hung up before we started should not open a provider
  // connection at all — and must never reach a fallback model.
  if (signal?.aborted) throw abortedError();

  const adapter = engines.engineFor('openrouter');
  const { model, tier } = resolveModel(intent);
  const chain = chainFor(tier, model, intent);

  try {
    const gen = adapter.stream({ model, messages, temperature, max_tokens, timeout, signal, snapshot });
    const meta = yield* relay(gen);
    return {
      // The model that ANSWERED, falling back to the one requested when the
      // provider did not say. See relay() for why this is not `for await`.
      model: (meta && meta.model) || model,
      requested_model: model,
      tier, intent, used_fallback: false,
      // Exact token counts and cost from the provider, and how long the
      // stream took — what the usage log and the quota count.
      usage: meta?.usage ?? null,
      latency_ms: meta?.latency_ms ?? null,
      // Which upstream the gateway says answered (FreeLLMAPI's X-Routed-Via).
      routed_via: meta?.routed_via ?? null,
      engine: 'openrouter',
      provider: meta?.provider ?? null,
    };
  } catch (primaryErr) {
    // Caller aborted — rethrow AI_ABORTED, never try a fallback. If the
    // signal fired but the provider reported a different error, the abort is
    // the truth; do not pass a misleading provider error to the caller.
    if (signal?.aborted) throw abortedError();
    if (primaryErr?.code === 'AI_ABORTED') throw primaryErr;
    if (!isRetryable(primaryErr)) {
      logger.warn(
        { model, tier, intent, status: primaryErr.status ?? null, code: primaryErr.code ?? null },
        'ai_stream_primary_not_retryable'
      );
      throw primaryErr;
    }

    logger.warn({ model, tier, intent, err: primaryErr.message }, 'ai_stream_primary_failed');

    const attempts = [{ model, tier, err: primaryErr }];
    for (const step of chain) {
      // Check for caller abort before each fallback attempt
      if (signal?.aborted) throw abortedError();

      // Notify caller we're switching (only when fallbackNotice is true)
      if (fallbackNotice) {
        yield '\n\n[Retrying with backup model…]\n\n';
      }

      try {
        const gen = adapter.stream({ model: step.model, messages, temperature, max_tokens, timeout, signal, snapshot });
        const meta = yield* relay(gen);
        return {
          model: (meta && meta.model) || step.model,
          requested_model: step.model,
          tier: step.tier, intent, used_fallback: true,
          usage: meta?.usage ?? null,
          latency_ms: meta?.latency_ms ?? null,
          routed_via: meta?.routed_via ?? null,
          engine: 'openrouter',
          provider: meta?.provider ?? null,
        };
      } catch (fbErr) {
        // Caller aborted during fallback — rethrow immediately
        if (signal?.aborted) throw abortedError();
        if (fbErr?.code === 'AI_ABORTED') throw fbErr;
        if (!isRetryable(fbErr)) {
          logger.warn(
            { model: step.model, tier: step.tier, status: fbErr.status ?? null, code: fbErr.code ?? null },
            'ai_stream_fallback_not_retryable'
          );
          throw fbErr;
        }
        attempts.push({ model: step.model, tier: step.tier, err: fbErr });
        logger.error({ model: step.model, tier: step.tier, err: fbErr.message }, 'ai_stream_fallback_failed');
      }
    }

    throw buildAllModelsFailed(primaryErr, attempts);
  }
}

async function* routedStreamOpenCode({ intent, messages, temperature, max_tokens, timeout, signal, fallbackNotice = true }, snapshot) {
  if (signal?.aborted) throw abortedError();

  const adapter = engines.engineFor('opencode');
  const chain = await adapter.resolveChain(snapshot);
  const primary = chain[0];
  const fallbacks = chain.slice(1);
  if (!primary) {
    const err = new Error('No eligible OpenCode model is available under the current policy');
    err.code = 'NO_ELIGIBLE_MODEL';
    err.status = 503;
    throw err;
  }

  try {
    const gen = adapter.stream({
      model: primary.model, messages, temperature, max_tokens, timeout, signal, snapshot,
    });
    const meta = yield* relay(gen);
    return {
      model: (meta && meta.model) || primary.model,
      requested_model: primary.model,
      tier: 'primary', intent, used_fallback: false,
      usage: meta?.usage ?? null,
      latency_ms: meta?.latency_ms ?? null,
      routed_via: null,
      engine: 'opencode',
      provider: 'opencode',
      ...(meta?.finish ? { finish: meta.finish } : {}),
    };
  } catch (primaryErr) {
    if (signal?.aborted) throw abortedError();
    if (primaryErr?.code === 'AI_ABORTED') throw primaryErr;
    if (!isRetryable(primaryErr)) {
      logger.warn(
        { model: primary.model, tier: 'primary', intent, engine: 'opencode', status: primaryErr.status ?? null, code: primaryErr.code ?? null },
        'ai_stream_primary_not_retryable'
      );
      throw primaryErr;
    }

    logger.warn({ model: primary.model, tier: 'primary', intent, engine: 'opencode', err: primaryErr.message }, 'ai_stream_primary_failed');

    const attempts = [{ model: primary.model, tier: 'primary', err: primaryErr }];
    for (const step of fallbacks) {
      if (signal?.aborted) throw abortedError();
      if (fallbackNotice) {
        yield '\n\n[Retrying with backup model…]\n\n';
      }
      try {
        const gen = adapter.stream({
          model: step.model, messages, temperature, max_tokens, timeout, signal, snapshot,
        });
        const meta = yield* relay(gen);
        return {
          model: (meta && meta.model) || step.model,
          requested_model: step.model,
          tier: 'fallback', intent, used_fallback: true,
          usage: meta?.usage ?? null,
          latency_ms: meta?.latency_ms ?? null,
          routed_via: null,
          engine: 'opencode',
          provider: 'opencode',
          ...(meta?.finish ? { finish: meta.finish } : {}),
        };
      } catch (fbErr) {
        if (signal?.aborted) throw abortedError();
        if (fbErr?.code === 'AI_ABORTED') throw fbErr;
        if (!isRetryable(fbErr)) {
          logger.warn(
            { model: step.model, tier: 'fallback', engine: 'opencode', status: fbErr.status ?? null, code: fbErr.code ?? null },
            'ai_stream_fallback_not_retryable'
          );
          throw fbErr;
        }
        attempts.push({ model: step.model, tier: 'fallback', err: fbErr });
        logger.error({ model: step.model, tier: 'fallback', engine: 'opencode', err: fbErr.message }, 'ai_stream_fallback_failed');
      }
    }

    throw buildAllModelsFailed(primaryErr, attempts);
  }
}

module.exports = { routedChat, routedStream };
