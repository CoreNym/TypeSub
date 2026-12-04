(() => {
  const mac = window.webkit?.messageHandlers?.typeSub;
  if (window.typeSub || !mac) return;

  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  const receive = (message) => {
    if (message.type === 'response') {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.data);
      return;
    }
    listeners.get(message.type)?.(message.data);
  };
  window.receiveTypeSub = receive;

  const invoke = (method, ...args) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    try {
      const message = JSON.parse(JSON.stringify({ id, method, args }));
      mac.postMessage(message);
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
  const subscribe = (type) => (callback) => listeners.set(type, callback);
  window.typeSub = {
    getRuntime: () => invoke('runtime'),
    retryOverlay: () => invoke('retryOverlay'),
    downloadSpeechModel: () => invoke('download'),
    listMicrophones: () => invoke('microphones'),
    startNativeRecognition: (deviceId) => invoke('start', deviceId),
    stopRecognition: () => invoke('stop'),
    saveConfig: (settings) => invoke('settings', settings),
    saveLanguage: (language) => invoke('language', language),
    saveAiConfig: (settings) => invoke('ai', settings),
    submitCaption: (text, options) => invoke('caption', { text, ...options }),
    setCaptionVisible: (visible) => invoke('visible', visible),
    getTranscript: () => invoke('transcript'),
    exportSrt: (content) => invoke('exportSrt', content),
    copyText: (value) => invoke('copy', value),
    openPath: (target) => invoke('open', target),
    exportDiagnostics: (report) => invoke('export', report),
    onSpeech: subscribe('speech'),
    onEngineFrame: subscribe('frame'),
    onHotkey: subscribe('hotkey')
  };
})();
