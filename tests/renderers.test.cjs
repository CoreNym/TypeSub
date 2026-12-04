const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function rendererSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', 'src', name), 'utf8');
}

test('a cursor never takes over the last page of OBS text', () => {
  const context = vm.createContext({
    document: { getElementById: () => ({}), body: {} },
    EventSource: class {},
    ResizeObserver: class { observe() {} }
  });
  vm.runInContext(rendererSource('overlay.js'), context);

  const wrap = (vertical, limit) => {
    const classes = new Set();
    const cursor = { classList: classes };
    const makeBox = (advance, depth) => vertical ? { width: depth, height: advance } : { width: advance, height: depth };
    const glyphs = ['A', 'B', 'C', 'D'];
    const boxes = glyphs.map(() => makeBox(20, 35));
    const lines = context.wrap(glyphs, boxes, vertical, limit, 40, cursor, makeBox(3, 21));
    assert.equal(lines.length, 1);
    assert.deepEqual(Array.from(lines[0].items), ['C', 'D', cursor]);
    return classes;
  };

  assert.ok(wrap(false, 41).has('inset'));
  assert.ok(wrap(true, 41).has('inset'));
  assert.equal(wrap(false, 43).size, 0);
});

test('manual caption input submits only committed composition text', () => {
  const context = vm.createContext({});
  vm.runInContext(rendererSource('app.js').replace(/\nbootstrap\(\);\s*$/, ''), context);

  const trackEvents = () => {
    const handlers = new Map();
    return {
      addEventListener(type, handler) { handlers.set(type, handler); },
      dispatch(type, event = {}) { handlers.get(type)(event); }
    };
  };
  const input = { ...trackEvents(), value: '' };
  const replay = trackEvents();
  const submitted = [];
  context.wireManualCaptionInput(input, replay, (replaying) => submitted.push({ value: input.value, replaying }));

  input.dispatch('compositionstart');
  input.value = 'ni';
  input.dispatch('input', { isComposing: true });
  replay.dispatch('click');
  assert.deepEqual(submitted, []);

  input.value = '\u4f60';
  input.dispatch('input', { isComposing: true });
  input.dispatch('compositionend');
  input.dispatch('input', { isComposing: false, inputType: 'insertCompositionText' });
  assert.deepEqual(submitted, [{ value: '\u4f60', replaying: undefined }]);

  input.dispatch('compositionstart');
  input.value += 'hao';
  input.dispatch('input', { isComposing: true });
  input.value = '\u4f60';
  input.dispatch('compositionend');
  assert.equal(submitted.length, 1);

  input.value += '!';
  input.dispatch('input');
  replay.dispatch('click');
  assert.deepEqual(submitted.slice(1), [
    { value: '\u4f60!', replaying: undefined },
    { value: '\u4f60!', replaying: true }
  ]);

  input.dispatch('compositionstart');
  input.value = '\u4f60';
  input.dispatch('compositionend');
  // The demo button changes the field without dispatching an input event.
  input.value = 'Sample caption';
  input.value = '\u4f60';
  input.dispatch('input', { inputType: 'insertFromPaste' });
  assert.deepEqual(submitted.slice(3), [
    { value: '\u4f60', replaying: undefined },
    { value: '\u4f60', replaying: undefined }
  ]);
});

test('the macOS WebKit adapter routes studio requests', async () => {
  const source = rendererSource('native-host.js');
  const requests = [];
  const host = { postMessage: message => requests.push(message) };
  const window = { webkit: { messageHandlers: { typeSub: host } } };
  vm.runInNewContext(source, { window });
  const receive = window.receiveTypeSub;

  const runtime = window.typeSub.getRuntime();
  const save = window.typeSub.saveAiConfig({ model: 'caption-model', apiKey: undefined });
  assert.deepEqual(requests.map(({ method }) => method), ['runtime', 'ai']);
  assert.equal(Object.hasOwn(requests[1].args[0], 'apiKey'), false);
  receive({ type: 'response', id: requests[1].id, error: 'Could not save' });
  receive({ type: 'response', id: requests[0].id, data: { version: '1.0' } });
  await assert.rejects(save, /Could not save/);
  assert.deepEqual(await runtime, { version: '1.0' });

  const frames = [];
  window.typeSub.onEngineFrame((frame) => frames.push(frame));
  receive({ type: 'frame', data: { typed: '字幕' } });
  assert.deepEqual(frames, [{ typed: '字幕' }]);
});

test('session export saves a timed UTF-8 subtitle snapshot and handles empty sessions and cancellation', async () => {
  const button = {};
  const cues = [];
  const saves = [];
  const feedback = [];
  let saved = false;
  const context = vm.createContext({
    document: { getElementById: () => button },
    window: { typeSub: {
      getTranscript: async () => cues,
      exportSrt: async content => { saves.push(content); return saved; }
    } }
  });
  vm.runInContext(rendererSource('app.js').replace(/\nbootstrap\(\);\s*$/, ''), context);
  context.showToast = message => feedback.push(message);
  await context.exportSessionSrt();
  assert.deepEqual(saves, []);
  assert.deepEqual(feedback, ['本轮还没有已断句的字幕']);
  cues.push({ startMs: 1250, endMs: 2034, text: '你好' },
    { startMs: 3600005, endMs: 3603000, text: 'Hello\n\nworld' });
  await context.exportSessionSrt();
  assert.equal(feedback.length, 1);
  saved = true;
  await context.exportSessionSrt();
  assert.equal(feedback.at(-1), 'SRT 字幕已导出');
  assert.equal(saves[1], '1\r\n00:00:01,250 --> 00:00:02,034\r\n你好\r\n\r\n2\r\n01:00:00,005 --> 01:00:03,000\r\nHello world\r\n\r\n');
  assert.equal(button.disabled, false);
});
