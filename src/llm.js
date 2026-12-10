// LLM factory — OpenAI, Anthropic, Gemini, and OpenAI-compatible APIs behind one streaming interface.
// stream({ system, turns:[{role,text}], imageDataUrl, maxTokens, onToken, signal, onProgress = () => {} }) -> Promise<fullText>
// A provider stop at the output-token limit appends TRUNCATION_NOTICE (or throws if nothing visible was written).

const { createCompatibleClientOptions } = require('./openai-compatible');

const openRouter = require('./openrouter');
const CUSTOM_PROVIDER = 'custom';
// gemini-2.0-flash was Google's default here until it was deprecated (Feb 2026)
// and fully retired (Mar 3 2026) — every request against it now 404s with a
// generic "exception parsing response" body. gemini-2.5-flash is the model
// Google's own SDK examples standardize on and is documented as free-tier
// available, so it is the single default used everywhere in this file.
const CURRENT_GEMINI_DEFAULT = 'gemini-2.5-flash';
const CURRENT_ANTHROPIC_FAST = 'claude-haiku-4-5-20251001';
const CURRENT_ANTHROPIC_SMART = 'claude-sonnet-5';
const DEFAULT_MODELS = {
  openai: require('./openai-models').fast,
  anthropic: CURRENT_ANTHROPIC_FAST,
  gemini: CURRENT_GEMINI_DEFAULT,
  ollama: 'llama3.2',
  groq: 'llama-3.1-8b-instant',
  minimax: 'MiniMax-M2.7',
  azure: 'gpt-4o-mini'
};

// Gemini model ids that Google has since deprecated/retired. A settings file
// saved before this fix can still have one of these persisted on disk, so
// createLLM migrates them at read time rather than only fixing the default —
// otherwise an existing user would keep re-hitting the same 404 forever.
const DEAD_GEMINI_MODEL_RE = /^gemini-(1\.0|1\.5|2\.0)(?:-|$)/i;
const DEAD_ANTHROPIC_MODEL_RE = /^claude-(?:3|3-5|3-7)(?:-|$)/i;

const PROVIDER_LABELS = { openrouter: 'OpenRouter', azure: 'Azure AI Foundry', openai: 'OpenAI', minimax: 'MiniMax' };

function normalizeProviderName(provider) {
  if (!provider) return 'provider';
  if (PROVIDER_LABELS[provider]) return PROVIDER_LABELS[provider];
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

// Pulled out so both the LLM and STT error paths (llm.js and stt.js) agree on
// what counts as a rate-limit/quota failure instead of drifting independently.
function isQuotaError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code || ''}`.toLowerCase();
  return status === 429 || code === 429 || code === 'insufficient_quota' || code === 'rate_limit_exceeded' ||
    code === 'RESOURCE_EXHAUSTED' || /quota|billing|rate limit|exceeded your current quota|resource_exhausted|too many requests/i.test(text);
}

function isNotFoundError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code || ''}`.toLowerCase();
  return status === 404 || code === 404 || /\b404\b|is not found for api version|model not found/i.test(text);
}

