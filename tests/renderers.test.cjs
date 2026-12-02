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

test('the same studio adapter routes requests through both native window hosts', async () => {
  const source = rendererSource('native-host.js');
  for (const platform of ['mac', 'windows']) {
    const requests = [];
    const classes = new Set();
    const host = { postMessage: (message) => requests.push(message) };
    const window = {};
    let receive;
    if (platform === 'mac') window.webkit = { messageHandlers: { typeSub: host } };
    else window.chrome = { webview: { ...host, addEventListener: (_, callback) => { receive = (data) => callback({ data }); } } };
    vm.runInNewContext(source, { window, document: { documentElement: { classList: classes } } });
    if (platform === 'mac') receive = window.receiveTypeSub;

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
    assert.equal(classes.has('native-windows'), platform === 'windows');
  }
});
