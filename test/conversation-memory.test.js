const test = require('node:test');
const assert = require('node:assert/strict');
const { TRUNCATION_NOTICE } = require('../src/llm');
const {
  createConversationMemory,
  historyPromptFor,
  shouldUseHistory,
  DEFAULT_MAX_EXCHANGES
} = require('../src/conversation-memory');
const { createFeatureRunner } = require('../src/feature-runner');

// ---- pure module -----------------------------------------------------------

test('buildTurns returns history oldest-first, alternating roles, ending with the new request', () => {
  const memory = createConversationMemory();
  assert.deepEqual(memory.buildTurns('now'), [{ role: 'user', text: 'now' }]);
  memory.record({ user: 'q1', assistant: 'a1' });
  memory.record({ user: 'q2', assistant: 'a2' });
  assert.deepEqual(memory.buildTurns('q3'), [
    { role: 'user', text: 'q1' },
    { role: 'assistant', text: 'a1' },
    { role: 'user', text: 'q2' },
    { role: 'assistant', text: 'a2' },
    { role: 'user', text: 'q3' }
  ]);
});

test('keeps only the most recent exchanges up to the cap', () => {
  const memory = createConversationMemory({ maxExchanges: 3 });
  for (let i = 1; i <= 5; i++) memory.record({ user: 'q' + i, assistant: 'a' + i });
  assert.deepEqual(memory.exchanges().map((e) => e.user), ['q3', 'q4', 'q5']);
  assert.equal(DEFAULT_MAX_EXCHANGES, 3);
});

test('drops oldest exchanges first when the character budget is exceeded', () => {
  const memory = createConversationMemory({ maxExchanges: 10, maxChars: 100 });
  memory.record({ user: 'old', assistant: 'x'.repeat(60) });
  memory.record({ user: 'mid', assistant: 'y'.repeat(30) });
  assert.deepEqual(memory.exchanges().map((e) => e.user), ['old', 'mid']);
  memory.record({ user: 'new', assistant: 'z'.repeat(30) });
  assert.deepEqual(memory.exchanges().map((e) => e.user), ['mid', 'new']);
  const total = memory.exchanges().reduce((sum, e) => sum + e.user.length + e.assistant.length, 0);
  assert.ok(total <= 100);
});

test('a single oversized exchange is truncated to the budget, keeping the start of the answer', () => {
  const memory = createConversationMemory({ maxChars: 200 });
  memory.record({ user: 'Question: ' + 'q'.repeat(300), assistant: 'START' + 'a'.repeat(1000) });
  const [only] = memory.exchanges();
  assert.ok(only.user.length + only.assistant.length <= 200);
  assert.ok(only.user.length <= 50);
  assert.ok(only.assistant.startsWith('START'));
  assert.match(only.assistant, /truncated\]$/);
});

test('empty or whitespace-only text is never recorded', () => {
  const memory = createConversationMemory();
  assert.equal(memory.record({ user: 'q', assistant: '   ' }), false);
  assert.equal(memory.record({ user: '', assistant: 'a' }), false);
  assert.equal(memory.record({}), false);
  assert.deepEqual(memory.exchanges(), []);
});

test('reset clears history and rejects answers that started before the reset', () => {
  const memory = createConversationMemory();
  memory.record({ user: 'q1', assistant: 'a1' });
  const startedAt = memory.generation;
  memory.reset();
  assert.deepEqual(memory.exchanges(), []);
  assert.equal(memory.record({ user: 'q2', assistant: 'a2', generation: startedAt }), false);
  assert.deepEqual(memory.buildTurns('q3'), [{ role: 'user', text: 'q3' }]);
  assert.equal(memory.record({ user: 'q3', assistant: 'a3', generation: memory.generation }), true);
});

test('exchanges() returns copies that cannot mutate stored history', () => {
  const memory = createConversationMemory();
  memory.record({ user: 'q', assistant: 'a' });
  memory.exchanges()[0].assistant = 'tampered';
  assert.equal(memory.exchanges()[0].assistant, 'a');
});

test('history prompts omit the embedded transcript and only Ask consumes history', () => {
  assert.equal(historyPromptFor('ask', { userText: ' explain step 2 ', built: 'Recent conversation:\nThem: hi\n\nQuestion: explain step 2' }), 'Question: explain step 2');
  assert.equal(historyPromptFor('answerThis', { userText: 'Tell me about yourself' }), 'Answer this interviewer question: "Tell me about yourself"');
  assert.doesNotMatch(historyPromptFor('recap', { built: 'Full interview transcript:\nThem: secret' }), /secret/);
  assert.equal(historyPromptFor('leetcode', { built: 'Solve the coding problem shown in the screenshot.' }), 'Solve the coding problem shown in the screenshot.');
  assert.equal(shouldUseHistory('ask'), true);
  assert.equal(shouldUseHistory('ask', { autoLiveAnswer: true }), false);
  for (const mode of ['assist', 'say', 'followup', 'recap', 'leetcode', 'answerThis']) assert.equal(shouldUseHistory(mode), false, mode);
});