// Gemini 429 bodies often carry a google.rpc.RetryInfo detail like
// {"retryDelay":"38s"} inside the JSON error text. Not every quota error has
// one (OpenAI/Anthropic don't), so this is best-effort and returns null when
// absent instead of guessing a wait time.
function extractRetryDelaySeconds(rawMessage) {
  const match = /retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)\s*s/i.exec(String(rawMessage || ''));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function formatRetryWait(seconds) {
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function formatProviderErrorMessage(error, provider, model) {
  const label = normalizeProviderName(provider);
  const rawMessage = (error && (error.message || String(error))) || '';

  if (isQuotaError(error)) {
    const retrySeconds = extractRetryDelaySeconds(rawMessage);
    const waitHint = retrySeconds ? ` Wait about ${formatRetryWait(retrySeconds)}` : ' Wait a moment';
    return `${label} free-tier quota exhausted (429 Too Many Requests).${waitHint} and try again, or add billing to your ${label} account. You can also switch providers or models in Settings.`;
  }

  if (isNotFoundError(error)) {
    const modelHint = model ? ` "${model}"` : '';
    return `${label} model${modelHint} is unavailable (404) — it may have been renamed, retired by the provider, or misspelled. Open Settings and pick a current model for ${label} (or clear the field to use Clarity's default), then try again.`;
  }

  return rawMessage || 'Unknown LLM error.';
}

function sanitizeTurns(turns) {
  const valid = new Set(['user', 'assistant']);
  return (turns || []).filter(t => valid.has(t.role)).map(t => ({ role: t.role, text: String(t.text || '') }));
}

// MiniMax is OpenAI-compatible and exposes two regional gateways. MiniMax-M3
// accepts image input, so it reuses the OpenAI screenshot path via baseURL.
const MINIMAX_BASE_URLS = {
  global_en: 'https://api.minimax.io/v1',
  cn_zh: 'https://api.minimaxi.com/v1'
};

function stripDataUrl(dataUrl) {
  const m = /^data:(.+?);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mime: m[1], b64: m[2] } : null;
}

async function streamOpenAI({ lowReasoning, apiKey, baseURL, model, system, turns, imageDataUrl, maxTokens, onToken, signal, onProgress = () => {}, onTruncated = () => {} }) {
  const OpenAI = require('openai');
  const client = new OpenAI(baseURL ? { apiKey, baseURL } : { apiKey });
  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      messages.push({
        role: 'user', content: [
          { type: 'text', text: t.text },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });
  const request = { model, messages, stream: true, max_completion_tokens: maxTokens };
  let stream;
  if (lowReasoning) {
    try {
      stream = await client.chat.completions.create({ ...request, reasoning_effort: 'low' }, { signal });
    } catch (error) {
      // Some deployments reject optional parameters. Retry before any tokens are emitted.
      if (signal?.aborted || ![400, 422].includes(error.status)) throw error;
    }
  }
  if (!stream) stream = await client.chat.completions.create(request, { signal });
  let full = '';
  for await (const part of stream) {
    onProgress();
    const choice = part.choices && part.choices[0];
    const d = choice && choice.delta && choice.delta.content;
    if (d) { full += d; onToken(d); }
    // 'length' = max_completion_tokens reached (hidden reasoning counts toward it).
    const reasons = [choice?.finish_reason, choice?.native_finish_reason, part.finish_reason, part.native_finish_reason];
    if (reasons.some(reason => /^(length|max_tokens)$/i.test(reason))) onTruncated();
  }
  return full;
}

// Azure AI Foundry Models API (cognitiveservices.azure.com hosts) lives under
// {endpoint}/openai/v1 and authenticates with the `api-key` header.
function normalizeAzureBaseURL(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (!u) return '';
  if (/cognitiveservices\.azure\.com/i.test(u) && !/\/openai\/v1$/i.test(u)) {
    u += '/openai/v1';
  }
  return u;
}

async function streamAzure({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, endpoint, signal, onProgress = () => {}, onTruncated = () => {} }) {
  const url = normalizeAzureBaseURL(endpoint);
  if (!url) throw new Error('Missing Azure endpoint. Add your Azure AI Foundry or Azure OpenAI endpoint in Settings.');
  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      messages.push({ role: 'user', content: [
        { type: 'text', text: t.text },
        { type: 'image_url', image_url: { url: imageDataUrl } }
      ] });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });
  const OpenAI = require('openai');
  let client;
  if (/openai\.azure\.com/i.test(url)) {
    client = new OpenAI.AzureOpenAI({ endpoint: url.replace(/\/openai$/i, ''), apiKey, apiVersion: '2024-10-21' });
  } else {
    // Foundry / OpenAI-compatible base: force the `api-key` header and drop the
    // Authorization header the SDK adds by default (those hosts don't take a Bearer key).
    const azureFetch = async (input, init) => {
      const headers = new Headers(init && init.headers);
      headers.set('api-key', apiKey);
      headers.delete('authorization');
      return fetch(input, { ...init, headers });
    };
    client = new OpenAI({ baseURL: url, apiKey, fetch: azureFetch });
  }
  const stream = await client.chat.completions.create({ model, messages, stream: true, max_completion_tokens: maxTokens }, { signal });
  let full = '';
  for await (const part of stream) {
    onProgress();
    const choice = part.choices && part.choices[0];
    const d = choice && choice.delta && choice.delta.content;
    if (d) { full += d; onToken(d); }
    // 'length' = max_completion_tokens reached (hidden reasoning counts toward it).
    if (choice && choice.finish_reason === 'length') onTruncated();
  }
  return full;
}

