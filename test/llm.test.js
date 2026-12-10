const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { OPTIONAL_API_KEY_PLACEHOLDER } = require('../src/openai-compatible');

let rejectLowEffort = false;
let capturedClientOptions = null;
let capturedCompletionRequest = null;
let completionRequests = [];
let rejectCompletion = null; // (request) => Error | null
let anthropicRequests = [];
let rejectAnthropic = null;
// Per-test stream fixtures: each SDK stub yields these events, shaped like the
// real streaming chunks (openai ChatCompletionChunk, Anthropic RawMessageStreamEvent,
// @google/genai GenerateContentResponse).
const DEFAULT_OPENAI_CHUNKS = [{ choices: [{ delta: { content: 'ok' } }] }];
let openaiChunks = DEFAULT_OPENAI_CHUNKS;
let anthropicEvents = [];
let geminiChunks = [];
const originalModuleLoad = Module._load;

Module._load = function loadWithSDKStubs(request, parent, isMain) {
  if (request === 'openai') {
    return class FakeOpenAI {
      constructor(clientOptions) {
        capturedClientOptions = clientOptions;
        this.chat = {
          completions: {
            create: async (completionRequest) => {
              capturedCompletionRequest = completionRequest;
              completionRequests.push(completionRequest);
              const rejection = rejectCompletion && rejectCompletion(completionRequest);
              if (rejection) throw rejection;
              if (rejectLowEffort && completionRequest.reasoning_effort) {
                throw Object.assign(new Error('Unsupported reasoning_effort'), { status: 400 });
              }
              return openaiChunks;
            }
          }
        };
      }
    };
  }
  if (request === '@anthropic-ai/sdk') {
    return class FakeAnthropic {
      constructor() {
        this.messages = { create: async (request) => {
          anthropicRequests.push(request);
          const rejection = rejectAnthropic && rejectAnthropic(request);
          if (rejection) throw rejection;
          return anthropicEvents;
        } };
      }
    };
  }
  if (request === '@google/genai') {
    return {
      GoogleGenAI: class FakeGoogleGenAI {
        constructor() {
          this.models = { generateContentStream: async () => geminiChunks };
        }
      }
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

const {
  createLLM,
  formatProviderErrorMessage,
  isQuotaError,
  CURRENT_GEMINI_DEFAULT,
  CURRENT_ANTHROPIC_FAST,
  CURRENT_ANTHROPIC_SMART
} = require('../src/llm');

test.after(() => {
  Module._load = originalModuleLoad;
});

function createCustomSettings(overrides = {}) {
  return {
    provider: 'custom',
    smart: false,
    baseUrl: 'http://127.0.0.1:18789/v1',
    apiKeys: { custom: 'gateway-token' },
    models: { custom: { fast: 'openclaw/default', smart: 'openclaw/default' } },
    ...overrides
  };
}

test.beforeEach(() => {
  capturedClientOptions = null;
  capturedCompletionRequest = null;
  completionRequests = [];
  rejectCompletion = null;
  anthropicRequests = [];
  rejectAnthropic = null;
  openaiChunks = DEFAULT_OPENAI_CHUNKS;
  anthropicEvents = [];
  geminiChunks = [];
});

test('routes the Custom provider through the configured OpenAI-compatible endpoint', async () => {
  const receivedTokens = [];
  const llm = createLLM(createCustomSettings());

  assert.equal(llm.ready, true);
  assert.equal(llm.model, 'openclaw/default');

  const response = await llm.stream({
    system: 'Be concise.',
    turns: [{ role: 'user', text: 'Hello' }],
    onToken: (token) => receivedTokens.push(token)
  });

  assert.deepEqual(capturedClientOptions, {
    apiKey: 'gateway-token',
    baseURL: 'http://127.0.0.1:18789/v1'
  });
  assert.equal(capturedCompletionRequest.model, 'openclaw/default');
  assert.equal(response, 'ok');
  assert.deepEqual(receivedTokens, ['ok']);
});

test('allows an unauthenticated local Custom endpoint', async () => {
  const llm = createLLM(createCustomSettings({ apiKeys: { custom: '' } }));
  await llm.stream({ system: '', turns: [], onToken: () => {} });

  assert.equal(capturedClientOptions.apiKey, OPTIONAL_API_KEY_PLACEHOLDER);
});

test('does not apply the Custom Base URL to official OpenAI requests', async () => {
  const llm = createLLM({
    provider: 'openai',
    smart: false,
    baseUrl: 'http://127.0.0.1:18789/v1',
    apiKeys: { openai: 'official-openai-key' },
    models: { openai: { fast: 'gpt-4o-mini', smart: 'gpt-4o' } }
  });

  await llm.stream({ system: '', turns: [], onToken: () => {} });

  assert.deepEqual(capturedClientOptions, { apiKey: 'official-openai-key' });
});

test('reports incomplete Custom endpoint settings without making a request', () => {
  const llm = createLLM(createCustomSettings({ baseUrl: '' }));

  assert.equal(llm.ready, false);
  assert.match(llm.configurationError, /Set a Base URL/);
  assert.equal(capturedClientOptions, null);
});

test('requires a model for the Custom provider', () => {
  const llm = createLLM(createCustomSettings({
    models: { custom: { fast: '', smart: '' } }
  }));

  assert.equal(llm.ready, false);
  assert.match(llm.configurationError, /Set a Fast or Smart model/);
});

// ---- MiniMax (PR #22) -----------------------------------------------------
// MiniMax is OpenAI-compatible and region-split, so these assert the regional
// gateway selection rather than any new transport.

function minimaxSettings(overrides) {
  return Object.assign({
    provider: 'minimax',
    smart: true,
    apiKeys: { minimax: 'test-key' },
    models: { minimax: { fast: 'MiniMax-M2.7', smart: 'MiniMax-M3' } }
  }, overrides || {});
}

test('selects the MiniMax model for the active tier and reports readiness', () => {
  const smart = createLLM(minimaxSettings({ smart: true }));
  assert.equal(smart.provider, 'minimax');
  assert.equal(smart.model, 'MiniMax-M3');
  assert.equal(smart.ready, true);

  const fast = createLLM(minimaxSettings({ smart: false }));
  assert.equal(fast.model, 'MiniMax-M2.7');
});

test('routes MiniMax to the global OpenAI-compatible endpoint by default', async () => {
  capturedClientOptions = null;
  const llm = createLLM(minimaxSettings({ minimaxRegion: 'global_en' }));
  await llm.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(capturedClientOptions.baseURL, 'https://api.minimax.io/v1');
  assert.equal(capturedClientOptions.apiKey, 'test-key');
});

test('routes MiniMax to the China endpoint when that region is selected', async () => {
  capturedClientOptions = null;
  const llm = createLLM(minimaxSettings({ minimaxRegion: 'cn_zh' }));
  await llm.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(capturedClientOptions.baseURL, 'https://api.minimaxi.com/v1');
});

test('falls back to the global endpoint for an unknown region', async () => {
  capturedClientOptions = null;
  const llm = createLLM(minimaxSettings({ minimaxRegion: 'unknown' }));
  await llm.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(capturedClientOptions.baseURL, 'https://api.minimax.io/v1');
});

// ---- Gemini 404/429 error mapping ------------------------------------------
// Reproduces the exact bug-report clusters: "Error: got status: 404 Not Found.
// {"error":{"message":"exception parsing response","code":404,"status":"Not
// Found"}}" (dead/misspelled model) and 429 quota exhaustion, and asserts they
// come out as actionable in-app messages instead of the raw provider JSON.

function geminiApiError({ status, body }) {
  const err = new Error(`got status: ${status}. ${JSON.stringify(body)}`);
  err.name = 'ApiError';
  err.status = status; // matches @google/genai's ApiError shape
  return err;
}

test('formatProviderErrorMessage: maps a Gemini 404 to an actionable "model unavailable" message', () => {
  const error = geminiApiError({
    status: 404,
    body: { error: { message: 'exception parsing response', code: 404, status: 'Not Found' } }
  });
  const message = formatProviderErrorMessage(error, 'gemini', 'gemini-2.0-flash');
  assert.match(message, /Gemini/);
  assert.match(message, /model "gemini-2\.0-flash"/);
  assert.match(message, /unavailable \(404\)/);
  assert.match(message, /Settings/);
  assert.doesNotMatch(message, /exception parsing response/);
});

test('formatProviderErrorMessage: 404 message still works without a model id', () => {
  const error = geminiApiError({ status: 404, body: { error: { message: 'not found', code: 404 } } });
  const message = formatProviderErrorMessage(error, 'openai');
  assert.match(message, /OpenAI model is unavailable \(404\)/);
});

test('formatProviderErrorMessage: maps a Gemini 429 to a free-tier quota message', () => {
  const error = geminiApiError({
    status: 429,
    body: { error: { message: 'You exceeded your current quota', code: 429, status: 'RESOURCE_EXHAUSTED' } }
  });
  const message = formatProviderErrorMessage(error, 'gemini', 'gemini-2.5-flash');
  assert.match(message, /Gemini free-tier quota exhausted \(429/);
  assert.match(message, /billing/);
  assert.doesNotMatch(message, /RESOURCE_EXHAUSTED/);
});

test('formatProviderErrorMessage: surfaces retry-after when the 429 body carries a RetryInfo delay', () => {
  const error = geminiApiError({
    status: 429,
    body: {
      error: {
        message: 'Resource exhausted',
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '38s' }]
      }
    }
  });
  const message = formatProviderErrorMessage(error, 'gemini');
  assert.match(message, /Wait about 38s/);
});

test('formatProviderErrorMessage: 429 without a retry delay falls back to a generic wait hint', () => {
  const error = new Error('429 Too Many Requests');
  error.status = 429;
  const message = formatProviderErrorMessage(error, 'openai');
  assert.match(message, /Wait a moment/);
});

test('formatProviderErrorMessage: an OpenAI-style quota 429 (no numeric status) is still recognized', () => {
  // Matches the literal text one of the bug reports pasted in.
  const error = new Error('429 You exceeded your current quota, please check your plan and billing details.');
  const message = formatProviderErrorMessage(error, 'openai');
  assert.match(message, /OpenAI free-tier quota exhausted/);
});

test('formatProviderErrorMessage: an unrecognized error passes its raw message through unchanged', () => {
  const error = new Error('socket hang up');
  assert.equal(formatProviderErrorMessage(error, 'anthropic'), 'socket hang up');
});

test('isQuotaError: agrees with formatProviderErrorMessage on what counts as quota', () => {
  assert.equal(isQuotaError(geminiApiError({ status: 429, body: {} })), true);
  assert.equal(isQuotaError(geminiApiError({ status: 404, body: {} })), false);
  assert.equal(isQuotaError(new Error('insufficient_quota')), true);
});

// ---- Gemini model selection / self-healing migration -----------------------

function geminiSettings(overrides) {
  return Object.assign({
    provider: 'gemini',
    smart: false,
    apiKeys: { gemini: 'test-key' }
  }, overrides || {});
}

test('createLLM: falls back to CURRENT_GEMINI_DEFAULT when no model is configured', () => {
  const llm = createLLM(geminiSettings({ models: {} }));
  assert.equal(llm.model, CURRENT_GEMINI_DEFAULT);
  assert.equal(llm.ready, true);
});

test('createLLM: a fresh install (store.js DEFAULTS shape) resolves to the current default', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-2.5-flash', smart: 'gemini-2.5-flash' } }
  }));
  assert.equal(llm.model, CURRENT_GEMINI_DEFAULT);
});

