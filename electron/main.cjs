const { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, net, safeStorage, shell, Tray, Menu, nativeImage, screen, utilityProcess } = require('electron');

const path = require('path');
const { pathToFileURL } = require('node:url');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createOverlayServer, startConfiguredOverlay } = require('./overlay-server.cjs');
const { providers, readAiSettings, profileFor, updateAiSettings } = require('./ai-settings.cjs');
const { createCaptionPipeline } = require('./caption-pipeline.cjs');
const { createSpeechModel } = require('./speech-model.cjs');

const { createShortcuts } = require('./shortcuts.cjs');
const { createCaptionFade } = require('./caption-fade.cjs');

if (process.platform === 'linux') app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');
app.setName(require('../package.json').productName);

const dataDir = path.join(app.getPath('appData'), 'TypeSub');
const configPath = path.join(dataDir, 'config.json');
const logPath = path.join(dataDir, 'typesub.log');
const assetDir = path.join(__dirname, '..', 'src', 'assets');
const appIcon = path.join(assetDir, 'app-icon.png');
const studioPath = path.join(__dirname, '..', 'src', 'index.html');
const studioUrl = pathToFileURL(studioPath).href;
let mainWindow;
let tray;
let engineProcess;
let overlay;
let overlayStatus;
let recognition;
let captionVisible = true;
let shortcutFailure;
const shortcuts = createShortcuts(globalShortcut, (action, key) => {
  mainWindow?.webContents.send('hotkey', action, key);
});
const fade = createCaptionFade(faded => overlay?.publish({ faded }));
const speechModel = createSpeechModel(path.join(dataDir, 'models'), (url, options) => net.fetch(url, options));
const captions = createCaptionPipeline({
  command: engineCommand,
  onTranscriptChange: change => mainWindow?.webContents.send('transcript-change', change),
  aiConfig: getAiConfig,
  onAiError: (error) => log(`AI caption fallback: ${error.message}`, 'WARN')
});

function ensureDirs() {
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, settings: {} }, null, 2), 'utf8');
  }
}

function readConfig() {
  ensureDirs();
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return { version: 1, settings: {} };
  }
}

function writeConfig(next) {
  ensureDirs();
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
}

function log(message, level = 'INFO') {
  ensureDirs();
  const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
  fs.appendFileSync(logPath, line, 'utf8');
}

function getAiConfig(ai = profileFor(readAiSettings(readConfig().ai))) {
  try {
    const apiKey = ai.encryptedKey ? safeStorage.decryptString(Buffer.from(ai.encryptedKey, 'base64')) : ai.apiKey;
    return { ...ai, apiKey };
  } catch {
    return { ...ai, apiKey: '' };
  }
}

function migrateAiKey(config) {
  if (!config.ai || !safeStorage.isEncryptionAvailable()) return;
  for (const profile of Object.values(config.ai.profiles || { legacy: config.ai })) {
    if (!profile.apiKey) continue;
    profile.encryptedKey = safeStorage.encryptString(profile.apiKey).toString('base64');
    delete profile.apiKey;
  }
}

function publicAiSettings(settings) {
  const profiles = {};
  for (const [id, preset] of Object.entries(providers)) {
    const { baseUrl, model, apiKey } = getAiConfig(profileFor(settings, id));
    profiles[id] = { name: preset.name, models: preset.models, baseUrl, model, hasKey: Boolean(apiKey) };
  }
  return { ...profiles[settings.provider], provider: settings.provider, profiles };
}

function speechStatus(status, data = {}) {
  mainWindow?.webContents.send('speech-event', { type: 'status', status, ...data });
}

function stopRecognition({ clear = true } = {}) {
  if (recognition) {
    clearTimeout(recognition.timeout);
    recognition.child.kill();
    recognition = undefined;
  }
  if (clear) captions.clear();
  else captions.cancelCorrection();
}