async function streamAnthropic({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, signal, onProgress = () => {}, onTruncated = () => {} }) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey });
  const messages = turns.map((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      const content = [];
      if (img) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } });
      content.push({ type: 'text', text: t.text });
      return { role: 'user', content };
    }
    return { role: t.role, content: t.text };
  });
  const stream = await client.messages.create({ model, max_tokens: maxTokens, system, messages, stream: true }, { signal });
  let full = '';
  for await (const ev of stream) {
    onProgress();
    if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { full += ev.delta.text; onToken(ev.delta.text); }
    // The final stop reason arrives on message_delta; thinking tokens count toward max_tokens.
    if (ev.type === 'message_delta' && ev.delta && (ev.delta.stop_reason === 'max_tokens' || ev.delta.stop_reason === 'model_context_window_exceeded')) onTruncated();
  }
  return full;
}

async function streamGemini({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, signal, onProgress = () => {}, onTruncated = () => {} }) {
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const contents = turns.map((t, i) => {
    const last = i === turns.length - 1;
    const parts = [{ text: t.text }];
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.b64 } });
    }
    return { role: t.role === 'assistant' ? 'model' : 'user', parts };
  });
  const stream = await ai.models.generateContentStream({
    model, contents, config: { systemInstruction: system, maxOutputTokens: maxTokens, abortSignal: signal }
  });
  let full = '';
  for await (const chunk of stream) {
    onProgress();
    const t = chunk && chunk.text;
    if (t) { full += t; onToken(t); }
    const candidate = chunk && chunk.candidates && chunk.candidates[0];
    if (candidate && candidate.finishReason === 'MAX_TOKENS') onTruncated();
  }
  return full;
}

async function streamOllama({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, signal, onProgress = () => {}, onTruncated = () => {} }) {
  const baseUrl = apiKey || 'http://localhost:11434';
  const url = `${baseUrl.replace(/\/$/, '')}/api/chat`;

  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) {
        messages.push({ role: 'user', content: t.text, images: [img.b64] });
      } else {
        messages.push({ role: 'user', content: t.text });
      }
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true })
    });
  } catch (err) {
    throw new Error(`Ollama fetch failed: ${err.message}. Is Ollama running at ${baseUrl}?`);
  }

  if (!response.ok) {
    throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
  }

  const decoder = new TextDecoder();
  let full = '';
  let buffer = '';
  for await (const chunk of response.body) {
    onProgress();
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop(); // keep incomplete line
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const data = JSON.parse(line);
        if (data.message && data.message.content) {
          full += data.message.content;
          onToken(data.message.content);
        }
        if (data.done && data.done_reason === 'length') onTruncated();
      } catch (e) {
        // ignore
      }
    }
  }
  if (buffer.trim()) {
    try {
      const data = JSON.parse(buffer);
      if (data.message && data.message.content) {
        full += data.message.content;
        onToken(data.message.content);
      }
      if (data.done && data.done_reason === 'length') onTruncated();
    } catch (e) { }
  }
  return full;
}

