const { OUTPUT_TOKEN_LIMITS, TRUNCATION_NOTICE, createLLM: defaultCreateLLM } = require('./llm');
const { historyPromptFor, shouldUseHistory } = require('./conversation-memory');
const { appendResourceContext } = require('./resource-context');
const { MODES: defaultModes } = require('./prompts');
const { abortable } = require('./abortable');
const { streamWithSmartFallback } = require('./live-answer-stream');
const { buildInterviewContext, detectCategory } = require('./interview-context');
const { createStreamTokenBatcher } = require('./stream-token-batcher');
const STREAM_INACTIVITY_MS = 25000; // abort a stalled LLM stream so state.busy can't wedge forever
const LIVE_ANSWER_FAST_FALLBACK_MS = 3000;

function createFeatureRunner({
  state, transcript, store, send, recordEvent, conversationMemory,
  captureScreenshot, getDisplayId, getScreenPermission, getResourceIndex,
  cancelPendingLiveAnswer, clearLastAutoAnswer,
  createLLM = defaultCreateLLM, MODES = defaultModes
}) {
  let activeResponseController = null;
  let activeResponseMeta = null;
  function stopResponse() {
    cancelPendingLiveAnswer();
    activeResponseController?.abort();
  }
  async function runFeature(mode, userText, runOptions = {}) {
    if (state.busy) return;
    const def = MODES[mode];
    if (!def) return;
    state.busy = true;
    const streamController = new AbortController();
    activeResponseController = streamController;
    activeResponseMeta = runOptions.autoLiveAnswer
      ? { autoLiveAnswer: true, question: runOptions.question || userText || '', source: runOptions.source || 'final' }
      : { autoLiveAnswer: false };
    let streamSettled = false; // drop stray tokens from a stream we've already abandoned
    let firstTokenAt = 0;
    let winningModel = null;
    const memoryGeneration = conversationMemory.generation;
    const tokenBatcher = createStreamTokenBatcher((text) => send('llm:token', { text }));
    try {
      const settings = store.getSettings();
      const llm = createLLM(settings);
      winningModel = llm.model;
      const userBubble = def.userBubble !== null
        ? def.userBubble
        : (mode === 'ask' ? userText : mode === 'answerThis' ? `"${(userText || '').slice(0, 60)}${userText && userText.length > 60 ? '…' : ''}"` : null);
      const category = mode !== 'leetcode' ? detectCategory(transcript) : null;
      send('llm:start', { userBubble, small: !!def.small, category });

      if (!llm.ready) {
        const message = llm.configurationError || ('Complete the ' + settings.provider + ' provider settings. Model: ' + (llm.model || 'unset') + '.');
        send('llm:error', { message });
        return;
      }

      let imageDataUrl = null;
      if (def.needsScreen) {
        const screenPermissionStatus = getScreenPermission();
        if (screenPermissionStatus !== 'granted') {
          const message = 'Screen & System Audio Recording permission is required. Open System Settings → Privacy & Security → Screen & System Audio Recording, add or enable Clarity, then try again.';
          send('status', { message });
          send('llm:error', { message });
          return;
        }
        try {
          const displayId = getDisplayId();
          imageDataUrl = await abortable(captureScreenshot(displayId), streamController.signal);
          if (!imageDataUrl) throw new Error('No screen source was available.');
        }
        catch (e) {
          if (streamController.signal.aborted) throw e;
          recordEvent({ level: 'error', event: 'screen_capture_failed', msg: e && e.message ? e.message : String(e), frame: 'captureScreenshot', context: { mode } });
          const message = process.platform === 'darwin'
            ? 'Screen capture needs permission — grant Screen Recording to Clarity in System Settings.'
            : process.platform === 'win32'
              ? 'Screen capture failed. Make sure Clarity is not blocked by Windows privacy or security software, then try again.'
              : 'Screen capture failed. Check your desktop capture permissions, then try again.';
          send('status', { message });
          send('llm:error', { message });
          return;
        }
      }

      const settingsForPrompt = store.getSettings();
      const contextBlock = buildInterviewContext(settingsForPrompt, mode, transcript);
      let system = def.buildSystem ? def.buildSystem(contextBlock, settingsForPrompt.aiRules || '') : (def.system || '');
      const built = def.build({ transcript, userText: userText || '' });
      const resourceContextIndex = getResourceIndex();
      if (mode !== 'leetcode' && resourceContextIndex) {
        const recentQuestionContext = transcript
          .filter((turn) => turn.channel === 'them')
          .slice(-5)
          .map((turn) => turn.text)
          .join('\n');
        const resourceQuery = [userText || '', recentQuestionContext].filter(Boolean).join('\n');
        const resourceMatches = resourceContextIndex.search(resourceQuery);
        system = appendResourceContext(system, resourceMatches);
      }

      // Watchdog: a provider that stalls mid-stream would otherwise hang the await forever,
      // leaving state.busy = true and wedging every later question until an app restart.
      let watchdog = null;
      let deadline = null;
      let rearm = () => {};
      const stalled = new Promise((_res, reject) => {
        deadline = setTimeout(() => reject(new Error('The answer took too long. Try a faster model or a shorter question.')), 180000);
        rearm = () => {
          clearTimeout(watchdog);
          watchdog = setTimeout(() => reject(new Error('the model stopped responding (timed out). Please try again.')), STREAM_INACTIVITY_MS);
        };
        rearm();
      });
      let answerText = '';
      try {
        const streamOptions = {
            system,
            signal: streamController.signal,
            // Live answers stay single-turn: they respond to the interviewer, not
            // to an earlier answer, and extra history would only add latency.
            turns: shouldUseHistory(mode, runOptions)
              ? conversationMemory.buildTurns(built)
              : [{ role: 'user', text: built }],
            imageDataUrl,
            autoLiveAnswer: !!runOptions.autoLiveAnswer,
            onProgress: () => { if (!streamSettled && !streamController.signal.aborted) rearm(); },
            onToken: (t) => {
              if (streamSettled || streamController.signal.aborted) return;
              rearm();
              if (!firstTokenAt) {
                firstTokenAt = Date.now();
                if (runOptions.autoLiveAnswer) {
                  recordEvent({
                    level: 'info',
                    event: 'live_answer_latency',
                    frame: 'runFeature',
                    context: {
                      source: runOptions.source || 'final',
                      model: winningModel || llm.model,
                      observedToFirstTokenMs: Math.max(0, firstTokenAt - (Number(runOptions.observedAt) || firstTokenAt)),
                      triggeredToFirstTokenMs: Math.max(0, firstTokenAt - (Number(runOptions.triggeredAt) || firstTokenAt))
                    }
                  });
                }
              }
              tokenBatcher.push(t);
            }
        };
        // Coding answers regularly need more than the conversational token budget
        // once they include a complete implementation plus complexity analysis.
        if (mode === 'leetcode') streamOptions.maxTokens = OUTPUT_TOKEN_LIMITS.coding;
        let answerStream;
        if (runOptions.autoLiveAnswer && !settings.smart) {
          const smartLLM = createLLM({ ...settings, smart: true });
          if (smartLLM.ready && smartLLM.model !== llm.model) {
            answerStream = streamWithSmartFallback({
              fast: llm,
              smart: smartLLM,
              streamOptions,
              signal: streamController.signal,
              fallbackDelayMs: LIVE_ANSWER_FAST_FALLBACK_MS,
              onWinner: (tier, model) => {
                winningModel = model;
                recordEvent({
                  level: 'info',
                  event: 'live_answer_model_winner',
                  frame: 'runFeature',
                  context: { tier, model }
                });
              }
            });
          }
        }
        if (!answerStream) answerStream = llm.stream(streamOptions);
        answerText = await Promise.race([abortable(answerStream, streamController.signal), stalled]);
      } finally {
        if (streamController.signal.aborted) tokenBatcher.cancel();
        else tokenBatcher.flush();
        streamSettled = true;
        clearTimeout(watchdog);
        clearTimeout(deadline);
      }
      // Only completed answers are remembered; stops and errors throw past this.
      // Both llm.stream and streamWithSmartFallback resolve to the full answer text.
      if (!streamController.signal.aborted && typeof answerText === 'string') {
        conversationMemory.record({
          user: historyPromptFor(mode, { userText, built, userBubble }),
          assistant: answerText.endsWith(TRUNCATION_NOTICE) ? answerText.slice(0, -TRUNCATION_NOTICE.length) : answerText,
          generation: memoryGeneration
        });
      }
      send('llm:done', {});
    } catch (e) {
      if (streamController.signal.aborted) {
        send('llm:done', { stopped: true });
        return;
      }
      recordEvent({ level: 'error', event: 'llm_failed', msg: e && e.message ? e.message : String(e), frame: 'runFeature', context: { mode, provider: store.getSettings().provider } });
      if (runOptions.autoLiveAnswer && !firstTokenAt) clearLastAutoAnswer();
      send('llm:error', { message: e && e.message ? e.message : String(e) });
    } finally {
      tokenBatcher.cancel();
      streamSettled = true;
      streamController.abort();
      if (activeResponseController === streamController) activeResponseController = null;
      activeResponseMeta = null;
      state.busy = false;
    }
  }
  return { runFeature, stopResponse, get activeResponseMeta() { return activeResponseMeta; } };
}

module.exports = { createFeatureRunner };
