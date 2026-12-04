const { completionUrl, DEFAULT_BASE } = require('./ai-caption.cjs');

const providers = {
  openai: { name: 'OpenAI', baseUrl: DEFAULT_BASE, models: ['gpt-6-luna', 'gpt-6.2-sol'] },
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  anthropic: { name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', models: ['claude-haiku-5-5', 'claude-sonnet-5-5'] },
  gemini: { name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] },
  custom: { name: '自定义', baseUrl: '', models: [] }
};

function readAiSettings(ai) {
  if (ai?.profiles && Object.hasOwn(providers, ai.provider)) return ai;
  let provider = 'openai';
  if (ai?.baseUrl) {
    provider = 'custom';
    try {
      const endpoint = completionUrl(ai.baseUrl).href;
      provider = endpoint === 'https://api.deepseek.com/v1/chat/completions' ? 'deepseek' :
        Object.keys(providers).find(id => providers[id].baseUrl &&
          completionUrl(providers[id].baseUrl).href === endpoint) || 'custom';
    } catch { /* Keep the original URL editable. */ }
  }
  return { provider, profiles: ai ? { [provider]: { ...ai, model: ai.model || '' } } : {} };
}

function profileFor(settings, provider = settings.provider) {
  const preset = providers[provider];
  const saved = settings.profiles[provider] || {};
  return { ...saved, baseUrl: preset.baseUrl || saved.baseUrl || '', model: saved.model ?? preset.models[0] ?? '' };
}

function updateAiSettings(settings, next, storage) {
  const provider = next.provider ?? settings.provider;
  if (!Object.hasOwn(providers, provider)) throw new Error('无效的 AI 服务商');
  const profile = profileFor(settings, provider);
  const clearOnly = next.apiKey === '' && next.baseUrl === undefined && next.model === undefined;
  if (!clearOnly) {
    const baseUrl = providers[provider].baseUrl || String(next.baseUrl ?? profile.baseUrl).trim();
    if (!baseUrl) throw new Error('请填写 API Base URL');
    const endpoint = completionUrl(baseUrl);
    if (profile.baseUrl !== baseUrl && profile.baseUrl) {
      let sameEndpoint = false;
      try { sameEndpoint = completionUrl(profile.baseUrl).href === endpoint.href; } catch {}
      if (!sameEndpoint) {
        delete profile.encryptedKey;
        delete profile.apiKey;
      }
    }
    profile.baseUrl = baseUrl;
    profile.model = String(next.model ?? profile.model).trim();
  }
  if (next.apiKey !== undefined) {
    const key = String(next.apiKey).trim();
    delete profile.apiKey;
    delete profile.encryptedKey;
    if (key) {
      if (!storage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，无法保存 API Key。');
      profile.encryptedKey = storage.encryptString(key).toString('base64');
    }
  }
  return { provider: clearOnly ? settings.provider : provider, profiles: { ...settings.profiles, [provider]: profile } };
}

module.exports = { providers, readAiSettings, profileFor, updateAiSettings };