test('createLLM: self-heals a settings file saved with the retired gemini-2.0-flash default', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-2.0-flash', smart: 'gemini-2.0-flash' } }
  }));
  assert.equal(llm.model, CURRENT_GEMINI_DEFAULT);
});

test('createLLM: self-heals a legacy gemini-1.5-* model saved before the 2.0-flash migration existed', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-1.5-flash', smart: 'gemini-1.5-pro' } },
    smart: true
  }));
  assert.equal(llm.model, CURRENT_GEMINI_DEFAULT);
});

test('createLLM: leaves a user-chosen current Gemini model alone', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-3.5-flash', smart: 'gemini-3.5-flash' } }
  }));
  assert.equal(llm.model, 'gemini-3.5-flash');
});

function anthropicSettings(overrides) {
  return Object.assign({
    provider: 'anthropic',
    smart: false,
    apiKeys: { anthropic: 'test-key' }
  }, overrides || {});
}

test('createLLM: uses current Anthropic defaults when no model is configured', () => {
  assert.equal(createLLM(anthropicSettings({ models: {} })).model, CURRENT_ANTHROPIC_FAST);
  assert.equal(createLLM(anthropicSettings({ models: {}, smart: true })).model, CURRENT_ANTHROPIC_SMART);
});

test('createLLM: self-heals retired Anthropic defaults by tier', () => {
  const models = { anthropic: { fast: 'claude-3-5-haiku-latest', smart: 'claude-3-5-sonnet-latest' } };
  assert.equal(createLLM(anthropicSettings({ models })).model, CURRENT_ANTHROPIC_FAST);
  assert.equal(createLLM(anthropicSettings({ models, smart: true })).model, CURRENT_ANTHROPIC_SMART);
});

