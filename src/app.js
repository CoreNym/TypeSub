const DEFAULT_SETTINGS = {
  orientation: 'horizontal',
  direction: 'center',
  pinyin: true,
  tone: true,
  pinyinSize: 55,
  verticalAnchor: 'top',
  centerMode: 'block',
  fontFamily: 'Microsoft YaHei UI',
  fontSize: 64,
  backgroundMode: 'transparent',
  textColor: '#ffffff',
  outlineColor: '#081019',
  backgroundColor: '#18d27b',
  outlineWidth: 3,
  animation: 'typewriter',
  minInterval: 45,
  cursorBlink: true,
  autoFade: true,
  fadeSeconds: 4,
  microphoneId: '',
  preset: 'gaming',
  language: 'zh-CN'
};
const state = {
  settings: { ...DEFAULT_SETTINGS },
  recognition: 'idle',
  speechModel: null,
  microphones: [],
  refreshingMicrophones: false,
  canvasVisible: true,
  typed: '',
  runtime: null
};
let microphone;
let microphoneScan = 0;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

const $ = (id) => document.getElementById(id);
const q = (selector) => document.querySelector(selector);
const qa = (selector) => [...document.querySelectorAll(selector)];
function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  $('toast-stack').appendChild(toast);
  setTimeout(() => toast.remove(), 3400);
}

function updateCaptionCount(frame) {
  if (frame?.event !== 'frame' || frame.typed === state.typed) return;
  state.typed = frame.typed || '';
  $('caption-count').textContent = `${Array.from(graphemes.segment(state.typed)).length} 字`;
}

function setCanvasVisibility(visible) {
  state.canvasVisible = visible;
  $('canvas-label').textContent = visible ? '隐藏字幕' : '显示字幕';
  $('canvas-icon').classList.toggle('off', visible);
  $('toggle-canvas').setAttribute('aria-pressed', String(!visible));
}

function setSettings(next) {
  state.settings = { ...state.settings, ...next };
  bindControlsFromState();
  window.typeSub.saveConfig(state.settings).catch((error) => showToast(error.message, 'error'));
}

function bindControlsFromState() {
  const s = state.settings;
  $('pinyin-toggle').checked = s.pinyin;
  $('tone-toggle').checked = s.tone;
  $('tone-toggle').disabled = !s.pinyin;
  renderRange('pinyin-size', 'pinyin-size-value', s.pinyinSize, '%');
  $('vertical-anchor').value = s.verticalAnchor; $('center-mode').value = s.centerMode;
  $('font-family').value = s.fontFamily;
  renderRange('font-size', 'font-size-value', s.fontSize, ' pt');
  $('vertical-position').hidden = s.orientation !== 'vertical';
  $('background-mode').value = s.backgroundMode; $('text-color').value = s.textColor;
  $('outline-color').value = s.outlineColor; $('background-color').value = s.backgroundColor;
  renderRange('outline-width', 'outline-value', s.outlineWidth, ' px');
  const animation = $('caption-animation');
  animation.value = s.animation;
  if (animation.selectedIndex < 0) animation.value = DEFAULT_SETTINGS.animation;
  $('animation-status').textContent = animation.selectedOptions[0].textContent;
  $('karaoke-help').hidden = s.animation !== 'karaoke';
  $('cursor-blink').disabled = s.animation === 'instant' || s.animation === 'karaoke';
  $('caption-interval').disabled = s.animation === 'instant';
  renderRange('caption-interval', 'caption-interval-value', s.minInterval, ' ms');
  $('cursor-blink').checked = s.cursorBlink;
  $('auto-fade').checked = s.autoFade;
  $('fade-seconds').disabled = !s.autoFade;
  renderRange('fade-seconds', 'fade-seconds-value', s.fadeSeconds, ' s');
  renderMicrophoneOptions();
  qa('#orientation-switch button').forEach((button) => button.classList.toggle('selected', button.dataset.value === s.orientation));
  qa('.layout-choice').forEach((button) => button.classList.toggle('selected', button.dataset.direction === s.direction));
  qa('.preset-card').forEach((card) => {
    const selected = card.dataset.preset === s.preset;
    card.classList.toggle('selected', selected);
    card.setAttribute('aria-pressed', String(selected));
  });
}

