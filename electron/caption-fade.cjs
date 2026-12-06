// Only a finalized speech cue is eligible. Wait for its last typed character,
// including any later AI revision, before starting the reading interval.
function createCaptionFade(publish, timers = globalThis) {
  let seconds = 4;
  let final = false;
  let target = '';
  let complete = false;
  let faded = false;
  let timer;

  function setFaded(value) {
    if (value === faded) return;
    faded = value;
    publish(value);
  }
  function schedule() {
    timers.clearTimeout(timer);
    if (seconds && complete && final) {
      timer = timers.setTimeout(() => setFaded(true), seconds * 1000);
    }
  }
  return {
    configure(settings) {
      const delay = settings.autoFade === false ? 0 : Math.max(1, Math.min(30, Number(settings.fadeSeconds) || 4));
      if (seconds === delay) return;
      seconds = delay;
      if (!delay) setFaded(false);
      schedule();
    },
    speech(isFinal) { final = isFinal; },
    text(value) {
      target = value;
      complete = false;
      schedule();
    },
    frame(typed) {
      if (!complete && (typed || !target)) setFaded(false);
      if (!target || typed !== target || complete) return;
      complete = true;
      schedule();
    }
  };
}

module.exports = { createCaptionFade };
