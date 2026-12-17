// Run with Electron so the test uses the production window, preload and renderer.
const { app, globalShortcut } = require('electron');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'typesub-studio-test-'));
app.setPath('appData', profile);
app.setPath('userData', profile);
app.setPath('sessionData', profile);

async function checkLayout() {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const selector = document.querySelector('[data-language-select]');
  const failures = [];
  for (const language of ['zh-CN', 'en']) {
    document.querySelector('[data-view="settings"]').click();
    selector.value = language;
    selector.dispatchEvent(new Event('change'));
    for (const group of document.querySelectorAll('#view-settings details')) group.open = true;
    for (const tab of document.querySelectorAll('.nav-item')) {
      tab.click();
      await frame();
      const page = document.querySelector('.view.active');
      const content = document.querySelector('.main-content');
      if (page.id !== 'view-' + tab.dataset.view || !page.getBoundingClientRect().height ||
          content.scrollWidth > content.clientWidth + 1 ||
          document.documentElement.scrollWidth > innerWidth + 1) {
        failures.push([language, tab.dataset.view, innerWidth, content.scrollWidth, content.clientWidth]);
      }
    }
  }
  document.querySelector('[data-view="studio"]').click();
  return failures;
}

async function verifyAnimations(js, sourceUrl, win) {
  const preview = win.webContents.mainFrame.frames.find(frame => frame.url === sourceUrl);
  const read = expression => preview.executeJavaScript(expression);
  const select = async mode => {
    await js(`(() => {
      const input = document.getElementById('caption-animation');
      input.value = '${mode}';
      input.dispatchEvent(new Event('change'));
    })()`);
    assert.equal((await js('window.typeSub.getRuntime()')).config.settings.animation, mode);
  };
  const waitFor = async expression => {
    for (let i = 0; !await read(expression); i++) {
      assert.ok(i < 100, `Preview did not show ${expression}`);
      await delay(15);
    }
  };
  await js(`document.getElementById('caption-interval').value = '180';
    document.getElementById('caption-interval').dispatchEvent(new Event('input'))`);
  const play = () => js(`document.getElementById('test-caption').value = '你好世界';
    document.getElementById('replay-caption').click()`);
  for (const mode of ['typewriter', 'fade', 'pop', 'slide', 'bounce', 'glitch', 'karaoke']) {
    await select(mode);
    const before = await read('frame.cueId ?? 0');
    await play();
    await waitFor(`frame.cueId > ${before} && !pendingRender && caption.querySelector('.character')?.textContent === '你' && frame.typed === '你'`);
    if (mode === 'typewriter') {
      assert.equal(await read(`caption.querySelectorAll('.character').length`), 1);
      assert.ok(await read(`!!caption.querySelector('.cursor')`));
      await select('instant');
      await waitFor(`frame.typed === '你好世界' && caption.querySelectorAll('.character').length === 4`);
      assert.equal(await read(`caption.getAnimations({subtree:true}).length`), 0);
      await play();
      await waitFor(`frame.cueId > ${before + 1} && frame.typed === '你好世界'`);
    } else if (mode === 'karaoke') {
      assert.equal(await read(`caption.querySelectorAll('.upcoming').length`), 3);
      await waitFor(`caption.querySelector('.singing .character')?.textContent === '好'`);
      if (process.env.TYPESUB_TEST_SCREENSHOT) {
        const bounds = await js(`(() => {
          const { x, y, width, height } = document.getElementById('obs-preview').getBoundingClientRect();
          return { x: Math.round(x), y: Math.round(y), width: Math.floor(width), height: Math.floor(height) };
        })()`);
        const image = await win.webContents.capturePage(bounds);
        fs.writeFileSync(process.env.TYPESUB_TEST_SCREENSHOT, image.toPNG());
      }
    } else {
      assert.ok(await read(`caption.getAnimations({subtree:true}).some(a => a.animationName === '${mode}')`), mode);
      await waitFor(`frame.typed === '你好' && caption.querySelectorAll('.character').length === 2`);
      assert.ok(await read(`parseFloat(caption.querySelector('.glyph').style.animationDelay) < 0`), 'First glyph must not restart');
    }
  }
  await js(`document.querySelector('#orientation-switch [data-value="vertical"]').click()`);
  await select('slide');
  await play();
  await waitFor(`stage.classList.contains('vertical') && caption.getAnimations({subtree:true}).some(a => a.animationName === 'slide')`);
  await js(`document.querySelector('#reset-settings').click()`);
  assert.equal(await js(`document.querySelector('#caption-animation').value`), 'typewriter');
  console.log('All eight overlay animation modes, replay, vertical slide and reset passed');
}