function renderRange(id, output, value, unit) {
  const input = $(id);
  input.value = value;
  const position = (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min));
  input.style.setProperty('--range-value', `${position * 100}%`);
  $(output).textContent = `${value}${unit}`;
}

function renderMicrophoneOptions() {
  const select = $('microphone-device');
  const selected = state.settings.microphoneId;
  const options = [new Option('系统默认麦克风', '')];
  for (const device of state.microphones) {
    options.push(new Option(device.label || `麦克风 ${options.length}`, device.deviceId));
  }
  if (selected && !state.microphones.some((device) => device.deviceId === selected)) {
    options.push(new Option('上次选择的麦克风（暂不可用）', selected));
  }
  select.replaceChildren(...options);
  select.value = selected;
  const switching = ['starting', 'stopping'].includes(state.recognition) || state.refreshingMicrophones;
  const busy = switching || state.recognition === 'listening';
  select.disabled = busy || !state.runtime;
  $('refresh-microphones').disabled = busy || !state.runtime;
  $('toggle-recognition').disabled = $('input-recognition').disabled = switching || !state.runtime;
  $('microphone-hint').textContent = state.refreshingMicrophones ? '正在读取麦克风列表…'
    : busy ? '暂停识别后可以切换麦克风。'
      : state.microphones.length ? '' : '如果列表只有系统默认，请点击「刷新设备」以读取设备名称。';
}