// Shown (and returned) when the provider stopped at the output-token limit
// after some visible text, so a cut-off answer is not mistaken for a complete one.
const TRUNCATION_NOTICE = "\n\n_(Answer cut off at the model's output limit. Ask again or switch models for a longer answer.)_";

// Output-token budgets for every provider. Hidden reasoning counts toward them,
// so they are sized for reasoning models; 16384 is also the ceiling of widely
// used non-reasoning models such as gpt-4o. A provider that allows less is
// retried once at the ceiling its error reports (see outputLimitRejection).
const OUTPUT_TOKEN_LIMITS = Object.freeze({ fast: 8192, smart: 16384, coding: 16384 });
const FALLBACK_OUTPUT_TOKENS = 4096; // when a rejection does not say what is allowed
const MIN_OUTPUT_TOKENS = 256;
// Ceilings learned from rejections, so later requests to the same model skip the failed attempt.
const acceptedOutputLimits = new Map();

// Returns a smaller budget to retry with when the provider rejected the requested
// output limit itself, or null for any other error.
function outputLimitRejection(error, requested) {
  const status = Number(error && (error.status || error.statusCode || error.response?.status)) || 0;
  const message = String((error && (error.message || error)) || '');
  if (status ? ![400, 422].includes(status) : !/\b(400|422)\b/.test(message)) return null;
  if (!/max_tokens|max_completion_tokens|max_output_tokens|maxOutputTokens|(output|completion) tokens/i.test(message)) return null;
  const ceilings = [
    /at most (\d+)/i,                                   // OpenAI: "supports at most 16384 completion tokens"
    /> ?(\d+), which is the maximum/i,                  // Anthropic: "max_tokens: 20000 > 8192, which is the maximum"
    /(?:<=|less than or equal to|not exceed|up to) (\d+)/i
  ];
  for (const pattern of ceilings) {
    const ceiling = Number(pattern.exec(message)?.[1]);
    if (ceiling >= MIN_OUTPUT_TOKENS && ceiling < requested) return ceiling;
  }
  return requested > FALLBACK_OUTPUT_TOKENS ? FALLBACK_OUTPUT_TOKENS : null;
}

function tokenLimitEmptyMessage(provider, model, maxTokens) {
  const limit = maxTokens ? ` (${maxTokens} tokens)` : '';
  return `${normalizeProviderName(provider)} model ${model} used its entire output limit${limit} on reasoning before writing an answer. Try again, switch between Fast and Smart, or pick a different model in Settings.`;
}