async function startRecognition(sampleRate) {
  if (!engineProcess?.stdin?.writable) return { ok: false, message: '字幕引擎未启动，请重新启动 Typesub。' };
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    return { ok: false, message: '麦克风采样率不受支持。' };
  }
  const modelDirectory = await speechModel.installedDirectory();
  if (!modelDirectory) return { ok: false, message: '请先下载语音模型。' };
  if (recognition) return { ok: false, message: '语音识别已在运行。' };
  let nativeDir;
  try {
    const platform = process.platform === 'win32' ? 'win' : process.platform;
    nativeDir = path.dirname(require.resolve(`sherpa-onnx-${platform}-${process.arch}/package.json`))
      .replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
  } catch {
    return { ok: false, message: '当前安装包不包含此系统架构的语音引擎。' };
  }
  const env = { ...process.env };
  // Windows environment keys are case-insensitive and often arrive as "Path".
  const libraryPath = process.platform === 'win32'
    ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH'
    : process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH';
  env[libraryPath] = [nativeDir, env[libraryPath]].filter(Boolean).join(path.delimiter);
  const child = utilityProcess.fork(path.join(__dirname, 'speech-worker.cjs'), [modelDirectory], {
    env, serviceName: `${app.name} Speech Recognition`, stdio: 'pipe'
  });
  captions.clear();
  const session = { id: crypto.randomUUID(), child, sampleRate, hasPartial: false, pending: 0, ready: false };
  recognition = session;
  let diagnostic = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk) => { diagnostic = (diagnostic + chunk).slice(-2500); });
  child.on('message', (event) => {
    if (session !== recognition) return;
    if (event.type === 'ready') {
      clearTimeout(session.timeout);
      session.ready = true;
      speechStatus('listening', { id: session.id });
    } else if (event.type === 'drain') {
      session.pending--;
    } else if (event.type === 'partial' || event.type === 'final') {
      fade.speech(event.type === 'final');
      captions.submitSpeech(event, session.hasPartial);
      session.hasPartial = event.type !== 'final';
      session.lastPartial = session.hasPartial ? event : undefined;
    } else if (event.type === 'rejected' && session.hasPartial) {
      captions.clear();
      session.hasPartial = false;
      session.lastPartial = undefined;
    }
  });
  child.once('exit', (code) => {
    if (session !== recognition) return;
    clearTimeout(session.timeout);
    recognition = undefined;
    captions.cancelCorrection();
    log(`Speech recognizer exited (${code}): ${diagnostic.trim()}`, 'WARN');
    speechStatus('error', { message: '本地语音引擎已退出，请查看日志后重新开始。' });
  });
  session.timeout = setTimeout(() => {
    stopRecognition();
    speechStatus('error', { message: '本地模型加载超时，请重新开始。' });
  }, 30000);
  return { ok: true, id: session.id };
}

function engineBinaryPath() {
  const binary = process.platform === 'win32' ? 'typesub-engine.exe' : 'typesub-engine';
  const candidates = [
    path.join(process.resourcesPath || '', binary),
    path.join(__dirname, '..', 'rust', 'target', 'release', binary),
    path.join(__dirname, '..', 'rust', 'target', 'debug', binary)
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function startEngine() {
  if (engineProcess) return;
  const binary = engineBinaryPath();
  if (!binary) {
    log('Rust engine binary missing; run npm run build:engine', 'ERROR');
    return;
  }
  engineProcess = spawn(binary, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  engineProcess.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        mainWindow?.webContents.send('engine-frame', message);
        if (message.event === 'frame') {
          overlay?.publish({
            typed: message.typed, syllables: message.syllables, cursor: message.cursor,
            cueId: message.cueId, karaokeText: message.karaokeText
          });
          fade.frame(message.typed);
        }
      } catch {
        log(`engine output ignored: ${line}`, 'WARN');
      }
    }
  });
  engineProcess.stderr.on('data', (chunk) => log(`engine: ${chunk.toString().trim()}`, 'WARN'));
  engineProcess.on('error', (error) => {
    log(`engine unavailable: ${error.message}`, 'ERROR');
    engineProcess = null;
  });
  engineProcess.on('exit', () => { engineProcess = null; });
  engineProcess.stdin.on('error', (error) => log(`engine input unavailable: ${error.message}`, 'WARN'));
  applyCaptionSettings(readConfig().settings || {});
}