async function scanMicrophones() {
  const scan = ++microphoneScan;
  const microphones = (await navigator.mediaDevices.enumerateDevices()).filter((device) =>
    device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default');
  if (scan === microphoneScan) {
    state.microphones = microphones;
    renderMicrophoneOptions();
  }
  return microphones;
}

function openMicrophone(deviceId) {
  const audio = { channelCount: 1, autoGainControl: false };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return navigator.mediaDevices.getUserMedia({ audio });
}

function microphoneError(error) {
  switch (error.name) {
    case 'NotAllowedError':
      return '请在系统隐私设置中允许 Typesub 使用麦克风。';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '找不到所选麦克风。请重新连接，或在「输入」中改选其他设备。';
    case 'NotReadableError':
      return '无法打开麦克风。请检查连接，以及设备是否被其他程序占用。';
    default:
      return error.message || '无法读取麦克风。';
  }
}

async function refreshMicrophones() {
  state.refreshingMicrophones = true;
  renderMicrophoneOptions();
  let stream;
  try {
    const devices = await scanMicrophones();
    if (!devices.some((device) => device.label)) {
      // Read device names while the application has an active microphone track.
      stream = await openMicrophone('');
      await scanMicrophones();
    }
  } catch (error) {
    showToast(microphoneError(error), 'error');
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
    state.refreshingMicrophones = false;
    renderMicrophoneOptions();
  }
}

function showView(name) {
  qa('.nav-item').forEach((button) => {
    const selected = button.dataset.view === name;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  qa('.view').forEach((view) => view.classList.toggle('active', view.id === `view-${name}`));
  $('page-title').textContent = { studio: '工作台', history: '字幕历史', settings: '设置' }[name];
  $('page-subtitle').hidden = name !== 'studio';
  q('.main-content').scrollTop = 0;
}

function renderSpeechModel() {
  const model = state.speechModel;
  if (!model) return;
  const progress = model.progress;
  const label = model.installed ? '已安装，可离线识别' : progress?.phase === 'extracting'
    ? '正在校验与解包…' : progress && Number.isFinite(progress.percent) ? `下载中 ${progress.percent}%`
      : progress ? '正在安装…' : '未下载';
  $('state-asr-model').textContent = label;
  $('input-model-status').textContent = label;
  $('model-card').hidden = model.installed;
  for (const id of ['model-progress', 'input-model-progress']) {
    if (Number.isFinite(progress?.percent)) $(id).value = progress.percent;
    else $(id).removeAttribute('value');
    $(id).hidden = !progress;
  }
  updateRecognitionControls();
  qa('[data-download-model]').forEach((button) => {
    button.hidden = model.installed;
    button.disabled = Boolean(progress);
  });
}

async function downloadSpeechModel() {
  const model = state.speechModel;
  if (!model || model.installed || model.progress) return;
  model.progress = { phase: 'downloading', percent: 0 };
  renderSpeechModel();
  try {
    const result = await window.typeSub.downloadSpeechModel();
    if (!result.ok) throw new Error(result.message);
    state.speechModel = result.model;
    showToast('语音模型已下载，可离线识别');
  } catch (error) {
    showToast(error.message || '模型下载失败，请重试', 'error');
  } finally {
    state.speechModel.progress = null;
    renderSpeechModel();
  }
}

function renderMicrophoneLevel(value) {
  const level = `${Math.round(value)}%`;
  $('level-value').textContent = level;
  $('level-bar').style.width = level;
}

function closeMicrophone() {
  const active = microphone;
  microphone = undefined;
  active?.stream?.getTracks().forEach((track) => track.stop());
  active?.context?.close().catch(() => {});
}

function updateRecognitionControls() {
  const active = state.recognition === 'listening';
  const needsModel = state.speechModel && !state.speechModel.installed;
  const label = active ? '停止识别' : needsModel ? '安装模型' : '开始识别';
  $('recognition-label').textContent = label;
  $('input-recognition').textContent = label;
  $('recognition-icon').className = `action-icon ${active ? 'stop-icon' : needsModel ? 'download-icon' : 'mic-icon'}`;
  $('preview-state').textContent = active ? '实时' : '预览';
  $('engine-status').textContent = active ? 'sherpa-onnx 本地模型' : '未启动';
  $('workspace-status').textContent = active ? '麦克风工作中' : $('source-value').textContent;
  $('workspace-status').classList.toggle('listening', active);
  q('.health-dot').classList.toggle('listening', active);
}

function setRecognition(status, label, detail) {
  state.recognition = status;
  $('header-status').textContent = $('diagnostic-recognition').textContent = label;
  $('header-status').title = detail;
  updateRecognitionControls();
  renderMicrophoneOptions();
  if (status !== 'listening') {
    $('level-value').textContent = '--';
    $('level-bar').style.width = '0%';
  }
}

function demoText() {
  closeMicrophone();
  const text = t('欢迎来到 Typesub，字幕正在逐个出现。');
  $('test-caption').value = text;
  setRecognition('demo', '示例字幕', '正在播放示例');
  window.typeSub.submitCaption(text, { startTest: true }).catch((error) => showToast(error.message, 'error'));
}

function manualCaption(replay = false) {
  closeMicrophone();
  const text = $('test-caption').value.trim();
  const revise = state.recognition === 'manual' && !replay;
  setRecognition('manual', text ? '手动测试' : '待机', text ? '字幕已发送至画布' : '等待识别');
  window.typeSub.submitCaption(text, { revise, optimize: replay }).catch((error) => showToast(error.message, 'error'));
}

function wireManualCaptionInput(input, replay, submit) {
  let compositionStartValue;
  let compositionEndValue;
  input.addEventListener('compositionstart', () => {
    compositionStartValue = input.value;
    compositionEndValue = undefined;
  });
  input.addEventListener('compositionend', () => {
    const changed = input.value !== compositionStartValue;
    compositionStartValue = undefined;
    compositionEndValue = input.value;
    if (changed) submit();
  });
  input.addEventListener('input', (event) => {
    if (event.isComposing || compositionStartValue !== undefined) return;
    const compositionInput = event.inputType === 'insertCompositionText' || event.inputType === 'insertFromComposition';
    const alreadyHandled = compositionInput && input.value === compositionEndValue;
    compositionEndValue = undefined;
    if (!alreadyHandled) submit();
  });
  replay.addEventListener('click', () => {
    if (compositionStartValue === undefined) submit(true);
  });
}

function renderOverlayStatus({ overlayUrl, overlayError, overlayStatus }) {
  const ready = Boolean(overlayUrl);
  const preview = $('obs-preview');
  if (ready && preview.getAttribute('src') !== overlayUrl) preview.src = overlayUrl;
  if (!ready) preview.removeAttribute('src');
  preview.hidden = !ready;
  $('preview-placeholder').hidden = ready;
  $('preview-placeholder').textContent = overlayError ? 'OBS 浏览器源不可用' : '正在连接 OBS 浏览器源…';
  $('obs-url').value = overlayUrl || '';
  $('copy-obs-url').disabled = !ready;
  $('copy-obs-url').hidden = !ready && Boolean(overlayError);
  $('retry-obs').hidden = !overlayError;
  const message = $('source-error');
  message.hidden = !overlayError;
  if (overlayError) {
    message.textContent = overlayError.code === 'port-in-use'
      ? `OBS 端口 ${overlayError.port} 已被占用。关闭占用程序后重试。`
      : overlayError.message || 'OBS 浏览器来源未能启动。';
  }
  $('source-value').textContent = ready ? '已就绪' : overlayError ? '不可用' : overlayStatus || '启动中';
  $('diagnostic-source').textContent = ready ? '127.0.0.1 · 在线' : '不可用';
  updateRecognitionControls();
}

async function toggleRecognition() {
  if (state.refreshingMicrophones) return;
  if (['starting', 'stopping'].includes(state.recognition)) return;
  if (state.recognition === 'listening') {
    setRecognition('stopping', '正在暂停', '正在关闭麦克风');
    closeMicrophone();
    try {
      await window.typeSub.stopRecognition();
    } catch (error) {
      showToast(error.message, 'error');
    }
    if (state.recognition === 'stopping') setRecognition('idle', '已停止', '等待识别');
    return;
  }
  if (!state.speechModel?.installed) {
    showView('settings');
    $('settings-input').open = true;
    q('#settings-input [data-download-model]').focus();
    return;
  }
  setRecognition('starting', '正在启动', '正在打开麦克风');
  const active = {};
  microphone = active;
  try {
    active.stream = await openMicrophone(state.settings.microphoneId);
    if (microphone !== active) {
      active.stream.getTracks().forEach((track) => track.stop());
      return;
    }
    active.stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (microphone !== active) return;
      closeMicrophone();
      window.typeSub.stopRecognition();
      setRecognition('idle', '识别已停止', '麦克风已断开，可在「输入」中切换');
      scanMicrophones().catch(() => {});
    });
    scanMicrophones().catch(() => {});
    const context = new AudioContext({ sampleRate: 16000 });
    active.context = context;
    await context.audioWorklet.addModule('./microphone-worklet.js');
    if (microphone !== active) return;
    const source = context.createMediaStreamSource(active.stream);
    const worklet = new AudioWorkletNode(context, 'typesub-microphone', {
      numberOfOutputs: 0,
      processorOptions: { chunkSize: Math.round(context.sampleRate / 10) }
    });
    worklet.port.onmessage = ({ data }) => {
      if (microphone !== active || state.recognition !== 'listening' || !active.id) return;
      window.typeSub.sendSpeechAudio(active.id, data);
      const rms = Math.sqrt(data.reduce((sum, sample) => sum + sample * sample, 0) / data.length);
      renderMicrophoneLevel(Math.min(100, rms * 300));
    };
    source.connect(worklet);
    await context.resume();
    if (microphone !== active) return;
    const result = await window.typeSub.startRecognition(context.sampleRate);
    if (microphone !== active) {
      if (result.ok) window.typeSub.stopRecognition(result.id);
      return;
    }
    if (!result.ok) throw new Error(result.message);
    active.id = result.id;
  } catch (error) {
    if (microphone !== active) return;
    closeMicrophone();
    setRecognition('idle', '待机', '等待识别');
    showToast(microphoneError(error), 'error');
  }
}

function clearCaption() {
  window.typeSub.submitCaption('', { clear: true }).catch((error) => showToast(error.message, 'error'));
  showToast('字幕画布已清空');
}

function applyPreset(name) {
  const presets = {
    gaming: { direction: 'center', orientation: 'horizontal', fontSize: 64, outlineWidth: 3, backgroundMode: 'green', pinyin: true },
    voice: { direction: 'left', orientation: 'horizontal', fontSize: 56, outlineWidth: 2, backgroundMode: 'green', pinyin: false },
    teaching: { direction: 'right', orientation: 'vertical', fontSize: 58, outlineWidth: 3, backgroundMode: 'black', pinyin: true }
  };
  setSettings({ ...presets[name], preset: name });
}

function srtTimestamp(ms) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(ms % 1000, 3)}`;
}

function historyRow(cue) {
  const row = document.createElement('li');
  const timestamp = document.createElement('small');
  timestamp.textContent = srtTimestamp(cue.startMs).slice(0, -4);
  const caption = document.createElement('span');
  caption.textContent = cue.text;
  row.append(timestamp, caption);
  return row;
}

async function connectHistory() {
  const list = $('history-list');
  let pending = [];
  function apply(change) {
    if (change.reset) list.replaceChildren();
    else {
      const row = historyRow(change.cue);
      const existing = list.children[change.index];
      if (existing) existing.replaceWith(row);
      else list.append(row);
    }
    $('history-empty').hidden = Boolean(list.childElementCount);
  }
  window.typeSub.onTranscriptChange(change => {
    if (pending) pending.push(change);
    else apply(change);
  });
  try {
    const cues = await window.typeSub.getTranscript();
    list.replaceChildren(...cues.map(historyRow));
    $('history-empty').hidden = Boolean(cues.length);
  } catch (error) {
    showToast(error.message, 'error');
  }
  pending.forEach(apply);
  pending = null;
}

function formatSrt(cues) {
  return cues.map(({ startMs, endMs, text }, index) => {
    const line = text.replace(/[\r\n]+/g, ' ').trim();
    return `${index + 1}\r\n${srtTimestamp(startMs)} --> ${srtTimestamp(endMs)}\r\n${line}\r\n\r\n`;
  }).join('');
}

async function exportSessionSrt() {
  const button = $('export-srt');
  button.disabled = true;
  try {
    const cues = await window.typeSub.getTranscript();
    if (!cues.length) {
      showToast('本轮还没有已断句的字幕');
      return;
    }
    if (await window.typeSub.exportSrt(formatSrt(cues))) showToast('SRT 字幕已导出');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

function renderAiProvider() {
  const ai = state.runtime.config.ai;
  const provider = $('ai-provider').value;
  const profile = ai.profiles[provider];
  const modelPreset = $('ai-model-preset');
  modelPreset.replaceChildren(...profile.models.map(model => new Option(model, model)), new Option('自定义模型', ''));
  modelPreset.value = profile.models.includes(profile.model) ? profile.model : '';
  $('ai-preset-field').hidden = !profile.models.length;
  $('ai-model-field').hidden = Boolean(modelPreset.value);
  $('ai-model').value = modelPreset.value ? '' : profile.model;
  $('ai-base-url').value = profile.baseUrl;
  $('ai-base-url').readOnly = provider !== 'custom';
  $('ai-api-key').value = '';
  $('ai-api-key').placeholder = profile.hasKey ? '已保存；留空保持不变' : '未设置时直接使用原文';
  $('clear-ai-key').disabled = !profile.hasKey;
  $('ai-status').textContent = provider !== ai.provider ? '保存后切换服务商' :
    profile.hasKey && profile.model ? '已启用' : '未设置，使用原文';
}

function openShortcuts(failure) {
  const runtime = state.runtime;
  for (const input of qa('[data-shortcut]')) input.value = runtime.shortcuts[input.dataset.shortcut] || '';
  $('shortcut-required').hidden = !runtime.shortcutSetupRequired;
  $('cancel-shortcuts').hidden = runtime.shortcutSetupRequired;
  $('shortcut-error').textContent = failure?.message || '';
  $('shortcut-dialog').showModal();
  const inputs = qa('[data-shortcut]');
  (inputs.find(input => input.dataset.shortcut === failure?.action) || inputs[0]).focus();
}

function recordShortcut(event) {
  if (event.key === 'Tab' || event.key === 'Escape') return;
  event.preventDefault();
  if (event.repeat || ['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return;
  const input = event.currentTarget;
  if (['Backspace', 'Delete'].includes(event.key)) {
    input.value = '';
  } else {
    const key = event.key === ' ' ? 'Space' : event.key.replace(/^Arrow/, '');
    const modifiers = [];
    if (event.ctrlKey) modifiers.push('Ctrl');
    if (event.altKey) modifiers.push('Alt');
    if (event.shiftKey) modifiers.push('Shift');
    if (event.metaKey) modifiers.push('Super');
    const letter = /^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : undefined;
    const digit = /^Digit[0-9]$/.test(event.code) ? event.code.slice(5) : undefined;
    const primary = /^[a-z0-9]$/i.test(key) ? key.toUpperCase() : letter || digit || key;
    const functionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(primary);
    if (!functionKey && (!modifiers.length || !/^(?:[A-Z0-9]|Space|Up|Down|Left|Right)$/.test(primary))) {
      $('shortcut-error').textContent = '请选择组合键或功能键。';
      return;
    }
    input.value = [...modifiers, primary].join('+');
  }
  $('shortcut-error').textContent = '';
}

function wireShortcutEditor() {
  const dialog = $('shortcut-dialog');
  const inputs = qa('[data-shortcut]');
  for (const input of inputs) input.addEventListener('keydown', recordShortcut);
  $('edit-shortcuts').addEventListener('click', () => openShortcuts());
  $('cancel-shortcuts').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (state.runtime.shortcutSetupRequired) event.preventDefault();
  });
  $('save-shortcuts').addEventListener('click', async () => {
    const bindings = Object.fromEntries(inputs.filter(input => input.value).map(input => [input.dataset.shortcut, input.value]));
    const button = $('save-shortcuts');
    button.disabled = true;
    try {
      const result = await window.typeSub.saveShortcuts(bindings);
      if (!result.ok) {
        $('shortcut-error').textContent = result.message;
        inputs.find(input => input.dataset.shortcut === result.action)?.focus();
        return;
      }
      state.runtime.shortcuts = bindings;
      state.runtime.shortcutSetupRequired = false;
      dialog.close();
    } catch (error) {
      $('shortcut-error').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function wireEvents() {
  wireShortcutEditor();
  connectHistory();
  $('export-srt').addEventListener('click', exportSessionSrt);
  qa('[data-language-select]').forEach((select) => select.addEventListener('change', async (event) => {
    setLanguage(event.target.value);
    $('animation-status').textContent = $('caption-animation').selectedOptions[0].textContent;
    await window.typeSub.saveLanguage(event.target.value);
  }));
  $('copy-obs-url').addEventListener('click', async () => {
    try {
      await window.typeSub.copyText($('obs-url').value);
      showToast('OBS URL 已复制');
    } catch (error) {
      showToast(error.message, 'error');
    }
  });
  $('retry-obs').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      renderOverlayStatus(await window.typeSub.retryOverlay());
    } catch {
      renderOverlayStatus({ overlayError: { code: 'unavailable' } });
    } finally {
      button.disabled = false;
    }
  });
  const saveAi = async (clearKey) => {
    const provider = $('ai-provider').value;
    if (!provider) return;
    const result = await window.typeSub.saveAiConfig(clearKey ? { provider, apiKey: '' } : {
      provider,
      apiKey: $('ai-api-key').value || undefined,
      baseUrl: $('ai-base-url').value,
      model: $('ai-model-preset').value || $('ai-model').value
    });
    if (!result.ok) {
      showToast(result.message, 'error');
      return;
    }
    state.runtime.config.ai = result;
    renderAiProvider();
    showToast(clearKey ? 'API Key 已清除' : 'AI 设置已保存');
  };
  $('ai-provider').addEventListener('change', renderAiProvider);
  $('ai-model-preset').addEventListener('change', () => {
    $('ai-model-field').hidden = Boolean($('ai-model-preset').value);
    if (!$('ai-model-field').hidden) $('ai-model').focus();
  });
  $('save-ai').addEventListener('click', () => saveAi(false));
  $('clear-ai-key').addEventListener('click', () => saveAi(true));
  qa('.nav-item').forEach((button) => button.addEventListener('click', () => showView(button.dataset.view)));
  $('settings-back').addEventListener('click', () => {
    showView('studio');
    q('[data-view="settings"]').focus();
  });
  $('microphone-device').addEventListener('change', (event) => setSettings({ microphoneId: event.target.value }));
  $('refresh-microphones').addEventListener('click', refreshMicrophones);
  navigator.mediaDevices?.addEventListener('devicechange', () => scanMicrophones().catch(() => {}));
  $('toggle-recognition').addEventListener('click', toggleRecognition);
  $('input-recognition').addEventListener('click', toggleRecognition);
  $('try-demo').addEventListener('click', demoText);
  wireManualCaptionInput($('test-caption'), $('replay-caption'), manualCaption);
  $('clear-caption').addEventListener('click', clearCaption);
  $('clear-test').addEventListener('click', () => { $('test-caption').value = ''; clearCaption(); });
  $('test-caption').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) $('replay-caption').click();
  });
  $('toggle-canvas').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    const visible = !state.canvasVisible;
    button.disabled = true;
    try {
      await window.typeSub.setCaptionVisible(visible);
      setCanvasVisibility(visible);
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
  $('reset-settings').addEventListener('click', () => { setSettings(DEFAULT_SETTINGS); showToast('已恢复默认参数'); });
  $('pinyin-toggle').addEventListener('change', (e) => setSettings({ pinyin: e.target.checked }));
  $('tone-toggle').addEventListener('change', (e) => setSettings({ tone: e.target.checked }));
  $('pinyin-size').addEventListener('input', (e) => setSettings({ pinyinSize: +e.target.value }));
  $('vertical-anchor').addEventListener('change', (e) => setSettings({ verticalAnchor: e.target.value }));
  $('center-mode').addEventListener('change', (e) => setSettings({ centerMode: e.target.value }));
  $('font-family').addEventListener('change', (e) => setSettings({ fontFamily: e.target.value }));
  $('font-size').addEventListener('input', (e) => setSettings({ fontSize: +e.target.value }));
  $('background-mode').addEventListener('change', (e) => setSettings({ backgroundMode: e.target.value }));
  $('text-color').addEventListener('input', (e) => setSettings({ textColor: e.target.value }));
  $('outline-color').addEventListener('input', (e) => setSettings({ outlineColor: e.target.value }));
  $('background-color').addEventListener('input', (e) => setSettings({ backgroundColor: e.target.value }));
  $('outline-width').addEventListener('input', (e) => setSettings({ outlineWidth: +e.target.value }));
  $('caption-animation').addEventListener('change', (e) => setSettings({ animation: e.target.value }));
  $('caption-interval').addEventListener('input', (e) => setSettings({ minInterval: +e.target.value }));
  $('auto-fade').addEventListener('change', event => setSettings({ autoFade: event.target.checked }));
  $('fade-seconds').addEventListener('input', event => setSettings({ fadeSeconds: Number(event.target.value) }));
  $('cursor-blink').addEventListener('change', (e) => setSettings({ cursorBlink: e.target.checked }));
  qa('#orientation-switch button').forEach((button) => button.addEventListener('click', () => setSettings({ orientation: button.dataset.value })));
  qa('.layout-choice').forEach((button) => button.addEventListener('click', () => setSettings({ direction: button.dataset.direction })));
  qa('[data-download-model]').forEach((button) => button.addEventListener('click', downloadSpeechModel));
  qa('.preset-card').forEach((card) => card.addEventListener('click', () => applyPreset(card.dataset.preset)));
  $('open-data').addEventListener('click', () => window.typeSub.openPath('data'));
  $('open-log-folder').addEventListener('click', () => window.typeSub.openPath('logs'));
  $('export-diagnostics').addEventListener('click', async () => {
    const report = {
      generatedAt: new Date().toISOString(),
      app: 'TypeSub',
      version: state.runtime?.version,
      runtime: state.runtime ? { dataDir: state.runtime.dataDir } : {},
      speechModel: state.speechModel,
      settings: { ...state.settings, microphoneId: undefined },
      privacy: t('此诊断信息不包含音频和字幕内容')
    };
    try {
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `typesub-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      showToast('诊断信息已导出');
    } catch (error) {
      showToast(error.message, 'error');
    }
  });
  window.typeSub.onSpeech((event) => {
    if (event.type === 'download' && state.speechModel) {
      state.speechModel.progress = event.progress;
      renderSpeechModel();
    } else if (event.type === 'status' && event.status === 'listening' && microphone && state.recognition === 'starting') {
      microphone.id = event.id;
      setRecognition('listening', '监听中', '等待语音');
    } else if (event.type === 'status' && event.status === 'error') {
      closeMicrophone();
      setRecognition('idle', '识别已停止', '请检查语音输入');
      showToast(event.message, 'error');
    }
  });
  window.typeSub.onEngineFrame(updateCaptionCount);
  window.typeSub.onHotkey((action, key) => {
    if (!state.runtime || state.runtime.shortcutSetupRequired || ($('shortcut-dialog').open && document.hasFocus())) {
      const field = document.activeElement;
      if (key && field?.dataset.shortcut && document.hasFocus()) {
        field.value = key;
        $('shortcut-error').textContent = '';
      }
      return;
    }
    if (action === 'toggleCanvas') $('toggle-canvas').click();
    if (action === 'toggleRecognition') toggleRecognition();
    if (action === 'clear') clearCaption();
  });
}

async function bootstrap() {
  wireEvents();
  bindControlsFromState();
  let runtime;
  try {
    runtime = await window.typeSub.getRuntime();
  } catch (error) {
    showToast(error.message, 'error');
    return;
  }
  setLanguage(runtime.config?.language);
  state.runtime = runtime;
  if (runtime.shortcutSetupRequired || runtime.shortcutFailure) openShortcuts(runtime.shortcutFailure);
  state.settings = { ...DEFAULT_SETTINGS, ...(runtime.config?.settings || {}) };
  renderOverlayStatus(runtime);
  $('version-label').textContent = `Typesub v${runtime.version}`;
  const ai = runtime.config.ai;
  $('ai-provider').replaceChildren(...Object.entries(ai.profiles).map(([id, profile]) => new Option(profile.name, id)));
  $('ai-provider').value = ai.provider;
  renderAiProvider();
  bindControlsFromState();
  state.speechModel = runtime.speechModel;
  renderSpeechModel();
  setRecognition('idle', '待机', '等待识别');
  setCanvasVisibility(runtime.captionVisible);
  scanMicrophones().catch(() => {});
  $('data-path').textContent = runtime.dataDir; $('log-path').textContent = runtime.logPath;
}

bootstrap();
