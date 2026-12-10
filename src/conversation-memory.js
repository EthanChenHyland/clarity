'use strict';

// conversation-memory.js — short-term memory of completed Clarity exchanges so
// a typed follow-up ("explain step 2", "make that shorter") can see the answer
// it refers to. Pure and dependency-free: main.js owns the single instance and
// resets it whenever the visible conversation is cleared.

const DEFAULT_MAX_EXCHANGES = 3;
const DEFAULT_MAX_CHARS = 12000;
const TRUNCATION_MARKER = '\n…[earlier answer truncated]';

// Modes that read prior exchanges. Only free-form Ask is a user-typed request
// that can refer back to an earlier answer; the preset modes (Assist, Say,
// Recap, Follow-ups, LeetCode) are self-contained prompts built from the live
// transcript or screen, and feeding them old answers invites repetition.
const HISTORY_MODES = new Set(['ask']);

// The user side of an exchange as remembered. Modes whose prompt embeds the
// live transcript are summarised instead of stored verbatim: the next request
// already carries the fresh transcript, so stale copies would only spend the
// character budget that the previous answers need.
const MODE_SUMMARIES = {
  assist: 'Assist: tell me exactly what to say right now, based on my screen and the conversation.',
  say: 'What should I say next in the interview?',
  followup: 'Suggest follow-up questions for the interviewer.',
  recap: 'Recap this interview.'
};

function historyPromptFor(mode, { userText = '', built = '', userBubble = '' } = {}) {
  const text = String(userText || '').trim();
  if (mode === 'ask') return 'Question: ' + text;
  if (mode === 'answerThis') return 'Answer this interviewer question: "' + text + '"';
  if (MODE_SUMMARIES[mode]) return MODE_SUMMARIES[mode];
  return String(built || userBubble || mode || '').trim();
}

function shouldUseHistory(mode, { autoLiveAnswer = false } = {}) {
  return !autoLiveAnswer && HISTORY_MODES.has(mode);
}

function exchangeLength(exchange) {
  return exchange.user.length + exchange.assistant.length;
}

function truncate(text, limit) {
  if (text.length <= limit) return text;
  if (limit <= TRUNCATION_MARKER.length) return text.slice(0, Math.max(0, limit));
  return text.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

function createConversationMemory({ maxExchanges = DEFAULT_MAX_EXCHANGES, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const limitExchanges = Math.max(0, Math.floor(Number(maxExchanges) || 0));
  const limitChars = Math.max(0, Math.floor(Number(maxChars) || 0));
  let exchanges = [];
  // Bumped by reset(). A response that started before a reset carries the old
  // generation and is dropped when it completes, so clearing the conversation
  // mid-stream cannot resurrect the answer that was on screen.
  let generation = 0;

  function trim() {
    while (exchanges.length > limitExchanges) exchanges.shift();
    let total = exchanges.reduce((sum, exchange) => sum + exchangeLength(exchange), 0);
    while (exchanges.length > 1 && total > limitChars) total -= exchangeLength(exchanges.shift());
    if (exchanges.length === 1 && total > limitChars) {
      // A single oversized exchange (e.g. a long coding answer) is kept but cut
      // down, preferring to keep the start of the answer the user saw first.
      const only = exchanges[0];
      const user = truncate(only.user, Math.min(only.user.length, Math.floor(limitChars / 4)));
      const assistant = truncate(only.assistant, limitChars - user.length);
      exchanges[0] = { user, assistant };
      if (!assistant.trim()) exchanges = [];
    }
  }

  return {
    get generation() { return generation; },

    // Remember a completed exchange. Returns false when it was not stored:
    // empty text, or the conversation was reset since the request began.
    record({ user, assistant, generation: startedGeneration = generation } = {}) {
      if (startedGeneration !== generation) return false;
      const userText = String(user || '').trim();
      const assistantText = String(assistant || '').trim();
      if (!userText || !assistantText) return false;
      exchanges.push({ user: userText, assistant: assistantText });
      trim();
      return exchanges.length > 0;
    },

    reset() {
      exchanges = [];
      generation += 1;
    },

    exchanges() {
      return exchanges.map((exchange) => ({ ...exchange }));
    },

    // Oldest first, alternating user/assistant, ending with the new request so
    // providers that require a final user turn (and the screenshot attached to
    // it) keep working.
    buildTurns(currentUserText) {
      const turns = [];
      for (const exchange of exchanges) {
        turns.push({ role: 'user', text: exchange.user });
        turns.push({ role: 'assistant', text: exchange.assistant });
      }
      turns.push({ role: 'user', text: String(currentUserText || '') });
      return turns;
    }
  };
}

module.exports = {
  createConversationMemory,
  historyPromptFor,
  shouldUseHistory,
  DEFAULT_MAX_EXCHANGES,
  DEFAULT_MAX_CHARS
};
