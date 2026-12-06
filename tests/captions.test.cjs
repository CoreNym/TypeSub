const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCaptionPipeline } = require('../electron/caption-pipeline.cjs');
const { createOverlayServer, startConfiguredOverlay } = require('../electron/overlay-server.cjs');
const { improveCaption } = require('../electron/ai-caption.cjs');
const { readAiSettings, updateAiSettings, profileFor } = require('../electron/ai-settings.cjs');

test('switching AI providers preserves legacy settings and isolates credentials', () => {
  const legacy = { baseUrl: 'http://localhost:1234/v1', model: 'local', encryptedKey: 'old' };
  const settings = readAiSettings(legacy);
  assert.equal(settings.provider, 'custom');
  assert.deepEqual(profileFor(settings), legacy);
  const anthropic = updateAiSettings(settings, { provider: 'anthropic' });
  assert.equal(profileFor(anthropic).model, 'claude-haiku-5-5');
  assert.equal(profileFor(anthropic).encryptedKey, undefined);
  assert.deepEqual(profileFor(updateAiSettings(anthropic, { provider: 'custom' })), legacy);
  const cleared = updateAiSettings(anthropic, { provider: 'custom', apiKey: '' });
  assert.equal(cleared.provider, 'anthropic');
  assert.equal(profileFor(cleared, 'custom').encryptedKey, undefined);
  const changed = updateAiSettings(settings, { provider: 'custom', baseUrl: 'https://example.org/v1' });
  assert.equal(profileFor(changed).encryptedKey, undefined);
  assert.throws(() => updateAiSettings(settings, { provider: 'custom', baseUrl: '' }));
  assert.equal(readAiSettings({ baseUrl: 'https://api.deepseek.com/v1/' }).provider, 'deepseek');
  assert.equal(profileFor(readAiSettings({ encryptedKey: 'old' })).model, '');
});

test('ASR is displayed immediately and an old AI correction cannot replace new speech', async () => {
  const commands = [];
  const pending = [];
  const captions = createCaptionPipeline({
    command: (...args) => { commands.push(args); return true; },
    aiConfig: () => ({ apiKey: 'test', model: 'test' }),
    onAiError: assert.fail,
    improve: (_text, _config, { signal }) => new Promise((resolve) => pending.push({ signal, resolve }))
  });

  captions.submit('原始字幕', { optimize: true });
  assert.deepEqual(commands, [['start', '原始字幕']]);
  captions.submit('下一段');
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve('已過時的校正');
  await new Promise(setImmediate);
  assert.deepEqual(commands.at(-1), ['start', '下一段']);

  captions.submit('下一段說完了', { revise: true, optimize: true });
  pending[1].resolve('下一段說完了。');
  await new Promise(setImmediate);
  assert.deepEqual(commands.slice(-2), [['partial', '下一段說完了'], ['partial', '下一段說完了。']]);
});