function createLLM(settings) {
  const provider = settings.provider;
  const keys = settings.apiKeys || {};
  let apiKey = keys[provider];
  let baseURL = '';
  let configurationError = '';
  const tier = settings.smart ? 'smart' : 'fast';
  const models = settings.models || {};
  let model = (models[provider] || {})[tier];
  if (provider === 'gemini' && DEAD_GEMINI_MODEL_RE.test(model || '')) {
    model = CURRENT_GEMINI_DEFAULT;
  }
  if (provider === 'anthropic' && DEAD_ANTHROPIC_MODEL_RE.test(model || '')) {
    model = tier === 'smart' ? CURRENT_ANTHROPIC_SMART : CURRENT_ANTHROPIC_FAST;
  }
  if (!model && provider === 'anthropic') {
    model = tier === 'smart' ? CURRENT_ANTHROPIC_SMART : CURRENT_ANTHROPIC_FAST;
  }
  if (provider === 'openrouter') {
    baseURL = openRouter.baseURL;
    model ||= openRouter.models[tier];
  }
  if (!model && provider === 'openai') model = require('./openai-models')[tier];
  if (!model) model = DEFAULT_MODELS[provider] || '';
  const minimaxRegion = settings.minimaxRegion || 'global_en';
  const endpoint = settings.azureEndpoint || '';

  if (provider === CUSTOM_PROVIDER) {
    try {
      const clientOptions = createCompatibleClientOptions(apiKey, settings.baseUrl);
      apiKey = clientOptions.apiKey;
      baseURL = clientOptions.baseURL;
    } catch (error) {
      configurationError = error.message;
    }
    if (!model && !configurationError) {
      configurationError = 'Set a Fast or Smart model for the Custom provider.';
    }
  } else if (provider !== 'ollama' && !apiKey) {
    // Ollama is a local server: the field holds a URL, and no key is required.
    configurationError = `Add your ${provider} API key in Settings.`;
  }

  // Azure needs a second credential: the resource endpoint.
  if (!configurationError && provider === 'azure' && !endpoint) {
    configurationError = 'Add your Azure AI Foundry endpoint in Settings.';
  }

  const ready = !configurationError && !!model;
  // Reasoning models spend part of the output allowance before any visible text,
  // so small caps produced cut-off or blank answers on every provider.
  const maxTokens = settings.smart ? OUTPUT_TOKEN_LIMITS.smart : OUTPUT_TOKEN_LIMITS.fast;
  const limitKey = [provider, baseURL, endpoint, minimaxRegion, model].join('|');

  return {
    provider, model, apiKey, baseURL,
    ready,
    configurationError,
    async stream(params) {
      if (!ready) throw new Error(configurationError || `Complete the ${provider} provider settings.`);
      let truncated = false;
      let emitted = false;
      const onToken = params.onToken || (() => {});
      const requested = params.maxTokens || maxTokens;
      const args = {
        apiKey, baseURL, endpoint, model, ...params,
        maxTokens: Math.min(requested, acceptedOutputLimits.get(limitKey) || Infinity),
        turns: sanitizeTurns(params.turns),
        onToken: (token) => { emitted = true; onToken(token); },
        onTruncated: () => { truncated = true; }
      };
      const call = () => {
        if (provider === 'openai') return streamOpenAI({ ...args, lowReasoning: settings.liveLowReasoning === true && params.autoLiveAnswer === true });
        if (provider === CUSTOM_PROVIDER || provider === 'openrouter') return streamOpenAI(args);
        if (provider === 'ollama') return streamOllama(args);
        if (provider === 'groq') return streamOpenAI({ ...args, baseURL: 'https://api.groq.com/openai/v1' });
        if (provider === 'minimax') return streamOpenAI({ ...args, baseURL: MINIMAX_BASE_URLS[minimaxRegion] || MINIMAX_BASE_URLS.global_en });
        if (provider === 'anthropic') return streamAnthropic(args);
        if (provider === 'gemini') return streamGemini(args);
        if (provider === 'azure') return streamAzure(args);
        throw new Error('unknown provider: ' + provider);
      };
      try {
        let result;
        try {
          result = await call();
        } catch (error) {
          // The provider refused the output budget itself, before any text was shown:
          // retry once at the ceiling it accepts and remember it for this model.
          const retryLimit = !emitted && !params.signal?.aborted && outputLimitRejection(error, args.maxTokens);
          if (!retryLimit) throw error;
          args.maxTokens = retryLimit;
          truncated = false;
          result = await call();
          acceptedOutputLimits.set(limitKey, retryLimit);
        }
        if (!String(result || '').trim()) {
          if (truncated) throw new Error(tokenLimitEmptyMessage(provider, model, args.maxTokens));
          throw new Error(`${normalizeProviderName(provider)} returned an empty response from ${model}. Try again or switch to the Smart model.`);
        }
        if (truncated) {
          args.onToken(TRUNCATION_NOTICE);
          return result + TRUNCATION_NOTICE;
        }
        return result;
      } catch (error) {
        throw new Error(formatProviderErrorMessage(error, provider, model));
      }
    }
  };
}

module.exports = {
  OUTPUT_TOKEN_LIMITS,
  TRUNCATION_NOTICE,
  createLLM,
  formatProviderErrorMessage,
  isQuotaError,
  CURRENT_GEMINI_DEFAULT,
  CURRENT_ANTHROPIC_FAST,
  CURRENT_ANTHROPIC_SMART
};
