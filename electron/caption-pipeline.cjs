const { improveCaption } = require('./ai-caption.cjs');

function createCaptionPipeline({ command, aiConfig, onAiError, improve = improveCaption }) {
  let correction;
  let transcript = [];

  function cancelCorrection() {
    correction?.abort();
    correction = undefined;
  }

  function clear() {
    cancelCorrection();
    command('clear');
  }

  function submit(text, { revise = false, optimize = false, cue } = {}) {
    cancelCorrection();
    const raw = text.trim().slice(0, 4000);
    if (!raw) return command('clear');
    const accepted = command(revise ? 'partial' : 'start', raw);
    if (!accepted || !optimize) return accepted;

    const config = aiConfig();
    if (!config?.apiKey || !config.model) return accepted;
    const controller = new AbortController();
    correction = controller;
    improve(raw, config, { signal: controller.signal })
      .then((output) => {
        if (correction === controller && output !== raw) {
          if (cue) cue.text = output;
          command('partial', output);
        }
      })
      .catch((error) => {
        if (correction === controller) onAiError(error);
      })
      .finally(() => {
        if (correction === controller) correction = undefined;
      });
    return accepted;
  }

  function submitSpeech(event, revise) {
    const final = event.type === 'final';
    let cue;
    if (final) {
      cue = { startMs: event.startMs, endMs: event.endMs, text: event.text };
      transcript.push(cue);
    }
    return submit(event.text, { revise, optimize: final, cue });
  }

  return {
    clear, submit, submitSpeech, cancelCorrection,
    startTranscript() { transcript = []; },
    getTranscript() { return transcript; }
  };
}

module.exports = { createCaptionPipeline };
