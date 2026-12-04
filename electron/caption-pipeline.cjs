const { improveCaption } = require('./ai-caption.cjs');

function createCaptionPipeline({ command, aiConfig, onAiError, onTranscriptChange = () => {}, improve = improveCaption }) {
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
          if (cue) {
            cue.text = output;
            onTranscriptChange({ index: transcript.length - 1, cue });
          }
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

  function recordCue({ startMs, endMs, text }) {
    const cue = { startMs, endMs, text };
    transcript.push(cue);
    onTranscriptChange({ index: transcript.length - 1, cue });
    return cue;
  }

  function submitSpeech(event, revise) {
    const final = event.type === 'final';
    const cue = final ? recordCue(event) : undefined;
    return submit(event.text, { revise, optimize: final, cue });
  }

  return {
    clear, submit, submitSpeech, recordCue, cancelCorrection,
    startTranscript() {
      cancelCorrection();
      transcript = [];
      onTranscriptChange({ reset: true });
    },
    getTranscript() { return transcript; }
  };
}

module.exports = { createCaptionPipeline };
