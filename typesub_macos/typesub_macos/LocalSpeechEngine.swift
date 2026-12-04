import Foundation
import SherpaOnnx

struct SubtitleCue: Codable, Sendable {
    let startMs: Int
    let endMs: Int
    var text: String
}

final class LocalSpeechEngine: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.typesub.local-speech", qos: .userInitiated)
    private var recognizer: SherpaOnnxRecognizer?
    private var previousText = ""
    private var sampleCount = 0
    private var segmentStartMs = 0
    private var firstTextMs: Int?
    private var onText: (@Sendable (String, SubtitleCue?) -> Void)?

    func start(modelDirectory: URL, onText: @escaping @Sendable (String, SubtitleCue?) -> Void) {
        queue.async { [weak self] in
            guard let self else { return }
            let file = { (name: String) in modelDirectory.appendingPathComponent(name).path }
            let transducer = sherpaOnnxOnlineTransducerModelConfig(
                encoder: file("encoder.int8.onnx"),
                decoder: file("decoder.onnx"),
                joiner: file("joiner.int8.onnx")
            )
            let model = sherpaOnnxOnlineModelConfig(
                tokens: file("tokens.txt"),
                transducer: transducer,
                numThreads: 2,
                provider: "cpu"
            )
            let features = sherpaOnnxFeatureConfig(sampleRate: 16_000, featureDim: 80)
            var config = sherpaOnnxOnlineRecognizerConfig(
                featConfig: features,
                modelConfig: model,
                enableEndpoint: true,
                rule1MinTrailingSilence: 2.4,
                rule2MinTrailingSilence: 0.65,
                rule3MinUtteranceLength: 20,
                decodingMethod: "greedy_search"
            )
            self.onText = onText
            self.sampleCount = 0
            self.segmentStartMs = 0
            self.firstTextMs = nil
            self.recognizer = SherpaOnnxRecognizer(config: &config)
            self.previousText = ""
        }
    }

    func append(_ samples: [Float]) {
        queue.async { [weak self] in
            guard let self, let recognizer = self.recognizer else { return }
            let chunkStartMs = self.sampleCount / 16
            self.sampleCount += samples.count
            let endMs = self.sampleCount / 16
            recognizer.acceptWaveform(samples: samples, sampleRate: 16_000)
            while recognizer.isReady() { recognizer.decode() }
            let result = recognizer.getResult()
            let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let isFinal = recognizer.isEndpoint()
            if !text.isEmpty && (text != self.previousText || isFinal) {
                let firstTextMs = self.firstTextMs ?? chunkStartMs
                self.firstTextMs = firstTextMs
                self.previousText = text
                var cue: SubtitleCue?
                if isFinal {
                    var startMs = firstTextMs
                    if let first = result.timestamps.first, first.isFinite, first >= 0 {
                        startMs = min(endMs - 1, self.segmentStartMs + Int((first * 1000).rounded()))
                    }
                    cue = SubtitleCue(startMs: startMs, endMs: endMs, text: text)
                }
                self.onText?(text, cue)
            }
            if isFinal {
                self.segmentStartMs = endMs
                self.firstTextMs = nil
                recognizer.reset()
                self.previousText = ""
            }
        }
    }

    func stop() {
        queue.sync {
            recognizer = nil
            previousText = ""
        }
    }
}