function applyCaptionSettings(settings) {
  fade.configure(settings);
  const timing = ['instant', 'karaoke'].includes(settings.animation) ? settings.animation : 'typed';
  engineCommand('settings', `animation=${timing};minInterval=${settings.minInterval ?? 45};pinyin=${settings.pinyin === false ? 0 : 1};tone=${settings.tone === false ? 0 : 1}`);
  const fields = [
    'orientation', 'direction', 'pinyin', 'pinyinSize', 'verticalAnchor', 'centerMode',
    'fontFamily', 'fontSize', 'backgroundMode', 'textColor', 'outlineColor', 'backgroundColor',
    'outlineWidth', 'cursorBlink', 'animation'
  ];
  overlay?.publish({ settings: Object.fromEntries(fields.map((field) => [field, settings[field]])) });
}

function engineCommand(command, payload = '') {
  if (!engineProcess?.stdin?.writable) return false;
  const safePayload = payload.replace(/[\r\n\t]/g, ' ');
  if (command === 'start' || command === 'partial') {
    fade.text(safePayload);
    if (recognition) command += '-live';
  }
  if (command === 'clear') {
    fade.speech(false);
    fade.text('');
  }
  engineProcess.stdin.write(`${command}${payload ? `\t${safePayload}` : ''}\n`);
  return true;
}

function stopEngine() {
  if (!engineProcess) return;
  const child = engineProcess;
  try { child.stdin.write('shutdown\n'); } catch {}
  setTimeout(() => { if (!child.killed) child.kill(); }, 500).unref();
  engineProcess = null;
}

async function createWindow() {
  const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = Math.min(1120, workArea.width);
  const height = Math.min(780, workArea.height);
  mainWindow = new BrowserWindow({
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.floor((workArea.height - height) / 2),
    width,
    height,
    minWidth: Math.min(940, width),
    minHeight: Math.min(680, height),
    backgroundColor: '#f5f5f5',
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? false : { color: '#f5f5f5', height: 32 },
    title: app.name,
    icon: appIcon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      sandbox: false
    }
  });
  const webContents = mainWindow.webContents;
  const sameWindow = (contents) => contents === webContents && contents.getURL().startsWith('file:');
  webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    sameWindow(contents) && permission === 'media' && details.mediaType === 'audio');
  webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(sameWindow(contents) && permission === 'media' &&
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
  });
  webContents.on('render-process-gone', () => stopRecognition());
  await mainWindow.loadFile(studioPath);
  mainWindow.on('close', (event) => {
    if (process.platform !== 'linux' && tray && !app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function openStudio() {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

function createTray() {
  const icon = process.platform === 'darwin'
    ? nativeImage.createFromPath(path.join(assetDir, 'trayTemplate.png'))
    : nativeImage.createFromPath(appIcon).resize({ width: 20, height: 20 });
  tray = new Tray(icon);
  updateTrayMenu();
  tray.on('double-click', openStudio);
}

function updateTrayMenu() {
  if (!tray) return;
  const english = (readConfig().language || (app.getLocale().startsWith('zh') ? 'zh-CN' : 'en')) === 'en';
  tray.setToolTip(app.name);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: english ? 'Open studio' : '打开控制台', click: openStudio },
    { label: english ? 'Show/hide captions' : '显示/隐藏字幕', click: () => {
      mainWindow?.webContents.send('hotkey', 'toggleCanvas');
    } },
    { label: english ? 'Pause/resume recognition' : '暂停/恢复识别', click: () => {
      mainWindow?.webContents.send('hotkey', 'toggleRecognition');
    } },
    { type: 'separator' },
    { label: english ? `Quit ${app.name}` : `退出 ${app.name}`, click: () => { app.isQuitting = true; app.quit(); } }
  ]));
}