test('createLLM: leaves a current user-selected Anthropic model alone', () => {
  const llm = createLLM(anthropicSettings({
    models: { anthropic: { fast: 'claude-opus-4-6', smart: 'claude-opus-4-6' } }
  }));
  assert.equal(llm.model, 'claude-opus-4-6');
});

// ---- Output-token-limit truncation -----------------------------------------
// Reasoning models spend hidden tokens from the same output budget, so a stop at
// the limit must be visible instead of a silently cut-off (or blank) answer.

function openaiSettings(overrides) {
  return Object.assign({
    provider: 'openai',
    smart: false,
    apiKeys: { openai: 'test-key' },
    models: { openai: { fast: 'gpt-test-fast', smart: 'gpt-test-smart' } }
  }, overrides || {});
}

async function collect(llm) {
  const tokens = [];
  const result = await llm.stream({ system: 's', turns: [{ role: 'user', text: 'q' }], onToken: t => tokens.push(t) });
  return { result, tokens };
}

const CUT_OFF_NOTICE = /cut off at the model's output limit/;

test('OpenAI finish_reason "length" after visible text appends a cut-off notice to the stream and the result', async () => {
  openaiChunks = [
    { choices: [{ delta: { content: 'The answer is' }, finish_reason: null }] },
    { choices: [{ delta: { content: ' partly' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] }
  ];
  const { result, tokens } = await collect(createLLM(openaiSettings()));
  assert.equal(tokens.length, 3);
  assert.deepEqual(tokens.slice(0, 2), ['The answer is', ' partly']);
  assert.match(tokens[2], CUT_OFF_NOTICE);
  assert.match(tokens[2], /^\n\n_\(.*\)_$/);
  assert.equal(result, 'The answer is partly' + tokens[2]);
});

test('OpenAI finish_reason "length" with no visible text reports the token limit, not a generic empty response', async () => {
  openaiChunks = [
    { choices: [{ delta: { reasoning: 'hidden thinking' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] }
  ];
  const llm = createLLM(openaiSettings({ smart: true }));
  await assert.rejects(collect(llm), (error) => {
    assert.match(error.message, /OpenAI model gpt-test-smart used its entire output limit \(16384 tokens\) on reasoning/);
    assert.match(error.message, /Fast and Smart/);
    assert.doesNotMatch(error.message, /empty response/);
    return true;
  });
});

test('the token-limit message honors a per-request maxTokens override', async () => {
  openaiChunks = [{ choices: [{ delta: {}, finish_reason: 'length' }] }];
  const llm = createLLM(openaiSettings());
  await assert.rejects(
    llm.stream({ system: 's', turns: [], maxTokens: 4500, onToken: () => {} }),
    /output limit \(4500 tokens\)/
  );
  assert.equal(capturedCompletionRequest.max_completion_tokens, 4500);
});

test('an empty response without a token-limit stop keeps the generic empty-response error', async () => {
  openaiChunks = [{ choices: [{ delta: {}, finish_reason: 'stop' }] }];
  await assert.rejects(collect(createLLM(openaiSettings())), /returned an empty response from gpt-test-fast/);
});

test('OpenAI finish_reason "stop" returns the text unchanged with no notice', async () => {
  openaiChunks = [
    { choices: [{ delta: { content: 'Complete answer.' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] }
  ];
  const { result, tokens } = await collect(createLLM(openaiSettings()));
  assert.equal(result, 'Complete answer.');
  assert.deepEqual(tokens, ['Complete answer.']);
});

test('OpenAI-compatible providers (Custom) also surface a "length" stop', async () => {
  openaiChunks = [
    { choices: [{ delta: { content: 'Partial' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] }
  ];
  const { result } = await collect(createLLM(createCustomSettings()));
  assert.match(result, /^Partial\n\n_\(/);
  assert.match(result, CUT_OFF_NOTICE);
});

test('Anthropic stop_reason "max_tokens" appends the cut-off notice', async () => {
  anthropicEvents = [
    { type: 'message_start', message: { stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half an' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 2000 } },
    { type: 'message_stop' }
  ];
  const { result, tokens } = await collect(createLLM(anthropicSettings({ models: {} })));
  assert.equal(tokens[0], 'Half an');
  assert.match(tokens[1], CUT_OFF_NOTICE);
  assert.equal(result, 'Half an' + tokens[1]);
});

test('Anthropic stop_reason "end_turn" adds no notice; "max_tokens" with only thinking throws the token-limit error', async () => {
  anthropicEvents = [
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } }
  ];
  assert.equal((await collect(createLLM(anthropicSettings({ models: {} })))).result, 'Done.');

  anthropicEvents = [
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null } }
  ];
  await assert.rejects(collect(createLLM(anthropicSettings({ models: {} }))), /Anthropic model .* used its entire output limit \(8192 tokens\) on reasoning/);
});

test('Gemini finishReason MAX_TOKENS appends the cut-off notice', async () => {
  geminiChunks = [
    { text: 'Gemini partial', candidates: [{ content: { parts: [{ text: 'Gemini partial' }] } }] },
    { text: undefined, candidates: [{ finishReason: 'MAX_TOKENS' }] }
  ];
  const { result, tokens } = await collect(createLLM(geminiSettings({ models: {} })));
  assert.equal(tokens[0], 'Gemini partial');
  assert.match(tokens[1], CUT_OFF_NOTICE);
  assert.equal(result, 'Gemini partial' + tokens[1]);
});

test('Gemini MAX_TOKENS with no text throws the token-limit error; STOP adds no notice', async () => {
  geminiChunks = [{ text: undefined, candidates: [{ finishReason: 'MAX_TOKENS' }] }];
  await assert.rejects(collect(createLLM(geminiSettings({ models: {} }))), /Gemini model .* used its entire output limit/);

  geminiChunks = [{ text: 'All good', candidates: [{ finishReason: 'STOP' }] }];
  assert.equal((await collect(createLLM(geminiSettings({ models: {} })))).result, 'All good');
});

test('built-in OpenRouter routes both tiers to its fixed endpoint and recognizes gateway stop signals', async () => {
  const settings = { provider: 'openrouter', apiKeys: { custom: 'other', openrouter: 'router-key' },
    baseUrl: 'https://example.com/v1', models: { openrouter: { fast: 'a/b', smart: 'c/d' } } };
  for (const [i, final] of [
    { choices: [], finish_reason: 'length' },
    { choices: [], native_finish_reason: 'MAX_TOKENS' },
    { choices: [{ delta: {}, native_finish_reason: 'MAX_TOKENS' }] }
  ].entries()) {
    openaiChunks = [{ choices: [{ delta: { content: 'partial' } }] }, final];
    const { tokens } = await collect(createLLM({ ...settings, smart: !!i }));
    assert.match(tokens[1], CUT_OFF_NOTICE);
    assert.equal(tokens.length, 2);
    assert.equal(capturedClientOptions.baseURL, 'https://openrouter.ai/api/v1');
    assert.equal(capturedClientOptions.apiKey, 'router-key');
    assert.equal(capturedCompletionRequest.model, i ? 'c/d' : 'a/b');
  }
});

test('low effort applies only to opted-in automatic direct OpenAI answers and retries rejected parameters', async () => {
  openaiChunks = DEFAULT_OPENAI_CHUNKS;
  const params = { system: 's', turns: [], onToken() {}, autoLiveAnswer: true };
  const llm = createLLM(openaiSettings({ liveLowReasoning: true }));
  await llm.stream(params);
  assert.equal(capturedCompletionRequest.reasoning_effort, 'low');
  for (const [client, options] of [
    [llm, { ...params, autoLiveAnswer: false }],
    [createLLM(openaiSettings()), params],
    [createLLM(createCustomSettings({ liveLowReasoning: true })), params]
  ]) {
    await client.stream(options);
    assert.equal(capturedCompletionRequest.reasoning_effort, undefined);
  }
  try {
    rejectLowEffort = true;
    assert.equal(await llm.stream(params), 'ok');
    assert.equal(capturedCompletionRequest.reasoning_effort, undefined);
  } finally { rejectLowEffort = false; }
});

test('every provider gets reasoning-sized output budgets: 8192 fast, 16384 smart', async () => {
  await collect(createLLM(openaiSettings()));
  assert.equal(capturedCompletionRequest.max_completion_tokens, 8192);
  await collect(createLLM(openaiSettings({ smart: true })));
  assert.equal(capturedCompletionRequest.max_completion_tokens, 16384);
  anthropicEvents = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }];
  await collect(createLLM(anthropicSettings({ smart: true })));
  assert.equal(anthropicRequests.at(-1).max_tokens, 16384);
});

test('a model that rejects the output budget is retried once at the ceiling it reports, then remembered', async () => {
  const tooLarge = (limit) => (request) => request.max_completion_tokens > limit
    ? Object.assign(new Error(`400 max_tokens is too large: ${request.max_completion_tokens}. This model supports at most ${limit} completion tokens, whereas you provided ${request.max_completion_tokens}.`), { status: 400 })
    : null;
  rejectCompletion = tooLarge(4096);
  const settings = createCustomSettings({ smart: true, models: { custom: { fast: 'legacy/model', smart: 'legacy/model' } } });
  const tokens = [];
  const text = await createLLM(settings).stream({ system: 's', turns: [{ role: 'user', text: 'q' }], onToken: t => tokens.push(t) });
  assert.equal(text, 'ok');
  assert.deepEqual(tokens, ['ok']);
  assert.deepEqual(completionRequests.map(r => r.max_completion_tokens), [16384, 4096]);
  // A later request to the same model starts at the accepted ceiling.
  completionRequests = [];
  await collect(createLLM(settings));
  assert.deepEqual(completionRequests.map(r => r.max_completion_tokens), [4096]);
});

test('Anthropic output-limit rejections retry at the reported maximum', async () => {
  anthropicEvents = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'fine' } }];
  rejectAnthropic = (request) => request.max_tokens > 8000
    ? Object.assign(new Error(`400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: ${request.max_tokens} > 8000, which is the maximum allowed number of output tokens for claude-old"}}`), { status: 400 })
    : null;
  const { result } = await collect(createLLM(anthropicSettings({ smart: true, models: { anthropic: { smart: 'claude-old-limit' } } })));
  assert.equal(result, 'fine');
  assert.deepEqual(anthropicRequests.map(r => r.max_tokens), [16384, 8000]);
});

test('an unparseable output-limit rejection falls back to 4096; unrelated 400s are not retried', async () => {
  rejectCompletion = (request) => request.max_completion_tokens > 4096
    ? Object.assign(new Error('400 Invalid max_completion_tokens value'), { status: 400 }) : null;
  await collect(createLLM(createCustomSettings({ models: { custom: { fast: 'vague/model', smart: 'vague/model' } } })));
  assert.deepEqual(completionRequests.map(r => r.max_completion_tokens), [8192, 4096]);

  completionRequests = [];
  rejectCompletion = () => Object.assign(new Error('400 Invalid image data'), { status: 400 });
  await assert.rejects(collect(createLLM(createCustomSettings({ models: { custom: { fast: 'other/model', smart: 'other/model' } } }))), /Invalid image data/);
  assert.equal(completionRequests.length, 1);

  completionRequests = [];
  rejectCompletion = () => Object.assign(new Error('max_tokens is too large'), { status: 429 });
  await assert.rejects(collect(createLLM(createCustomSettings({ models: { custom: { fast: 'busy/model', smart: 'busy/model' } } }))));
  assert.equal(completionRequests.length, 1);
});