// ---- runFeature integration -------

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function harness() {
  const events = [], streams = [];
  const state = { busy: false };
  const memory = createConversationMemory();
  const runner = createFeatureRunner({
    state, conversationMemory: memory,
    getDisplayId: () => null, getScreenPermission: () => 'granted', getResourceIndex: () => null,
    cancelPendingLiveAnswer() {}, clearLastAutoAnswer() {},
    MODES: {
      ask: { needsScreen: false, userBubble: null, build: ({ userText }) => 'Recent conversation:\nThem: hi\n\nQuestion: ' + userText },
      assist: { needsScreen: false, userBubble: null, build: () => 'Recent conversation:\nThem: hi\n\nRespond now.' },
      answerThis: { needsScreen: false, userBubble: null, build: ({ userText }) => 'Answer this specific interview question:\n\n"' + userText + '"' }
    },
    store: { getSettings: () => ({ provider: 'test', smart: true }) },
    createLLM: () => ({
      ready: true,
      model: 'test-model',
      stream: (options) => { const d = deferred(); streams.push({ options, ...d }); return d.promise; }
    }),
    transcript: [],
    send: (channel, data) => events.push({ channel, data }), recordEvent: () => {},
    captureScreenshot: async () => 'image'
  });
  const context = { ...runner, state };
  // Run one request to completion (or failure) and return what was sent.
  async function run(mode, text, outcome, runOptions) {
    const pending = context.runFeature(mode, text, runOptions);
    await new Promise((resolve) => setImmediate(resolve));
    const stream = streams.at(-1);
    if (outcome.resolve !== undefined) stream.resolve(outcome.resolve);
    if (outcome.reject) stream.reject(outcome.reject);
    if (outcome.stop) context.stopResponse();
    if (outcome.beforeSettle) outcome.beforeSettle();
    await pending;
    return stream.options.turns;
  }
  return { context, events, streams, memory, run };
}

test('an Ask follow-up is sent with the previous completed answer before the new question', async () => {
  const h = harness();
  const first = await h.run('ask', 'Solve two sum', { resolve: 'Step 1: hash map. Step 2: scan.' });
  assert.equal(first.length, 1);
  const second = await h.run('ask', 'explain step 2', { resolve: 'Step 2 scans once.' });
  assert.deepEqual(second, [
    { role: 'user', text: 'Question: Solve two sum' },
    { role: 'assistant', text: 'Step 1: hash map. Step 2: scan.' },
    { role: 'user', text: 'Recent conversation:\nThem: hi\n\nQuestion: explain step 2' }
  ]);
  assert.equal(h.context.state.busy, false);
});

test('stopped and failed responses are not remembered', async () => {
  const h = harness();
  await h.run('ask', 'stopped one', { stop: true });
  assert.equal(h.events.at(-1).data.stopped, true);
  await h.run('ask', 'failed one', { reject: new Error('provider down') });
  assert.ok(h.events.some((e) => e.channel === 'llm:error'));
  assert.deepEqual(h.memory.exchanges(), []);
  const turns = await h.run('ask', 'next', { resolve: 'ok' });
  assert.equal(turns.length, 1);
});

test('live answers stay single-turn but a typed follow-up can refer to the answer shown', async () => {
  const h = harness();
  await h.run('ask', 'earlier question', { resolve: 'earlier answer' });
  const live = await h.run('answerThis', 'Tell me about yourself', { resolve: 'I build tools.' }, { autoLiveAnswer: true, question: 'Tell me about yourself' });
  assert.equal(live.length, 1);
  const assist = await h.run('assist', '', { resolve: 'Say this.' });
  assert.equal(assist.length, 1);
  const followUp = await h.run('ask', 'make that shorter', { resolve: 'Short.' });
  assert.deepEqual(followUp.filter((t) => t.role === 'assistant').map((t) => t.text), ['earlier answer', 'I build tools.', 'Say this.']);
  assert.equal(followUp.at(-1).role, 'user');
});

test('clearing the conversation mid-stream keeps that answer out of later requests', async () => {
  const h = harness();
  await h.run('ask', 'first', { resolve: 'first answer' });
  await h.run('ask', 'second', { beforeSettle: () => h.memory.reset(), resolve: 'second answer' });
  assert.deepEqual(h.memory.exchanges(), []);
  const turns = await h.run('ask', 'third', { resolve: 'third answer' });
  assert.equal(turns.length, 1);
});

test('a typed follow-up remembers the partial answer without the display notice', async () => {
  const h = harness();
  await h.run('ask', 'first', { resolve: 'Partial answer' + TRUNCATION_NOTICE });
  const turns = await h.run('ask', 'continue', { resolve: 'rest' });
  assert.equal(turns[1].text, 'Partial answer');
});
