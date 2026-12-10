// Run as the Electron entry point. The store captures userData at require time.
const { app, BrowserWindow, globalShortcut } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
app.setPath('userData', process.argv[2]);
const registrations = new Map();
globalShortcut.register = (key, handler) => { registrations.set(key, handler); return true; };
require('../../src/applink').startAppLink = () => {};
require('../../main');

app.whenReady().then(async () => {
  const window = BrowserWindow.getAllWindows()[0];
  const run = code => window.webContents.executeJavaScript(code);
  async function until(check) {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for ' + check);
  }
  const visible = id => run('!!document.getElementById(' + JSON.stringify(id) + ')?.getClientRects().length');
  const click = id => run('document.getElementById(' + JSON.stringify(id) + ').click()');
  if (window.webContents.isLoading()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
  await until(() => visible('onboard-scrim'));
  for (let i = 0; i < 5; i++) await click('ob-next');
  assert.equal(await run("document.querySelector('#ob-next').textContent"), 'Done');
  await click('ob-next');
  await until(async () => !await visible('onboard-scrim'));
  await click('logo-btn');
  await until(() => visible('onboard-scrim'));
  assert.deepEqual(await run(`['onboard-scrim','consent-scrim'].map(id => getComputedStyle(document.getElementById(id)).backgroundColor)`),
    ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
  registrations.get('CommandOrControl+,')();
  await until(() => visible('settings-scrim'));
  assert.equal(await run("document.querySelector('#onboard-scrim').getAttribute('aria-hidden')"), 'true');
  await click('s-close');
  await until(async () => !await visible('settings-scrim'));
  assert.equal(await visible('onboard-scrim'), true);
  await click('ob-skip');
  await until(async () => !await visible('onboard-scrim'));
  const buttons = await run(`[...document.querySelectorAll('#action-row button')].map(b => ({
    mode: b.dataset.mode, top: b.getBoundingClientRect().top, width: b.getBoundingClientRect().width
  }))`);
  assert.deepEqual(buttons.map(b => b.mode), ['say', 'assist', 'leetcode', 'followup', 'recap']);
  assert.ok(buttons.every(b => b.width > 0 && b.top === buttons[0].top));
  await click('toolbar-settings-btn');
  assert.ok(await run(`[...document.querySelectorAll('.s-tab')].every(tab => {
    const rect = tab.getBoundingClientRect(), parent = tab.parentElement.getBoundingClientRect();
    return rect.width > 0 && rect.left >= parent.left - 1 && rect.right <= parent.right + 1;
  })`));
  assert.deepEqual(await run(`[getComputedStyle(document.querySelector('#settings')).backdropFilter,
    getComputedStyle(document.querySelector('#settings')).boxShadow]`), ['none','none']);
  await run(`document.querySelector('[data-provider=openrouter]').click();
    document.querySelector('#key-openrouter').value='fixture-key';
    document.querySelector('#model-fast').value='fixture/fast';
    document.querySelector('#model-smart').value='fixture/smart';
    document.querySelector('[data-provider=custom]').click();
    document.querySelector('[data-provider=openrouter]').click();
    document.querySelector('[data-tab=prep]').click();`);
  assert.equal(await run("document.querySelector('#live-low-reasoning').checked"), false);
  await click('live-low-reasoning');
  await run("document.querySelector('[data-tab=transcription]').click()");
  assert.equal(await run("document.querySelector('#save-transcripts-toggle').checked"), true);
  await click('save-transcripts-toggle');
  const store = require('../../src/store');
  assert.equal(store.getSettings().provider, 'openai');
  await click('s-close');
  await until(async () => !await visible('settings-scrim'));
  const saved = store.getSettings();
  assert.equal(saved.apiKeys.openrouter, 'fixture-key');
  assert.equal(saved.provider, 'openrouter');
  assert.deepEqual(saved.models.openrouter, { fast:'fixture/fast', smart:'fixture/smart' });
  assert.equal(saved.saveTranscripts, false);
  assert.equal(saved.liveLowReasoning, true);
  await run("document.dispatchEvent(new KeyboardEvent('keydown', {key:',',metaKey:true}))");
  await until(() => visible('settings-scrim'));
  assert.equal(await run("document.querySelector('#model-fast').value"), 'fixture/fast');
  await click('s-close');
  await until(async () => !await visible('settings-scrim'));
  const send = (channel, payload) => window.webContents.send(channel, payload);
  send('llm:start', { userBubble: 'test math' });
  send('llm:token', { text: 'First $x$.\n\nNext \\[ secretpartial' });
  await until(() => run("!!document.querySelector('.ai-text .katex')"));
  await run("window.firstFormula = document.querySelector('.ai-text .katex')");
  assert.doesNotMatch(await run("document.querySelector('.ai-text').textContent"), /secretpartial/);
  send('llm:token', { text: ' + y\\] done' });
  await until(() => run("document.querySelectorAll('.ai-text .katex').length === 2"));
  assert.equal(await run("window.firstFormula === document.querySelector('.ai-text .katex')"), true);
  send('llm:done', {});
  await until(() => run("!document.querySelector('.ai-text .ai-caret')"));
  assert.match(await run("document.querySelector('.ai-text').textContent"), /done/);
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