test('skips the API when optional settings are empty and rejects truncated answers', async () => {
  const text = '原始字幕';
  assert.equal(await improveCaption(text, {}, { fetch: assert.fail }), text);
  const fetch = async (url, options) => {
    assert.equal(url.href, 'http://127.0.0.1:1234/v1/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.messages[1].content, text);
    assert.equal(body.reasoning_effort, undefined);
    return Response.json({ choices: [{ finish_reason: 'length', message: { content: '原始' } }] });
  };
  assert.equal(await improveCaption(text, {
    baseUrl: 'http://127.0.0.1:1234/v1/chat/completions', apiKey: 'test', model: 'model'
  }, { fetch }), text);
});

test('AI timeout keeps the raw caption and releases the request', async () => {
  const commands = [];
  await new Promise((resolve) => {
    const captions = createCaptionPipeline({
      command: (...args) => { commands.push(args); return true; },
      aiConfig: () => ({ apiKey: 'test', model: 'test' }),
      onAiError: resolve,
      improve: (text, config, options) => improveCaption(text, config, {
        ...options, timeoutMs: 20,
        fetch: (_url, { signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      })
    });
    captions.submit('原始字幕', { optimize: true });
  });
  assert.deepEqual(commands, [['start', '原始字幕']]);
});

test('OBS reconnect gets the latest frame and receives updates on the private URL', async () => {
  const overlay = createOverlayServer();
  const url = await overlay.start();
  let reader;
  try {
    assert.equal((await fetch(new URL('/', url))).status, 404);
    assert.equal((await fetch(url)).status, 200);
    overlay.publish({ typed: '舊字幕' });
    const response = await fetch(new URL('events', url));
    reader = response.body.getReader();
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const decoder = new TextDecoder();
    assert.match(decoder.decode((await reader.read()).value), /舊字幕/);
    overlay.publish({ typed: '即時字幕', visible: false });
    assert.match(decoder.decode((await reader.read()).value), /"typed":"即時字幕".*"visible":false/);
  } finally {
    await reader?.cancel();
    overlay.close();
  }
});

test('OBS preserves the saved URL during a port conflict and retries the same address', async (t) => {
  const token = 'a'.repeat(48);
  const first = createOverlayServer({ token });
  t.after(() => first.close());
  const initialConfig = { overlayToken: token, settings: { pinyin: true } };
  let config = initialConfig;
  const readConfig = () => config;
  const writes = [];
  const writeConfig = (value) => {
    writes.push(value);
    config = value;
  };
  const original = await startConfiguredOverlay(first, readConfig, writeConfig, assert.fail);
  const savedPort = Number(new URL(original.overlayUrl).port);
  assert.deepEqual(writes, [{ ...initialConfig, overlayPort: savedPort }]);
  assert.equal(original.overlayError, null);

  const overlay = createOverlayServer({ token, port: savedPort });
  t.after(() => overlay.close());
  const errors = [];
  const start = () => startConfiguredOverlay(overlay, readConfig, writeConfig, (error) => errors.push(error.code));

  assert.deepEqual(await start(), { overlayUrl: '', overlayError: { code: 'port-in-use', port: savedPort } });
  assert.deepEqual(errors, ['EADDRINUSE']);
  assert.equal(writes.length, 1);
  assert.equal(config.overlayToken, token);
  assert.equal(config.overlayPort, savedPort);

  first.close();
  const retried = await Promise.all([start(), start()]);
  assert.deepEqual(retried, [original, original]);
  assert.equal(writes.length, 1);
});

test('session export keeps one timed cue per final utterance and applies accepted AI edits in place', async () => {
  const corrections = [];
  const captions = createCaptionPipeline({
    command: () => true,
    aiConfig: () => ({ apiKey: 'test', model: 'test' }),
    improve: () => new Promise(resolve => corrections.push(resolve)),
    onAiError: assert.fail
  });
  const final = { type: 'final', text: '你好', startMs: 300, endMs: 1500 };
  captions.submitSpeech({ type: 'partial', text: '你' }, false);
  captions.submitSpeech(final, true);
  corrections[0]('你好！');
  await new Promise(setImmediate);
  captions.submitSpeech({ ...final, startMs: 2200, endMs: 3100 }, false);
  captions.clear();
  corrections[1]('迟到的校对');
  captions.submit('手动测试');
  await new Promise(setImmediate);
  assert.deepEqual(captions.getTranscript(), [
    { startMs: 300, endMs: 1500, text: '你好！' },
    { startMs: 2200, endMs: 3100, text: '你好' }
  ]);
  captions.startTranscript();
  assert.deepEqual(captions.getTranscript(), []);
});

test('global shortcut updates can swap actions and roll back a partial registration', () => {
  const { createShortcuts } = require('../electron/shortcuts.cjs');
  const keys = new Map();
  const dispatched = [];
  const manager = createShortcuts({
    register(key, listener) {
      if (key === 'Ctrl+X' || keys.has(key)) return false;
      keys.set(key, listener);
      return true;
    },
    unregister: key => keys.delete(key)
  }, (...args) => dispatched.push(args));
  const original = { clear: 'Ctrl+A', toggleCanvas: 'Ctrl+B' };
  assert.equal(manager.apply(original).ok, true);
  assert.equal(manager.apply({ clear: 'Ctrl+A', toggleCanvas: 'Ctrl+A' }).ok, false);
  assert.equal(manager.apply({ clear: 'Ctrl+X', toggleCanvas: 'Ctrl+C' }).ok, false);
  assert.deepEqual([...keys.keys()].sort(), ['Ctrl+A', 'Ctrl+B']);
  keys.get('Ctrl+A')();
  assert.deepEqual(dispatched.pop(), ['clear', 'Ctrl+A']);
  assert.equal(manager.apply({ clear: 'Ctrl+B', toggleCanvas: 'Ctrl+A' }).ok, true);
  keys.get('Ctrl+A')();
  assert.deepEqual(dispatched.pop(), ['toggleCanvas', 'Ctrl+A']);
  manager.apply({});
  assert.equal(keys.size, 0);
  assert.equal(manager.restore({ ...original, toggleRecognition: 'Ctrl+X' }).action, 'toggleRecognition');
  assert.deepEqual([...keys.keys()].sort(), ['Ctrl+A', 'Ctrl+B']);
});

test('silence fades only fully typed final speech and cancels on the next utterance', () => {
  const { createCaptionFade } = require('../electron/caption-fade.cjs');
  let pending;
  const changes = [];
  const fade = createCaptionFade(value => changes.push(value), {
    clearTimeout() { pending = undefined; },
    setTimeout(callback, ms) { pending = { callback, ms }; return pending; }
  });
  fade.speech(false);
  fade.text('短句');
  fade.frame('短句');
  assert.equal(pending, undefined);
  fade.speech(true);
  fade.text('短句。');
  fade.frame('短句');
  assert.equal(pending, undefined);
  fade.frame('短句。');
  assert.equal(pending.ms, 4000);
  fade.text('短句！');
  assert.equal(pending, undefined);
  fade.frame('短句！');
  pending.callback();
  fade.speech(false);
  fade.text('下一句');
  fade.frame('');
  assert.deepEqual(changes, [true]);
  fade.frame('下');
  assert.deepEqual(changes, [true, false]);
  fade.speech(true);
  fade.text('结束');
  fade.frame('结束');
  fade.configure({ fadeSeconds: 10 });
  assert.equal(pending.ms, 10000);
  fade.configure({ autoFade: false });
  assert.equal(pending, undefined);
});