async function verify(win) {
  const js = async expression => {
    try {
      return await win.webContents.executeJavaScript(expression);
    } catch (cause) {
      throw new Error('Renderer check failed: ' + expression, { cause });
    }
  };
  for (let attempt = 0; !await js('!!document.querySelector("#obs-url")?.value'); attempt++) {
    assert.ok(attempt < 100, 'The studio must finish initialization and connect to the OBS service');
    await delay(100);
  }
  assert.equal(await js('document.querySelector("#shortcut-dialog").open'), true);
  assert.equal((await js('window.typeSub.saveShortcuts({})')).ok, false);
  await js(`document.querySelector('[data-shortcut="toggleCanvas"]').dispatchEvent(new KeyboardEvent('keydown', {
    key: 'u', code: 'KeyU', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true
  })); document.querySelector('#save-shortcuts').click();`);
  for (let attempt = 0; await js('document.querySelector("#shortcut-dialog").open'); attempt++) {
    assert.ok(attempt < 50, 'A registered shortcut should complete first-run setup');
    await delay(50);
  }
  const savedKey = 'Ctrl+Alt+Shift+U';
  assert.equal(globalShortcut.isRegistered(savedKey), true);
  assert.equal((await js('window.typeSub.getRuntime()')).shortcuts.toggleCanvas, savedKey);
  win.hide();
  win.webContents.send('hotkey', 'toggleCanvas', savedKey);
  for (let attempt = 0; (await js('window.typeSub.getRuntime()')).captionVisible; attempt++) {
    assert.ok(attempt < 50, 'A hidden studio must still handle shortcuts');
    await delay(50);
  }
  win.webContents.send('hotkey', 'toggleCanvas', savedKey);
  for (let attempt = 0; !(await js('window.typeSub.getRuntime()')).captionVisible; attempt++) {
    assert.ok(attempt < 50);
    await delay(50);
  }
  win.show();
  const sourceUrl = await js('document.querySelector("#obs-url").value');
  for (const hidden of [true, false]) {
    await js('document.querySelector("#toggle-canvas").click()');
    for (let attempt = 0; ; attempt++) {
      const preview = win.webContents.mainFrame.frames.find(frame => frame.url === sourceUrl);
      if (preview && await preview.executeJavaScript('document.querySelector("#stage")?.hidden') === hidden) break;
      assert.ok(attempt < 100, 'The embedded OBS source must follow the visibility button');
      await delay(50);
    }
  }
  await verifyAnimations(js, sourceUrl, win);
  await js(`document.querySelector('#clear-caption').click()`);
  assert.equal(app.name, 'Typesub');
  assert.equal(win.getTitle(), 'Typesub');
  assert.equal(path.basename(process.execPath, '.exe'), 'Typesub');
  win.setMinimumSize(320, 320);
  for (const [width, height] of [[1120, 780], [940, 680], [720, 540], [480, 640]]) {
    win.setContentSize(width, height);
    await delay(100);
    assert.deepEqual(await js('(' + checkLayout.toString() + ')()'), []);
  }
  await js(`document.querySelector('[data-view="settings"]').click();
    const provider = document.querySelector('#ai-provider');
    provider.value = 'anthropic';
    provider.dispatchEvent(new Event('change'));
    document.querySelector('#save-ai').click();`);
  const ai = (await js('window.typeSub.getRuntime()')).config.ai;
  assert.equal(ai.provider, 'anthropic');
  assert.equal(ai.model, ai.profiles.anthropic.models[0]);
  assert.equal(ai.baseUrl, 'https://api.anthropic.com/v1');
  await js(`const modelPreset = document.querySelector('#ai-model-preset');
    modelPreset.value = '';
    modelPreset.dispatchEvent(new Event('change'));
    document.querySelector('#ai-model').value = 'caption-test';
    document.querySelector('#save-ai').click();`);
  assert.equal((await js('window.typeSub.getRuntime()')).config.ai.model, 'caption-test');
  assert.equal((await js('window.typeSub.getRuntime()')).config.language, 'en');
  assert.equal(await js(`document.querySelector('#animation-status').textContent`), 'Typewriter');
  await js('document.querySelector("#settings-back").click()');
  assert.equal(await js('document.querySelector(".view.active").id'), 'view-studio');
  await js(`document.querySelector('[data-view="history"]').click()`);
  assert.equal(await js('document.querySelector("#page-title").textContent'), 'Caption history');
  const cue = { startMs: 1200, endMs: 2100, text: '工作台' };
  async function expectHistory(expected) {
    const readHistory = 'Array.from(document.querySelectorAll("#history-list li span"), node => node.textContent)';
    const deadline = Date.now() + 5000;
    let rows = await js(readHistory);
    while (Date.now() < deadline && !isDeepStrictEqual(rows, expected)) {
      await delay(25);
      rows = await js(readHistory);
    }
    assert.deepEqual(rows, expected);
  }
  win.webContents.send('transcript-change', { index: 0, cue });
  await expectHistory([cue.text]);
  win.webContents.send('transcript-change', { index: 0, cue: { ...cue, text: '工作台。' } });
  await expectHistory(['工作台。']);
  await js(`document.querySelector('[data-view="studio"]').click(); document.querySelector('#try-demo').click();`);
  await js(`document.querySelector('[data-view="history"]').click()`);
  await expectHistory([]);
  await js('document.querySelector("#view-history #export-srt").click()');
  for (let attempt = 0; !await js('document.querySelector("#toast-stack").textContent.includes("No completed captions")'); attempt++) {
    assert.ok(attempt < 50, 'Export should report an empty session');
    await delay(100);
  }
  console.log(process.platform + ': studio, settings, language and AI preferences, four window sizes and SRT export passed');
}

const timeout = setTimeout(() => { console.error('Studio smoke test timed out'); app.exit(1); }, 45000);
app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    try {
      await verify(win);
      clearTimeout(timeout);
      app.quit();
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
});
app.on('quit', () => {
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chromium may still hold the test profile on Windows. */ }
});
require('../electron/main.cjs');