async function retryOverlay() {
  overlayStatus = await startConfiguredOverlay(overlay, readConfig, writeConfig, (error) => {
    log(`OBS browser source could not start: ${error.message}`, 'ERROR');
  });
  return overlayStatus;
}

async function start() {
  if (process.platform === 'darwin' && !app.isPackaged) app.dock.setIcon(appIcon);
  if (process.platform === 'win32') app.setAppUserModelId('com.topovire.typesub');
  ensureDirs();
  const config = readConfig();
  if (!/^[a-f\d]{48}$/.test(config.overlayToken || '')) config.overlayToken = crypto.randomBytes(24).toString('hex');
  // The native Windows client stored microphone indices, while Chromium uses opaque IDs.
  if (process.platform === 'win32' && /^-?\d+$/.test(config.settings?.microphoneId ?? '')) {
    config.settings.microphoneId = '';
  }
  try { migrateAiKey(config); } catch { log('Unable to migrate AI API key to OS storage', 'WARN'); }
  writeConfig(config);
  overlay = createOverlayServer({ token: config.overlayToken, port: config.overlayPort });
  await retryOverlay();
  applyCaptionSettings(config.settings || {});
  startEngine();
  shortcutFailure = shortcuts.restore(config.shortcuts);
  await createWindow();
  try { createTray(); } catch (error) { log(`System tray unavailable: ${error.message}`, 'WARN'); }
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (mainWindow) openStudio();
  });
  app.whenReady().then(start);
}

app.on('activate', () => {
  openStudio();
});
app.on('window-all-closed', () => app.quit());

app.on('will-quit', () => globalShortcut.unregisterAll());

app.on('before-quit', (event) => {
  const download = speechModel.cancel();
  if (download) {
    event.preventDefault();
    download.catch(() => {}).finally(() => app.quit());
    return;
  }
  app.isQuitting = true;
  stopRecognition();
  overlay?.close();
  stopEngine();
  log('application stopped');
});

async function runtimeInfo() {
  const config = readConfig();
  return {
    version: app.getVersion(),
    firstRun: !config.onboarded,
    dataDir,
    logPath,
    ...overlayStatus,
    captionVisible,
    shortcuts: config.shortcuts || {},
    shortcutSetupRequired: !config.shortcuts,
    shortcutFailure: shortcutFailure?.ok === false ? shortcutFailure : null,
    config: {
      language: config.language || (app.getLocale().startsWith('zh') ? 'zh-CN' : 'en'),
      settings: config.settings || {},
      ai: publicAiSettings(readAiSettings(config.ai))
    },
    speechModel: await speechModel.status()
  };
}

async function downloadModel() {
  try {
    await speechModel.download((progress) => {
      mainWindow?.webContents.send('speech-event', { type: 'download', progress });
    });
    return { ok: true, model: await speechModel.status() };
  } catch (error) {
    log(`Speech model installation failed: ${error.message}`, 'WARN');
    return { ok: false, message: error.message };
  }
}
async function startSpeech(sampleRate) {
  try { return await startRecognition(sampleRate); }
  catch (error) {
    log(`Speech startup failed: ${error.message}`, 'WARN');
    return { ok: false, message: '无法启动本地语音引擎，请查看日志。' };
  }
}
function sendSpeechAudio(id, samples) {
  const session = recognition;
  if (!session?.ready || id !== session.id ||
      !(samples instanceof Float32Array) || samples.length !== Math.round(session.sampleRate / 10)) return;
  if (session.pending >= 12) {
    stopRecognition({ clear: false });
    speechStatus('error', { message: '本地识别无法跟上当前音频，请关闭占用 CPU 的程序后重新开始。' });
    return;
  }
  if (!session.audioStarted) {
    captions.startTranscript();
    session.audioStarted = true;
  }
  session.pending++;
  session.child.postMessage({ samples, sampleRate: session.sampleRate });
}
function stopSpeech(id) {
  if (id === undefined || recognition?.id === id) {
    if (recognition?.lastPartial) {
      captions.recordCue(recognition.lastPartial);
    }
    stopRecognition();
  }
  return { ok: true };
}

