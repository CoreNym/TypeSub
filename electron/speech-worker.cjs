const path = require('node:path');

function createRecognizer(directory, report) {
  const { OnlineRecognizer } = require('sherpa-onnx-node/streaming-asr.js');
  const file = (name) => path.join(directory, name);
  const recognizer = new OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.onnx'), joiner: file('joiner.int8.onnx') },
      tokens: file('tokens.txt'),
      numThreads: 2,
      provider: 'cpu'
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: .65,
    rule3MinUtteranceLength: 20
  });
  const stream = recognizer.createStream();
  let previous = '';
  let samplesRead = 0;
  let segmentStart = 0;
  let firstTextMs;

  return (samples, sampleRate) => {
    const chunkStartMs = Math.round(samplesRead * 1000 / sampleRate);
    samplesRead += samples.length;
    const endMs = Math.round(samplesRead * 1000 / sampleRate);
    stream.acceptWaveform({ samples, sampleRate });
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    const text = result.text.trim();
    if (text) firstTextMs ??= chunkStartMs;
    if (recognizer.isEndpoint(stream)) {
      if (text) {
        const firstToken = result.timestamps?.[0];
        const startMs = Number.isFinite(firstToken) && firstToken >= 0
          ? Math.min(endMs - 1, segmentStart + Math.round(firstToken * 1000))
          : firstTextMs;
        report({ type: 'final', text, startMs, endMs });
      } else if (previous) report({ type: 'rejected' });
      segmentStart = endMs;
      firstTextMs = undefined;
      recognizer.reset(stream);
      previous = '';
    } else if (text && text !== previous) {
      report({ type: 'partial', text, startMs: firstTextMs, endMs });
      previous = text;
    }
  };
}

if (process.parentPort) {
  const accept = createRecognizer(process.argv[2], (event) => process.parentPort.postMessage(event));
  process.parentPort.on('message', ({ data }) => {
    accept(data.samples, data.sampleRate);
    process.parentPort.postMessage({ type: 'drain' });
  });
  process.parentPort.postMessage({ type: 'ready' });
}

module.exports = { createRecognizer };