function saveSettings(settings) {
  const config = readConfig();
  config.settings = settings;
  config.onboarded = true;
  writeConfig(config);
  applyCaptionSettings(settings);
  return { ok: true };
}

function saveLanguage(language) {
  const config = readConfig();
  config.language = language === 'en' ? 'en' : 'zh-CN';
  writeConfig(config);
  updateTrayMenu();
  return { ok: true };
}

function saveAiConfig(next) {
  const config = readConfig();
  try {
    config.ai = updateAiSettings(readAiSettings(config.ai), next, safeStorage);
    writeConfig(config);
    captions.cancelCorrection();
    return { ok: true, ...publicAiSettings(config.ai) };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

function submitCaption({ text, revise = false, optimize = false, clear = false, startTest = false }) {
  if (clear) {
    captions.clear();
    if (recognition) {
      recognition.hasPartial = false;
      recognition.lastPartial = undefined;
    }
    return { ok: true };
  }
  stopRecognition({ clear: false });
  fade.speech(false);
  if (startTest) captions.startTranscript();
  return { ok: captions.submit(String(text || ''), { revise, optimize }) };
}

function setCaptionVisible(visible) {
  captionVisible = Boolean(visible);
  overlay?.publish({ visible: captionVisible });
  return { ok: true };
}

function openPath(target) {
  if (target === 'logs') return shell.openPath(path.dirname(logPath));
  if (target === 'data') return shell.openPath(dataDir);
  return '';
}

ipcMain.handle('runtime-info', runtimeInfo);
ipcMain.handle('retry-overlay', retryOverlay);
ipcMain.handle('speech-model-download', downloadModel);
ipcMain.handle('speech-start', (_event, sampleRate) => startSpeech(sampleRate));
ipcMain.on('speech-audio', (event, id, samples) => {
  if (event.sender === mainWindow?.webContents) sendSpeechAudio(id, samples);
});
ipcMain.handle('speech-stop', (_event, id) => stopSpeech(id));
ipcMain.handle('set-config', (_event, settings) => saveSettings(settings));
ipcMain.handle('set-language', (_event, language) => saveLanguage(language));
ipcMain.handle('set-ai-config', (_event, next) => saveAiConfig(next));
ipcMain.handle('submit-caption', (_event, value) => submitCaption(value));
ipcMain.handle('set-caption-visible', (_event, visible) => setCaptionVisible(visible));
function requireStudio({ sender, senderFrame }) {
  if (sender !== mainWindow?.webContents || senderFrame !== sender.mainFrame || senderFrame?.url !== studioUrl) {
    throw new Error('This action is only available in the TypeSub studio.');
  }
}
ipcMain.handle('set-shortcuts', (event, bindings) => {
  requireStudio(event);
  const config = readConfig();
  return shortcuts.apply(bindings, shortcuts => {
    if (!config.shortcuts && !Object.keys(shortcuts).length) throw new Error('请至少绑定一个快捷键。');
    writeConfig({ ...config, shortcuts });
    shortcutFailure = undefined;
  });
});
ipcMain.handle('get-transcript', event => {
  requireStudio(event);
  return captions.getTranscript();
});
ipcMain.handle('export-srt', async (event, content) => {
  requireStudio(event);
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    defaultPath: `TypeSub-${new Date().toISOString().slice(0, 10)}.srt`,
    filters: [{ name: 'SubRip', extensions: ['srt'] }]
  });
  if (canceled || !filePath) return false;
  await fs.promises.writeFile(filePath, content, 'utf8');
  return true;
});
ipcMain.handle('copy-text', (event, text) => {
  requireStudio(event);
  return clipboard.writeText(text);
});
ipcMain.handle('open-path', (_event, target) => openPath(target));
